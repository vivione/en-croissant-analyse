use std::{
    collections::BTreeMap,
    fmt::Display,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

use derivative::Derivative;
use governor::{Quota, RateLimiter};
use log::{info, warn};
use nonzero_ext::*;
use serde::{Deserialize, Serialize};
use shakmaty::{
    fen::Fen, san::SanPlus, uci::UciMove, ByColor, CastlingMode, Chess, Color, EnPassantMode,
    Position, Role,
};
use specta::Type;
use tauri_specta::Event;
use tokio::sync::Mutex;
use vampirc_uci::{
    parse_one,
    uci::{Score, ScoreValue},
    UciInfoAttribute, UciMessage, UciOptionConfig,
};

use crate::{
    db::{is_position_in_db, GameQuery, PositionQueryJs},
    engine::{
        parse_fen_and_apply_moves, BaseEngine, EngineLog, EngineOption, EngineReader, GoMode,
    },
    error::Error,
    progress::update_progress,
    AppState,
};

pub struct EngineProcess {
    base: BaseEngine,
    last_depth: u32,
    best_moves: Vec<BestMoves>,
    last_best_moves: Vec<BestMoves>,
    last_progress: f32,
    options: EngineOptions,
    go_mode: GoMode,
    running: bool,
    real_multipv: u16,
    start: Instant,
}

impl EngineProcess {
    async fn new(path: PathBuf) -> Result<(Self, EngineReader), Error> {
        let mut base = BaseEngine::spawn(path).await?;
        base.init_uci().await?;
        let reader = base.take_reader().ok_or(Error::EngineDisconnected)?;

        Ok((
            Self {
                base,
                last_depth: 0,
                best_moves: Vec::new(),
                last_best_moves: Vec::new(),
                last_progress: 0.0,
                options: EngineOptions::default(),
                real_multipv: 0,
                go_mode: GoMode::Infinite,
                running: false,
                start: Instant::now(),
            },
            reader,
        ))
    }

    async fn set_option<T>(&mut self, name: &str, value: T) -> Result<(), Error>
    where
        T: Display,
    {
        self.base.set_option(name, value).await
    }

    async fn set_options(&mut self, options: EngineOptions) -> Result<(), Error> {
        let fen_changed = options.fen != self.options.fen;
        let fen: Fen = options.fen.parse()?;
        let setup = fen.as_setup();
        let castling_mode = CastlingMode::detect(setup);
        let pos = parse_fen_and_apply_moves(&options.fen, &options.moves)?;

        if fen_changed {
            if castling_mode.is_chess960() {
                self.set_option("UCI_Chess960", "true").await?;
            } else {
                self.set_option("UCI_Chess960", "false").await?;
            }
        }

        let multipv = options
            .extra_options
            .iter()
            .find(|x| x.name == "MultiPV")
            .map(|x| x.value.parse().unwrap_or(1))
            .unwrap_or(1);

        self.real_multipv = multipv.min(pos.legal_moves().len() as u16);

        for option in &options.extra_options {
            if !self.options.extra_options.contains(option) && option.name != "UCI_Chess960" {
                self.set_option(&option.name, &option.value).await?;
            }
        }

        if fen_changed || options.moves != self.options.moves {
            self.set_position(&options.fen, &options.moves).await?;
        }
        self.last_depth = 0;
        self.options = options.clone();
        self.best_moves.clear();
        self.last_best_moves.clear();
        self.last_progress = 0.0;
        Ok(())
    }

    async fn set_position(&mut self, fen: &str, moves: &[String]) -> Result<(), Error> {
        self.base.set_position(fen, moves).await?;
        self.options.fen = fen.to_string();
        self.options.moves = moves.to_owned();
        Ok(())
    }

    async fn go(&mut self, mode: &GoMode) -> Result<(), Error> {
        self.go_mode = mode.clone();
        self.base.go(mode).await?;
        self.running = true;
        self.start = Instant::now();
        Ok(())
    }

    async fn stop(&mut self) -> Result<(), Error> {
        self.base.stop().await?;
        self.running = false;
        Ok(())
    }

    async fn kill(&mut self) -> Result<(), Error> {
        self.base.quit().await?;
        self.running = false;
        Ok(())
    }

    pub fn kill_sync(&mut self) {
        self.base.kill_sync();
    }
}

#[derive(Clone, Serialize, Debug, Derivative, Type)]
#[derivative(Default)]
pub struct BestMoves {
    nodes: u32,
    depth: u32,
    score: Score,
    #[serde(rename = "uciMoves")]
    uci_moves: Vec<String>,
    #[serde(rename = "sanMoves")]
    san_moves: Vec<String>,
    #[derivative(Default(value = "1"))]
    multipv: u16,
    nps: u32,
}

#[derive(Serialize, Debug, Clone, Type, Event)]
#[serde(rename_all = "camelCase")]
pub struct BestMovesPayload {
    pub best_lines: Vec<BestMoves>,
    pub engine: String,
    pub tab: String,
    pub fen: String,
    pub moves: Vec<String>,
    pub progress: f64,
}

fn invert_score(score: Score) -> Score {
    let new_value = match score.value {
        ScoreValue::Cp(x) => ScoreValue::Cp(-x),
        ScoreValue::Mate(x) => ScoreValue::Mate(-x),
    };
    let new_wdl = score.wdl.map(|(w, d, l)| (l, d, w));
    Score {
        value: new_value,
        wdl: new_wdl,
        ..score
    }
}

fn parse_uci_attrs(
    attrs: Vec<UciInfoAttribute>,
    fen: &Fen,
    moves: &[String],
) -> Result<BestMoves, Error> {
    let mut best_moves = BestMoves::default();

    let mut pos = parse_fen_and_apply_moves(&fen.to_string(), moves)?;
    let turn = pos.turn();

    for a in attrs {
        match a {
            UciInfoAttribute::Pv(m) => {
                for mv in m {
                    let uci: UciMove = mv.to_string().parse()?;
                    let m = uci.to_move(&pos)?;
                    let san = SanPlus::from_move_and_play_unchecked(&mut pos, m);
                    best_moves.san_moves.push(san.to_string());
                    best_moves.uci_moves.push(uci.to_string());
                }
            }
            UciInfoAttribute::Nps(nps) => {
                best_moves.nps = nps as u32;
            }
            UciInfoAttribute::Nodes(nodes) => {
                best_moves.nodes = nodes as u32;
            }
            UciInfoAttribute::Depth(depth) => {
                best_moves.depth = depth;
            }
            UciInfoAttribute::MultiPv(multipv) => {
                best_moves.multipv = multipv;
            }
            UciInfoAttribute::Score(score) => {
                best_moves.score = score;
            }
            _ => (),
        }
    }

    if best_moves.san_moves.is_empty() {
        return Err(Error::NoMovesFound);
    }

    if turn == Color::Black {
        best_moves.score = invert_score(best_moves.score);
    }

    Ok(best_moves)
}

#[derive(Deserialize, Debug, Clone, Type, Derivative, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
#[derivative(Default)]
pub struct EngineOptions {
    pub fen: String,
    pub moves: Vec<String>,
    pub extra_options: Vec<EngineOption>,
}

#[tauri::command]
#[specta::specta]
pub async fn kill_engines(tab: String, state: tauri::State<'_, AppState>) -> Result<(), Error> {
    let keys: Vec<_> = state
        .engine_processes
        .iter()
        .map(|x| x.key().clone())
        .collect();
    for key in keys.clone() {
        if key.0.starts_with(&tab) {
            {
                let process = state.engine_processes.get_mut(&key).unwrap();
                let mut process = process.lock().await;
                process.kill().await?;
            }
            state.engine_processes.remove(&key);
        }
    }
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn kill_engine(
    engine: String,
    tab: String,
    state: tauri::State<'_, AppState>,
) -> Result<(), Error> {
    let key = (tab, engine);
    if let Some(process) = state.engine_processes.get(&key) {
        let mut process = process.lock().await;
        process.kill().await?;
    }
    Ok(())
}
#[tauri::command]
#[specta::specta]
pub async fn stop_engine(
    engine: String,
    tab: String,
    state: tauri::State<'_, AppState>,
) -> Result<(), Error> {
    let key = (tab, engine);
    if let Some(process) = state.engine_processes.get(&key) {
        let mut process = process.lock().await;
        process.stop().await?;
    }
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn get_engine_logs(
    engine: String,
    tab: String,
    state: tauri::State<'_, AppState>,
) -> Result<Vec<EngineLog>, Error> {
    let key = (tab, engine);
    if let Some(process) = state.engine_processes.get(&key) {
        let process = process.lock().await;
        Ok(process.base.get_logs())
    } else {
        Ok(Vec::new())
    }
}

#[tauri::command]
#[specta::specta]
pub async fn get_best_moves(
    id: String,
    engine: String,
    tab: String,
    go_mode: GoMode,
    options: EngineOptions,
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<Option<(f32, Vec<BestMoves>)>, Error> {
    let path = PathBuf::from(&engine);

    let key = (tab.clone(), id.clone());

    let setup_validation = parse_fen_and_apply_moves(&options.fen, &options.moves);
    if let Err(e) = setup_validation {
        warn!("Invalid position for engine: {:?}", e);
        if let Some(process) = state.engine_processes.get(&key) {
            process.lock().await.stop().await?;
        }
        return Ok(None);
    }

    if state.engine_processes.contains_key(&key) {
        {
            let process = state.engine_processes.get_mut(&key).unwrap();
            let mut process = process.lock().await;
            if options == process.options && go_mode == process.go_mode && process.running {
                return Ok(Some((
                    process.last_progress,
                    process.last_best_moves.clone(),
                )));
            }
            process.stop().await?;
        }
        // give time for engine to stop and process previous lines
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        {
            let process = state.engine_processes.get_mut(&key).unwrap();
            let mut process = process.lock().await;
            process.set_options(options.clone()).await?;
            process.go(&go_mode).await?;
        }
        return Ok(None);
    }

    let (mut process, mut reader) = EngineProcess::new(path).await?;
    process.set_options(options.clone()).await?;
    process.go(&go_mode).await?;

    let process = Arc::new(Mutex::new(process));

    state.engine_processes.insert(key.clone(), process.clone());

    let lim = RateLimiter::direct(Quota::per_second(nonzero!(5u32)));

    while let Some(line) = reader.next_line().await? {
        let mut proc = process.lock().await;
        match parse_one(&line) {
            UciMessage::Info(attrs) => {
                match parse_uci_attrs(attrs, &proc.options.fen.parse()?, &proc.options.moves) {
                    Ok(best_moves) => {
                        if best_moves.score.lower_bound == Some(true)
                            || best_moves.score.upper_bound == Some(true)
                        {
                            continue;
                        }
                        let multipv = best_moves.multipv;
                        let cur_depth = best_moves.depth;
                        let cur_nodes = best_moves.nodes;
                        if multipv as usize == proc.best_moves.len() + 1 {
                            proc.best_moves.push(best_moves);
                            if multipv == proc.real_multipv {
                                if proc.best_moves.iter().all(|x| x.depth == cur_depth)
                                    && cur_depth >= proc.last_depth
                                {
                                    let progress = match proc.go_mode {
                                        GoMode::Depth(depth) => {
                                            (cur_depth as f64 / depth as f64) * 100.0
                                        }
                                        GoMode::Time(time) => {
                                            (proc.start.elapsed().as_millis() as f64 / time as f64)
                                                * 100.0
                                        }
                                        GoMode::Nodes(nodes) => {
                                            (cur_nodes as f64 / nodes as f64) * 100.0
                                        }
                                        GoMode::PlayersTime(_) => 99.99,
                                        GoMode::Infinite => 99.99,
                                    };
                                    proc.last_depth = cur_depth;
                                    proc.last_best_moves = proc.best_moves.clone();
                                    proc.last_progress = progress as f32;
                                    if lim.check().is_ok() {
                                        BestMovesPayload {
                                            best_lines: proc.best_moves.clone(),
                                            engine: id.clone(),
                                            tab: tab.clone(),
                                            fen: proc.options.fen.clone(),
                                            moves: proc.options.moves.clone(),
                                            progress,
                                        }
                                        .emit(&app)?;
                                    }
                                }
                                proc.best_moves.clear();
                            }
                        }
                    }
                    Err(e) => match e {
                        Error::NoMovesFound => {}
                        _ => {
                            warn!("Failed to parse info line: {}, error: {:?}", line, e);
                        }
                    },
                }
            }
            UciMessage::BestMove { .. } => {
                BestMovesPayload {
                    best_lines: proc.last_best_moves.clone(),
                    engine: id.clone(),
                    tab: tab.clone(),
                    fen: proc.options.fen.clone(),
                    moves: proc.options.moves.clone(),
                    progress: 100.0,
                }
                .emit(&app)?;
                proc.last_progress = 100.0;
                proc.running = false;
            }
            _ => {}
        }
        proc.base.log_engine(&line);
    }
    info!("Engine process finished: tab: {}, engine: {}", tab, engine);
    state.engine_processes.remove(&key);
    Ok(None)
}

#[derive(Serialize, Debug, Default, Type)]
pub struct MoveAnalysis {
    best: Vec<BestMoves>,
    novelty: bool,
    is_sacrifice: bool,
}

#[derive(Deserialize, Debug, Default, Type)]
#[serde(rename_all = "camelCase")]
pub struct AnalysisOptions {
    pub fen: String,
    pub moves: Vec<String>,
    pub annotate_novelties: bool,
    pub reference_db: Option<PathBuf>,
    pub reversed: bool,
}

#[tauri::command]
#[specta::specta]
pub async fn cancel_analysis(id: String, state: tauri::State<'_, AppState>) -> Result<(), Error> {
    if let Some(flag) = state.analysis_cancel_flags.get(&id) {
        flag.store(true, Ordering::SeqCst);
    }
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn analyze_game(
    id: String,
    engine: String,
    go_mode: GoMode,
    options: AnalysisOptions,
    uci_options: Vec<EngineOption>,
    state: tauri::State<'_, AppState>,
    app: tauri::AppHandle,
) -> Result<Vec<MoveAnalysis>, Error> {
    let cancel_flag = Arc::new(AtomicBool::new(false));
    state
        .analysis_cancel_flags
        .insert(id.clone(), cancel_flag.clone());

    let path = PathBuf::from(&engine);
    let mut analysis: Vec<MoveAnalysis> = Vec::new();

    let (mut proc, mut reader) = EngineProcess::new(path).await?;

    let fen = Fen::from_ascii(options.fen.as_bytes())?;
    let setup = fen.as_setup().clone();
    let castling_mode = CastlingMode::detect(&setup);

    let mut chess: Chess = setup.position(castling_mode)?;
    let mut fens: Vec<(Fen, Vec<String>, bool)> = vec![(fen, vec![], false)];

    options
        .moves
        .iter()
        .enumerate()
        .try_for_each(|(i, m)| -> Result<(), Error> {
            let uci = UciMove::from_ascii(m.as_bytes())?;
            let m = uci.to_move(&chess)?;
            let previous_pos = chess.clone();
            chess.play_unchecked(m);
            let current_pos = chess.clone();
            if !chess.is_game_over() {
                let prev_eval = naive_eval(&previous_pos);
                let cur_eval = -naive_eval(&current_pos);
                fens.push((
                    Fen::from_position(&current_pos, EnPassantMode::Legal),
                    options.moves.clone().into_iter().take(i + 1).collect(),
                    prev_eval > cur_eval + 100,
                ));
            }
            Ok(())
        })?;

    if options.reversed {
        fens.reverse();
    }

    let mut novelty_found = false;

    for (i, (_, moves, _)) in fens.iter().enumerate() {
        if cancel_flag.load(Ordering::SeqCst) {
            proc.kill().await?;
            state.analysis_cancel_flags.remove(&id);
            return Err(Error::AnalysisCancelled);
        }

        update_progress(
            &state.progress_state,
            &app,
            id.clone(),
            (i as f32 / fens.len() as f32) * 100.0,
            false,
        )?;

        let mut extra_options = uci_options.clone();
        if !extra_options.iter().any(|x| x.name == "MultiPV") {
            extra_options.push(EngineOption {
                name: "MultiPV".to_string(),
                value: "2".to_string(),
            });
        } else {
            extra_options.iter_mut().for_each(|x| {
                if x.name == "MultiPV" {
                    x.value = "2".to_string();
                }
            });
        }

        proc.set_options(EngineOptions {
            fen: options.fen.clone(),
            moves: moves.clone(),
            extra_options,
        })
        .await?;

        proc.go(&go_mode).await?;

        let mut current_analysis = MoveAnalysis::default();
        while let Ok(Some(line)) = reader.next_line().await {
            match parse_one(&line) {
                UciMessage::Info(attrs) => {
                    if let Ok(best_moves) =
                        parse_uci_attrs(attrs, &proc.options.fen.parse()?, moves)
                    {
                        let multipv = best_moves.multipv;
                        let cur_depth = best_moves.depth;
                        if multipv as usize == proc.best_moves.len() + 1 {
                            proc.best_moves.push(best_moves);
                            if multipv == proc.real_multipv {
                                if proc.best_moves.iter().all(|x| x.depth == cur_depth)
                                    && cur_depth >= proc.last_depth
                                {
                                    current_analysis.best = proc.best_moves.clone();
                                    proc.last_depth = cur_depth;
                                }
                                assert_eq!(proc.best_moves.len(), proc.real_multipv as usize);
                                proc.best_moves.clear();
                            }
                        }
                    }
                }
                UciMessage::BestMove { .. } => {
                    break;
                }
                _ => {}
            }
        }
        analysis.push(current_analysis);
    }

    if options.reversed {
        analysis.reverse();
        fens.reverse();
    }

    for (i, analysis) in analysis.iter_mut().enumerate() {
        let fen = &fens[i].0;
        // let query = PositionQuery::exact_from_fen(&fen.to_string())?;
        let query = PositionQueryJs {
            fen: fen.to_string(),
            type_: "exact".to_string(),
        };

        analysis.is_sacrifice = fens[i].2;
        if options.annotate_novelties && !novelty_found {
            if let Some(reference) = options.reference_db.clone() {
                analysis.novelty = !is_position_in_db(
                    reference,
                    GameQuery::new().position(query.clone()).clone(),
                    state.clone(),
                )
                .await?;
                if analysis.novelty {
                    novelty_found = true;
                }
            } else {
                return Err(Error::MissingReferenceDatabase);
            }
        }
    }
    update_progress(&state.progress_state, &app, id.clone(), 100.0, true)?;
    state.analysis_cancel_flags.remove(&id);
    Ok(analysis)
}

#[derive(Deserialize, Debug, Clone, Type)]
#[serde(rename_all = "camelCase")]
pub struct PositionQuery {
    /// Root FEN.
    pub fen: String,
    /// UCI moves played from the root.
    #[serde(default)]
    pub moves: Vec<String>,
    /// Lines wanted for this position (MultiPV). Defaults to 1.
    #[serde(default)]
    pub multipv: Option<u16>,
}

#[derive(Clone, Serialize, Debug, Type, Event)]
#[serde(rename_all = "camelCase")]
pub struct PositionAnalysisEvent {
    pub id: String,
    /// Index of the position in the `positions` argument.
    pub index: u32,
    pub lines: Vec<BestMoves>,
}

const MAX_POSITION_MULTIPV: u16 = 10;
const CANCEL_POLL_INTERVAL: Duration = Duration::from_millis(100);
const ENGINE_START_TIMEOUT: Duration = Duration::from_secs(20);

/// Keeps the lines of one search and picks the ones to report.
///
/// The preferred result is the last complete set (every rank `1..=real_multipv` at the same
/// depth, not shallower than the previous complete set). Engines that ignore MultiPV, or a
/// search stopped before a set completes, never produce one; the most recent line of each rank
/// is the fallback then.
struct LineCollector {
    real_multipv: u16,
    current: Vec<BestMoves>,
    complete: Vec<BestMoves>,
    complete_depth: u32,
    latest: BTreeMap<u16, BestMoves>,
}

impl LineCollector {
    fn new(real_multipv: u16) -> Self {
        Self {
            real_multipv,
            current: Vec::new(),
            complete: Vec::new(),
            complete_depth: 0,
            latest: BTreeMap::new(),
        }
    }

    fn push(&mut self, line: BestMoves) {
        if line.score.lower_bound == Some(true) || line.score.upper_bound == Some(true) {
            return;
        }
        let multipv = line.multipv;
        if multipv == 0 || multipv > self.real_multipv {
            return;
        }
        self.latest.insert(multipv, line.clone());

        // A rank-1 line always opens a new set, so that an interrupted set cannot leave stale
        // lines behind that block every later one.
        if multipv == 1 {
            self.current.clear();
        }
        if multipv as usize != self.current.len() + 1 {
            return;
        }
        let depth = line.depth;
        self.current.push(line);
        if multipv == self.real_multipv {
            let set = std::mem::take(&mut self.current);
            if set.iter().all(|x| x.depth == depth) && depth >= self.complete_depth {
                self.complete = set;
                self.complete_depth = depth;
            }
        }
    }

    fn finish(self) -> Vec<BestMoves> {
        if self.complete.is_empty() {
            self.latest.into_values().collect()
        } else {
            self.complete
        }
    }
}

/// `bestmove (none)` and `bestmove 0000` are not valid moves for the UCI parser, which reports
/// them as unknown messages; they still end the search.
fn is_bestmove_line(line: &str) -> bool {
    line.trim().starts_with("bestmove")
}

fn is_finite_go_mode(go_mode: &GoMode) -> bool {
    !matches!(go_mode, GoMode::Infinite | GoMode::PlayersTime(_))
}

/// Starts the engine and runs the UCI handshake, which has no timeout of its own: a program that
/// is not a UCI engine would otherwise block the analysis (and its cancellation) forever.
/// Dropping the unfinished future drops the half-initialised `BaseEngine`, which kills the child.
async fn start_analysis_engine(
    engine: PathBuf,
    cancel: &AtomicBool,
) -> Result<(EngineProcess, EngineReader), Error> {
    let start = EngineProcess::new(engine);
    tokio::pin!(start);
    let deadline = tokio::time::sleep(ENGINE_START_TIMEOUT);
    tokio::pin!(deadline);
    let mut ticker = tokio::time::interval(CANCEL_POLL_INTERVAL);
    loop {
        tokio::select! {
            result = &mut start => return result,
            _ = &mut deadline => return Err(Error::EngineDisconnected),
            _ = ticker.tick() => {
                if cancel.load(Ordering::SeqCst) {
                    return Err(Error::AnalysisCancelled);
                }
            }
        }
    }
}

/// Reads the engine output of the search started last, until `bestmove`.
async fn collect_search_lines(
    proc: &mut EngineProcess,
    reader: &mut EngineReader,
    cancel: &AtomicBool,
) -> Result<Vec<BestMoves>, Error> {
    let fen: Fen = proc.options.fen.parse()?;
    let moves = proc.options.moves.clone();
    let mut collector = LineCollector::new(proc.real_multipv);
    loop {
        if cancel.load(Ordering::SeqCst) {
            let _ = proc.stop().await;
            return Err(Error::AnalysisCancelled);
        }
        let line = match tokio::time::timeout(CANCEL_POLL_INTERVAL, reader.next_line()).await {
            Err(_) => continue,
            Ok(line) => line?,
        };
        let Some(line) = line else {
            return Err(Error::EngineDisconnected);
        };
        match parse_one(&line) {
            UciMessage::Info(attrs) => {
                if let Ok(best_moves) = parse_uci_attrs(attrs, &fen, &moves) {
                    collector.push(best_moves);
                }
            }
            UciMessage::BestMove { .. } => break,
            _ if is_bestmove_line(&line) => break,
            _ => {}
        }
    }
    Ok(collector.finish())
}

/// Runs the searches. `on_position(index, lines)` is called after every position.
///
/// All positions go to one engine process, in the order given, and its hash table is never
/// cleared in between (no `ucinewgame`). The game review depends on this: it sends the positions
/// of a game last-first, so that each search starts from what the engine found one move later.
async fn run_position_analysis<F>(
    engine: PathBuf,
    go_mode: &GoMode,
    positions: &[PositionQuery],
    uci_options: &[EngineOption],
    cancel: &AtomicBool,
    mut on_position: F,
) -> Result<Vec<Vec<BestMoves>>, Error>
where
    F: FnMut(usize, &[BestMoves]),
{
    if !is_finite_go_mode(go_mode) {
        return Err(Error::InvalidGoMode);
    }

    // Every position is checked before the engine starts, so that bad input fails at once
    // instead of after part of the analysis has run.
    let has_moves = positions
        .iter()
        .map(|p| {
            parse_fen_and_apply_moves(&p.fen, &p.moves).map(|pos| !pos.legal_moves().is_empty())
        })
        .collect::<Result<Vec<bool>, Error>>()?;

    let mut engine_process = if has_moves.iter().any(|&x| x) {
        Some(start_analysis_engine(engine, cancel).await?)
    } else {
        None
    };

    let base_options: Vec<EngineOption> = uci_options
        .iter()
        .filter(|x| x.name != "MultiPV")
        .cloned()
        .collect();

    let mut results = Vec::with_capacity(positions.len());
    for (index, position) in positions.iter().enumerate() {
        if cancel.load(Ordering::SeqCst) {
            return Err(Error::AnalysisCancelled);
        }

        let lines = match (&mut engine_process, has_moves[index]) {
            (Some((proc, reader)), true) => {
                let multipv = position.multipv.unwrap_or(1).clamp(1, MAX_POSITION_MULTIPV);
                let mut extra_options = base_options.clone();
                extra_options.push(EngineOption {
                    name: "MultiPV".to_string(),
                    value: multipv.to_string(),
                });
                proc.set_options(EngineOptions {
                    fen: position.fen.clone(),
                    moves: position.moves.clone(),
                    extra_options,
                })
                .await?;
                proc.go(go_mode).await?;
                collect_search_lines(proc, reader, cancel).await?
            }
            _ => Vec::new(),
        };

        on_position(index, &lines);
        results.push(lines);
    }

    if let Some((mut proc, _)) = engine_process {
        let _ = proc.kill().await;
    }
    Ok(results)
}

#[tauri::command]
#[specta::specta]
pub async fn analyze_positions(
    id: String,
    engine: String,
    go_mode: GoMode,
    positions: Vec<PositionQuery>,
    uci_options: Vec<EngineOption>,
    state: tauri::State<'_, AppState>,
    app: tauri::AppHandle,
) -> Result<Vec<Vec<BestMoves>>, Error> {
    let cancel_flag = Arc::new(AtomicBool::new(false));
    state
        .analysis_cancel_flags
        .insert(id.clone(), cancel_flag.clone());

    let total = positions.len();
    let _ = update_progress(&state.progress_state, &app, id.clone(), 0.0, false);

    let result = run_position_analysis(
        PathBuf::from(&engine),
        &go_mode,
        &positions,
        &uci_options,
        &cancel_flag,
        |index, lines| {
            let _ = PositionAnalysisEvent {
                id: id.clone(),
                index: index as u32,
                lines: lines.to_vec(),
            }
            .emit(&app);
            if index + 1 < total {
                let progress = (index + 1) as f32 / total as f32 * 100.0;
                let _ = update_progress(&state.progress_state, &app, id.clone(), progress, false);
            }
        },
    )
    .await;

    // A newer run may have registered a flag under the same id meanwhile; it keeps its own.
    state
        .analysis_cancel_flags
        .remove_if(&id, |_, flag| Arc::ptr_eq(flag, &cancel_flag));
    let finished = update_progress(&state.progress_state, &app, id, 100.0, true);
    let lines = result?;
    finished?;
    Ok(lines)
}

fn count_material(position: &Chess) -> i32 {
    if position.is_checkmate() {
        return -10000;
    }
    let material: ByColor<i32> = position.board().material().map(|p| {
        p.pawn as i32 * piece_value(Role::Pawn)
            + p.knight as i32 * piece_value(Role::Knight)
            + p.bishop as i32 * piece_value(Role::Bishop)
            + p.rook as i32 * piece_value(Role::Rook)
            + p.queen as i32 * piece_value(Role::Queen)
    });
    if position.turn() == Color::White {
        material.white - material.black
    } else {
        material.black - material.white
    }
}

fn piece_value(role: Role) -> i32 {
    match role {
        Role::Pawn => 90,
        Role::Knight => 300,
        Role::Bishop => 300,
        Role::Rook => 500,
        Role::Queen => 1000,
        _ => 0,
    }
}

fn qsearch(position: &Chess, mut alpha: i32, beta: i32) -> i32 {
    let stand_pat = count_material(position);

    if stand_pat >= beta {
        return beta;
    }
    if alpha < stand_pat {
        alpha = stand_pat;
    }
    let legal_moves = position.legal_moves();
    let mut captures: Vec<_> = legal_moves.iter().filter(|m| m.is_capture()).collect();

    captures.sort_by(|a, b| {
        let a_value = piece_value(a.capture().unwrap());
        let b_value = piece_value(b.capture().unwrap());
        b_value.cmp(&a_value)
    });

    for capture in captures {
        let mut new_position = position.clone();
        new_position.play_unchecked(*capture);
        let score = -qsearch(&new_position, -beta, -alpha);
        if score >= beta {
            return beta;
        }
        if score > alpha {
            alpha = score;
        }
    }

    alpha
}

fn naive_eval(pos: &Chess) -> i32 {
    pos.legal_moves()
        .iter()
        .map(|mv| {
            let mut new_position = pos.clone();
            new_position.play_unchecked(*mv);
            -qsearch(&new_position, i32::MIN, i32::MAX)
        })
        .max()
        .unwrap_or(i32::MIN)
}

#[cfg(test)]
mod tests {
    use shakmaty::FromSetup;

    use super::*;

    fn pos(fen: &str) -> Chess {
        let fen: Fen = fen.parse().unwrap();
        Chess::from_setup(fen.into_setup(), CastlingMode::Chess960).unwrap()
    }

    #[test]
    fn eval_start_pos() {
        assert_eq!(naive_eval(&Chess::default()), 0);
    }

    #[test]
    fn eval_scandi() {
        let position = pos("rnbqkbnr/ppp1pppp/8/3p4/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2");
        assert_eq!(naive_eval(&position), 0);
    }

    #[test]
    fn eval_hanging_pawn() {
        let position = pos("r1bqkbnr/ppp1pppp/2n5/1B1p4/4P3/5N2/PPPP1PPP/RNBQK2R b KQkq - 3 3");
        assert_eq!(naive_eval(&position), 90);
    }

    #[test]
    fn eval_complex_center() {
        let position = pos("r1bqkbnr/ppp2ppp/2n5/1B1pp3/4P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 0 4");
        assert_eq!(naive_eval(&position), 90);
    }

    #[test]
    fn eval_in_check() {
        let position = pos("r1bqkbnr/ppp2ppp/2B5/3pp3/4P3/5N2/PPPP1PPP/RNBQK2R b KQkq - 0 4");
        assert_eq!(naive_eval(&position), -90);
    }

    #[test]
    fn eval_rook_stack() {
        let position = pos("rnrq4/8/8/1R6/1R6/1R5K/1Q6/7k w - - 0 1");
        assert_eq!(naive_eval(&position), 10000);
    }

    #[test]
    fn eval_rook_stack2() {
        let position = pos("rnrq4/8/8/1R6/1Q6/1R5K/1R6/7k w - - 0 1");
        assert_eq!(naive_eval(&position), 10000);
    }

    #[test]
    fn eval_opera_game1() {
        let position = pos("4kb1r/p2rqppp/5n2/1B2p1B1/4P3/1Q6/PPP2PPP/2K4R w k - 0 14");
        assert_eq!(naive_eval(&position), -120);
    }

    #[test]
    fn eval_opera_game2() {
        let position = pos("4kb1r/p2rqppp/5n2/1B2p1B1/4P3/1Q6/PPP2PPP/2KR4 b k - 1 14");
        assert_eq!(naive_eval(&position), 20);
    }

    const START_FEN: &str = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

    fn line(multipv: u16, depth: u32, first_move: &str) -> BestMoves {
        BestMoves {
            depth,
            multipv,
            uci_moves: vec![first_move.to_string()],
            ..Default::default()
        }
    }

    fn summary(lines: &[BestMoves]) -> Vec<(u16, u32, String)> {
        lines
            .iter()
            .map(|l| (l.multipv, l.depth, l.uci_moves[0].clone()))
            .collect()
    }

    #[test]
    fn collector_returns_complete_set() {
        let mut collector = LineCollector::new(3);
        collector.push(line(1, 10, "e2e4"));
        collector.push(line(2, 10, "d2d4"));
        collector.push(line(3, 10, "c2c4"));
        assert_eq!(
            summary(&collector.finish()),
            vec![
                (1, 10, "e2e4".to_string()),
                (2, 10, "d2d4".to_string()),
                (3, 10, "c2c4".to_string())
            ]
        );
    }

    #[test]
    fn collector_keeps_complete_set_over_later_incomplete_one() {
        let mut collector = LineCollector::new(3);
        collector.push(line(1, 10, "e2e4"));
        collector.push(line(2, 10, "d2d4"));
        collector.push(line(3, 10, "c2c4"));
        collector.push(line(1, 11, "g1f3"));
        collector.push(line(2, 11, "d2d4"));
        let lines = collector.finish();
        assert_eq!(lines.len(), 3);
        assert!(lines.iter().all(|l| l.depth == 10));
        assert_eq!(lines[0].uci_moves[0], "e2e4");
    }

    #[test]
    fn collector_keeps_complete_set_over_mixed_depth_set() {
        let mut collector = LineCollector::new(2);
        collector.push(line(1, 10, "e2e4"));
        collector.push(line(2, 10, "d2d4"));
        collector.push(line(1, 11, "g1f3"));
        collector.push(line(2, 10, "d2d4"));
        assert_eq!(collector.finish()[0].uci_moves[0], "e2e4");
    }

    #[test]
    fn collector_prefers_deeper_complete_set() {
        let mut collector = LineCollector::new(3);
        collector.push(line(1, 10, "e2e4"));
        collector.push(line(2, 10, "d2d4"));
        collector.push(line(3, 10, "c2c4"));
        collector.push(line(1, 11, "g1f3"));
        collector.push(line(2, 11, "e2e4"));
        collector.push(line(3, 11, "d2d4"));
        let lines = collector.finish();
        assert_eq!(
            summary(&lines),
            vec![
                (1, 11, "g1f3".to_string()),
                (2, 11, "e2e4".to_string()),
                (3, 11, "d2d4".to_string())
            ]
        );
    }

    #[test]
    fn collector_falls_back_to_latest_rank_one_line() {
        let mut collector = LineCollector::new(3);
        collector.push(line(1, 5, "e2e4"));
        collector.push(line(1, 6, "d2d4"));
        collector.push(line(1, 7, "g1f3"));
        assert_eq!(
            summary(&collector.finish()),
            vec![(1, 7, "g1f3".to_string())]
        );
    }

    #[test]
    fn collector_fallback_is_sorted_by_rank() {
        let mut collector = LineCollector::new(3);
        collector.push(line(3, 4, "c2c4"));
        collector.push(line(2, 5, "d2d4"));
        collector.push(line(1, 6, "e2e4"));
        assert_eq!(
            summary(&collector.finish()),
            vec![
                (1, 6, "e2e4".to_string()),
                (2, 5, "d2d4".to_string()),
                (3, 4, "c2c4".to_string())
            ]
        );
    }

    #[test]
    fn collector_skips_bound_lines() {
        let mut collector = LineCollector::new(1);
        collector.push(line(1, 10, "e2e4"));
        let mut bound = line(1, 11, "d2d4");
        bound.score.lower_bound = Some(true);
        collector.push(bound);
        let mut bound = line(1, 12, "c2c4");
        bound.score.upper_bound = Some(true);
        collector.push(bound);
        assert_eq!(
            summary(&collector.finish()),
            vec![(1, 10, "e2e4".to_string())]
        );
    }

    #[test]
    fn bestmove_lines() {
        assert!(is_bestmove_line("bestmove e2e4 ponder e7e5"));
        assert!(is_bestmove_line("bestmove (none)"));
        assert!(is_bestmove_line("  bestmove 0000"));
        assert!(!is_bestmove_line("info string bestmove"));
    }

    fn stockfish_path() -> Option<PathBuf> {
        let path = std::env::var_os("STOCKFISH_PATH")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("/usr/games/stockfish"));
        path.exists().then_some(path)
    }

    fn query(fen: &str, moves: &[&str], multipv: Option<u16>) -> PositionQuery {
        PositionQuery {
            fen: fen.to_string(),
            moves: moves.iter().map(|m| m.to_string()).collect(),
            multipv,
        }
    }

    fn light_options() -> Vec<EngineOption> {
        vec![
            EngineOption {
                name: "Threads".to_string(),
                value: "1".to_string(),
            },
            EngineOption {
                name: "Hash".to_string(),
                value: "16".to_string(),
            },
        ]
    }

    #[tokio::test]
    async fn analysis_start_position_multipv_3() {
        let Some(engine) = stockfish_path() else {
            return;
        };
        let cancel = AtomicBool::new(false);
        let result = run_position_analysis(
            engine,
            &GoMode::Depth(8),
            &[query(START_FEN, &[], Some(3))],
            &light_options(),
            &cancel,
            |_, _| {},
        )
        .await
        .unwrap();
        assert_eq!(result.len(), 1);
        let lines = &result[0];
        assert_eq!(
            lines.iter().map(|l| l.multipv).collect::<Vec<_>>(),
            [1, 2, 3]
        );
        for l in lines {
            assert!(!l.uci_moves.is_empty());
            assert!(!l.san_moves.is_empty());
        }
    }

    #[tokio::test]
    async fn analysis_skips_positions_without_moves() {
        let Some(engine) = stockfish_path() else {
            return;
        };
        let checkmate = "rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3";
        let stalemate = "7k/5Q2/6K1/8/8/8/8/8 b - - 0 1";
        assert!(pos(checkmate).is_checkmate());
        assert!(pos(stalemate).is_stalemate());
        let cancel = AtomicBool::new(false);
        let mut seen = Vec::new();
        let result = run_position_analysis(
            engine,
            &GoMode::Depth(6),
            &[
                query(START_FEN, &[], None),
                query(checkmate, &[], Some(3)),
                query(stalemate, &[], None),
                query(START_FEN, &["e2e4"], None),
            ],
            &light_options(),
            &cancel,
            |index, lines| seen.push((index, lines.len())),
        )
        .await
        .unwrap();
        assert_eq!(result.len(), 4);
        assert_eq!(result[0].len(), 1);
        assert!(result[1].is_empty());
        assert!(result[2].is_empty());
        assert_eq!(result[3].len(), 1);
        assert_eq!(
            seen.iter().map(|(i, _)| *i).collect::<Vec<_>>(),
            [0, 1, 2, 3]
        );
    }

    #[tokio::test]
    async fn analysis_single_legal_move() {
        let Some(engine) = stockfish_path() else {
            return;
        };
        let fen = "k7/8/8/8/8/8/6r1/7K w - - 0 1";
        assert_eq!(pos(fen).legal_moves().len(), 1);
        let cancel = AtomicBool::new(false);
        let result = run_position_analysis(
            engine,
            &GoMode::Depth(8),
            &[query(fen, &[], Some(3))],
            &light_options(),
            &cancel,
            |_, _| {},
        )
        .await
        .unwrap();
        assert_eq!(result[0].len(), 1);
        assert_eq!(result[0][0].uci_moves[0], "h1g2");
    }

    #[tokio::test]
    async fn analysis_scores_are_white_pov() {
        let Some(engine) = stockfish_path() else {
            return;
        };
        let cancel = AtomicBool::new(false);
        let result = run_position_analysis(
            engine,
            &GoMode::Depth(8),
            &[query("4k3/8/8/8/8/8/q7/4K3 b - - 0 1", &[], None)],
            &light_options(),
            &cancel,
            |_, _| {},
        )
        .await
        .unwrap();
        let value = &result[0][0].score.value;
        assert!(
            matches!(value, ScoreValue::Cp(x) if *x < 0)
                || matches!(value, ScoreValue::Mate(x) if *x < 0),
            "unexpected score {:?}",
            value
        );
    }

    #[tokio::test]
    async fn analysis_rejects_endless_go_modes() {
        let cancel = AtomicBool::new(false);
        for go_mode in [
            GoMode::Infinite,
            GoMode::PlayersTime(crate::engine::PlayersTime::new(1000, 1000, 0, 0)),
        ] {
            let result = run_position_analysis(
                PathBuf::from("/nonexistent/engine"),
                &go_mode,
                &[query(START_FEN, &[], None)],
                &[],
                &cancel,
                |_, _| {},
            )
            .await;
            assert!(matches!(result, Err(Error::InvalidGoMode)));
        }
    }

    #[tokio::test]
    async fn analysis_rejects_invalid_positions() {
        let cancel = AtomicBool::new(false);
        let result = run_position_analysis(
            PathBuf::from("/nonexistent/engine"),
            &GoMode::Depth(1),
            &[query(START_FEN, &["e2e5"], None)],
            &[],
            &cancel,
            |_, _| {},
        )
        .await;
        assert!(matches!(result, Err(Error::IllegalUciMove(_))));
    }

    fn cancel_after(cancel: &Arc<AtomicBool>, delay: Duration) {
        let cancel = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            cancel.store(true, Ordering::SeqCst);
        });
    }

    #[tokio::test]
    async fn analysis_can_be_cancelled_during_search() {
        let Some(engine) = stockfish_path() else {
            return;
        };
        let cancel = Arc::new(AtomicBool::new(false));
        let start = Instant::now();
        cancel_after(&cancel, Duration::from_millis(300));
        let result = run_position_analysis(
            engine,
            &GoMode::Depth(60),
            &[query(START_FEN, &[], Some(3))],
            &light_options(),
            &cancel,
            |_, _| {},
        )
        .await;
        assert!(matches!(result, Err(Error::AnalysisCancelled)));
        assert!(start.elapsed() < Duration::from_secs(3));
    }

    /// Live (not zombie) child processes of this test binary running `name`.
    #[cfg(target_os = "linux")]
    fn live_children_named(name: &str) -> usize {
        let me = std::process::id().to_string();
        std::fs::read_dir("/proc")
            .map(|entries| {
                entries
                    .flatten()
                    .filter_map(|e| std::fs::read_to_string(e.path().join("stat")).ok())
                    .filter(|stat| {
                        // Format: pid (comm) state ppid ...
                        let Some((head, rest)) = stat.rsplit_once(") ") else {
                            return false;
                        };
                        let comm = head.split_once(" (").map(|(_, c)| c).unwrap_or("");
                        let mut fields = rest.split_whitespace();
                        let state = fields.next().unwrap_or("");
                        let ppid = fields.next().unwrap_or("");
                        comm == name && ppid == me && state != "Z"
                    })
                    .count()
            })
            .unwrap_or(0)
    }

    #[tokio::test]
    async fn analysis_can_be_cancelled_during_handshake() {
        let engine = PathBuf::from("/bin/cat");
        if !engine.exists() {
            return;
        }
        let cancel = Arc::new(AtomicBool::new(false));
        let start = Instant::now();
        cancel_after(&cancel, Duration::from_millis(300));
        let result = run_position_analysis(
            engine,
            &GoMode::Depth(1),
            &[query(START_FEN, &[], None)],
            &[],
            &cancel,
            |_, _| {},
        )
        .await;
        assert!(matches!(result, Err(Error::AnalysisCancelled)));
        assert!(start.elapsed() < Duration::from_secs(3));

        #[cfg(target_os = "linux")]
        {
            let mut remaining = live_children_named("cat");
            for _ in 0..20 {
                if remaining == 0 {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
                remaining = live_children_named("cat");
            }
            assert_eq!(remaining, 0, "the half-started engine was not killed");
        }
    }
}

#[derive(Type, Default, Serialize, Debug)]
pub struct EngineConfig {
    pub name: String,
    pub options: Vec<UciOptionConfig>,
}

#[tauri::command]
#[specta::specta]
pub async fn get_engine_config(path: PathBuf) -> Result<EngineConfig, Error> {
    let mut base = BaseEngine::spawn(path).await?;

    base.send("uci").await?;

    let mut config = EngineConfig::default();

    let reader = base.reader_mut().ok_or(Error::EngineDisconnected)?;
    while let Some(line) = reader.next_line().await? {
        if let UciMessage::Id {
            name: Some(name),
            author: _,
        } = parse_one(&line)
        {
            config.name = name;
        }
        if let UciMessage::Option(opt) = parse_one(&line) {
            config.options.push(opt);
        }
        if let UciMessage::UciOk = parse_one(&line) {
            break;
        }
    }
    println!("{:?}", config);
    base.quit().await?;
    Ok(config)
}
