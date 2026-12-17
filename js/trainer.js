// Weak spots: single-board view, collection with filters and pattern groups, practice mode.
import { Chess } from '../vendor/chessjs/chess.js';
import { Board } from './board.js';
import { THEMES, scoreCandidate } from './analysis.js';

const LS_STATUS = 'cws-status';
const KIND_RANK = { position: 0, move: 1, opening: 2 };
const LS_PRACTICE = 'cws-practice';
const PAGE = 36;
const PRACTICE_TOLERANCE = 30;

const $ = (id) => document.getElementById(id);
function h(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const k in attrs) {
    if (k === 'class') n.className = attrs[k];
    else if (k === 'text') n.textContent = attrs[k];
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), attrs[k]);
    else if (attrs[k] !== undefined && attrs[k] !== null && attrs[k] !== false) n.setAttribute(k, attrs[k]);
  }
  for (const c of kids) if (c != null) n.append(c);
  return n;
}

function loadLS(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) || fallback; } catch (_) { return fallback; }
}
function saveLS(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch (_) { /* storage full or blocked */ }
}

export function fmtScore(score, cp) {
  if (score && score.mate !== undefined) {
    if (score.mate === 0) return '#';
    return (score.mate > 0 ? '+M' : '\u2212M') + Math.abs(score.mate);
  }
  const v = (cp !== undefined ? cp : score.cp) / 100;
  return (v > 0 ? '+' : v < 0 ? '\u2212' : '') + Math.abs(v).toFixed(1);
}
export const pawns = (cp) => (cp / 100).toFixed(1);
const colorName = (c) => (c === 'w' ? 'White' : 'Black');

function sanLine(fen, ucis, max = 6) {
  const c = new Chess(fen);
  const out = [];
  for (const u of (ucis || []).slice(0, max)) {
    try {
      const m = c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] || 'q' });
      if (!m) break;
      out.push(m.san);
    } catch (_) { break; }
  }
  return out;
}

function fenKey(fen) { return fen.split(' ').slice(0, 4).join(' '); }

// ---------- grouping ----------

export const opLabel = (s) => `${s.opening} as ${colorName(s.color)}`;
export const moveBucket = (n) => Math.floor((n - 1) / 2);   // moves 1-2, 3-4, ...

export function computeGroups(spots) {
  const groups = new Map();
  const add = (key, label, kind, s) => {
    if (!groups.has(key)) groups.set(key, { key, label, kind, spots: [] });
    groups.get(key).spots.push(s);
  };
  for (const s of spots) {
    add('pos:' + fenKey(s.fen), `Same position: ${opLabel(s)}, move ${s.moveNo}`, 'position', s);
    if (s.moveNo <= 20) {
      add(`mv:${s.opening}|${s.color}|${s.moveNo}|${s.played.san}`, `Same move: ${s.played.san} on move ${s.moveNo}, ${opLabel(s)}`, 'move', s);
      const b = moveBucket(s.moveNo);
      add(`om:${s.opening}|${s.color}|${b}`, `${opLabel(s)}, moves ${b * 2 + 1}\u2013${b * 2 + 2}`, 'opening', s);
    }
    for (const t of s.tags) add('tag:' + t, t, 'tag', s);
  }
  const out = [...groups.values()].filter((g) => g.spots.length >= 2);
  for (const g of out) {
    g.count = g.spots.length;
    g.totalLoss = g.spots.reduce((a, s) => a + s.loss, 0);
    g.games = new Set(g.spots.map((s) => s.gameUrl)).size;
  }
  // a spot's repeat count: largest position/move/opening group it belongs to, counted in distinct games
  for (const s of spots) s.repeat = 1;
  for (const g of out) {
    if (g.kind === 'tag' || g.games < 2) continue;
    for (const s of g.spots) s.repeat = Math.max(s.repeat, g.games);
  }
  return out;
}

// ---------- trainer ----------

