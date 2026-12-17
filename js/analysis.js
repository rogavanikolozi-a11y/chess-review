// Game parsing, per-move engine analysis and weak-spot extraction.
import { Chess } from '../vendor/chessjs/chess.js';

export const CAP = 1000;            // centipawn cap; mate scores count as +/-CAP
export const MIN_MOVES = 8;         // skip games shorter than this (full moves)
export const SWING = 150;           // "eval swings against me" threshold
export const TP_FRACTION = 0.2;     // time pressure: under 20% of starting time left
export const ANALYSIS_VERSION = 3;  // bump to invalidate cached analysis

export const VALUE = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };

// ---------- game metadata ----------

export function parseTimeControl(tc) {
  // "600", "600+5", "1/86400" (daily)
  if (!tc || tc.includes('/')) return { base: null, inc: 0 };
  const [b, i] = tc.split('+');
  const base = parseInt(b, 10);
  return { base: Number.isFinite(base) && base > 0 ? base : null, inc: parseInt(i || '0', 10) || 0 };
}

export function openingFromUrl(url) {
  if (!url) return { name: 'Unknown opening', family: 'Unknown opening' };
  const slug = decodeURIComponent(url.split('/openings/')[1] || '').replace(/\?.*$/, '');
  if (!slug) return { name: 'Unknown opening', family: 'Unknown opening' };
  const words = slug.split('-');
  // drop move-sequence tails like "3.d4" or "2...Nc6"
  const nameWords = [];
  for (const w of words) {
    if (/^\d+\./.test(w) || /^\d+$/.test(w)) break;
    nameWords.push(w);
  }
  const name = nameWords.join(' ').replace(/\s+with\s*$/i, '').trim() || 'Unknown opening';
  const stop = ['Defense', 'Defence', 'Opening', 'Game', 'Gambit', 'Attack', 'System', 'Countergambit'];
  let family = [];
  for (const w of nameWords) {
    family.push(w);
    if (stop.includes(w)) break;
  }
  if (family.length === nameWords.length && family.length > 2) family = family.slice(0, 2);
  return { name, family: family.join(' ') || name };
}

const DRAW_RESULTS = ['agreed', 'repetition', 'stalemate', 'insufficient', '50move', 'timevsinsufficient'];

export function parseClocks(pgn) {
  const out = [];
  const re = /\[%clk\s+(\d+):(\d+):(\d+(?:\.\d+)?)\]/g;
  let m;
  while ((m = re.exec(pgn))) out.push(+m[1] * 3600 + +m[2] * 60 + parseFloat(m[3]));
  return out;
}

/** Turn a Chess.com game JSON into what the page needs. Returns null for games we cannot read. */
export function parseGame(g, username) {
  const u = username.toLowerCase();
  const white = (g.white && g.white.username || '').toLowerCase() === u;
  const black = (g.black && g.black.username || '').toLowerCase() === u;
  if (!white && !black) return null;
  if (g.rules && g.rules !== 'chess') return null;
  const me = white ? g.white : g.black;
  const opp = white ? g.black : g.white;
  const color = white ? 'w' : 'b';
  let outcome = 'draw';
  if (me.result === 'win') outcome = 'win';
  else if (!DRAW_RESULTS.includes(me.result)) outcome = 'loss';

  const ecoUrl = g.eco || (/\[ECOUrl "([^"]+)"\]/.exec(g.pgn || '') || [])[1];
  const opening = openingFromUrl(ecoUrl);
  const tc = parseTimeControl(g.time_control);
  return {
    url: g.url,
    endTime: g.end_time,
    timeClass: g.time_class,
    timeControl: g.time_control,
    base: tc.base,
    inc: tc.inc,
    rated: g.rated,
    color,
    myResult: me.result,
    oppResult: opp.result,
    outcome,
    lossReason: outcome === 'loss' ? me.result : null,
    myRating: me.rating,
    oppRating: opp.rating,
    oppName: opp.username,
    opening: opening.name,
    openingFamily: opening.family,
    pgn: g.pgn || '',
    initialSetup: g.initial_setup,
  };
}

/** Replay the PGN. Adds plies (with FENs and clocks) and the full move count. */
export function replay(meta) {
  if (meta.plies) return meta;
  const chess = new Chess();
  try {
    chess.loadPgn(meta.pgn);
  } catch (e) {
    meta.plies = [];
    meta.fullMoves = 0;
    meta.parseError = e.message;
    return meta;
  }
  const hist = chess.history({ verbose: true });
  const clocks = parseClocks(meta.pgn);
  const haveClocks = clocks.length === hist.length;
  meta.plies = hist.map((m, i) => ({
    san: m.san,
    uci: m.from + m.to + (m.promotion || ''),
    from: m.from,
    to: m.to,
    color: m.color,
    piece: m.piece,
    captured: m.captured || null,
    before: m.before,
    after: m.after,
    clk: haveClocks ? clocks[i] : null,
    moveNo: Math.floor(i / 2) + 1,
  }));
  meta.hasClock = haveClocks && meta.base != null;
  meta.fullMoves = Math.ceil(hist.length / 2);
  return meta;
}

