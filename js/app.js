// Page controller: load games, run the engine, render cards.
import * as db from './db.js';
import { collectGames, ApiError } from './api.js';
import { Engine, EngineError } from './engine.js';
import { parseGame, isSkippable, analyseGame, ANALYSIS_VERSION, THEMES } from './analysis.js';
import { loadPieces } from './board.js';
import { Trainer, pawns, moveBucket } from './trainer.js';

window.__chessAppLoaded = true;
const $ = (id) => document.getElementById(id);
const LS_SETTINGS = 'cws-settings';
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pct = (a, b) => (b ? Math.round((100 * a) / b) : 0);

const state = {
  running: false,
  cancelled: false,
  engine: null,
  practiceEngine: null,
  games: [],        // parsed metas
  analyses: new Map(), // url -> analysis
  depth: 12,
  settings: null,
};

// ---------- messages ----------

function showMessage(html, kind = 'error') {
  const m = $('message');
  m.className = 'message ' + kind;
  m.innerHTML = html;
  m.hidden = false;
}
function clearMessage() { $('message').hidden = true; }
function setStatus(text) { $('status').textContent = text; }

// ---------- settings ----------

function readSettings() {
  return {
    user: $('c-user').value.trim(),
    tc: $('c-tc').value,
    count: +$('c-count').value,
    months: +$('c-months').value,
    depth: +$('c-depth').value,
  };
}
function restoreSettings() {
  let s = null;
  try { s = JSON.parse(localStorage.getItem(LS_SETTINGS)); } catch (_) {}
  const q = new URLSearchParams(location.search);
  s = s || {};
  if (q.get('user')) s.user = q.get('user');
  if (s.user) $('c-user').value = s.user;
  if (s.tc) $('c-tc').value = s.tc;
  if (s.count) $('c-count').value = String(s.count);
  if (s.months) $('c-months').value = String(s.months);
  if (s.depth) $('c-depth').value = String(Math.min(16, Math.max(10, s.depth)));
  $('c-depth-out').textContent = $('c-depth').value;
}

// ---------- engines ----------

function getEngine() {
  if (!state.engine) state.engine = new Engine();
  return state.engine;
}
async function getPracticeEngine() {
  if (!state.practiceEngine) state.practiceEngine = new Engine();
  await state.practiceEngine.start();
  return state.practiceEngine;
}

// ---------- main flow ----------

