// A small SVG chessboard: position, arrows, highlights, click or drag to move.
import { Chess } from '../vendor/chessjs/chess.js';

const NS = 'http://www.w3.org/2000/svg';
const SQ = 40;
const FILES = 'abcdefgh';
const UNICODE = { k: '\u265A', q: '\u265B', r: '\u265C', b: '\u265D', n: '\u265E', p: '\u265F' };
let spriteOk = false;

/** Load the piece sprite once and inline it, so every board can <use href="#wk">. */
export async function loadPieces(url = 'vendor/pieces/standard.svg') {
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(res.status);
    const text = await res.text();
    const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
    const holder = document.createElementNS(NS, 'svg');
    holder.setAttribute('width', '0');
    holder.setAttribute('height', '0');
    holder.setAttribute('aria-hidden', 'true');
    holder.style.position = 'absolute';
    const defs = document.createElementNS(NS, 'defs');
    for (const id of ['wk', 'wq', 'wr', 'wb', 'wn', 'wp', 'bk', 'bq', 'br', 'bb', 'bn', 'bp']) {
      const g = doc.getElementById(id);
      if (!g) throw new Error('missing ' + id);
      const clone = document.importNode(g, true);
      clone.querySelectorAll('[id]').forEach((n) => n.removeAttribute('id'));
      clone.setAttribute('id', 'pc-' + id);
      defs.appendChild(clone);
    }
    holder.appendChild(defs);
    document.body.prepend(holder);
    spriteOk = true;
  } catch (_) {
    spriteOk = false; // fall back to Unicode glyphs
  }
}

function el(name, attrs = {}, parent) {
  const n = document.createElementNS(NS, name);
  for (const k in attrs) n.setAttribute(k, attrs[k]);
  if (parent) parent.appendChild(n);
  return n;
}

