use std::collections::HashMap;

use log::info;
use serde::{Deserialize, Serialize};
use shakmaty::{
    fen::{Epd, Fen},
    san::San,
    CastlingMode, Chess, EnPassantMode, Position, Setup,
};

use lazy_static::lazy_static;
use specta::Type;
use strsim::{jaro_winkler, sorensen_dice};

use crate::error::Error;

#[derive(Debug, Clone)]
struct Opening {
    _eco: String,
    name: String,
    setup: Setup,
    pgn: Option<String>,
}

#[derive(Debug, Clone, Type, Serialize)]
pub struct OutOpening {
    name: String,
    fen: String,
}

#[derive(Deserialize)]
struct OpeningRecord {
    eco: String,
    name: String,
    pgn: String,
}

const TSV_DATA: [&[u8]; 5] = [
    include_bytes!("../data/a.tsv"),
    include_bytes!("../data/b.tsv"),
    include_bytes!("../data/c.tsv"),
    include_bytes!("../data/d.tsv"),
    include_bytes!("../data/e.tsv"),
];

const FISCHER_RANDOM_DATA: &[u8] = include_bytes!("../data/frc.tsv");

#[derive(Deserialize)]
struct FischerRandomRecord {
    name: String,
    fen: String,
}

#[tauri::command]
#[specta::specta]
pub fn get_opening_from_fen(fen: &str) -> Result<String, Error> {
    let fen: Fen = fen.parse()?;
    get_opening_from_setup(fen.into_setup())
}

#[tauri::command]
#[specta::specta]
pub fn get_opening_from_name(name: &str) -> Result<String, Error> {
    OPENINGS
        .iter()
        .find(|o| o.name == name)
        .map(|o| o.pgn.clone().expect("opening without pgn"))
        .ok_or_else(|| Error::NoOpeningFound)
}

#[tauri::command]
#[specta::specta]
pub fn get_opening_from_fens(fens: Vec<String>) -> Result<String, Error> {
    for fen in fens.into_iter().rev() {
        if let Ok(opening) = get_opening_from_fen(&fen) {
            return Ok(opening);
        }
    }
    Err(Error::NoOpeningFound)
}

pub fn get_opening_from_setup(setup: Setup) -> Result<String, Error> {
    OPENINGS
        .iter()
        .find(|o| o.setup == setup)
        .map(|o| o.name.clone())
        .ok_or_else(|| Error::NoOpeningFound)
}

#[tauri::command]
#[specta::specta]
pub async fn search_opening_name(query: String) -> Result<Vec<OutOpening>, Error> {
    let lower_query = query.to_lowercase();
    let scores = OPENINGS
        .iter()
        .map(|opening| {
            let lower_name = opening.name.to_lowercase();
            let sorenson_score = sorensen_dice(&lower_query, &lower_name);
            let jaro_score = jaro_winkler(&lower_query, &lower_name);
            let score = sorenson_score.max(jaro_score);
            (opening.clone(), score)
        })
        .collect::<Vec<_>>();
    let mut best_matches = scores
        .into_iter()
        .filter(|(_, score)| *score > 0.8)
        .collect::<Vec<_>>();

    best_matches.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap());

    let best_matches_names = best_matches
        .iter()
        .map(|(o, _)| o.clone())
        .take(15)
        .map(|o| OutOpening {
            name: o.name,
            fen: Fen::try_from_setup(o.setup.clone()).unwrap().to_string(),
        })
        .collect();
    Ok(best_matches_names)
}

/// Book names for a list of positions: the name of the catalogued opening that reaches the same
/// position, or `None`. Async because a synchronous command would run on the UI thread, and the
/// first call builds the lookup table.
#[tauri::command]
#[specta::specta]
pub async fn get_book_names(fens: Vec<String>) -> Result<Vec<Option<String>>, Error> {
    Ok(fens.iter().map(|fen| book_name(fen)).collect())
}

/// The position part of a FEN (board, side to move, castling, legal en passant square): move
/// counters do not make a position different, so transpositions still match.
fn position_key(epd: &Epd) -> String {
    epd.to_string()
}

fn book_name(fen: &str) -> Option<String> {
    let fen: Fen = fen.parse().ok()?;
    let pos: Chess = fen.into_position(CastlingMode::Standard).ok()?;
    let key = position_key(&Epd::from_position(&pos, EnPassantMode::Legal));
    BOOK_POSITIONS.get(&key).cloned()
}