export function isSkippable(meta) {
  if (meta.myResult === 'abandoned' || meta.oppResult === 'abandoned') return 'abandoned';
  replay(meta);
  if (meta.fullMoves < MIN_MOVES) return 'short';
  return null;
}

// ---------- scores ----------

/** Score from the side-to-move's view as capped centipawns. */
export function toCp(score) {
  if (!score) return 0;
  if (score.mate !== undefined) {
    if (score.mate > 0) return CAP;
    return -CAP; // mate <= 0: side to move gets mated
  }
  return Math.max(-CAP, Math.min(CAP, score.cp));
}

/** Negate a score object (switch point of view). */
export function negate(score) {
  if (!score) return score;
  if (score.mate !== undefined) return { mate: -score.mate };
  return { cp: -score.cp };
}

export function phaseOf(moveNo) {
  if (moveNo <= 12) return 'opening';
  if (moveNo <= 30) return 'middlegame';
  return 'endgame';
}

export function classify(loss) {
  if (loss >= 250) return 'blunder';
  if (loss >= 100) return 'mistake';
  if (loss >= 50) return 'inaccuracy';
  return 'ok';
}

function terminalResult(fen) {
  const c = new Chess(fen);
  if (c.isCheckmate()) return { best: null, score: { mate: 0 }, depth: 0, pv: [] };
  if (c.isStalemate() || c.isInsufficientMaterial()) return { best: null, score: { cp: 0 }, depth: 0, pv: [] };
  return null;
}

function uciToMove(fen, uci) {
  if (!uci) return null;
  try {
    const c = new Chess(fen);
    const m = c.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || 'q' });
    return m ? { uci, san: m.san, from: m.from, to: m.to, captured: m.captured || null, piece: m.piece, after: m.after } : null;
  } catch (_) {
    return null;
  }
}

// ---------- themes (heuristics) ----------

export const THEMES = {
  'hung a piece': { kind: 'guess', text: 'After your move a piece of yours (3+ points) stood on an attacked square with no defender, or was attacked by a cheaper piece.' },
  'missed a capture': { kind: 'guess', text: 'The engine\u2019s move was a capture and yours was not.' },
  'missed mate': { kind: 'engine', text: 'The engine saw a forced mate for you before your move, and your move lost it.' },
  'missed check': { kind: 'guess', text: 'The engine\u2019s move gave check and yours did not.' },
  'allowed mate': { kind: 'engine', text: 'After your move the opponent had a forced mate.' },
  'king safety': { kind: 'guess', text: 'You allowed a forced mate, pushed a pawn in front of your castled king, or walked your king off the back rank with queens on (not counted in the endgame).' },
  'endgame': { kind: 'guess', text: 'Move 31 or later, or queens off with little material left.' },
  'time trouble': { kind: 'clock', text: 'Under 20% of your starting time was left on your clock.' },
};

function materialNoKingPawn(board, color) {
  let s = 0;
  for (const row of board) for (const p of row) if (p && p.color === color && p.type !== 'k' && p.type !== 'p') s += VALUE[p.type];
  return s;
}

function findKing(board, color) {
  for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) {
    const p = board[r][f];
    if (p && p.type === 'k' && p.color === color) return { file: f, rank: 8 - r };
  }
  return null;
}

function hangingPieces(c, color) {
  // squares of my pieces worth 3+ that are attacked and either undefended or attacked by a cheaper piece
  const opp = color === 'w' ? 'b' : 'w';
  const out = [];
  const board = c.board();
  for (const row of board) for (const p of row) {
    if (!p || p.color !== color || VALUE[p.type] < 3) continue;
    const attackers = c.attackers(p.square, opp);
    if (!attackers.length) continue;
    const defenders = c.attackers(p.square, color);
    const cheapest = Math.min(...attackers.map((s) => VALUE[c.get(s).type] || 0));
    if (!defenders.length || cheapest < VALUE[p.type]) out.push(p.square);
  }
  return out;
}