export class Trainer {
  constructor({ getPracticeEngine, depth }) {
    this.getPracticeEngine = getPracticeEngine;
    this.depth = depth;
    this.all = [];
    this.groups = [];
    this.status = loadLS(LS_STATUS, {});
    this.practice = loadLS(LS_PRACTICE, { right: 0, wrong: 0, spots: {} });
    this.filters = { opening: '', color: '', phase: '', tp: '', size: '', theme: '', decided: '', status: 'active', group: '' };
    this.userPicked = false;
    this.sort = 'repeat';
    this.shown = PAGE;
    this.view = 'board';
    this.current = 0;       // index into this.list (board view)
    this.list = [];
    this.arrowState = { mine: true, best: false };
    this.thumbs = [];
    this.pState = null;

    this.board = new Board($('ws-board'), { coords: true, label: 'Weak spot position' });
    this.pBoard = new Board($('pr-board'), { coords: true, label: 'Practice position' });
    this._bind();
  }

  // ----- data -----

  setSpots(spots, depth) {
    if (depth) this.depth = depth;
    const keepId = this.userPicked && this.list[this.current] ? this.list[this.current].id : null;
    if (!keepId) this.current = 0;
    this.all = spots;
    this.groups = computeGroups(spots);
    this._fillFilterOptions();
    this.refresh(keepId);
  }

  activeSpots() { return this.all.filter((s) => !this.status[s.id]); }

  filtered() {
    const f = this.filters;
    let group = null;
    if (f.group) group = this.groups.find((g) => g.key === f.group);
    const ids = group ? new Set(group.spots.map((s) => s.id)) : null;
    const list = this.all.filter((s) => {
      const st = this.status[s.id] || 'active';
      if (f.status !== 'all' && st !== f.status) return false;
      if (ids && !ids.has(s.id)) return false;
      if (f.opening && s.openingFamily !== f.opening) return false;
      if (f.color && s.color !== f.color) return false;
      if (f.phase && s.phase !== f.phase) return false;
      if (f.tp === 'yes' && !s.timePressure) return false;
      if (f.tp === 'no' && s.timePressure) return false;
      if (f.size && s.cls !== f.size) return false;
      if (f.theme && !s.tags.includes(f.theme)) return false;
      if (f.decided === 'live' && Math.abs(s.evalBefore) > 300) return false;
      return true;
    });
    const byLoss = (a, b) => b.loss - a.loss || b.endTime - a.endTime;
    if (this.sort === 'repeat') list.sort((a, b) => (b.repeat >= 2) - (a.repeat >= 2) || b.repeat - a.repeat || byLoss(a, b));
    else if (this.sort === 'loss') list.sort(byLoss);
    else list.sort((a, b) => b.endTime - a.endTime || a.moveNo - b.moveNo);
    return list;
  }

  setFilters(partial, { view } = {}) {
    Object.assign(this.filters, partial);
    for (const k in this.filters) {
      const sel = document.querySelector(`[data-filter="${k}"]`);
      if (sel) sel.value = this.filters[k];
    }
    this.shown = PAGE;
    this.refresh();
    if (view) this.showView(view);
  }

  refresh(keepId) {
    this.list = this.filtered();
    if (keepId) {
      const i = this.list.findIndex((s) => s.id === keepId);
      this.current = i >= 0 ? i : 0;
    }
    if (this.current >= this.list.length) this.current = 0;
    this._renderGroups();
    this._renderGrid();
    this._renderBoardView();
    this._renderPracticeScore();
    $('ws-count').textContent = `${this.list.length} of ${this.all.length} weak spots match`;
    const gsel = $('ws-group-note');
    const g = this.filters.group && this.groups.find((x) => x.key === this.filters.group);
    gsel.hidden = !g;
    if (g) {
      gsel.querySelector('span').textContent = `Showing one pattern: ${g.label} (${g.count}).`;
    }
  }

  // ----- view switching -----

