# Game Review

Game Review goes through a finished game the way a coach would. A chess engine (Stockfish or
any UCI engine you have installed) analyses every position of the main line, every move gets a
grade (brilliant, great, best, excellent, good, book, forced, inaccuracy, mistake, miss or
blunder), each side gets an accuracy score, and an optional AI coach writes a short explanation
of every move that was a choice (a forced move gets none): what it does or misses, and what would
have been better.

This page is for users who want to know what the grades mean and for contributors who work on
the code. Everything described here lives in `src/review/` (the core), `src/utils/review/` (the
glue to the app) and `scripts/harness/` (a command-line runner).

## Using it

Open a game, go to the **Review** tab of the side panel and start the review. The engine needs a
few seconds per position. The evaluation graph fills in while it works (from the last move back
to the first); grades and accuracy appear as soon as the engine has been through the whole game,
and the coach's comments follow one by one. Standard chess and Chess960 games can be reviewed,
also from a set-up position; other variants cannot.

The coach is optional. Without an API key, or with the coach switched off, the review still grades
every move, computes the accuracy and shows the engine's lines; only the written explanations are
missing.

**The coach uses a paid service unless you run the model yourself.** With Anthropic or OpenAI,
every review is billed to your API account: one request per move at least (more on important
moves, where the coach may check ideas with the engine or be asked to correct itself) and one for
the summary, so a 40-move game makes about a hundred requests. **Review again**, **Explain the
moves**, **Retry** and **Test connection** send new requests. The default model, Claude Opus, is
the most capable and the most expensive; Sonnet or Haiku cost less. The token counts shown under
the summary are what the review used.

The coach is configured under **Settings → AI Coach**:

| Setting                        | What it does                                                                                                |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| Enable AI coach                | Turns the explanations on or off.                                                                           |
| Provider                       | **Anthropic (Claude)** or **OpenAI-compatible** (OpenAI itself, or a local server).                         |
| API key                        | Key of the selected provider. Local servers usually do not need one. See below for the base URL.            |
| Base URL                       | OpenAI-compatible only: the server's address, empty for OpenAI.                                             |
| Model                          | The model that writes the explanations. The OpenAI-compatible provider can load the list the server offers. |
| Maximum answer length (tokens) | OpenAI-compatible only (256 to 32000, default 4096): upper limit for each answer.                           |
| Coach language                 | Language of the explanations; by default the app's language.                                                |
| Parallel requests              | How many moves are explained at the same time (1 to 8, default 3).                                          |
| Let the coach use the engine   | On important moves, the coach may ask the engine to check a few extra ideas.                                |
| Test connection                | Sends one small request with the current settings and reports what the server accepted.                     |

The OpenAI-compatible key belongs to the server it was entered for (its scheme, host and port; an
empty base URL means `https://api.openai.com`). When the base URL is changed to another server,
the stored key is no longer sent: not when the coach writes comments, not for the model list, not
for **Test connection**. The settings page then says so under the key field and names both
servers; type the key of the new server, or leave the field empty if it needs none. If that
server refuses **Test connection** or the model list for want of a key, the message says the same
instead of reporting a wrong key. Typing in the
key field ties the key to the base URL set at that moment. A key saved by an earlier version of
the app is tied to the base URL in use the first time it is used or the base URL is edited.

### Starting a review

The **Review** tab (shortcut `r` on the board) shows a short form when the game has not been
reviewed yet:

- **Engine**: any installed local engine; Stockfish is picked by default.
- **Search limit per move**: depth, time (milliseconds) or nodes. Depth 16 is the default; a
  larger limit gives steadier grades and takes longer.
- **I played**: White, Black, Both sides, or Auto. Auto recognises your accounts (Lichess,
  Chess.com, the player names in the accounts page) and games you played against the engine in
  the app; the line under the buttons says what it found, or that it recognised no account and
  reviews both sides. The coach says "you" for that side.
- The line about the AI coach says which provider and model will write the comments, or why the
  coach is off, with a button that opens the AI Coach settings. A review can start either way: comments can be
  added later without running the engine again.

The form remembers your choices. The review keeps running when you switch to another panel or
another tab; it stops when you press **Stop**, close the tab, or start another review in the same
tab. Live engines of the tab are switched off when a review starts, so that they do not slow it
down.

When the same game is open in two tabs and one of them is reviewing it, the other tab says "This
game is being reviewed in another tab." and offers neither the start form nor the buttons that ask
the coach (**Explain the moves**, **Ask the coach**, **Retry**, **Write the summary**), so the
same comments are not paid for twice. When that review ends, the other tab shows it, read from
the saved file, without a click. A tab that shows a review saved while it was still running picks
up the newer file each time you come back to it.

After a game played in the app (**Play** tab), the **Review** button next to **Analyze** turns
the tab into an analysis tab, opens the Review panel and starts the review straight away.

### What the panel shows

- While the review runs: the progress of the engine (positions) and of the coach (moves), and a
  **Stop** button. The engine goes through the game from the last move to the first, so the graph
  fills in from the right; the grades, accuracies and counts all appear together when the engine
  has finished, the comments after that.
- The two players with their accuracy, and the number of moves of each grade for each side.
  Clicking a count jumps to the next move of that grade by that side.
- The coach's summary of the game and what to work on, once every move has its comment.
- A graph of White's winning chances, with dots on the key moments (brilliant, great, miss,
  mistake and blunder moves). Clicking the graph goes to that move.
- The list of key moments, with buttons to go to the previous and the next one.
- The selected move: its grade, the mover's winning chances and the evaluation (always from
  White's side: + favours White) before and after it — one value each when the move lost
  nothing measurable — the coach's comment (or a short sentence written from the engine data when there is no
  comment), the engine's best lines in the position before the move ("The engine's best moves",
  with the coach's idea for the alternatives it discussed), and the engine's line after
  the move that was played. A warning sign next to a comment means the coach named a move that
  could not be checked against the engine; its tooltip lists them. On important moves the coach
  may have asked the engine to check some ideas itself: they are listed under "Engine checks made
  by the coach".
- Problems are shown at the top: an engine failure, a coach that stopped (wrong API key, unknown
  model, ...) with a button to the settings and a **Retry** button, moves whose comment failed, or
  moves that have no comment yet (the review ran without the coach, or was stopped during the
  coach phase) with an **Explain the moves** button. Retrying uses the coach settings of the
  moment, so you can fix the key or change the model and retry without running the engine again.
  The settings buttons open the AI Coach settings.

If you edit the main line of the game after a review, the panel says that the review is for a
different sequence of moves and offers to review the game again; the old review stays visible
below the form until you start. A review that was stopped before the engine finished is shown
with a warning and is not saved; when the engine itself failed, the panel names it and links to
the Engines page.

Saved reviews are found by the moves of the game. Another game with exactly the same moves (the
same game imported with other player names, for instance) therefore opens the same review: the
panel shows the players of the game on the board, and says when the review was made for other
players, whose names the coach's comments may use, with a button to review the game again.

### Marks on the board and in the notation

While a reviewed move is shown, the board draws its grade as a badge on the square the piece went
to, and a green arrow for the engine's best move when the move played was not the best (no arrow
when the best move only promotes to another piece on the same squares: the move card names it; in
Chess960, a castling move in which the king stays where it is is drawn as the rook's path). In the
move list, brilliant, great, inaccurate, mistaken, missed and blundered moves get a small coloured
dot (hover it for the grade). The eye button at the top of the Review panel turns the badge, the
arrow and the dots on and off. The evaluation bar always shows the review's evaluation when the
position has none of its own. None of this is written into the game.

### Playing a line

Clicking a move of one of the engine's lines plays the line up to that move from its position,
the same way clicking an engine line does in the Analysis tab: **it adds a variation to the game**
(and marks the game as modified, so autosave writes it to the file). Moves that would continue
the line past the last move of the game as it stands now (also when you shortened it after the
review) are shown greyed out and cannot be clicked, because they would lengthen the game itself
instead of adding a variation. Use the **Back to the game** button
to return to the move you were looking at.

### Where reviews are stored