async function run(e) {
  if (e) e.preventDefault();
  if (state.running) return;
  const s = readSettings();
  if (!s.user) { showMessage('Enter a Chess.com username.'); return; }
  try { localStorage.setItem(LS_SETTINGS, JSON.stringify(s)); } catch (_) {}
  state.settings = s;
  state.depth = s.depth;
  trainer.depth = s.depth;
  clearMessage();
  state.running = true;
  state.cancelled = false;
  state.gaveUp = false;
  $('c-go').disabled = true;
  $('c-cancel').hidden = false;
  $('progress').hidden = false;
  setProgress(0, 'Loading games from Chess.com\u2026');
  const warnings = [];

  // 1. games
  let skipped = { abandoned: 0, short: 0 };
  let result;
  try {
    result = await collectGames({
      username: s.user, timeClass: s.tc, count: s.count, months: s.months,
      filterFn: (g) => {
        const meta = parseGame(g, s.user);
        if (!meta) return false;
        const why = isSkippable(meta);
        if (why) { skipped[why]++; return false; }
        g.__meta = meta;
        return true;
      },
      onStatus: (t) => setProgress(0, t),
    });
  } catch (err) {
    finish();
    if (err instanceof ApiError && err.kind === 'user') showMessage(esc(err.message));
    else showMessage('Could not load games from Chess.com. ' + esc(err.message || '') + ' <button type="button" class="linklike" id="retry">Try again</button>');
    const r = $('retry'); if (r) r.onclick = run;
    return;
  }
  if (state.cancelled) { finish(); setStatus('Cancelled.'); return; }
  if (result.failedMonths.length) warnings.push(`Could not load ${result.failedMonths.length === 1 ? 'the month' : 'these months'} ${result.failedMonths.join(', ')} from Chess.com. Results below leave ${result.failedMonths.length === 1 ? 'it' : 'them'} out; run again later to fill the gap.`);
  state.games = result.games.map((g) => g.__meta);
  if (!state.games.length) {
    finish();
    showMessage(result.noGames
      ? `${esc(s.user)} has no games on Chess.com.`
      : `No ${s.tc === 'all' ? '' : esc(s.tc) + ' '}games of 8+ moves in the last ${s.months} months for ${esc(s.user)}. Try another time control or a longer period.`, 'info');
    $('results').hidden = true;
    return;
  }
  const skippedTxt = skipped.abandoned + skipped.short ? ` Skipped ${skipped.abandoned} abandoned and ${skipped.short} games under 8 moves.` : '';
  if (state.games.length < s.count) warnings.push(`Only ${state.games.length} ${s.tc === 'all' ? '' : s.tc + ' '}games in the last ${s.months} months (asked for ${s.count}).`);
  if (warnings.length) showMessage(warnings.map(esc).join('<br>'), 'warn');

  // 2. cached analyses
  state.analyses = new Map();
  const todo = [];
  for (const g of state.games) {
    const cached = await db.get('analysis', g.url + '|d' + s.depth);
    if (cached && cached.v === ANALYSIS_VERSION) state.analyses.set(g.url, cached);
    else todo.push(g);
  }
  $('results').hidden = false;
  renderAll();
  const cachedN = state.games.length - todo.length;
  setStatus(`${state.games.length} games loaded.${skippedTxt} ${cachedN} already analysed at depth ${s.depth}, ${todo.length} to go.`);

  // 3. engine
  if (todo.length) {
    const engine = getEngine();
    setProgress(0, 'Starting the engine\u2026');
    try {
      await engine.start();
    } catch (err) {
      finish();
      showMessage('The chess engine could not start: ' + esc(err.message) + ' The cards that do not need the engine are shown below.');
      return;
    }
    const t0 = performance.now();
    let positionsDone = 0;
    let lastRender = 0;
    let failedInRow = 0;
    let failedTotal = 0;
    for (let gi = 0; gi < todo.length; gi++) {
      if (state.cancelled) break;
      const g = todo[gi];
      let analysis = null;
      for (let attempt = 0; attempt < 2 && !analysis && !state.cancelled; attempt++) {
        try {
          analysis = await analyseGame(g, engine, s.depth, (done, total) => {
            if (done === total) positionsDone += total;
            const frac = (gi + done / total) / todo.length;
            const elapsed = (performance.now() - t0) / 1000;
            const eta = frac > 0.01 ? elapsed / frac - elapsed : null;
            setProgress(frac, `Game ${gi + 1} of ${todo.length}: position ${done} of ${total}` + (eta != null ? ` \u00b7 about ${fmtEta(eta)} left` : ''));
          });
        } catch (err) {
          if (err instanceof EngineError && err.kind === 'cancel') break;
          if (attempt === 1) {
            failedInRow++;
            failedTotal++;
            if (failedInRow >= 3) {
              state.gaveUp = true;
              warnings.push(`The engine crashed on ${failedInRow} games in a row, so analysis stopped (last error: ${err.message}). Results below use the ${state.analyses.size} games analysed so far. Reload the page to try again; if it keeps happening, try a lower depth or another browser.`);
            }
          }
          // the engine terminates itself on a crash; evaluate() restarts it
        }
      }
      if (state.gaveUp) break;
      if (analysis) {
        failedInRow = 0;
        state.analyses.set(g.url, analysis);
        await db.put('analysis', g.url + '|d' + s.depth, analysis);
      }
      if (performance.now() - lastRender > 2500 || gi === todo.length - 1) {
        renderAll();
        lastRender = performance.now();
      }
    }
    if (failedTotal && !state.gaveUp) warnings.push(`The engine crashed on ${failedTotal} game${failedTotal === 1 ? '' : 's'}, which ${failedTotal === 1 ? 'was' : 'were'} skipped. Run Analyse again to retry ${failedTotal === 1 ? 'it' : 'them'}.`);
    if (failedTotal) showMessage(warnings.map(esc).join('<br>'), state.gaveUp ? 'error' : 'warn');
  }
  const n = state.analyses.size;
  finish();
  renderAll();
  if (state.gaveUp) setStatus(`Stopped: the engine kept crashing. ${n} of ${state.games.length} games are analysed.`);
  else if (state.cancelled) setStatus(`Stopped. ${n} of ${state.games.length} games are analysed; the cards use those. Press Analyse to continue where it stopped.`);
  else setStatus(`Done. ${n} of ${state.games.length} games analysed at depth ${s.depth}.${skippedTxt}`);
}