  showView(view) {
    this.view = view;
    for (const b of document.querySelectorAll('[data-view]')) {
      const on = b.dataset.view === view;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on);
    }
    for (const p of document.querySelectorAll('.ws-pane')) p.hidden = p.id !== 'pane-' + view;
    if (view === 'practice' && !this.pState) this.nextPractice();
  }

  openSpot(id) {
    let i = this.list.findIndex((s) => s.id === id);
    if (i < 0) {
      // not in the current filter: clear filters so it can be shown
      this.setFilters({ opening: '', color: '', phase: '', tp: '', size: '', theme: '', decided: '', status: 'all', group: '' });
      i = this.list.findIndex((s) => s.id === id);
    }
    if (i < 0) return;
    this.current = i;
    this.userPicked = true;
    this.arrowState = { mine: true, best: false };
    this._renderBoardView();
    this.showView('board');
    $('weakspots').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  step(d) {
    if (!this.list.length) return;
    this.current = (this.current + d + this.list.length) % this.list.length;
    this.userPicked = true;
    this.arrowState = { mine: true, best: false };
    this._renderBoardView();
  }

  setStatus(id, st) {
    if (st) this.status[id] = st; else delete this.status[id];
    saveLS(LS_STATUS, this.status);
    const keep = this.list[this.current] && this.list[this.current].id;
    this.list = this.filtered();
    let i = this.list.findIndex((s) => s.id === keep);
    if (i < 0) i = Math.min(this.current, this.list.length - 1);
    this.current = Math.max(0, i);
    this._renderGroups();
    this._renderGrid();
    this._renderBoardView();
    $('ws-count').textContent = `${this.list.length} of ${this.all.length} weak spots match`;
    if (this.onStatusChange) this.onStatusChange();
  }

  // ----- board view -----

  _renderBoardView() {
    const s = this.list[this.current];
    const empty = $('ws-empty');
    const body = $('ws-detail');
    if (!s) {
      empty.hidden = false;
      body.hidden = true;
      this.board.setPosition('8/8/8/8/8/8/8/8 w - - 0 1', 'w');
      this.board.setArrows([]);
      $('ws-pos').textContent = '0 of 0';
      return;
    }
    empty.hidden = true;
    body.hidden = false;
    this.board.setPosition(s.fen, s.color);
    this._applyArrows();
    $('ws-pos').textContent = `${this.current + 1} of ${this.list.length}`;

    $('ws-title').textContent = `${s.cls === 'blunder' ? 'Blunder' : 'Mistake'} on move ${s.moveNo} \u2013 you lost ${pawns(s.loss)} pawns`;
    const date = new Date(s.endTime * 1000).toISOString().slice(0, 10);
    $('ws-meta').textContent = `${s.opening} \u00b7 you played ${colorName(s.color)} vs ${s.oppName} \u00b7 ${s.phase} \u00b7 ${date} \u00b7 game ${s.outcome === 'win' ? 'won' : s.outcome === 'loss' ? 'lost' : 'drawn'}`;

    const bestSan = s.best ? s.best.san : '?';
    const reply = sanLine(s.fen, [s.played.uci, ...(s.replyLine || [])], 3).slice(1);
    const bestLine = sanLine(s.fen, s.bestLine, 6);
    const why = [];
    why.push(`Evaluation before your move: <b>${fmtScore(s.scoreBefore, s.evalBefore)}</b>. After <b class="t-bad">${s.played.san}</b>: <b>${fmtScore(s.scoreAfter, s.evalAfter)}</b>.`);
    if (reply.length) why.push(`The punishing reply is <b>${reply[0]}</b>${reply.length > 1 ? ` (line: ${reply.join(' ')})` : ''}.`);
    why.push(`Better was <b class="t-good">${bestSan}</b>${bestLine.length > 1 ? ` (line: ${bestLine.join(' ')})` : ''}.`);
    if (s.timePressure) why.push(`You had ${fmtClock(s.clk)} left of ${fmtClock(s.base)}.`);
    else if (s.clk != null) why.push(`Clock: ${fmtClock(s.clk)} left of ${fmtClock(s.base)}.`);
    $('ws-why').innerHTML = why.map((x) => `<p>${x}</p>`).join('');

    const tags = $('ws-tags');
    tags.textContent = '';
    if (s.repeat >= 2) tags.append(h('span', { class: 'tag tag-repeat', text: `repeated in ${s.repeat} games` }));
    for (const t of s.tags) {
      const th = THEMES[t];
      tags.append(h('span', { class: 'tag' + (th && th.kind === 'guess' ? ' tag-guess' : ''), title: th ? th.text : '', text: t + (th && th.kind === 'guess' ? ' *' : '') }));
    }
    $('ws-link').href = s.gameUrl;
    const st = this.status[s.id];
    $('ws-fixed').textContent = st === 'fixed' ? 'Unmark fixed' : 'Mark fixed';
    $('ws-ignore').textContent = st === 'ignore' ? 'Stop ignoring' : 'Ignore';
    $('ws-state').textContent = st ? `Marked ${st === 'fixed' ? 'fixed' : 'ignored'}.` : '';
  }

  _applyArrows() {
    const s = this.list[this.current];
    if (!s) return;
    const arrows = [];
    const marks = {};
    if (this.arrowState.mine) { arrows.push({ from: s.played.from, to: s.played.to, color: 'red' }); marks[s.played.from] = 'mk-from'; }
    if (this.arrowState.best && s.best) arrows.push({ from: s.best.from, to: s.best.to, color: 'green' });
    this.board.setMarks(marks);
    this.board.setArrows(arrows);
    $('ws-show-mine').classList.toggle('on', this.arrowState.mine);
    $('ws-show-best').classList.toggle('on', this.arrowState.best);
  }

  // ----- collection -----

  _fillFilterOptions() {
    const fill = (id, values, labelFn = (v) => v) => {
      const sel = $(id);
      const cur = sel.value;
      const first = sel.options[0];
      sel.textContent = '';
      sel.append(first);
      for (const [v, n] of values) sel.append(h('option', { value: v, text: `${labelFn(v)} (${n})` }));
      sel.value = [...sel.options].some((o) => o.value === cur) ? cur : '';
    };
    const count = (fn) => {
      const m = new Map();
      for (const s of this.all) for (const v of [].concat(fn(s))) m.set(v, (m.get(v) || 0) + 1);
      return [...m.entries()].sort((a, b) => b[1] - a[1]);
    };
    fill('f-opening', count((s) => s.openingFamily));
    fill('f-theme', count((s) => s.tags), (t) => t + (THEMES[t] && THEMES[t].kind === 'guess' ? ' *' : ''));
  }

  _renderGroups() {
    const box = $('ws-groups');
    box.textContent = '';
    const active = new Set(this.activeSpots().map((s) => s.id));
    const reps = this.groups
      .filter((g) => g.kind !== 'tag' && g.games >= 2)
      .map((g) => ({ ...g, live: g.spots.filter((s) => active.has(s.id)).length }))
      .filter((g) => g.live >= 2)
      .sort((a, b) => b.games - a.games || KIND_RANK[a.kind] - KIND_RANK[b.kind] || b.totalLoss - a.totalLoss);
    // drop an opening group if a position group already covers the same spots
    const seen = new Set();
    const shown = [];
    for (const g of reps) {
      const sig = g.spots.map((s) => s.id).sort().join();
      if (seen.has(sig)) continue;
      seen.add(sig);
      shown.push(g);
      if (shown.length >= 8) break;
    }
    if (!shown.length) {
      box.append(h('p', { class: 'muted', text: 'No repeated mistakes found yet (same position or same opening and similar move number in two or more games).' }));
    }
    for (const g of shown) {
      box.append(h('button', {
        class: 'group', type: 'button',
        onclick: () => this.setFilters({ group: g.key, status: 'active' }, { view: 'collection' }),
      }, h('b', { text: `You repeat this mistake ${g.games} times` }), h('span', { text: g.label + ` \u00b7 avg loss ${pawns(g.totalLoss / g.count)} pawns` })));
    }
    // themes summary
    const tbox = $('ws-themes');
    tbox.textContent = '';
    const tags = this.groups.filter((g) => g.kind === 'tag').sort((a, b) => b.count - a.count);
    for (const g of tags) {
      const th = THEMES[g.label];
      tbox.append(h('button', {
        class: 'tag tag-btn' + (th && th.kind === 'guess' ? ' tag-guess' : ''), type: 'button', title: th ? th.text : '',
        onclick: () => this.setFilters({ theme: g.label, group: '' }, { view: 'collection' }),
      }, `${g.label}${th && th.kind === 'guess' ? ' *' : ''} \u00d7${g.count}`));
    }
  }

  _renderGrid() {
    const grid = $('ws-grid');
    grid.textContent = '';
    this.thumbs = [];
    const items = this.list.slice(0, this.shown);
    for (const s of items) {
      const holder = h('div', { class: 'thumb-board' });
      const card = h('button', {
        class: 'thumb' + (this.status[s.id] ? ' is-' + this.status[s.id] : ''), type: 'button',
        onclick: () => this.openSpot(s.id),
        'aria-label': `${s.opening}, move ${s.moveNo}, lost ${pawns(s.loss)} pawns`,
      }, holder,
      h('span', { class: 'thumb-cap' },
        h('b', { text: `\u2212${pawns(s.loss)}` }), ` move ${s.moveNo} \u00b7 ${s.played.san}`,
        s.repeat >= 2 ? h('span', { class: 'badge', text: `\u00d7${s.repeat}` }) : null,
        h('br'), h('span', { class: 'muted', text: s.openingFamily })));
      grid.append(card);
      const b = new Board(holder, { label: 'Position' });
      b.setPosition(s.fen, s.color);
      b.setArrows([{ from: s.played.from, to: s.played.to, color: 'red', width: 6 }]);
    }
    const more = $('ws-more');
    more.hidden = this.list.length <= this.shown;
    more.textContent = `Show more (${this.list.length - this.shown} left)`;
    $('ws-grid-empty').hidden = this.list.length > 0;
  }

  // ----- practice -----

  _practicePool() {
    return this.list.filter((s) => s.best && !this.status[s.id]);
  }

  nextPractice() {
    const pool = this._practicePool();
    const fb = $('pr-feedback');
    if (!pool.length) {
      this.pState = null;
      this.pBoard.setPosition('8/8/8/8/8/8/8/8 w - - 0 1', 'w');
      this.pBoard.setInteractive(null);
      $('pr-prompt').textContent = 'No positions to practise. Change the collection filters, or analyse some games first.';
      fb.textContent = '';
      return;
    }
    // weight: wrong answers come back more often, right answers less
    const last = this.pState && this.pState.spot.id;
    const weights = pool.map((s) => {
      const r = this.practice.spots[s.id];
      let w = r ? Math.max(0.2, 1 + 3 * r.w - r.r) : 2;
      if (s.id === last && pool.length > 1) w = 0;
      if (s.repeat >= 2) w *= 1.5;
      if (s.evalAfter >= 300 || s.evalBefore <= -300) w *= 0.25; // already decided: less useful
      return w;
    });
    let x = Math.random() * weights.reduce((a, b) => a + b, 0);
    let i = 0;
    while (i < pool.length - 1 && x >= weights[i]) { x -= weights[i]; i++; }
    const s = pool[i];
    this.pState = { spot: s, answered: false };
    this.pBoard.setPosition(s.fen, s.color);
    this.pBoard.setArrows([]);
    this.pBoard.setMarks({});
    this.pBoard.setInteractive((from, to, promo) => this._practiceMove(from + to + (promo || '')));
    const rec = this.practice.spots[s.id];
    $('pr-prompt').innerHTML = `You are <b>${colorName(s.color)}</b>, move ${s.moveNo} (${s.openingFamily}). Evaluation: <b>${fmtScore(s.scoreBefore, s.evalBefore)}</b>. Find the best move.` +
      (rec ? ` <span class="muted">Seen before: ${rec.r} right, ${rec.w} wrong.</span>` : '');
    fb.textContent = '';
    fb.className = 'feedback';
    $('pr-answer-text').textContent = '';
    $('pr-answer').disabled = false;
    $('pr-retry').hidden = true;
  }

  _record(ok) {
    const s = this.pState.spot;
    const r = this.practice.spots[s.id] || { r: 0, w: 0 };
    if (ok) { r.r++; this.practice.right++; } else { r.w++; this.practice.wrong++; }
    r.t = Date.now();
    this.practice.spots[s.id] = r;
    saveLS(LS_PRACTICE, this.practice);
    this._renderPracticeScore();
  }

  async _practiceMove(uci) {
    const st = this.pState;
    if (!st || st.checking) return;
    const s = st.spot;
    this.pBoard.setInteractive(null);
    const fb = $('pr-feedback');
    const c = new Chess(s.fen);
    let san = uci;
    try { san = c.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || 'q' }).san; } catch (_) {}
    let ok = false;
    let note = '';
    if (s.best && uci === s.best.uci) {
      ok = true;
      note = `${san} is the engine\u2019s move.`;
    } else if (uci === s.played.uci) {
      note = `${san} gives up ${pawns(s.loss)} pawns compared with ${s.best.san}.`;
    } else {
      st.checking = true;
      fb.className = 'feedback';
      fb.textContent = `Checking ${san}\u2026`;
      try {
        const eng = await this.getPracticeEngine();
        const res = await scoreCandidate(eng, s.fen, uci, this.depth, s.evalBefore);
        if (res && res.loss <= PRACTICE_TOLERANCE) {
          ok = true;
          note = `${san} is within ${pawns(res.loss)} pawns of the engine\u2019s ${s.best.san}. That counts.`;
        } else if (res) {
          note = `${san} gives up ${pawns(res.loss)} pawns compared with ${s.best.san}.`;
        }
      } catch (e) {
        note = `Could not check ${san} with the engine (${e.message}). Only the engine\u2019s exact move counts right now: ${s.best.san}.`;
      } finally {
        st.checking = false;
      }
    }
    if (uci === s.played.uci) note += ' That is the move you played in the game.';
    if (!st.answered) { st.answered = true; this._record(ok); }
    fb.className = 'feedback ' + (ok ? 'ok' : 'bad');
    fb.innerHTML = `<b>${ok ? 'Right.' : 'Not this one.'}</b> ${note}`;
    this._reveal(uci, ok);
  }

  _reveal(userUci, ok) {
    const s = this.pState.spot;
    this.pBoard.setPosition(s.fen, s.color);
    this.pBoard.setMarks({});
    const arrows = [];
    if (s.best) arrows.push({ from: s.best.from, to: s.best.to, color: 'green' });
    if (s.played.uci !== (s.best && s.best.uci)) arrows.push({ from: s.played.from, to: s.played.to, color: 'red' });
    if (userUci && (!s.best || userUci !== s.best.uci) && userUci !== s.played.uci) {
      arrows.push({ from: userUci.slice(0, 2), to: userUci.slice(2, 4), color: ok ? 'green' : 'blue' });
    }
    this.pBoard.setArrows(arrows);
    const line = sanLine(s.fen, s.bestLine, 6);
    $('pr-answer-text').innerHTML = `Answer: <b class="t-good">${s.best ? s.best.san : '?'}</b>${line.length > 1 ? ` (line: ${line.join(' ')})` : ''}. In the game you played <b class="t-bad">${s.played.san}</b> and lost ${pawns(s.loss)} pawns. <a href="${s.gameUrl}" target="_blank" rel="noopener">Open the game</a>.`;
    $('pr-answer').disabled = true;
    $('pr-retry').hidden = false;
  }

  _renderPracticeScore() {
    const p = this.practice;
    const n = p.right + p.wrong;
    $('pr-score').textContent = n ? `Score: ${p.right} of ${n} right (${Math.round(100 * p.right / n)}%).` : 'Score: no attempts yet.';
    $('pr-pool').textContent = `${this._practicePool().length} positions in the practice set (the collection\u2019s current filters, without fixed or ignored spots).`;
  }

  // ----- events -----

  _bind() {
    for (const b of document.querySelectorAll('[data-view]')) b.addEventListener('click', () => this.showView(b.dataset.view));
    $('ws-prev').addEventListener('click', () => this.step(-1));
    $('ws-next').addEventListener('click', () => this.step(1));
    $('ws-show-mine').addEventListener('click', () => { this.arrowState.mine = !this.arrowState.mine; this._applyArrows(); });
    $('ws-show-best').addEventListener('click', () => { this.arrowState.best = !this.arrowState.best; this._applyArrows(); });
    $('ws-reset').addEventListener('click', () => { this.arrowState = { mine: false, best: false }; this._applyArrows(); });
    $('ws-fixed').addEventListener('click', () => { const s = this.list[this.current]; if (s) this.setStatus(s.id, this.status[s.id] === 'fixed' ? null : 'fixed'); });
    $('ws-ignore').addEventListener('click', () => { const s = this.list[this.current]; if (s) this.setStatus(s.id, this.status[s.id] === 'ignore' ? null : 'ignore'); });
    $('ws-practise-this').addEventListener('click', () => {
      const s = this.list[this.current];
      if (!s) return;
      this.showView('practice');
      this.pState = null;
      this._practiceSpecific(s);
    });
    for (const sel of document.querySelectorAll('[data-filter]')) {
      sel.addEventListener('change', () => this.setFilters({ [sel.dataset.filter]: sel.value }));
    }
    $('f-sort').addEventListener('change', (e) => { this.sort = e.target.value; this.shown = PAGE; this.refresh(); });
    $('ws-more').addEventListener('click', () => { this.shown += PAGE; this._renderGrid(); });
    $('ws-clear-filters').addEventListener('click', () => this.setFilters({ opening: '', color: '', phase: '', tp: '', size: '', theme: '', decided: '', status: 'active', group: '' }));
    $('ws-group-clear').addEventListener('click', () => this.setFilters({ group: '' }));
    $('pr-next').addEventListener('click', () => this.nextPractice());
    $('pr-answer').addEventListener('click', () => {
      const st = this.pState;
      if (!st || st.answered) return;
      st.answered = true;
      this._record(false);
      this.pBoard.setInteractive(null);
      const fb = $('pr-feedback');
      fb.className = 'feedback bad';
      fb.innerHTML = '<b>Shown.</b> Counted as not found.';
      this._reveal(null, false);
    });
    $('pr-retry').addEventListener('click', () => {
      const st = this.pState;
      if (!st) return;
      this._practiceSpecific(st.spot, true);
    });
    $('pr-reset-score').addEventListener('click', () => {
      if (!confirm('Reset the practice score and history?')) return;
      this.practice = { right: 0, wrong: 0, spots: {} };
      saveLS(LS_PRACTICE, this.practice);
      this._renderPracticeScore();
    });
    document.addEventListener('keydown', (e) => {
      if (e.target.closest && e.target.closest('input, select, textarea')) return;
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      if (this.view === 'board' && !$('pane-board').hidden && this._inView()) {
        if (e.key === 'ArrowLeft') { this.step(-1); e.preventDefault(); }
        if (e.key === 'ArrowRight') { this.step(1); e.preventDefault(); }
      }
    });
  }

  _inView() {
    const r = $('weakspots').getBoundingClientRect();
    return r.bottom > 0 && r.top < window.innerHeight && !$('weakspots').hidden;
  }

  _practiceSpecific(s, retry = false) {
    const answered = retry && this.pState && this.pState.answered;
    this.pState = { spot: s, answered: !!answered };
    this.pBoard.setPosition(s.fen, s.color);
    this.pBoard.setArrows([]);
    this.pBoard.setMarks({});
    this.pBoard.setInteractive((from, to, promo) => this._practiceMove(from + to + (promo || '')));
    $('pr-prompt').innerHTML = `You are <b>${colorName(s.color)}</b>, move ${s.moveNo} (${s.openingFamily}). Evaluation: <b>${fmtScore(s.scoreBefore, s.evalBefore)}</b>. Find the best move.` +
      (answered ? ' <span class="muted">Retry: not counted in the score.</span>' : '');
    $('pr-feedback').textContent = '';
    $('pr-feedback').className = 'feedback';
    $('pr-answer-text').textContent = '';
    $('pr-answer').disabled = !!answered;
    $('pr-retry').hidden = true;
  }
}

export function fmtClock(sec) {
  if (sec == null) return '?';
  const s = Math.max(0, Math.round(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  if (m >= 60) return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  return `${m}:${String(r).padStart(2, '0')}`;
}