Reviews are saved as JSON files in the app's data folder, under `reviews/`, one file per game
(the file name is derived from the starting position and the moves of the main line, so the same
game opened from a file, a database or a link finds the same review). A review is saved as soon
as the engine has been through the whole game, and again while the comments arrive (at most once
every 5 seconds). Closing the tab during the coach phase saves at once. Closing the app keeps
every grade and the comments saved so far: the last few seconds of comments may be missing, and
like any missing comment they can be added later with **Explain the moves**. The trash button at
the top of the panel (**Delete this review**) deletes the review of the game, file included. API
keys and the requests sent to the AI provider are never saved in these files.

## Architecture

```
tree main line ──fromTree──▶ ReviewGame ──▶ ReviewSession.start()
                                             │ 1. terminal detection (chessops), book lookup
                                             │ 2. engine.analyze(all positions, last one first, MultiPV 3)  ── streams per position
                                             │ 3. when the pass is complete: reconcile neighbouring searches, grade every ply, stats
                                             │ 4. coach jobs for all graded plies (priority: focused ply, key moments, order)
                                             │ 5. after all coach jobs: game summary
                                             ▼
                    SessionListener callbacks ──controller──▶ review store (per tab) ──▶ React
```

`src/review/` is plain TypeScript with no React, Tauri or app imports, so the same code runs in
the app, in the unit tests and in the Node harness. Everything that touches the outside world is
passed in: the engine (`ReviewEngine`), the opening book (`BookLookup`) and the language model
(`LlmProvider`). A unit test (`src/review/tests/nodeImport.test.ts`) loads the core in a plain
Node environment to make sure it never touches `window`, `document` or `localStorage`.

| Module                                  | Role                                                                                     |
| --------------------------------------- | ---------------------------------------------------------------------------------------- |
| `types.ts`, `constants.ts`, `errors.ts` | Shared contracts, every tunable number, error classes                                    |
| `score.ts`                              | Winning chances, expected-points loss, move accuracy, evaluation text                    |
| `game.ts`                               | `ReviewGame` from a move list, positions, UCI normalisation, game-over detection         |
| `material.ts`                           | Material count, static exchange evaluation, sacrifice detection                          |
| `book.ts`                               | Which plies are opening theory                                                           |
| `reconcile.ts`                          | Makes the searches of neighbouring positions agree                                       |
| `classify.ts`                           | Grades one move                                                                          |
| `stats.ts`                              | Accuracy and grade counts per side                                                       |
| `features.ts`, `lines.ts`, `dossier.ts` | The facts about a move, written out for the coach                                        |
| `coach/`                                | Prompts, answer schemas, the engine tool, answer checking, the coach loop, the job queue |
| `coach/providers/`                      | Anthropic and OpenAI-compatible adapters (loaded lazily by the app, never at start-up)   |
| `session.ts`                            | `ReviewSession`: engine pass, reconciliation, grading, coach jobs, summary, cancellation |
| `index.ts`                              | Public API of the core (everything except `coach/providers`)                             |

**Indexing.** A game of N plies (half-moves) has N + 1 positions: position 0 is the starting
position and position `i` is the position after ply `i`. The arrays of a review (`positions`,
`moves`, `coach`) have length N + 1 and share that index: `moves[i]` grades the move that led to
`positions[i]`, and `moves[0]` and `coach[0]` are always empty. Evaluations are stored from
White's point of view everywhere; "for the mover" numbers are derived when needed.

**ReviewSession.** `start()` runs the whole review and always resolves with the final snapshot:
phase `done`, `cancelled` (after `cancel()`) or `error` (the engine failed, or the pass stopped on
an unexpected error; `engineError` says why). It resolves only when nothing is running any more, and the session emits nothing after
that. `cancel()` stops whatever is running at any time. `focus(ply)` moves the coach job of the
move the user is looking at to the front of the queue. `retryCoach(plies?)` asks the coach again
for every move whose comment is missing, failed or was skipped, then for the summary if it is
missing. `ReviewSession.restore(result, ...)` wraps a stored review so that `focus()` and
`retryCoach()` work on it without running the engine again. Every object passed to the listener
is new and never changed afterwards, so the app can put it straight into its store.

## How moves are graded

The rules below are re-implemented from public descriptions; no code from Lichess or chess.com
is used.

### The order of the work

1. **The engine pass.** Every position of the game is analysed with three lines (MultiPV 3), in
   one engine run, **from the last position to the first**. The engine keeps its hash table
   between these searches, so when it reaches a position it already knows what it found in the
   position the game went to next, and its line for the move that was played agrees with that
   later search. Measured with Stockfish 16 at depth 16 on five sharp games (286 positions): no
   position where the two searches differed by more than 6 winning-chance points, against 6 such
   positions when the game was analysed in game order and 16 when the hash was cleared before
   every search; the backward pass was also the fastest of the three. That needs a large enough
   hash table, so a Hash setting below 128 MB (`MAIN_PASS.minHashMb`) is raised to 128 MB for
   the main pass (in the app only when the engine's saved settings have a Hash entry; the harness
   always sets it): with Stockfish's default of 16 MB some contradictions come back. Going
   through the game backwards with a shared hash table is also what Lichess's analysis client
   (fishnet) does. Positions where the game is over (checkmate, stalemate, insufficient material,
   and for the last position threefold repetition or the fifty-move rule) are not sent to the
   engine.
2. **Reconciliation.** Two neighbouring searches can still disagree about the move between them,
   and the later one looked one move deeper along it, so it is the better witness. When they
   differ by more than 5 winning-chance points (`RECONCILE.tolerance`), the line of the played
   move takes the score and continuation of the later search; a played move the engine did not
   list, but which the later search shows to be better than everything listed, is added as an
   extra line. The lines are then re-sorted. Example: before 1. e4 the engine lists 1. e4 at
   +3.00 and 1. d4 at +0.50, and the search after 1. e4 says −2.00. The line of 1. e4 becomes
   −2.00 with that search's continuation, 1. d4 becomes the first line, and 1. e4 is graded
   against 1. d4 instead of being called the best move. This runs from the last position to the
   first, so a correction travels back along a forced sequence.
3. **Grading.** Only now, with every position known and reconciled, are all moves graded
   together. Nothing is graded from a partial or cancelled pass: grades appear when the engine
   pass is complete, and the coach's comments follow.

### Winning chances, loss and accuracy

An evaluation in centipawns is turned into White's winning chances (0 to 100) with
`50 + 50 · (2 / (1 + e^(−0.00368208 · cp)) − 1)`, the centipawns clamped to ±1000. A forced mate
counts as a decided game: 100 % for the side that mates, 0 % for the other. Every drawn ending is
50 %.

For each move, _winBefore_ is the mover's winning chances with the engine's best move and
_winAfter_ their chances after the move that was played. The expected-points loss is
`max(0, winBefore − winAfter) / 100`; it is 0 when the move is the engine's first choice (or
scores the same as it). The accuracy of one move is
`103.1668 · e^(−0.04354 · d) − 3.1669 + 1`, clamped to 0..100, where `d` is the drop in winning
chances in points.

The accuracy of a side for the whole game averages two means of its move accuracies: a mean
weighted by how much the evaluation was swinging around each move (the standard deviation of the
winning chances over a sliding window of `clamp(N / 10, 2, 8)` positions, clamped to 0.5..12),
and the harmonic mean, which punishes a single very bad move.

The winning-chances curve, the accuracy of a move and the way a game's accuracy is aggregated
follow the scheme Lichess publishes (its accuracy page and its open-source code), with one
deliberate difference: a forced mate counts as 100 % / 0 % here, where Lichess caps it like ten
pawns. The loss bands for excellent, good, inaccuracy, mistake and blunder follow the
expected-points bands chess.com has described for its classification. chess.com's own
evaluation model, its accuracy formula, its exact rules for brilliant, great and miss, what it
counts as a piece sacrifice, and its engine settings are not public: those rules here are this
project's own reading of chess.com's short descriptions, so a label will not always match
chess.com's.

### The grades

The first rule that applies wins.

1. **Book**: the move is opening theory (see below), it is not a mate, and it loses at most
   0.10 expected points. The opening table also lists traps, so a "theory" move that loses more
   is graded by the rules below.
2. **Forced**: it was the only legal move.
3. **No grade**: the engine data needed to judge the move is missing.
4. **Brilliant**: a sound sacrifice that had to be found. The move leaves material to be taken
   (at least two pawns' worth; or a knight, bishop, rook or queen given up for less than its
   value, from a net loss of one pawn: a knight for two pawns, a rook for a bishop and a pawn. A
   piece that is simply traded back with a pawn lost does not count, nor does a pawn that
   promotes and is taken); it is the engine's first choice, at least 2 points ahead of the best
   other move; the mover's winning chances afterwards are at least 45 %; and the best other move
   did not already win anyway (at most 93 %). Giving material away where other moves do as well,
   such as a rook thrown in for an ending that was drawn anyway, is not brilliant.