lazy_static! {
    static ref OPENINGS: Vec<Opening> = {
        info!("Initializing openings table...");

        let mut positions = vec![
            Opening {
                _eco: "Extra".to_string(),
                name: "Starting Position".to_string(),
                setup: Setup::default(),
                pgn: None,
            },
            Opening {
                _eco: "Extra".to_string(),
                name: "Empty Board".to_string(),
                setup: Setup::empty(),
                pgn: None,
            },
        ];

        for tsv in TSV_DATA {
            let mut rdr = csv::ReaderBuilder::new().delimiter(b'\t').from_reader(tsv);
            for result in rdr.deserialize() {
                let record: OpeningRecord = result.expect("Failed to deserialize opening");
                let mut pos = Chess::default();
                for token in record.pgn.split_whitespace() {
                    if let Ok(san) = token.parse::<San>() {
                        pos.play_unchecked(san.to_move(&pos).expect("legal move"));
                    }
                }
                positions.push(Opening {
                    _eco: record.eco,
                    name: record.name,
                    setup: pos.to_setup(EnPassantMode::Legal),
                    pgn: Some(record.pgn),
                });
            }
        }
        let mut rdr = csv::ReaderBuilder::new()
            .delimiter(b'\t')
            .from_reader(FISCHER_RANDOM_DATA);
        for result in rdr.deserialize() {
            let record: FischerRandomRecord = result.expect("Failed to deserialize opening");
            let fen: Fen = record.fen.parse().expect("Failed to parse fen");
            positions.push(Opening {
                _eco: "FRC".to_string(),
                name: record.name,
                setup: fen.into_setup(),
                pgn: None,
            });
        }
        positions
    };

    /// Positions of the opening lines read from the TSV files (rows with a PGN), keyed by
    /// `position_key`. Their setups were written with `EnPassantMode::Legal`, like the queries.
    static ref BOOK_POSITIONS: HashMap<String, String> = {
        let mut book = HashMap::new();
        for opening in OPENINGS.iter().filter(|o| o.pgn.is_some()) {
            let epd = Epd::try_from_setup(opening.setup.clone()).unwrap_or_else(|e| e.ignore());
            book.entry(position_key(&epd))
                .or_insert_with(|| opening.name.clone());
        }
        book
    };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_get_opening() {
        let opening =
            get_opening_from_fen("rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPPKPPP/RNBQ1BNR b kq - 1 2")
                .unwrap();
        assert_eq!(opening, "Bongcloud Attack");
    }

    fn fen_after(sans: &[&str]) -> String {
        let mut pos = Chess::default();
        for san in sans {
            let mv = san.parse::<San>().unwrap().to_move(&pos).unwrap();
            pos.play_unchecked(mv);
        }
        Fen::from_position(&pos, EnPassantMode::Legal).to_string()
    }

    #[tokio::test]
    async fn book_names() {
        let ruy_lopez = fen_after(&["e4", "e5", "Nf3", "Nc6", "Bb5"]);
        let mut fields: Vec<&str> = ruy_lopez.split(' ').collect();
        fields[4] = "7";
        fields[5] = "12";
        let other_counters = fields.join(" ");

        let names = get_book_names(vec![
            ruy_lopez,
            other_counters,
            "4k3/8/8/3q4/8/8/3Q4/4K3 w - - 0 40".to_string(),
            "not a fen".to_string(),
            "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1".to_string(),
        ])
        .await
        .unwrap();

        assert_eq!(names.len(), 5);
        assert!(
            names[0].as_deref().unwrap().contains("Ruy Lopez"),
            "{:?}",
            names[0]
        );
        assert_eq!(names[1], names[0]);
        assert_eq!(names[2], None);
        assert_eq!(names[3], None);
        assert_eq!(names[4], None);
    }

    #[test]
    fn book_name_compares_legal_en_passant_square() {
        let after_e4 = fen_after(&["e4"]);
        assert!(book_name(&after_e4).is_some());
        let pseudo_legal_ep = after_e4.replacen(" - ", " e3 ", 1);
        assert_ne!(pseudo_legal_ep, after_e4);
        assert_eq!(book_name(&pseudo_legal_ep), book_name(&after_e4));
    }
}
