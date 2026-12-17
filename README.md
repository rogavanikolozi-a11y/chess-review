# chess-review

A static page that reviews my Chess.com games (user `ishowrogavaa`) with Stockfish in the browser: win rate by opening, how I lose, when losses go wrong, errors by phase and under time pressure, a board and collection of my weak positions, practice mode, and one thing to work on this week.

No backend, no build step, no API keys. Games come from the Chess.com public API; the engine runs in a Web Worker on the visitor's device.

## Run locally

```bash
python3 -m http.server 8000
```

Then open http://localhost:8000/chess.html. Opening the file straight from disk does not work (browsers block the worker and the modules).

## Files

- `chess.html`, `css/chess.css`
- `js/app.js` page controller and cards, `js/engine.js` Stockfish worker wrapper, `js/analysis.js` per-move analysis and theme tags, `js/trainer.js` board view, collection and practice, `js/board.js` SVG board, `js/api.js` Chess.com API, `js/db.js` IndexedDB cache
- `vendor/stockfish/` Stockfish.js 19.0.2 lite single-threaded (npm `stockfish`), GPL-3.0
- `vendor/chessjs/` chess.js 1.4.0, BSD-2
- `vendor/pieces/standard.svg` Cburnett pieces via cm-chessboard, CC BY-SA 3.0

## Notes

- Analysis is cached per browser in IndexedDB (key: game URL + depth). Fixed/ignored marks and the practice score are in localStorage.
- Tags marked `*` on the page (hung a piece, missed a capture, missed check, king safety, endgame) are heuristic guesses.
