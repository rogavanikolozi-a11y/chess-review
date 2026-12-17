// Stockfish in a Web Worker. One position at a time, fixed depth.
// The worker file is the engine itself (stockfish.js speaks UCI over postMessage).
// It loads the .wasm with the same name from the same folder.

export const ENGINE_URL = 'vendor/stockfish/stockfish-19-lite-single.js';

const START_TIMEOUT_MS = 30000;   // engine download + init
const MOVE_TIMEOUT_MS = 60000;    // one position at depth <= 16 should be far below this

export class EngineError extends Error {
  constructor(message, kind) { super(message); this.kind = kind; } // kind: 'crash' | 'cancel' | 'start'
}

export class Engine {
  constructor(url = ENGINE_URL) {
    this.url = url;
    this.worker = null;
    this.readyPromise = null;
    this.job = null;          // current evaluation
    this.onLine = null;       // handler used while starting
  }

  start() {
    if (this.readyPromise) return this.readyPromise;
    this.readyPromise = new Promise((resolve, reject) => {
      if (typeof Worker === 'undefined' || typeof WebAssembly === 'undefined') {
        reject(new EngineError('This browser cannot run the engine (no Web Worker or WebAssembly support).', 'start'));
        return;
      }
      let w;
      try {
        w = new Worker(this.url);
      } catch (e) {
        reject(new EngineError('Could not start the engine worker: ' + e.message, 'start'));
        return;
      }
      this.worker = w;
      const timer = setTimeout(() => {
        this._fail(new EngineError('The engine did not start within 30 seconds. Check that vendor/stockfish/ is uploaded with both the .js and the .wasm file.', 'start'));
      }, START_TIMEOUT_MS);
      this._startReject = (err) => { clearTimeout(timer); reject(err); };
      this.onLine = (line) => {
        if (line === 'uciok') {
          w.postMessage('setoption name Hash value 16');
          w.postMessage('isready');
        } else if (line === 'readyok') {
          clearTimeout(timer);
          this.onLine = null;
          this._startReject = null;
          resolve();
        }
      };
      w.onmessage = (e) => this._handle(String(e.data));
      w.onerror = (e) => {
        if (e && e.preventDefault) e.preventDefault();
        this._fail(new EngineError('The engine crashed' + (e && e.message ? ': ' + e.message : '.'), 'crash'));
      };
      w.onmessageerror = () => this._fail(new EngineError('The engine sent an unreadable message.', 'crash'));
      w.postMessage('uci');
    });
    // let a later call retry after a failure
    this.readyPromise.catch(() => {});
    return this.readyPromise;
  }

  _handle(line) {
    if (this.onLine) { this.onLine(line); return; }
    const job = this.job;
    if (!job) return;
    if (line.startsWith('info ') && line.includes(' score ')) {
      if (/ multipv (?!1 )\d+/.test(line)) return;
      const depth = +(/ depth (\d+)/.exec(line) || [])[1];
      const m = / score (cp|mate) (-?\d+)( lowerbound| upperbound)?/.exec(line);
      if (!m) return;
      const pvm = / pv (.+)$/.exec(line);
      const info = {
        depth,
        score: m[1] === 'cp' ? { cp: +m[2] } : { mate: +m[2] },
        bound: !!m[3],
        pv: pvm ? pvm[1].trim().split(/\s+/) : [],
      };
      // prefer exact scores; a bound line only replaces another bound line
      if (!job.last || !info.bound || job.last.bound) job.last = info;
    } else if (line.startsWith('bestmove')) {
      const best = line.split(/\s+/)[1];
      clearTimeout(job.timer);
      this.job = null;
      const last = job.last || { depth: 0, score: { cp: 0 }, pv: [] };
      job.resolve({
        best: best && best !== '(none)' ? best : null,
        score: last.score,
        depth: last.depth,
        pv: last.pv,
      });
    }
  }

  _fail(err) {
    if (this._startReject) {
      if (err.kind === 'crash') err = new EngineError('Could not load the engine from ' + this.url.replace(/[^/]+$/, '') + '. Check that both the .js and the .wasm file are uploaded there.', 'start');
      this._startReject(err);
      this._startReject = null;
    }
    if (this.job) { clearTimeout(this.job.timer); this.job.reject(err); this.job = null; }
    if (this.worker) { try { this.worker.terminate(); } catch (_) {} }
    this.worker = null;
    this.readyPromise = null;
    this.onLine = null;
  }

  /** Evaluate a FEN. Score is from the side to move's point of view. */
  async evaluate(fen, depth, newGame = false) {
    await this.start();
    if (this.job) throw new Error('Engine busy');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._fail(new EngineError('The engine stopped responding.', 'crash'));
      }, MOVE_TIMEOUT_MS);
      this.job = { resolve, reject, timer, last: null };
      if (newGame) this.worker.postMessage('ucinewgame');
      this.worker.postMessage('position fen ' + fen);
      this.worker.postMessage('go depth ' + depth);
    });
  }

  /** Stop at once. Terminating is the only reliable way to stop a WASM search mid-way. */
  cancel() {
    this._fail(new EngineError('Cancelled', 'cancel'));
  }
}