function finish() {
  state.running = false;
  $('c-go').disabled = false;
  $('c-cancel').hidden = true;
  $('progress').hidden = true;
}

function cancel() {
  state.cancelled = true;
  if (state.engine) state.engine.cancel();
  setProgress(0, 'Stopping\u2026');
}

function setProgress(frac, text) {
  const p = Math.max(0, Math.min(100, Math.round(frac * 100)));
  $('p-fill').style.width = p + '%';
  document.querySelector('.bar').setAttribute('aria-valuenow', p);
  $('p-text').textContent = text;
}
function fmtEta(sec) {
  if (sec < 60) return Math.max(1, Math.round(sec)) + ' s';
  return Math.round(sec / 60) + ' min';
}

// ---------- cards ----------

function renderAll() {
  const games = state.games;
  renderOverview(games);
  renderOpenings(games);
  renderHowLose(games);
  renderLossEnd(games);
  const analysed = games.filter((g) => state.analyses.has(g.url));
  renderPhases(analysed);
  renderTimePressure(analysed);
  const spots = [];
  for (const g of analysed) for (const sp of state.analyses.get(g.url).spots) spots.push(sp);
  trainer.setSpots(spots, state.depth);
  renderFocus(analysed, spots);
}

function bar(fracs, cls = []) {
  return `<span class="hbar">${fracs.map((f, i) => `<span class="${cls[i] || ''}" style="width:${(f * 100).toFixed(1)}%"></span>`).join('')}</span>`;
}

function renderOverview(games) {
  const w = games.filter((g) => g.outcome === 'win').length;
  const l = games.filter((g) => g.outcome === 'loss').length;
  const d = games.length - w - l;
  const sorted = [...games].sort((a, b) => a.endTime - b.endTime);
  const r0 = sorted[0] && sorted[0].myRating;
  const r1 = sorted.length && sorted[sorted.length - 1].myRating;
  const analysed = games.filter((g) => state.analyses.has(g.url));
  let moves = 0, lossSum = 0, mist = 0, blun = 0;
  for (const g of analysed) for (const m of state.analyses.get(g.url).moves) {
    moves++; lossSum += Math.min(m.loss, 1000);
    if (m.cls === 'mistake') mist++;
    if (m.cls === 'blunder') blun++;
  }
  const from = sorted[0] ? new Date(sorted[0].endTime * 1000).toISOString().slice(0, 10) : '';
  const to = sorted.length ? new Date(sorted[sorted.length - 1].endTime * 1000).toISOString().slice(0, 10) : '';
  $('overview').innerHTML = `
    <div class="stats">
      <div><b>${games.length}</b><span>games</span></div>
      <div><b>${pct(w, games.length)}%</b><span>won (${w}-${d}-${l})</span></div>
      <div><b>${r1 || '?'}</b><span>rating now${r0 && r1 ? ` (${r1 - r0 >= 0 ? '+' : ''}${r1 - r0})` : ''}</span></div>
    </div>
    <p>${bar([w / games.length, d / games.length, l / games.length], ['c-win', 'c-draw', 'c-loss'])}</p>
    <p class="muted small">${esc(from)} to ${esc(to)}. Win / draw / loss.</p>
    ${analysed.length ? `<div class="stats">
      <div><b>${analysed.length}</b><span>analysed</span></div>
      <div><b>${moves ? Math.round(lossSum / moves) : 0}</b><span>avg loss per move (cp)</span></div>
      <div><b>${(blun / analysed.length).toFixed(1)}</b><span>blunders per game</span></div>
    </div><p class="muted small">${mist} mistakes and ${blun} blunders in ${moves} of my moves. Mate scores are capped at 10 pawns.</p>` : ''}`;
}