export class Board {
  /**
   * @param {HTMLElement} container
   * @param {{coords?: boolean, label?: string}} opts
   */
  constructor(container, opts = {}) {
    this.container = container;
    this.opts = opts;
    this.orientation = 'w';
    this.fen = null;
    this.arrows = [];
    this.marks = {};       // square -> class
    this.selected = null;
    this.onMove = null;    // (from, to, promotion) => void ; when set, the board is interactive
    this.svg = el('svg', { viewBox: '0 0 320 320', class: 'board-svg', role: 'img' });
    if (opts.label) this.svg.setAttribute('aria-label', opts.label);
    this.gSquares = el('g', {}, this.svg);
    this.gMarks = el('g', {}, this.svg);
    this.gCoords = el('g', { class: 'coords' }, this.svg);
    this.gPieces = el('g', {}, this.svg);
    this.gArrows = el('g', { class: 'arrows' }, this.svg);
    this.gDrag = el('g', {}, this.svg);
    for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) {
      el('rect', { x: f * SQ, y: r * SQ, width: SQ, height: SQ, class: (r + f) % 2 ? 'sq-dark' : 'sq-light' }, this.gSquares);
    }
    container.appendChild(this.svg);
    this._bindPointer();
  }

  xy(square) {
    const f = FILES.indexOf(square[0]);
    const r = +square[1] - 1;
    return this.orientation === 'w' ? { x: f * SQ, y: (7 - r) * SQ } : { x: (7 - f) * SQ, y: r * SQ };
  }

  squareAt(x, y) {
    const f = Math.floor(x / SQ);
    const r = Math.floor(y / SQ);
    if (f < 0 || f > 7 || r < 0 || r > 7) return null;
    return this.orientation === 'w' ? FILES[f] + (8 - r) : FILES[7 - f] + (r + 1);
  }

  setPosition(fen, orientation = this.orientation) {
    this.fen = fen;
    this.orientation = orientation;
    this.selected = null;
    this.render();
  }

  setArrows(arrows) { this.arrows = arrows || []; this.renderArrows(); }
  setMarks(marks) { this.marks = marks || {}; this.renderMarks(); }

  render() {
    this.renderCoords();
    this.renderMarks();
    this.renderPieces();
    this.renderArrows();
  }

  renderCoords() {
    this.gCoords.textContent = '';
    if (!this.opts.coords) return;
    for (let i = 0; i < 8; i++) {
      const file = this.orientation === 'w' ? FILES[i] : FILES[7 - i];
      const rank = this.orientation === 'w' ? 8 - i : i + 1;
      const t1 = el('text', { x: i * SQ + 37, y: 317, 'text-anchor': 'end', class: (7 + i) % 2 ? 'c-on-dark' : 'c-on-light' }, this.gCoords);
      t1.textContent = file;
      const t2 = el('text', { x: 2, y: i * SQ + 10, class: i % 2 ? 'c-on-dark' : 'c-on-light' }, this.gCoords);
      t2.textContent = rank;
    }
  }

  renderMarks() {
    this.gMarks.textContent = '';
    const marks = { ...this.marks };
    if (this.selected) marks[this.selected] = 'mk-select';
    for (const sq in marks) {
      const { x, y } = this.xy(sq);
      el('rect', { x, y, width: SQ, height: SQ, class: marks[sq] }, this.gMarks);
    }
    if (this.selected && this.legalTargets) {
      for (const t of this.legalTargets) {
        const { x, y } = this.xy(t);
        el('circle', { cx: x + 20, cy: y + 20, r: 6, class: 'mk-dot' }, this.gMarks);
      }
    }
  }

  pieceNode(p, x, y) {
    if (spriteOk) {
      const u = el('use', { href: '#pc-' + p.color + p.type, x, y, width: SQ, height: SQ });
      u.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', '#pc-' + p.color + p.type);
      return u;
    }
    const t = el('text', { x: x + 20, y: y + 32, 'text-anchor': 'middle', class: 'glyph glyph-' + p.color });
    t.textContent = UNICODE[p.type];
    return t;
  }

  renderPieces() {
    this.gPieces.textContent = '';
    if (!this.fen) return;
    const rows = this.fen.split(' ')[0].split('/');
    rows.forEach((row, ri) => {
      let fi = 0;
      for (const ch of row) {
        if (/\d/.test(ch)) { fi += +ch; continue; }
        const sq = FILES[fi] + (8 - ri);
        const { x, y } = this.xy(sq);
        const p = { color: ch === ch.toUpperCase() ? 'w' : 'b', type: ch.toLowerCase() };
        const n = this.pieceNode(p, x, y);
        n.dataset.sq = sq;
        this.gPieces.appendChild(n);
        fi++;
      }
    });
  }

  renderArrows() {
    this.gArrows.textContent = '';
    for (const a of this.arrows) {
      const s = this.xy(a.from);
      const e = this.xy(a.to);
      const x1 = s.x + 20, y1 = s.y + 20, x2 = e.x + 20, y2 = e.y + 20;
      const dx = x2 - x1, dy = y2 - y1;
      const len = Math.hypot(dx, dy) || 1;
      const ux = dx / len, uy = dy / len;
      const head = 14, w = a.width || 5, hw = 11;
      const bx = x2 - ux * head, by = y2 - uy * head;     // base of head
      const sx = x1 + ux * 8, sy = y1 + uy * 8;           // start a little off centre
      const px = -uy, py = ux;
      const pts = [
        [sx + px * w / 2, sy + py * w / 2], [bx + px * w / 2, by + py * w / 2], [bx + px * hw / 2 * 1.4, by + py * hw / 2 * 1.4],
        [x2, y2],
        [bx - px * hw / 2 * 1.4, by - py * hw / 2 * 1.4], [bx - px * w / 2, by - py * w / 2], [sx - px * w / 2, sy - py * w / 2],
      ];
      el('polygon', { points: pts.map((p) => p.map((v) => v.toFixed(1)).join(',')).join(' '), class: 'arrow arrow-' + a.color }, this.gArrows);
    }
  }

  // ----- interaction -----

  setInteractive(onMove) {
    this.onMove = onMove;
    this.svg.classList.toggle('interactive', !!onMove);
    this.selected = null;
    this.legalTargets = null;
    this.renderMarks();
  }

  _legal(from) {
    try {
      const c = new Chess(this.fen);
      return c.moves({ square: from, verbose: true }).map((m) => m.to);
    } catch (_) { return []; }
  }

  _sideToMove() { return this.fen ? this.fen.split(' ')[1] : 'w'; }

  _pieceAt(sq) {
    try { return new Chess(this.fen).get(sq) || null; } catch (_) { return null; }
  }

  _point(evt) {
    const r = this.svg.getBoundingClientRect();
    return { x: (evt.clientX - r.left) * 320 / r.width, y: (evt.clientY - r.top) * 320 / r.height };
  }

  _select(sq) {
    this.selected = sq;
    this.legalTargets = sq ? this._legal(sq) : null;
    this.renderMarks();
  }

  _tryMove(from, to) {
    if (!this.legalTargets || !this.legalTargets.includes(to)) return false;
    const p = this._pieceAt(from);
    const promo = p && p.type === 'p' && (to[1] === '8' || to[1] === '1') ? 'q' : undefined;
    this.selected = null;
    this.legalTargets = null;
    const cb = this.onMove;
    // show the move on the board before the callback decides what happens next
    try {
      const c = new Chess(this.fen);
      c.move({ from, to, promotion: promo });
      this.setPosition(c.fen(), this.orientation);
      this.setMarks({ [from]: 'mk-from', [to]: 'mk-from' });
    } catch (_) { this.renderMarks(); }
    cb(from, to, promo);
    return true;
  }

  _bindPointer() {
    let drag = null;
    this.svg.addEventListener('pointerdown', (evt) => {
      if (!this.onMove || evt.button > 0) return;
      const pt = this._point(evt);
      const sq = this.squareAt(pt.x, pt.y);
      if (!sq) return;
      const p = this._pieceAt(sq);
      if (this.selected && sq !== this.selected && this._tryMove(this.selected, sq)) return;
      if (p && p.color === this._sideToMove()) {
        evt.preventDefault();
        this._select(sq);
        const node = [...this.gPieces.childNodes].find((n) => n.dataset.sq === sq);
        drag = { from: sq, node, start: pt, moved: false };
        try { this.svg.setPointerCapture(evt.pointerId); } catch (_) {}
      } else {
        this._select(null);
      }
    });
    this.svg.addEventListener('pointermove', (evt) => {
      if (!drag) return;
      const pt = this._point(evt);
      if (!drag.moved && Math.hypot(pt.x - drag.start.x, pt.y - drag.start.y) < 6) return;
      drag.moved = true;
      if (drag.node) {
        if (drag.node.parentNode !== this.gDrag) this.gDrag.appendChild(drag.node);
        if (drag.node.tagName === 'text') { drag.node.setAttribute('x', pt.x); drag.node.setAttribute('y', pt.y + 12); }
        else { drag.node.setAttribute('x', pt.x - 20); drag.node.setAttribute('y', pt.y - 20); }
      }
    });
    const end = (evt) => {
      if (!drag) return;
      const d = drag;
      drag = null;
      if (!d.moved) return; // a click: keep the selection
      const pt = this._point(evt);
      const to = this.squareAt(pt.x, pt.y);
      if (!(to && to !== d.from && this._tryMove(d.from, to))) {
        this.renderPieces();
        this.renderMarks();
      }
    };
    this.svg.addEventListener('pointerup', end);
    this.svg.addEventListener('pointercancel', () => { drag = null; this.renderPieces(); });
  }
}