5. **Great**: the only good move. It is the engine's first choice, the best other move is at
   least 10 points worse, the mover had at least 35 %, and the move is not an obvious one (not a
   recapture, not a mate, not simply winning material, not saving a piece that was about to be
   lost).
6. **Best**: the engine's first choice.
7. **Miss**: the opponent's previous move lost at least 0.10 and gave the mover at least an equal
   game (50 %), this move loses at least 0.10 again, and the mover is still no worse than before
   the opponent's error (5 points tolerance): a chance to punish was not taken.
8. Otherwise by the loss: **excellent** up to 0.02, **good** up to 0.05, **inaccuracy** up to
   0.10, **mistake** up to 0.20, **blunder** above.

A move is **book** when the position it reaches is in the opening table the app ships
(`src-tauri/data/*.tsv`, from the Lichess chess-openings project): book moves are the plies up to
the last known position, as long as there are never more than two unknown plies in a row and no
further than ply 40. The opening name shown is the latest known position at or before that move.

**Key moments** are the moves graded brilliant, great, miss, mistake or blunder.

All the numbers live in `src/review/constants.ts`:

| Constant             | Value                                                                                             | Meaning                                                  |
| -------------------- | ------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| `WIN_CHANCE_K`       | 0.00368208                                                                                        | Slope of the winning-chances curve                       |
| `CP_CEILING`         | 1000                                                                                              | Centipawns are clamped to ±this                          |
| `LOSS_THRESHOLDS`    | excellent 0.02, good 0.05, inaccuracy 0.10, mistake 0.20                                          | Upper bounds of each band; above is a blunder            |
| `BRILLIANT`          | maxLoss 0.02, minSacrifice 2, minPieceSacrifice 1, minWinAfter 45, maxAlternativeWin 93, minGap 2 | Brilliant rule                                           |
| `GREAT`              | minGap 10, minWin 35, obviousCaptureSee 2                                                         | Great rule                                               |
| `MISS`               | minPreviousLoss 0.10, minLoss 0.10, minOpportunity 50, tolerance 5                                | Miss rule                                                |
| `BOOK`               | maxPly 40, maxGap 2, maxLoss 0.10                                                                 | Opening theory                                           |
| `RECONCILE`          | tolerance 5                                                                                       | Points two searches may differ before the later one wins |
| `MAIN_PASS`          | minHashMb 128                                                                                     | Smallest hash table of the engine pass                   |
| `DOSSIER_LINE_PLIES` | brief 6, deep 10                                                                                  | Length of the engine lines shown to the coach            |

## The coach

### What the model receives

The model never analyses the position itself. For each move it gets a **dossier**: a plain-text
request with the game and players, the move and its grade, the winning chances and evaluations,
what the move changes on the board, the position (FEN, every piece by square, material), the
engine's lines from the position before the move and the line the engine expects after the move
that was played, each played out move by move with what is captured along it and the material
at the end, and the moves before and after it in the game. The system prompt tells the
model to explain the move from these facts and to answer with a JSON object: a headline, an
explanation, up to three alternatives and up to three chess themes. The request for the game
summary holds the players, the result, the moves of the game, each side's accuracy and grades, how
the winning chances moved, and the key moments.

Evaluations are followed by their meaning in words, from White's point of view: "about equal"
(below 0.30 pawns), "Black is slightly better" (below 0.90), "White is clearly better" (below
2.00), "Black is winning", or "White has a forced mate" ("Evaluation (White's point of view): -3.00
before (Black is winning), -6.33 after (Black is winning)"); the checkmate, game-over and "not
analysed" forms have no words. The position block says "Material is level" rather than "equal",
so that it is not read as an evaluation. When the reader played one side, the
winning-chances line names the mover's role ("Winning chances for Black (the reader's opponent)").

Each engine line reads like this:

```text
2. [-4.51, Black is winning; White's winning chances 16%, better than the move played (9%)] 10. Qb5 Nb4 11. axb4 Bxb5 12. cxb5 cxb4 ... | White takes: knight, bishop; Black takes: queen, pawn | Black wins a queen and a pawn for a bishop and a knight: Black gains 4 in material along this line; material afterwards: Black +4
   What 10. Qb5 does: queen from b7 to b5. From b5 it attacks: the pawn on a5 (defended), the pawn on c5 (undefended), the knight on c6 (defended). It defends: the pawn on b2, the pawn on c4.
```

- The brackets hold the evaluation, its words and, in "ENGINE'S BEST MOVES", the mover's winning
  chances after the line, compared with those after the move played ("better than" or "worse
  than" at a difference of 3 points or more, else "about the same as"; the line of the move played
  says "the move played", and when it is printed its own percentage is the one compared with).
  When one printed line has a mate score, the others add "no forced mate in this line".
- The material part names what each side takes, then the trade in words, from the line's own
  captures: equal pieces cancel, then a bishop against a knight, and what is left reads "an even
  trade", "Black wins a pawn", "Black wins a queen for a rook", "White wins the exchange (a rook
  for a knight)" or "Black takes a rook for a bishop and two pawns, even in value". There is no
  trade text for a line with a promotion, a mate score, a checkmate at its end, or captures that
  go on after it: the material count two plies after the cut differs, a capture in the four plies
  after it takes back on the square of a capture at the cut (a check in between does not hide
  it), or the engine's line stops at a capture that can be taken back with a gain. The count and
  "material afterwards: level" (or "White +2") follow. When the count starts at earlier captures,
  the line's own trade comes first and the earlier moves are named: "in this line White wins a
  pawn; counting 16. Nfxe5 dxe5 (played just before) as well: ...".
- "What <move> does" gives what the first move of a line does, from the position before it, with
  the rules of "WHAT THE MOVE CHANGES": the move in words (a captured piece with whether it was
  defended on its square before the move), every enemy piece it attacks from its new square
  ("it attacks no piece besides the king" after a check by that piece), the own pieces it defends
  there, and the winning captures it allows the opponent (at most two; each counts that one square
  only). After a move out of check there is nothing to compare with, and "captures after it"
  lists every capture that wins, not only those the move allows. A deep request prints it under
  every line whose first move is not the move played and under the opponent's reply in "AFTER THE
  MOVE PLAYED"; a brief request under line 1 only, when it is not the move played. Every move it
  names is a known move for the answer check.

The section "WHAT THE MOVE CHANGES (computed from the board; exact)" states the facts that models
most often got wrong when they had to work them out:

- **Material**: what the side that moved wins or loses in the move played plus the engine's line
  after it, next to the same count for the engine's first choice, with every capture named by its
  move (at most three per side) and the trade in words over all of them ("in short, Black wins a
  queen for a rook"), left out when a side has more captures than are named. When the material ends level, the request says so and names the
  captures of the line after the move played. When the previous move was a capture, the count
  starts before it ("Material, counted from before 12. Qxc8+"), so that taking back a piece is not
  counted as a gain; the material phrases after the engine's lines then count from the same point.
  A line that ends in mate, or has a mate score, is reported as such instead of as a count. The
  count covers the lines as the dossier prints them. For the dossier, a line that ends in the
  middle of captures is extended while captures follow, on any square (by at most four plies);
  when it still ends during an exchange, the request says that no count is given for it.
- **The moved piece**: the own pieces it no longer defends (each with whether another piece still
  defends it and whether it is attacked, and, when the opponent could already win that piece
  before the move, that this defence did not decide it), followed by those it still defends; or a
  sentence saying that it gives up no defence. Then the pieces it newly defends and attacks from
  its new square and, when an enemy piece attacks it there, who attacks and defends it ("On d3 the
  bishop is attacked by the knight on b4 and defended by the queen on d1").
- **The other pieces** (deep requests): attacks they gain because the move opened a line or
  released a pin, and defences or attacks they lose because the moved piece stands in the way or
  a piece is now pinned.
- **The opponent's captures** that come out ahead in the exchange on their square, split into
  those the move made possible or bigger and those "Already possible before the move, so not
  caused by it" (compared with what the opponent could have won had it been its turn before the
  move; when another piece made that earlier capture, it is named). When the move played is not
  the engine's first choice, each of the latter says what the first choice does about it: "stops
  it" when after its first move the opponent has no capture of that piece that comes out ahead on
  its square; "trades it off" when that first move is the piece capturing and it can only be taken
  back for no more than it took; else "does not stop it". There is no verdict when the first
  choice gives check, since the capture may only be delayed. When the move itself captured, taking
  the moved piece back for no more than it took is listed apart ("Black can take back on d4").

"Defends" and "attacks" follow the rules of movement on the current board: sliders stop at the
first piece, pawns act diagonally forward, a piece pinned to its own king acts only along the pin,
kings are never listed as attacked, and a king counts as a defender only when at most one enemy
piece acts on the square (it could not take back otherwise); an enemy king is not named as an
attacker of a defended moved piece. Attacked pieces are marked "(defended)" or "(undefended)". Castling reports the material, the other pieces' lines and the
captures, not the king and rook themselves. A brief request prints the material line, the defences
the moved piece gave up (when there are any, without the pieces it still defends) and the
captures the move made possible (not the captures that only take back). Here is the
section for 2... e5 after 1. e4 e6 2. Nf3, a deep request:

```text
WHAT THE MOVE CHANGES (computed from the board; exact)
Material: nothing is won or lost in the move played and the engine's line after it, where White takes a pawn (3. Nxe5); Black takes a pawn (5... Qxe4+); in short, an even trade. Nothing is won or lost in the engine's first choice (2... d5) and its line either.
From e6 the pawn defended no piece, so the move gives up no defence.
On e5 the pawn is attacked by the knight on f3 and not defended.
White captures made possible or bigger by the move: Nxe5 (knight takes pawn; exchange on e5 alone: +1)
```

When the reader played neither side, the request asks the model to name the sides by their colour
in the language of the answer ("les Blancs" and "les Noirs" in French). The summary request does
the same.

### Two tiers

Every graded move that was not forced gets one comment; a forced move gets none.

- **Brief** (best, excellent, good, book): one or two sentences, the engine's first line and the
  line of the move played, at most one alternative, low effort, at most 4000 output tokens.
- **Deep** (brilliant, great, inaccuracy, miss, mistake, blunder): two to five sentences, all
  engine lines, the captures and checks available, the pieces left to be taken, every line of
  "WHAT THE MOVE CHANGES", up to three alternatives, medium effort, at most 12000 output tokens,
  and the engine tool.

Key moments are explained first, then the other moves in game order; the move you are looking at
always jumps the queue. After all moves, the coach writes a short summary of the game with a few
takeaways (games of at least two plies).

### The engine tool

On deep moves (and when "Let the coach use the engine" is on) the model may call
`stockfish_probe`: play a few moves from the position before or after the reviewed move (or
"pass" to see what the other side threatens) and get back the engine's evaluation, its best
continuation with the captures along it, and the material. At most three successful probes per
move, by default at depth 14 with one line, one probe at a time for the whole review, each run
with one thread and a small hash table (in the app, when the engine's saved settings have those
entries) so that it stays light.

### Checking the answers

The coach may only recommend moves that start one of the engine's lines: any other alternative
is dropped. Every other move the text names must appear in the dossier or in the result of one of
its own engine probes. When it names a move nothing backs, the model is asked once to correct
itself; whatever is still unbacked afterwards is listed as _unverified_ and shown with a warning.
The summary is checked the same way against the moves of the game and of its request.

### Failures and cost

A coach failure never fails the review. Transient errors (rate limit, overload, timeout, network)
are retried once per move after a pause (8 seconds by default). Errors that make every further
request pointless (wrong key, no permission, unknown model, a request the server rejects) stop the
coach at once; three failures in a row stop it too. When several requests fail at the same
moment, for example in one rate-limit burst, that counts as one failure. A stopped coach keeps
the comments it already wrote; the remaining moves are marked as skipped and can be retried.

Token usage is counted per comment and for the whole review (input, output, cache reads and cache
writes, and the number of requests), and shown under the summary. See "Using it" for what a
review costs with a paid provider.

## Providers

### Anthropic (Claude)

The default model is `claude-opus-5-5` (the settings offer the other current Claude models, and
any model id can be typed). The app uses the official Anthropic SDK with non-streaming requests:
the system prompt and the dossier, the engine tool on deep moves, a JSON schema for the answer,
the effort level of the tier, and prompt caching so that repeated parts of the requests are billed
at the cached rate. Requests also enable the API's server-side fallback (`fallbacks: "default"`,
not sent to Claude Haiku 5.5, which has no fallback): when the model declines a request, the API
may answer it with another model instead. A request that is still declined is reported as a
failed comment for that move.

### OpenAI-compatible

For OpenAI and for any server that speaks the Chat Completions protocol, which is also how a
model of your own plugs in. Base URL examples:

| Server    | Base URL                                  |
| --------- | ----------------------------------------- |
| OpenAI    | leave empty (`https://api.openai.com/v1`) |
| Ollama    | `http://localhost:11434/v1`               |
| LM Studio | `http://localhost:1234/v1`                |
| vLLM      | `http://localhost:8000/v1`                |

Servers differ in what they support. The adapter first asks for a JSON schema answer, offers the
engine tool and sends the answer limit as `max_completion_tokens` (OpenAI) or `max_tokens`
(other servers). When the server rejects a request because of one of these, the adapter falls back
step by step (JSON schema, then plain JSON, then free text; the other token parameter; no tools)
and remembers what works. A model without tool calling therefore still works: the tool is
optional. "Test connection" shows what the server accepted.

The coach's answer budgets are sized for Claude. A small local model with a short context window
needs a lower **Maximum answer length**; when a request does not fit, the error says so.

### Network access

For the coach, the app only talks to `api.anthropic.com`, `api.openai.com`, `localhost` /
`127.0.0.1`, and the address you configure as base URL. That address is not in the app's static
allow-list; it is added to the allowed network scope at run time, when the coach is set up for
it, and each address the coach has been set up for stays allowed until the app is restarted.

## The harness

`scripts/harness/review.harness.ts` runs the same pipeline from Node, without the app: a real
Stockfish process over UCI, the opening table from `src-tauri/data`, and a real language model
when one is configured. It prints a report per game and can write a dataset for fine-tuning a
model of your own. It is not part of `pnpm test`.

```
pnpm run review:harness
REVIEW_PROVIDER=none REVIEW_DEPTH=16 pnpm run review:harness
REVIEW_PGN=my-game.pgn ANTHROPIC_API_KEY=... REVIEW_OUT=out pnpm run review:harness
REVIEW_PROVIDER=openai-compatible OPENAI_BASE_URL=http://localhost:11434/v1 REVIEW_MODEL=qwen3:8b REVIEW_OUT=out pnpm run review:harness
```

| Variable                            | Default                                                         | Meaning                                                                                     |
| ----------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `REVIEW_PGN`                        | every `scripts/harness/games/*.pgn`                             | PGN file(s), comma-separated; the first game of each file                                   |
| `STOCKFISH_PATH`                    | `/usr/games/stockfish`, else `stockfish` on the PATH            | Engine binary                                                                               |
| `REVIEW_DEPTH`                      | `12`                                                            | Depth of the engine pass                                                                    |
| `REVIEW_THREADS`                    | `1`                                                             | Engine threads of the engine pass (1 keeps runs reproducible)                               |
| `REVIEW_HASH`                       | `128`                                                           | Hash in MB of the engine pass; lower values are raised to 128                               |
| `REVIEW_MAX_PLIES`                  | none                                                            | Review only the first n plies                                                               |
| `REVIEW_PROVIDER`                   | `anthropic` if `ANTHROPIC_API_KEY` is set, else `none`          | `anthropic`, `openai-compatible` or `none`                                                  |
| `REVIEW_MODEL`                      | `claude-opus-5-5` for Anthropic; required for OpenAI-compatible | Model id                                                                                    |
| `ANTHROPIC_API_KEY`                 |                                                                 | Key for `anthropic`                                                                         |
| `OPENAI_BASE_URL`, `OPENAI_API_KEY` |                                                                 | Server and key for `openai-compatible`                                                      |
| `REVIEW_LANGUAGE`                   | `English`                                                       | Language of the comments                                                                    |
| `REVIEW_PERSPECTIVE`                | `both`                                                          | `white`, `black` or `both`: whose side the coach addresses as "you"                         |
| `REVIEW_CONCURRENCY`                | `3`                                                             | Coach requests at the same time                                                             |
| `REVIEW_TOOLS`                      | `1`                                                             | `0` turns the engine tool off                                                               |
| `REVIEW_OUT`                        | none                                                            | Directory for `<game>.json` (the full review), `<game>.md` (the report) and `dataset.jsonl` |