function renderOpenings(games) {
  const m = new Map();
  for (const g of games) {
    const k = g.openingFamily + '|' + g.color;
    if (!m.has(k)) m.set(k, { name: g.openingFamily, color: g.color, w: 0, d: 0, l: 0 });
    const r = m.get(k);
    r[g.outcome[0]]++;
  }
  const rows = [...m.values()].map((r) => ({ ...r, n: r.w + r.d + r.l })).filter((r) => r.n >= 2).sort((a, b) => b.n - a.n).slice(0, 12);
  if (!rows.length) { $('openings').innerHTML = '<p class="muted">Not enough games per opening.</p>'; return; }
  $('openings').innerHTML = `<table class="tbl"><thead><tr><th>Opening</th><th>Games</th><th>Won</th><th class="hide-sm">W / D / L</th></tr></thead><tbody>${rows.map((r) => `
    <tr><td>${esc(r.name)} <span class="muted small">${r.color === 'w' ? 'White' : 'Black'}</span></td><td>${r.n}</td>
    <td><b>${pct(r.w, r.n)}%</b></td><td class="hide-sm">${bar([r.w / r.n, r.d / r.n, r.l / r.n], ['c-win', 'c-draw', 'c-loss'])}</td></tr>`).join('')}</tbody></table>
    <p class="muted small">Openings with 2+ games, split by my colour. Names from Chess.com, cut to the main line.</p>`;
}

const LOSS_LABEL = { checkmated: 'Checkmated', resigned: 'Resigned', timeout: 'Lost on time', abandoned: 'Abandoned', lose: 'Other', kingofthehill: 'Other', threecheck: 'Other', bughousepartnerlose: 'Other' };

function renderHowLose(games) {
  const losses = games.filter((g) => g.outcome === 'loss');
  if (!losses.length) { $('howlose').innerHTML = '<p>No losses in this set.</p>'; return; }
  const m = new Map();
  for (const g of losses) { const k = LOSS_LABEL[g.lossReason] || 'Other'; m.set(k, (m.get(k) || 0) + 1); }
  const rows = [...m.entries()].sort((a, b) => b[1] - a[1]);
  const max = rows[0][1];
  $('howlose').innerHTML = `<table class="tbl"><tbody>${rows.map(([k, n]) => `<tr><td>${k}</td><td>${n}</td><td>${pct(n, losses.length)}%</td><td class="w50">${bar([n / max], ['c-loss'])}</td></tr>`).join('')}</tbody></table>
    <p class="muted small">${losses.length} losses.</p>`;
}

const BUCKETS = [[8, 15], [16, 20], [21, 25], [26, 30], [31, 40], [41, 50], [51, 999]];

