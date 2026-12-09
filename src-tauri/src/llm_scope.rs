use std::{
    collections::HashSet,
    sync::{LazyLock, Mutex},
};

use tauri::{ipc::CapabilityBuilder, Manager, Url};

use crate::error::Error;

/// Label of the window whose HTTP plugin talks to the LLM (see `tauri.conf.json`, where the only
/// window has no explicit label, and `capabilities/main.json`).
const MAIN_WINDOW: &str = "main";

/// Origins already added to the HTTP scope during this run.
static ALLOWED_ORIGINS: LazyLock<Mutex<HashSet<String>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));

/// Validates `url` and returns its origin, e.g. "http://192.168.1.20:8000".
/// Accepts only http/https, requires a host, rejects user-info ("user:pass@").
///
/// Error messages never repeat the address: it may hold credentials.
pub fn llm_origin(url: &str) -> Result<String, Error> {
    let parsed =
        Url::parse(url).map_err(|e| Error::InvalidAddress(format!("not a valid URL ({e})")))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(Error::InvalidAddress(
            "only http and https addresses are supported".to_string(),
        ));
    }
    let Some(host) = parsed.host_str().filter(|h| !h.is_empty()) else {
        return Err(Error::InvalidAddress("the address has no host".to_string()));
    };
    // The HTTP plugin reads scope entries as URL patterns, where characters such as `*`, `(`,
    // `+` or `{` are wildcards or syntax. `Url` accepts them in domain names, so only plain
    // host names (already lowercased and punycode-encoded by `Url`), IPv4 and IPv6 literals pass.
    let is_ipv6 = host.starts_with('[');
    if !is_ipv6
        && !host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.')
    {
        return Err(Error::InvalidAddress(
            "the host may only contain letters, digits, '-' and '.'".to_string(),
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(Error::InvalidAddress(
            "user names and passwords are not allowed in the address".to_string(),
        ));
    }
    Ok(parsed.origin().ascii_serialization())
}

/// The HTTP plugin scope entry that matches every path of `origin` (as returned by
/// `llm_origin`) and nothing else. In an IPv6 literal `:` would start a named group of the URL
/// pattern and `[`/`]` are not plain characters either, so they are escaped; the port separator
/// after `]` stays as it is.
fn scope_entry(origin: &str) -> String {
    let (scheme, rest) = origin.split_once("://").unwrap_or(("", origin));
    let host_and_port = match rest.strip_prefix('[').and_then(|r| r.split_once(']')) {
        Some((address, port)) => format!(r"\[{}\]{port}", address.replace(':', r"\:")),
        None => rest.to_string(),
    };
    format!("{scheme}://{host_and_port}/**")
}

/// Lets the main window's HTTP plugin reach `<origin>/**`. Idempotent. Returns the origin.
///
/// The static allow-list in `capabilities/main.json` cannot name an address the user types in
/// the settings, so only that one origin is added, at run time.
#[tauri::command]
#[specta::specta]
pub fn allow_llm_origin(url: String, app: tauri::AppHandle) -> Result<String, Error> {
    let origin = llm_origin(&url)?;
    let mut allowed = ALLOWED_ORIGINS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if allowed.contains(&origin) {
        return Ok(origin);
    }
    let capability = CapabilityBuilder::new(format!("llm-endpoint-{}", allowed.len()))
        .window(MAIN_WINDOW)
        .permission_scoped("http:default", vec![scope_entry(&origin)], vec![]);
    app.add_capability(capability)?;
    allowed.insert(origin.clone());
    Ok(origin)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn origin_of_lan_address() {
        assert_eq!(
            llm_origin("http://192.168.1.20:8000/v1").unwrap(),
            "http://192.168.1.20:8000"
        );
    }

    #[test]
    fn origin_of_https_address() {
        assert_eq!(
            llm_origin("https://openrouter.ai/api/v1").unwrap(),
            "https://openrouter.ai"
        );
    }

    #[test]
    fn origin_drops_default_port() {
        assert_eq!(
            llm_origin("https://example.com:443/v1").unwrap(),
            "https://example.com"
        );
    }

    #[test]
    fn rejected_addresses() {
        for url in [
            "ftp://x",
            "not a url",
            "https://user:pw@host/",
            "file:///etc/passwd",
        ] {
            assert!(
                matches!(llm_origin(url), Err(Error::InvalidAddress(_))),
                "{url} was accepted"
            );
        }
    }

    #[test]
    fn pattern_syntax_in_hosts_is_rejected() {
        for url in [
            "http://*/",
            "http://(.*)/",
            "http://*.example.com/",
            "http://exa*mple.com/",
            "http://a+b.com/",
            "http://a{b}.com/",
            "http://a!b.com/",
        ] {
            assert!(
                matches!(llm_origin(url), Err(Error::InvalidAddress(_))),
                "{url} was accepted"
            );
        }
    }

    #[test]
    fn plain_hosts_are_accepted() {
        assert_eq!(
            llm_origin("http://My-Box.local:8000/v1").unwrap(),
            "http://my-box.local:8000"
        );
        assert_eq!(
            llm_origin("https://bücher.example/").unwrap(),
            "https://xn--bcher-kva.example"
        );
        assert_eq!(
            llm_origin("http://[::1]:8000/v1").unwrap(),
            "http://[::1]:8000"
        );
    }

    #[test]
    fn scope_entry_of_named_and_ipv4_hosts() {
        assert_eq!(
            scope_entry("https://openrouter.ai"),
            "https://openrouter.ai/**"
        );
        assert_eq!(
            scope_entry("http://192.168.1.20:8000"),
            "http://192.168.1.20:8000/**"
        );
    }

    #[test]
    fn scope_entry_escapes_ipv6_literals() {
        assert_eq!(
            scope_entry("http://[::1]:8000"),
            r"http://\[\:\:1\]:8000/**"
        );
        assert_eq!(scope_entry("http://[fe80::1]"), r"http://\[fe80\:\:1\]/**");
    }

    #[test]
    fn errors_do_not_repeat_credentials() {
        let message = llm_origin("https://user:secret@host/")
            .unwrap_err()
            .to_string();
        assert!(!message.contains("secret"));
    }
}