Without a Stockfish binary the harness is skipped with a message. With `REVIEW_PROVIDER=none` it
grades only. The API key is never printed. The engine driver (`scripts/harness/uciEngine.ts`)
supports standard chess only; `scripts/harness/uciEngine.harness.ts` checks it against the real
binary. Interrupting a run (Ctrl-C, or a signal to the vitest process alone, which closes the
worker's IPC channel) cancels the current review, closes Stockfish and exits with code 130, so no
engine process or LLM request outlives it. The bundled games are the Opera Game (Morphy, 1858),
Legal's mate (Legal de Kermeur – Saint Brie, 1750) and Réti – Tartakower (Vienna, 1910).

### The dataset

With `REVIEW_OUT` set, `dataset.jsonl` gets one line per finished coach request (it is rewritten
on every run):

```json
{
  "id": "<gameKey>:<ply>",
  "tier": "brief | deep",
  "classification": "mistake",
  "model": "claude-opus-5-5",
  "dossierVersion": 3,
  "probesUsed": 1,
  "unverified": [],
  "messages": [
    { "role": "system", "content": "<system prompt>" },
    { "role": "user", "content": "<the dossier>" },
    { "role": "assistant", "content": "<the JSON comment>" }
  ],
  "userWithChecks": "<the dossier with an EXTRA ENGINE CHECKS section; only when probesUsed > 0>",
  "probes": [
    { "from": "before", "moves": ["Nc6"], "ok": true, "result": "<what the model was told>" }
  ],
  "usage": {
    "inputTokens": 0,
    "outputTokens": 0,
    "cacheReadTokens": 0,
    "cacheWriteTokens": 0,
    "requests": 1
  }
}
```

`dossierVersion` is the version of the request format (`DOSSIER_VERSION` in
`src/review/dossier.ts`). It is raised whenever the text a model receives changes in substance.
A model fine-tuned on records of one version expects requests of that version: serve it requests
of the same version, or train it again on the new ones.

The game summary adds one line of the same shape with `"id": "<gameKey>:summary"`,
`"tier": "summary"`, `"classification": null`, `"probesUsed": 0`, `"probes": []` and no
`userWithChecks`.

### Using the dataset to fine-tune your own model

Each record is one training example: the dossier is the model's input and the JSON comment is the
target. The idea is to let a large model (the teacher) write the comments, then teach a smaller
model (the student) to write them from the same dossiers, and plug the student in through the
OpenAI-compatible provider.

Check the terms of the teacher before you train on its comments. Commercial API providers
restrict what their models' answers may be used for: Anthropic's Commercial Terms, for example,
forbid using the service "to build a competing product or service, including to train competing
AI models". Whether your model counts is for the provider to say, not this document. An
open-weight teacher under a permissive licence such as Apache 2.0 avoids the question: run it
yourself or through a hosting service, with `REVIEW_PROVIDER=openai-compatible`.

An answer written after engine probes can state facts that are only in the probe results, and a
student must never be trained on targets that state things its input does not contain, or it
learns to assert what it cannot see. So pick the shape that matches your student:

- **A student without tool calling**: generate the dataset with `REVIEW_TOOLS=0`. Every record
  then has `probesUsed: 0`, and `messages` is exactly what the app sends at inference.
  Alternatively, keep a dataset made with probes and use `userWithChecks` in place of the user
  message for the records that have it: it is the same request with the probe results appended.
- **A student with tool calling**: rebuild the multi-turn exchange from `messages` and `probes`
  (assistant tool call, tool result, then the final answer).

Drop every record whose `unverified` list is not empty: the teacher named a move nothing backs.

To build a training set from many games, with chosen moves and comments checked by other models,
see [Building a training set](#building-a-training-set).

To fine-tune Gemma 4 31B on such a set with one rented GPU, step by step, see the kit in
[`training/README.md`](../training/README.md).

A student without tool calling works in the app: the engine tool is optional, and the adapter
stops offering it when the server rejects tools.

### Comparing models

`scripts/harness/compare.harness.ts` runs several models on the same games so that you can pick
one. A game run is one game commented in one language by one model. The engine analysis is the
slow part and it does not depend on the model, so the comparison runs it once per game and stores
it. Every model then gets the stored analysis: each comment request is built from the same
dossier (the text of facts the coach sends for a move), so the models answer exactly the same
questions. The game summary request is the one exception: it quotes the headlines of the model's
own comments on the key moments, so it differs from model to model.

```
COMPARE_CONFIG=my-compare.json pnpm run review:compare
```

Without `COMPARE_CONFIG` the comparison is skipped with a message, so `pnpm run review:harness`
(which runs every harness file) does not start it. It is also skipped without a Stockfish binary.
`scripts/harness/compare.example.json` is a starting point. Copy it next to your games and edit
it: relative paths in the file are read from the file's own folder.

The models are reached through one OpenAI-compatible endpoint (`baseURL`). A gateway, a service
that forwards requests to many models behind one address, lets you compare models from different
vendors this way. A model that is not served anywhere can be given by its stored answers instead:
see [Comparing a model that is not served yet](#comparing-a-model-that-is-not-served-yet).

| Field              | Default   | Meaning                                                                                                                                                                                                                                                                                                                          |
| ------------------ | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `baseURL`          | see right | OpenAI-compatible endpoint used for every model with a `model` id. Required, unless every model is a replay model                                                                                                                                                                                                                |
| `apiKeyEnv`        | none      | Name of the environment variable that holds the key. When it is not set or the variable is empty, the placeholder `proxy-injected` is sent (for a proxy that adds the key itself)                                                                                                                                                |
| `games`            | required  | PGN files (the first game of each) and folders (every `.pgn` file in them). Output files are named after the PGN file, so two games cannot share a file name                                                                                                                                                                     |
| `languages`        | required  | Languages the comments are written in, e.g. `["English", "French"]`. Each one names a folder, so it may hold only letters, spaces, parentheses and `-`                                                                                                                                                                           |
| `depth`            | `16`      | Depth of the engine pass                                                                                                                                                                                                                                                                                                         |
| `threads`          | `1`       | Engine threads                                                                                                                                                                                                                                                                                                                   |
| `hash`             | `128`     | Engine hash in MB                                                                                                                                                                                                                                                                                                                |
| `perspective`      | `both`    | `white`, `black` or `both`, as in the app                                                                                                                                                                                                                                                                                        |
| `out`              | required  | Folder for everything the comparison writes                                                                                                                                                                                                                                                                                      |
| `requestsInFlight` | `4`       | Coach requests at the same time, per model                                                                                                                                                                                                                                                                                       |
| `maxOutputTokens`  | `1500`    | Cap on the length of each answer, in tokens                                                                                                                                                                                                                                                                                      |
| `temperature`      | `null`    | Sampling temperature; `null` sends none                                                                                                                                                                                                                                                                                          |
| `budget`           | `null`    | Spending cap in dollars; `null` for none. See below                                                                                                                                                                                                                                                                              |
| `sheet`            | see right | `movesPerGame` (default `12`): how many moves of each game the reading sheet shows; `blind` (default `true`): hide which model wrote which comment                                                                                                                                                                               |
| `models`           | required  | The models, at least one. Each has a `label` (lowercase letters, digits, `.`, `_`, `-`; used in file names; unique), then either a `model` id with optional `extraBody`, `inputPrice` and `outputPrice`, or `replay` (stored answers, see [Comparing a model that is not served yet](#comparing-a-model-that-is-not-served-yet)) |
| `plies`            | none      | Comment only chosen moves of some games: game name to a list of ply numbers. See [Commenting only chosen moves](#commenting-only-chosen-moves)                                                                                                                                                                                   |

`extraBody` is an object whose fields are added to the top level of every chat request for that
model. It cannot hold `model`, `messages`, `response_format`, `tools`, `tool_choice`, `max_tokens`
or `max_completion_tokens`, since the coach sets those itself, nor `stream`, `stream_options` or
`n`: streaming turns the answer into a form the coach cannot read and hides its cost, and `n`
asks for several answers per request. A config that tries is rejected.
Gateways that route one model id to several hosting services usually accept a field to pin the
service and a field to turn the model's reasoning (thinking before it answers) off, for example
`{ "provider": { "only": ["..."] }, "reasoning": { "enabled": false } }`. Check your gateway's
documentation for the exact names. Pinning matters because the same model id can be served at
different precisions by different hosts, which changes its answers.

`inputPrice` and `outputPrice` are dollars per million tokens. They are used only for responses
that do not report their own cost in `usage.cost`.

The comparison checks the config before it starts and stops with one message that names the
first field it rejects.

#### What it does

1. The engine stage: for each game, one after the other with one Stockfish process,
   `<out>/engine/<game>.json` is reused when it holds the same game at the same depth; otherwise
   the game is analysed with no coach and the file is written. Stockfish is closed at the end of
   this stage.
2. The coach stage: the models run at the same time. Each model goes through its game runs one
   after the other, with `requestsInFlight` requests at a time inside a run. Engine probes are off
   (`stockfish_probe` is not offered), so the coach stage does not need Stockfish. A run asks for
   every comment and the summary; if some are still missing (an error, a halt after repeated
   failures) it asks again for those only, up to three rounds in all, 5 seconds apart. An error
   that a new round cannot fix (the key is refused, the account has no credit, the model id is
   unknown, the request is rejected as malformed) stops that model: its remaining game runs are
   not started, and `summary.md` says why. A replay model (stored answers, see below) asks each
   comment once per game run instead: asking again would give the same answer.
3. The outputs are written at the end, also when the budget stopped the run.

#### Commenting only chosen moves

By default every move of every game that gets a comment in the app is commented. The `plies`
field limits some games to chosen moves:

```json
"plies": { "opera-game": [19, 24, 31], "legal-mate": [9] }
```

A key is a game name: the PGN file name without its extension, as in the output file names. A
ply is one move of one side, and a ply number counts them from the start of the game: 1 is
White's first move, 2 is Black's reply, 3 is White's second move, and so on. These are the
numbers the result files use. Each list holds at least one number, each number once, all whole
numbers from 1. A game that is not listed is commented in full.

For a listed game, only the listed moves are requested, and no game summary is requested: a
summary written from a handful of comments says little, and it would cost a request. The result
file of such a game run has `"summary": null`, its dataset file gets records only for the moves
that were requested, and the reading sheet shows exactly the listed moves, in game order, with no
summary block. In `summary.md` the comments planned for such a game are the listed moves, no
summary is planned for it, and a line says in how many games only chosen moves were commented.
A game run is finished when every listed move has its comment.

Every listed ply must be a move that gets a comment: it must be in the game, and it must not be a
forced move (the only legal move), since forced moves get no comment. The comparison checks this
after the engine stage, before any request to any model, and stops with a message that names the
game, the ply and the reason.

When you change a list and run again, what the result files already hold is kept and only the
listed moves still without a comment are requested. A comment on a move you removed from the list
stays in the result file but is no longer counted or shown. A result file from an earlier run
without a list keeps its summary, which is not counted or shown either. The requests that paid for
that kept work stay in `requests.jsonl`, and the cost in `summary.md` counts every request made
for a game, so they are still in the cost. When result files keep such work, `summary.md` says
how many comments and summaries outside the chosen moves they hold.

Two uses: comparing expensive models on a small sample of moves of each game, and building a
dataset from a few moves of many games.

#### What is written where

| Path                                          | What                                                                                                               |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `<out>/engine/<game>.json`                    | The engine analysis of one game, shared by every model                                                             |
| `<out>/runs/<label>/<language>/<game>.json`   | The full review of one game run, written after every game run                                                      |
| `<out>/runs/<label>/<language>/dataset.jsonl` | The model's requests and answers, in the shape described in [The dataset](#the-dataset), one record per comment id |
| `<out>/runs/<label>/requests.jsonl`           | One line per HTTP request, described below                                                                         |
| `<out>/runs/<label>/capabilities.json`        | What the server accepted for this model (answer format, tools, name of the length cap field)                       |
| `<out>/summary.md`, `<out>/summary.json`      | The figures for each model and language, then a table across models                                                |
| `<out>/sheet.html`                            | The reading sheet                                                                                                  |
| `<out>/sheet-key.json`                        | With `blind`, which letter is which model, for each move                                                           |

Each line of `requests.jsonl` holds the time, the game and language, the HTTP status, the time the
request took in milliseconds, the `provider` field of the response when the server sends one (a
gateway names the hosting service there), the model the server reports, the prompt, completion
and reasoning token counts, the cost (reported by the server, else computed from the prices, else
`null`) and the reason the answer ended. A failed request also gets the first 200 characters of
its error message. Request headers, the key and request bodies are never written; the prompts are
in the dataset files.

`summary.md` gives, for each model and language: game runs finished out of planned; comments
written, failed (by kind of error) and missing; comments that name a move nothing backs (an
unverified move, see [Checking the answers](#checking-the-answers)) and how many such moves;
extra requests (with probes off, each one is a correction turn: the coach asked the model to fix
an answer); answers cut off at the length cap; the average answer length; reasoning tokens, with a
warning when they are not 0; the median and 90th percentile response time; failed requests by
HTTP status; the answer format the server ended up accepting; the cost in all and per finished
game run (what the requests of the finished game runs cost, divided by their number; what went to
game runs that are not finished is given apart); and which hosting services answered. Cost shows as "unknown" when no response reported
a cost and the config gives no prices.

#### The budget

`budget` is a cap in dollars on the metered cost, which is the sum of the `cost` of every line in
the `requests.jsonl` files of this `out` folder, earlier runs included. One meter is shared by all
models. Before a game run starts, the comparison checks the meter: once it has reached the budget,
no new game run starts, the runs already going finish their current round and do not start
another, and the outputs are written for what exists. `summary.md` then says that the cap stopped
the run and how much was spent. The meter also counts the `requests.jsonl` of models you have
since removed from the config. Several models run at the same time and a game run is not cut in the middle, so the final
cost can go past the cap by up to one game run per model. Requests without a known cost count as
0: give prices for models whose server does not report a cost, or the cap cannot protect you.

#### Resuming

Run the same command again. Engine files are reused, finished game runs are skipped, and a game
run with a result file that is not finished continues from that file: only the comments still
missing are requested. A run interrupted with Ctrl-C (or a signal to the vitest process, as for the
review harness) stops its requests, closes Stockfish if it is open and exits with code 130; the
game run that was in progress is not written and starts again next time. A result file made on
another engine analysis (you changed `depth` or `perspective` in the same `out` folder) is not
reused: that game run starts again from the new analysis, so a comment is never shown next to
grades it was not written for. Result files are written
through a temporary file and a rename, so an interrupt never leaves half a file. Dataset records
are kept by id, so a game run done twice does not duplicate them. After a budget stop, raise
`budget` (it counts what was already spent) and run again.

#### Reading the sheet

Open `<out>/sheet.html` in a browser; it needs no network. Each game shows the ratings, the
result and the number of moves (not the player names), then a selection of moves: every move
graded inaccuracy, mistake, blunder, miss, great or brilliant, plus evenly spaced other moves up
to `movesPerGame`. For each move you see the grade, the winning chances before and after, the
engine's best move when it differs, and one card per model with its headline, explanation,
alternatives and concepts. A card is marked when the comment names moves nothing backs or when it
failed. With `blind` on, a failed card shows only the kind of error, since servers often quote the
model id in their error messages; the full message is in the result file. The game summaries come last. When several languages ran, buttons at the top switch
between them.

With `blind` on, the cards are labelled Model A, Model B, and so on, and the order changes from
move to move (it is shuffled with a seed made from the game and the move, so the same sheet comes
out every time). Judge the comments before you open `sheet-key.json`, which says which letter was
which model for each move. With `blind` off the cards carry the model labels.

#### Comparing a model that is not served yet

A model you have just fine-tuned is not served anywhere yet. `training/generate.py` writes its
answers to a file instead (see step 6 of `training/README.md`). The comparison can read those
answers and put them through the same path as a live model: the app reads and checks each answer,
and the result files, `dataset.jsonl`, `summary.md`, `summary.json` and the reading sheet are
written as for any model. So the tuned model can be compared with others before it is served.

Give the model `replay` instead of `model`:

```json
{
  "label": "tuned",
  "replay": { "requests": "eval-requests.jsonl", "answers": "answers-tuned.jsonl" }
}
```

- `requests` is a JSONL file. Each line has a string `id` and `messages`; the first user message
  is the request text (the dossier). `eval-requests.jsonl` of the training kit has this shape, and
  so has any `dataset.jsonl` or `train.jsonl` of this repository. Other fields are ignored.
- `answers` is a JSONL file. Each line has the same `id` and a string `answer`: the model's raw
  text, as `generate.py` writes it. An optional `"finished": false` (written by `generate.py` when
  the answer hit `--max-new-tokens`) marks an answer cut off at the length limit. Other fields are
  ignored. When an id appears twice, the last line wins. When the same request text appears under
  two ids, the answer of either is used (the later line of the answers file if both have one).

Both paths are read from the config file's folder, like `games`, and both files must exist. A
replay model cannot have `model`, `extraBody`, `inputPrice` or `outputPrice`. A config whose
models are all replay models needs no `baseURL`. Replay and live models can sit side by side.

For each request the coach is about to send, the comparison looks for a line of the requests file
whose user message is exactly the same text, and returns the stored answer for its id. Nothing is
sent over the network. What this measures, and what it does not:

- The comments: the app reads each answer and checks its moves as it does for a live model. An
  alternative that is not an engine candidate is dropped, and moves nothing backs are counted.
- No response time and no cost: `summary.md` says "answers read from a file" in those places. No
  `requests.jsonl` is written for the model, and the budget ignores it.
- One answer per request: when the coach would ask again (an answer it cannot read, or one that
  names a move nothing backs), it gets the same stored answer. So there is no correction turn, and
  each comment is scored as it was written.
- An answer marked `"finished": false` is read as a live answer cut off at the length limit: the
  app does not accept it as plain prose, so such a comment usually fails. Answers without that
  field are taken as complete. The comparison's `maxOutputTokens` does not apply to stored
  answers: the limit was the one `generate.py` used.
- The request text must match exactly. The dossier holds the engine's figures, so the comparison
  must use the same games and the same engine settings (`depth`, `threads`, `hash`, and the same
  Stockfish) as the run that built the requests file, besides the same dossier version, language
  and reader (`perspective`). Use `threads` 1 on both sides: with more threads the engine's
  figures change from run to run. When no stored answer exists, that comment fails with a message
  that says so, and `summary.md` counts it as failed. The other comments go on. A failed comment
  is looked up again when you run the comparison again, so answers added to the file are picked
  up.

The comparison builds requests in every language of `languages`, for every game, for the reader
set by `perspective`. Limit `games`, `languages`, `plies` and `perspective` to what the requests
file holds. When a request set mixes languages or readers, run one comparison per language and
reader. Game summaries are requested too unless `plies` lists the game. A summary request lists,
next to each key moment, the headline of the comment written in the same run. Those headlines are
the replayed model's own, so they differ from the ones in a requests file made by another model.
A summary request is therefore matched with those notes left out: everything else (the game, the
engine's figures, the language and the reader) must still be the same. The stored summary was
written from the headlines of the requests file, not from the ones of this run. With no stored
summary answer the summary fails like any other request, and the game does not count as finished.

#### Limits

- The automatic checks catch moves a model invented, not wrong judgments. A comment can name only
  real moves and still explain the position badly, so a person has to read the comments to choose
  a model.
- Engine probes are off, so the models are compared as writers working from the dossier alone. A
  model that is good at using the engine tool gets no credit for it here.

### Building a training set

`scripts/harness/dataset.harness.ts` turns many games into a checked training set for the
fine-tuning described in [Using the dataset to fine-tune your own model](#using-the-dataset-to-fine-tune-your-own-model).
One model, the writer, comments chosen moves of every game. Other models, the checkers, read each
comment next to the request it answers and list the claims they find wrong. A comment is kept only
when every checker finds nothing wrong. It is built on the comparison: the same engine files, the
same coach code, the same telemetry and the same budget meter.

```
DATASET_CONFIG=my-dataset.json pnpm run review:dataset
```

Without `DATASET_CONFIG`, or without a Stockfish binary, it is skipped with a message.
`scripts/harness/dataset.example.json` is a starting point; relative paths in the file are read
from the file's own folder. The writer and the checkers are reached through one OpenAI-compatible
endpoint (`baseURL`), with the key rule of the comparison (`apiKeyEnv`, else the placeholder
`proxy-injected`). The key is never printed or written.

| Field              | Default  | Meaning                                                                                                                                     |
| ------------------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `baseURL`          | required | OpenAI-compatible endpoint for the writer and the checkers                                                                                  |
| `apiKeyEnv`        | none     | As in the comparison                                                                                                                        |
| `games`            | required | PGN files and folders, as in the comparison                                                                                                 |
| `out`              | required | Folder for everything the tool writes                                                                                                       |
| `depth`            | `16`     | Depth of the engine pass                                                                                                                    |
| `threads`          | `1`      | Engine threads per Stockfish process                                                                                                        |
| `hash`             | `128`    | Engine hash in MB per Stockfish process                                                                                                     |
| `perspective`      | `both`   | `white`, `black` or `both`, as in the app                                                                                                   |
| `engineProcesses`  | `1`      | Stockfish processes at the same time                                                                                                        |
| `languages`        | required | Language name to weight, e.g. `{ "English": 3, "French": 1 }`. Weights are above 0. Names follow the comparison's rule                      |
| `movesPerGame`     | `8`      | Moves commented per game                                                                                                                    |
| `seed`             | `"1"`    | A string. Changing it changes the moves, the languages and the held-out games                                                               |
| `heldOutShare`     | `0.05`   | Share of the games of each language kept out of `train.jsonl`, from 0 up to (not including) 1                                               |
| `gameRunsInFlight` | `2`      | Game runs of the writer at the same time                                                                                                    |
| `requestsInFlight` | `4`      | Writer requests at the same time inside one game run                                                                                        |
| `maxOutputTokens`  | `1500`   | Cap on the writer's answers, in tokens                                                                                                      |
| `temperature`      | `null`   | Writer sampling temperature; `null` sends none                                                                                              |
| `budget`           | `null`   | Spending cap in dollars for the writer and the checkers together                                                                            |
| `writer`           | required | `label`, `model`, and optionally `extraBody`, `inputPrice`, `outputPrice`, as a model of the comparison                                     |
| `checkers`         | `[]`     | A list of models like the writer, each with an optional `maxOutputTokens` (default `4000`). Labels are unique among the writer and checkers |
| `checksInFlight`   | `4`      | Comments being checked at the same time                                                                                                     |

The config is checked before anything starts, as in the comparison: an unknown field, a bad
label, a reserved `extraBody` field or a bad weight stops the run with one message.

#### The five stages

1. **Engine.** One engine pass per game, stored in `<out>/engine/<game>.json` and reused like the
   comparison's. With `engineProcesses` above 1 the games are dealt to that many Stockfish
   processes, which work at the same time.
2. **Choice.** The moves and the language of every game are chosen and written to
   `<out>/selection.json` (see below). This is a pure function of the config and the engine
   files, so it comes out the same on every run.
3. **Writer.** The writer comments the chosen moves of each game in the game's language, with
   the comparison's coach code: engine probes off, no game summary, up to three rounds for what
   failed. `gameRunsInFlight` game runs go at the same time.
4. **Check.** Each written comment goes through the checkers in the order of the list. A later
   checker sees only the comments the earlier ones passed, so put the cheaper checker first.
   Comments that name a move nothing backs (the app's own check) are rejected at once and never
   sent to a checker. The stage prints a line each time another 100 comments are through their
   checks (each checker that it reached gave a verdict, or one flagged it), with the comments
   done, those flagged in this run by each checker and the money spent so far. A comment left
   without a verdict (budget reached, checker stopped, interrupt, check failed) is not done: the
   last line says how many were not checked in this run.
5. **Assembly.** The output files are built from what is on disk. This also runs after a budget
   stop or an error, and when nothing new was asked.

Each stage prints one line with its counts and the money spent so far; the paths of the output
files come last.

#### How the moves are chosen

Only moves that get a comment in the app are chosen: graded, and not forced. The moves are sorted
into groups by grade: key moves (blunder, mistake, miss), slips (inaccuracy), special moves
(brilliant, great), book moves, and routine moves (best, excellent, good). The places of a game
are handed out by going through this list again and again: key, routine, slip, key, book,
routine, key, special. With 8 places that is 3 key moves, 2 routine, 1 slip, 1 book and 1
special. When a group has fewer moves than places, its spare places go to the groups that still
have moves, tried in the order key, slip, routine, special, book: the first group takes all it
can, then the next. A game with fewer commentable moves than `movesPerGame` gets them all.

Two game files with the same moves (common when PGN collections are merged) would give the same
comments twice, and one copy could land in the training games and the other in the held-out
ones. Only the first by file name is used; the others are left out, with a warning on the
console, and `selection.json` and the manifest list them.

Inside a group the moves are picked at random from a generator seeded with `seed`, the game and
the group, so a run started again picks the same moves. Book moves skip the first move of each
side when the game has another book move, since those repeat from game to game. Routine moves
are spread over the game: they are cut into as many stretches as there are places, and one move
is taken from each, so the opening, the middlegame and the endgame all appear.

Why this way:

- Hard cases are over-represented on purpose. Most moves of a game are routine, but the comments
  that matter most, and that a small model gets wrong most often, are on mistakes and blunders.
- Every grade appears, and so do both kinds of request: key moves, slips and special moves get
  the deep request, book and routine moves the brief one (see [Two tiers](#two-tiers)).
- Each game is written in one language. The languages are handed out to the games by the weights,
  as closely as whole numbers allow, so the same position is not paid for twice.
- The held-out games are chosen per language, from a shuffle seeded with `seed`. The split is by
  game, never by move: moves of one game share the position and the players' style, so a
  held-out move from a game the student trained on would make the held-out set look easier than
  new games are.

A set usually needs both kinds of reader. In the app a review speaks to the player ("you") when
it recognises which side they played, and to a neutral reader otherwise; the request says which.
The tool takes one `perspective` per run. To mix them, split the games over several runs, each
with its own `perspective` and its own `out` folder, and join their `train.jsonl` files and
their `heldout.jsonl` files.

#### What the checkers do, and their limits

A checker receives a fixed set of instructions (the rubric, `checkerRubric` in
`scripts/harness/dataset/checker.ts`, the one place to change it) and one message holding the
request the writer received and the writer's comment. It answers with a JSON list of wrong
claims, each with a quote and the reason. An empty list passes the comment. The answer format is
asked for as a JSON schema; a server that refuses that format gets the same request without it
for the rest of the run.

A failed check (a network error, a server error, an answer cut at the length cap, an answer that
is not the JSON asked for, no answer within the time limit) is tried three times in all, 2 and
then 8 seconds apart. The time limit grows with the checker's `maxOutputTokens`, as the writer's
does (about 3 minutes for 4000 tokens). If all three
fail the comment is "not checked": it is in neither output file and is checked again next run.
An error that a retry cannot fix (a refused key, no credit, an unknown model, a malformed request)
stops that checker for the run, and the manifest says why.

A checker is a model too. It misses some wrong comments and flags some correct ones. Before you
trust a set, take a sample of kept and rejected comments, have people judge them, and see how
often the checker agrees. Two different checkers catch more than one, since they make different
mistakes. The same model may also be listed twice, under two labels: its answers vary from one
request to the next, so two passes catch more wrong comments than one. A second checker costs
less than the first, because it only reads what the first one passed.

#### What is written where

| Path                                           | What                                                                                                                                |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `<out>/engine/<game>.json`                     | The engine analysis of one game, as in the comparison                                                                               |
| `<out>/selection.json`                         | The seed, `movesPerGame`, for each game its language, its chosen plies and whether it is held out, and the games left out as copies |
| `<out>/runs/<writer>/<language>/<game>.json`   | The writer's game run, as in the comparison                                                                                         |
| `<out>/runs/<writer>/<language>/dataset.jsonl` | The writer's requests and answers, in the shape of [The dataset](#the-dataset)                                                      |
| `<out>/runs/<writer>/requests.jsonl`           | One line per writer request, as in the comparison                                                                                   |
| `<out>/checks/<checker>/verdicts.jsonl`        | One line per finished check: id, game, ply, language, the hash of the trained text, the wrong claims and the time                   |
| `<out>/checks/<checker>/requests.jsonl`        | One line per checker request, in the same shape as the writer's                                                                     |
| `<out>/train.jsonl`, `<out>/heldout.jsonl`     | The kept comments of the training games and of the held-out games                                                                   |
| `<out>/rejected.jsonl`                         | The comments written but not kept, with the reason                                                                                  |
| `<out>/manifest.json`, `<out>/summary.md`      | The figures of the set, in JSON and in plain text                                                                                   |

A line of `train.jsonl` or `heldout.jsonl`:

```json
{
  "id": "<gameKey>:<ply>",
  "game": "<game file name>",
  "ply": 23,
  "language": "English",
  "tier": "brief | deep",
  "classification": "mistake",
  "dossierVersion": 3,
  "writer": "<the model id the server reported>",
  "messages": [
    { "role": "system", "content": "<system prompt>" },
    { "role": "user", "content": "<the dossier>" },
    { "role": "assistant", "content": "<the comment as the app keeps it, as JSON>" }
  ]
}
```

The system and user messages are those of the writer's record, unchanged. The assistant message
is not the writer's raw answer but the comment as the app keeps it: the text cleaned and cut to
the app's limits, the alternatives its check removed left out, written as one JSON object with
the keys `headline`, `explanation`, `alternatives` (each a `move` and an `idea`) and `concepts`,
in that order, with each `<` written as `\u003c` (the app cuts reasoning tags such as `<think>`
from an answer before it reads the JSON, so a comment that holds such a tag as text would not
read back otherwise). This is exactly what the checkers read, so nothing is trained on that no checker
saw, and the student learns to answer in the form the app shows. The lines are sorted by game
and ply, so the same files come out of the same results. A line of `rejected.jsonl` has the same
fields plus `reason`: `"unverified"` (the comment names a move nothing backs) or `"flagged"`,
with `checker` (the label) and `wrongClaims` for a flagged one.

The manifest gives the config without the key, the dossier version the code writes now, the games in
all and per language and those left out as copies, the chosen moves, the comments written, failed
and missing, how many of the written and of the kept comments the app tidied (the writer's raw
answer, read as JSON, is not the trained text, or is not plain JSON; whitespace the app collapsed
inside a text, such as a paragraph break, counts too), those rejected as unverified,
per checker the comments checked, passed, flagged and not checked, the comments kept in each file,
the kept and the written comments by language, tier, grade and dossier version, the cost of the
writer and of each checker and in all, the budget and whether it stopped the run, and the writer or
checkers stopped by an error, with the reason. It names games by their file name and holds no PGN
headers.

#### The budget and resuming

`budget` caps the cost of the writer and the checkers together: the sum of `cost` over every
`requests.jsonl` under `<out>/runs/` and `<out>/checks/`, earlier runs included. Once it is
reached no new game run and no new check starts, the files are assembled from what exists, and
the outputs say that the budget stopped the run. Game runs and checks already going finish, so
the final cost can go a little past the cap; a check that needs a retry once the cap is reached
does not send it and stays "not checked". As in the comparison, requests without a known cost
count as 0.

Run the same command again to go on. Engine files are reused, finished game runs are skipped, and
only the missing comments are asked for. A stored verdict is reused when it was given on the same
comment: each verdict holds a hash of the trained text it judged, so a comment that comes out
different when written again is checked again, and one that comes out the same keeps its verdict.
A run with nothing left to do asks for nothing and only assembles the files again. Raise
`budget` after a budget stop and run again. Changing `seed` or `movesPerGame` changes the choice;
comments already written for moves no longer chosen stay in the writer's files but are not used.
Finished game runs are reused even when the dossier code has changed since; the manifest counts
the comments by dossier version, and the summary and the console say when some are older than
what the code writes now. Delete those games' run files to have them written again.

## Privacy

When the coach is on, the moves and positions of the reviewed game, the players' names and
ratings, and the engine's findings are sent to the configured provider (for the OpenAI-compatible
provider, to the address set as base URL). Nothing is sent when the coach is off: the engine runs
on your computer. API keys are stored unencrypted on your computer, like the app's other account
tokens.