function renderLossEnd(games) {
  const losses = games.filter((g) => g.outcome === 'loss');
  if (!losses.length) { $('lossend').innerHTML = '<p>No losses in this set.</p>'; return; }
  const end = BUCKETS.map(() => 0);
  const turn = BUCKETS.map(() => 0);
  const ends = [];
  const turns = [];
  let analysedLosses = 0;
  let noSwing = 0;
  for (const g of losses) {
    const bi = BUCKETS.findIndex(([a, b]) => g.fullMoves >= a && g.fullMoves <= b);
    if (bi >= 0) end[bi]++;
    ends.push(g.fullMoves);
    const a = state.analyses.get(g.url);
    if (a) {
      analysedLosses++;
      if (a.firstSwing) {
        turns.push(a.firstSwing);
        const ti = BUCKETS.findIndex(([x, y]) => a.firstSwing <= y);
        turn[Math.max(0, ti)]++;
      } else noSwing++;
    }
  }
  const max = Math.max(...end, ...turn, 1);
  const med = (arr) => { if (!arr.length) return null; const s = [...arr].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
  const label = ([a, b]) => (b === 999 ? `${a}+` : a === 8 ? `\u2264${b}` : `${a}\u2013${b}`);
  $('lossend').innerHTML = `
    <div class="legend"><span><i class="c-loss"></i>game ended</span>${analysedLosses ? '<span><i class="c-turn"></i>first drop of 1.5+ pawns by me</span>' : ''}</div>
    <table class="tbl compact"><thead><tr><th>Moves</th><th></th><th class="num">Ended${analysedLosses ? ' / turned' : ''}</th></tr></thead><tbody>${BUCKETS.map((b, i) => `<tr><td class="nowrap">${label(b)}</td>
      <td class="w60">${bar([end[i] / max], ['c-loss'])}${analysedLosses ? bar([turn[i] / max], ['c-turn']) : ''}</td>
      <td class="num">${end[i]}${analysedLosses ? ` / ${turn[i]}` : ''}</td></tr>`).join('')}</tbody></table>
    <p>Median loss ends on move <b>${med(ends)}</b>.${turns.length ? ` In analysed losses, my first move that dropped 1.5+ pawns came at move <b>${med(turns)}</b> (median), about ${Math.max(0, med(ends) - med(turns))} moves before the end.` : ''}</p>
    ${noSwing ? `<p class="muted small">${noSwing} analysed loss${noSwing === 1 ? '' : 'es'} had no single 1.5-pawn drop: lost slowly or on time.</p>` : ''}`;
}

function errorStats(moves) {
  const n = moves.length;
  const c = { inaccuracy: 0, mistake: 0, blunder: 0 };
  let loss = 0;
  for (const m of moves) { if (c[m.cls] !== undefined) c[m.cls]++; loss += Math.min(m.loss, 1000); }
  return { n, ...c, errs: c.mistake + c.blunder, per100: n ? (100 * (c.mistake + c.blunder)) / n : 0, acpl: n ? loss / n : 0 };
}

function renderPhases(analysed) {
  if (!analysed.length) { $('phases').innerHTML = `<p class="muted">${state.running ? 'Waiting for the engine.' : 'No analysed games yet.'}</p>`; return; }
  const all = analysed.flatMap((g) => state.analyses.get(g.url).moves);
  const rows = ['opening', 'middlegame', 'endgame'].map((p) => ({ p, ...errorStats(all.filter((m) => m.phase === p)) }));
  const max = Math.max(...rows.map((r) => r.per100), 1);
  $('phases').innerHTML = `<table class="tbl"><thead><tr><th>Phase</th><th class="num">Moves</th><th class="num">Mist.</th><th class="num">Blund.</th><th class="num">Per 100</th></tr></thead><tbody>
    ${rows.map((r) => `<tr><td>${r.p[0].toUpperCase() + r.p.slice(1)}</td><td class="num">${r.n}</td><td class="num">${r.mistake}</td><td class="num">${r.blunder}</td>
      <td class="num"><b>${r.per100.toFixed(1)}</b></td></tr><tr class="barrow"><td colspan="5">${bar([r.per100 / max], ['c-loss'])}</td></tr>`).join('')}
    </tbody></table>
    <p class="small">Average loss per move: ${rows.map((r) => `${r.p} ${Math.round(r.acpl)} cp`).join(', ')}.</p>
    <p class="muted small">Opening = moves 1&ndash;12, middlegame 13&ndash;30, endgame 31+. "Per 100 moves" counts mistakes and blunders. ${analysed.length} games analysed.</p>`;
}

function renderTimePressure(analysed) {
  const box = $('timepressure');
  if (!analysed.length) { box.innerHTML = `<p class="muted">${state.running ? 'Waiting for the engine.' : 'No analysed games yet.'}</p>`; return; }
  const withClock = analysed.filter((g) => state.analyses.get(g.url).hasClock);
  if (!withClock.length) { box.innerHTML = '<p>None of these games have clock data (daily games have none), so time pressure cannot be measured.</p>'; return; }
  const moves = withClock.flatMap((g) => state.analyses.get(g.url).moves);
  const tp = errorStats(moves.filter((m) => m.timePressure));
  const ok = errorStats(moves.filter((m) => !m.timePressure));
  const totalBl = tp.blunder + ok.blunder;
  const gamesTp = withClock.filter((g) => state.analyses.get(g.url).moves.some((m) => m.timePressure)).length;
  const max = Math.max(tp.per100, ok.per100, 1);
  box.innerHTML = `<table class="tbl"><thead><tr><th>Clock</th><th class="num">Moves</th><th class="num">Mist.</th><th class="num">Blund.</th><th class="num">Per 100</th></tr></thead><tbody>
    <tr><td>Under 20% left</td><td class="num">${tp.n}</td><td class="num">${tp.mistake}</td><td class="num">${tp.blunder}</td><td class="num"><b>${tp.per100.toFixed(1)}</b></td></tr>
    <tr class="barrow"><td colspan="5">${bar([tp.per100 / max], ['c-loss'])}</td></tr>
    <tr><td>20% or more left</td><td class="num">${ok.n}</td><td class="num">${ok.mistake}</td><td class="num">${ok.blunder}</td><td class="num"><b>${ok.per100.toFixed(1)}</b></td></tr>
    <tr class="barrow"><td colspan="5">${bar([ok.per100 / max], ['c-draw'])}</td></tr>
    </tbody></table>
    <p class="muted small">"Per 100" = mistakes and blunders per 100 of my moves.${tp.n && tp.n < 50 ? ` Only ${tp.n} moves were played that low on time, so the first row is a small sample.` : ''}</p>
    <p>${tp.n ? `${pct(tp.blunder, totalBl)}% of my blunders came with under 20% of my time left. I got that low on the clock in ${gamesTp} of ${withClock.length} games.` : 'I never got below 20% of my starting time in these games.'}</p>
    ${withClock.length < analysed.length ? `<p class="muted small">${analysed.length - withClock.length} games had no clock data and are left out.</p>` : ''}`;
}

// ---------- the one thing ----------

const THEME_SEARCH = {
  'hung a piece': 'hanging pieces',
  'missed a capture': 'how to see tactics captures',
  'missed mate': 'checkmate patterns',
  'missed check': 'checks captures threats',
  'allowed mate': 'how to defend against checkmate',
  'king safety': 'king safety',
};
const THEME_ADVICE = {
  'hung a piece': 'Before each move this week, check that the piece I move, and every piece it stops defending, is still protected.',
  'missed a capture': 'Before each move this week, list every capture I can make and work out what each one wins.',
  'missed mate': 'When the opponent\u2019s king is exposed, look at every check I have before anything else.',
  'missed check': 'Before each move this week, look at every check I have, even ones that look silly.',
  'allowed mate': 'Before each move this week, look at every check my opponent will have after it.',
  'king safety': 'Leave the pawns in front of my castled king alone unless I can see a concrete reason, and keep my king on the back rank while queens are on.',
};
const THEME_SENTENCE = {
  'hung a piece': 'left a piece where it could be taken for free or by a cheaper piece',
  'missed a capture': 'played a quiet move when the engine\u2019s best move was a capture',
  'missed mate': 'had a forced mate and played something else',
  'missed check': 'missed a check that was the engine\u2019s best move',
  'allowed mate': 'allowed a forced mate',
  'king safety': 'weakened my own king',
};

export function pickFocus(analysed, spots, status) {
  const active = spots.filter((s) => !status[s.id]);
  if (!active.length) return null;
  const sum = (arr) => arr.reduce((a, s) => a + s.loss, 0);
  const cands = [];

  // repeated mistakes: same opening variation, my colour, and a 2-move window, in 3+ games
  const groups = new Map();
  for (const s of active) {
    if (s.moveNo > 20 || s.openingFamily === 'Unknown opening') continue;
    const b = moveBucket(s.moveNo);
    const k = `${s.opening}|${s.color}|${b}`;
    if (!groups.has(k)) groups.set(k, { spots: [], s, b });
    groups.get(k).spots.push(s);
  }
  for (const [k, g] of groups) {
    const games = new Set(g.spots.map((x) => x.gameUrl)).size;
    if (games < 3) continue;
    const total = sum(g.spots);
    cands.push({
      kind: 'opening', score: total * 1.5, spots: g.spots,
      filter: { group: 'om:' + k },
      text: `In ${games} games of the ${g.s.opening} as ${g.s.color === 'w' ? 'White' : 'Black'} I made a mistake on move ${g.b * 2 + 1} or ${g.b * 2 + 2}, losing ${pawns(total / g.spots.length)} pawns on average each time. Learn the main line to move 12 and replay these positions until the right move is automatic.`,
      search: `GothamChess ${g.s.opening}`,
    });
  }

  // themes
  for (const t of Object.keys(THEME_SENTENCE)) {
    const ss = active.filter((s) => s.tags.includes(t));
    if (ss.length < 3) continue;
    const games = new Set(ss.map((x) => x.gameUrl)).size;
    cands.push({
      kind: 'theme', score: sum(ss), spots: ss, filter: { theme: t },
      text: `In ${ss.length} of my ${active.length} mistakes and blunders (${games} games) I ${THEME_SENTENCE[t]}. Those moves cost ${pawns(sum(ss) / ss.length)} pawns each on average. ${THEME_ADVICE[t]}` + (THEMES[t].kind === 'guess' ? ' (This tag is a heuristic guess, so check the positions.)' : ''),
      search: `GothamChess ${THEME_SEARCH[t]}`,
    });
  }

  // time pressure
  const withClock = analysed.filter((g) => state.analyses.get(g.url).hasClock);
  const moves = withClock.flatMap((g) => state.analyses.get(g.url).moves);
  const tp = errorStats(moves.filter((m) => m.timePressure));
  const ok = errorStats(moves.filter((m) => !m.timePressure));
  const tpSpots = active.filter((s) => s.timePressure);
  if (tp.n >= 20 && tpSpots.length >= 3 && tp.per100 >= 1.5 * ok.per100) {
    cands.push({
      kind: 'time', score: sum(tpSpots), spots: tpSpots, filter: { tp: 'yes' },
      text: `With under 20% of my time left I make ${tp.per100.toFixed(1)} mistakes or blunders per 100 moves, against ${ok.per100.toFixed(1)} with more time. ${tpSpots.length} weak spots came in time trouble. Spend less time in the opening and aim to reach move 20 with at least half my clock.`,
      search: 'GothamChess time management',
    });
  }

  // endgame
  const all = analysed.flatMap((g) => state.analyses.get(g.url).moves);
  const eg = errorStats(all.filter((m) => m.phase === 'endgame'));
  const rest = errorStats(all.filter((m) => m.phase !== 'endgame'));
  const egSpots = active.filter((s) => s.phase === 'endgame');
  if (eg.n >= 30 && egSpots.length >= 3 && eg.per100 >= 1.5 * rest.per100) {
    cands.push({
      kind: 'endgame', score: sum(egSpots), spots: egSpots, filter: { phase: 'endgame' },
      text: `From move 31 on I make ${eg.per100.toFixed(1)} mistakes or blunders per 100 moves, against ${rest.per100.toFixed(1)} before that. Practise basic endgames: king activity, rook endings, and pushing passed pawns.`,
      search: 'GothamChess endgame basics',
    });
  }

  if (!cands.length) {
    const top = [...active].sort((a, b) => b.loss - a.loss);
    return {
      kind: 'biggest', spots: top, filter: {},
      text: `No single pattern stands out yet. My biggest single loss was ${pawns(top[0].loss)} pawns on move ${top[0].moveNo} of a ${top[0].openingFamily} game. Work through the collection from the top.`,
      search: `GothamChess ${top[0].openingFamily}`,
    };
  }
  cands.sort((a, b) => b.score - a.score);
  const best = cands[0];
  best.spots = [...best.spots].sort((a, b) => b.loss - a.loss);
  return best;
}

function renderFocus(analysed, spots) {
  const box = $('focus-body');
  if (!analysed.length) { box.innerHTML = `<p class="muted">${state.running ? 'Waiting for the engine.' : 'No analysed games yet.'}</p>`; return; }
  const f = pickFocus(analysed, spots, trainer.status);
  if (!f) { box.innerHTML = '<p>No mistakes or blunders left to work on in the analysed games. Analyse more games, or un-mark some fixed spots.</p>'; return; }
  const yt = 'https://www.youtube.com/results?search_query=' + encodeURIComponent(f.search);
  box.innerHTML = `<p class="focus-text">${esc(f.text)}</p>
    <div class="row">
      <button type="button" class="primary" id="focus-open">Open the first one on the board</button>
      <button type="button" id="focus-practise">Practise these ${f.spots.length} positions</button>
      <a href="${yt}" target="_blank" rel="noopener">YouTube search: ${esc(f.search)}</a>
    </div>
    <p class="muted small">Based on ${analysed.length} analysed games${state.running ? ' so far' : ''}. Picked as the pattern that cost the most pawns in total. Repeated opening mistakes count 1.5&times;, because one line learned fixes all of them.</p>`;
  $('focus-open').onclick = () => {
    trainer.setFilters({ opening: '', color: '', phase: '', tp: '', size: '', theme: '', decided: '', status: 'active', group: '', ...f.filter });
    trainer.openSpot(f.spots[0].id);
  };
  $('focus-practise').onclick = () => {
    trainer.setFilters({ opening: '', color: '', phase: '', tp: '', size: '', theme: '', decided: '', status: 'active', group: '', ...f.filter });
    trainer.pState = null;
    trainer.showView('practice');
    $('weakspots').scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
}

// ---------- start ----------

let trainer;

async function init() {
  restoreSettings();
  trainer = new Trainer({ getPracticeEngine, depth: +$('c-depth').value });
  trainer.onStatusChange = () => {
    const analysed = state.games.filter((g) => state.analyses.has(g.url));
    const spots = analysed.flatMap((g) => state.analyses.get(g.url).spots);
    renderFocus(analysed, spots);
  };
  window.__trainer = trainer; // for debugging in the console
  window.__state = state;
  $('ctl').addEventListener('submit', run);
  $('c-cancel').addEventListener('click', cancel);
  $('c-depth').addEventListener('input', () => { $('c-depth-out').textContent = $('c-depth').value; });
  $('c-clear').addEventListener('click', async () => {
    if (!confirm('Delete all saved analysis and cached months from this browser? Fixed/ignored marks and practice scores are kept.')) return;
    await db.clear('analysis');
    await db.clear('months');
    setStatus('Saved analysis cleared.');
  });
  await loadPieces();
  if (!db.persistent) setStatus('This browser does not allow IndexedDB here, so analysis is kept only until you close the page.');
  run();
}

window.addEventListener('unhandledrejection', (e) => {
  showMessage('Something went wrong: ' + esc((e.reason && e.reason.message) || String(e.reason)) + '. Reload the page to try again.');
});

init().catch((e) => showMessage('The page failed to start: ' + esc(e.message)));