export function tagSpot(spot, ply, beforeRes, afterRes) {
  const tags = [];
  const me = spot.color;
  const before = new Chess(spot.fen);
  const after = new Chess(ply.after);

  // hung a piece: the moved piece, or another piece that was safe before and is not now
  const hangingAfter = hangingPieces(after, me);
  const hangingBefore = new Set(hangingPieces(before, me));
  const capturedValue = ply.captured ? VALUE[ply.captured] : 0;
  const movedValue = VALUE[ply.piece];
  const movedHangs = hangingAfter.includes(ply.to) && capturedValue < movedValue;
  const newHang = hangingAfter.some((sq) => sq !== ply.to && !hangingBefore.has(sq));
  if (movedHangs || newHang) tags.push('hung a piece');

  const best = spot.best;
  if (best && best.captured && !ply.captured) tags.push('missed a capture');
  if (beforeRes.score.mate !== undefined && beforeRes.score.mate > 0 &&
      !(afterRes.score.mate !== undefined && afterRes.score.mate < 0)) tags.push('missed mate');
  else if (best && /[+#]/.test(best.san) && !/[+#]/.test(ply.san)) tags.push('missed check');

  const allowedMate = afterRes.score.mate !== undefined && afterRes.score.mate > 0;
  if (allowedMate) tags.push('allowed mate');

  // king safety (outside the endgame)
  const king = findKing(before.board(), me);
  let ks = allowedMate;
  const queensOn = /[qQ]/.test(spot.fen.split(' ')[0]);
  if (king && spot.phase !== 'endgame') {
    const backRank = me === 'w' ? 1 : 8;
    const nearBack = me === 'w' ? [1, 2] : [8, 7];
    const castledSide = king.file <= 2 || king.file >= 5;
    // pushing a pawn in front of a castled king (not a capture)
    if (ply.piece === 'p' && !ply.captured && castledSide && nearBack.includes(king.rank)) {
      const f = ply.from.charCodeAt(0) - 97;
      if (Math.abs(f - king.file) <= 1) ks = true;
    }
    // walking the king off the back rank with queens on
    if (ply.piece === 'k' && !/O-O/.test(ply.san) && queensOn && +ply.to[1] !== backRank) ks = true;
  }
  if (ks) tags.push('king safety');

  const b = before.board();
  const noQueens = !/[qQ]/.test(spot.fen.split(' ')[0]);
  if (spot.phase === 'endgame' || (noQueens && materialNoKingPawn(b, 'w') <= 13 && materialNoKingPawn(b, 'b') <= 13)) tags.push('endgame');
  if (spot.timePressure) tags.push('time trouble');
  return tags;
}

// ---------- engine analysis of one game ----------

/**
 * Analyse my moves in one game.
 * engine.evaluate(fen, depth, newGame) -> {best, score, pv}
 * onStep(done, total) is called after every engine call.
 * shouldStop() lets the caller cancel between positions.
 */
export async function analyseGame(meta, engine, depth, onStep = () => {}) {
  replay(meta);
  const myPlies = meta.plies.map((p, i) => ({ p, i })).filter(({ p }) => p.color === meta.color);
  const total = myPlies.length * 2;
  let done = 0;
  const cache = new Map();
  let first = true;
  async function evalFen(fen) {
    if (cache.has(fen)) return cache.get(fen);
    let r = terminalResult(fen);
    if (!r) { r = await engine.evaluate(fen, depth, first); first = false; }
    cache.set(fen, r);
    return r;
  }

  const moves = [];
  const spots = [];
  let firstSwing = null;
  for (const { p, i } of myPlies) {
    const beforeRes = await evalFen(p.before);
    onStep(++done, total);
    const afterRes = await evalFen(p.after);
    onStep(++done, total);

    const evBefore = toCp(beforeRes.score);            // me to move
    const evAfter = -toCp(afterRes.score);             // opponent to move, flip
    let loss = Math.max(0, evBefore - evAfter);
    if (beforeRes.best === p.uci) loss = 0;            // played the engine move; ignore depth noise
    const cls = classify(loss);
    const phase = phaseOf(p.moveNo);
    const timePressure = meta.hasClock && p.clk != null && p.clk < TP_FRACTION * meta.base;
    const rec = { ply: i, moveNo: p.moveNo, san: p.san, loss, cls, phase, timePressure, evBefore, evAfter };
    moves.push(rec);
    if (firstSwing === null && loss >= SWING) firstSwing = p.moveNo;

    if (cls === 'mistake' || cls === 'blunder') {
      const best = uciToMove(p.before, beforeRes.best);
      const spot = {
        id: meta.url + '#' + i,
        gameUrl: meta.url,
        fen: p.before,
        color: meta.color,
        played: { uci: p.uci, san: p.san, from: p.from, to: p.to },
        best: best ? { uci: best.uci, san: best.san, from: best.from, to: best.to, captured: best.captured } : null,
        bestLine: beforeRes.pv.slice(0, 6),
        replyLine: afterRes.pv.slice(0, 4),
        scoreBefore: beforeRes.score,                 // my view
        scoreAfter: negate(afterRes.score),           // my view
        evalBefore: evBefore,
        evalAfter: evAfter,
        loss,
        cls,
        opening: meta.opening,
        openingFamily: meta.openingFamily,
        moveNo: p.moveNo,
        phase,
        timePressure,
        clk: p.clk,
        base: meta.base,
        timeClass: meta.timeClass,
        endTime: meta.endTime,
        outcome: meta.outcome,
        oppName: meta.oppName,
      };
      spot.tags = tagSpot(spot, p, beforeRes, afterRes);
      spots.push(spot);
    }
  }
  return {
    v: ANALYSIS_VERSION,
    url: meta.url,
    depth,
    moves,
    spots,
    firstSwing,
    hasClock: meta.hasClock,
  };
}

/** Evaluate a single candidate move in practice mode. Returns loss in cp versus evBefore. */
export async function scoreCandidate(engine, fen, uci, depth, evBefore) {
  const m = uciToMove(fen, uci);
  if (!m) return null;
  let r = terminalResult(m.after);
  if (!r) r = await engine.evaluate(m.after, depth, false);
  const ev = -toCp(r.score);
  return { san: m.san, loss: Math.max(0, evBefore - ev), eval: ev };
}

export { uciToMove };
