/*
 * Go - weiqi, baduk - as a plugin: a person plays a game in a chat, and the
 * agent keeps the record, shows the board and answers with a move of its own.
 *
 * Everything here is arithmetic. The plugin asks for no permission and no
 * capability: the rules, the engine, the scoring and the picture of the board
 * are all computed in the sandbox, so there is nothing for an administrator to
 * accept beyond loading it.
 *
 * ## Where the game lives
 *
 * The game is its SGF - the format every Go program reads - and every answer
 * carries the whole of it. Whose turn it is, the captures, the ko point and
 * whether the game is over are all derived by replaying that record, never
 * written beside it, so there is no second copy that could disagree with the
 * moves. The record is the state, and it is text a person can paste into any
 * other Go program to review the game.
 *
 * Inside an AI session the record is also kept in the session's own store,
 * under `go.game`, which the plugin API offers to every plugin ungranted: it is
 * private to the one session and reaches nothing outside it. That is a
 * convenience and not the source of truth - it saves a model retyping a
 * long record on every call, which is exactly where a model makes a copying
 * mistake - so every tool takes `game` and, left empty, reads the session's
 * copy. A record handed over explicitly always wins, and is what is kept next.
 * Outside a session (a workflow) there is no store, and `game` has to be given.
 *
 * ## The engine
 *
 * Monte-Carlo tree search with RAVE, in the shape of Petr Baudis' michi: light
 * random playouts that capture a stone left in atari, save one of their own,
 * never fill their own eye and rarely put a big group in atari; priors in the
 * tree for captures, escapes, self-atari, nearness to the last move and the
 * third and fourth lines. Its whole budget is the sandbox's statement limit and
 * the plugin timeout, so it is a few hundred to a few thousand playouts a move:
 * a beginner's opponent on 9x9, and a weak one on 19x19, where it knows
 * nothing of joseki or fuseki and plays the middle game by feel.
 *
 * ## The picture
 *
 * A PNG, drawn and encoded here - palette, deflate, CRC and all - because the
 * server's renderer is a capability and a board of circles and lines does not
 * need one. It is answered the way the server's own drawing tools answer, as
 * `picture` beside a key in the session store, so the chat shows it to the
 * person and a model that can see reads it too. A text board with coordinates
 * travels with it for the model that cannot.
 *
 * Licensed under the Apache License, Version 2.0.
 * SPDX-License-Identifier: Apache-2.0
 */

/** Kept in step with plugin.json, and written into every record as the application. */
const VERSION = '0.1.0';

/** The name the engine plays under, in a record's PB or PW. */
const ENGINE = 'Orknux';

/** Column letters as Go writes them: no I, so H is followed by J. */
const LETTERS = 'ABCDEFGHJKLMNOPQRST';

const SIZES = [9, 13, 19];

/** Where a session keeps its game. */
const GAME_KEY = 'go.game';

/** What the installation runs plugins under unless an administrator raised it. */
const DEFAULT_STATEMENTS = 10000000;

/** The plugin timeout's default is thirty seconds; the engine keeps well inside it. */
const MOST_THINKING_MS = 18000;

/*
 * What one playout move costs in sandbox statements, measured on the server
 * (see the README) and rounded up: the engine turns the statement limit into a
 * number of playout moves with it, so it stops before the sandbox stops it.
 */
const STATEMENTS_PER_MOVE = 210;

const EMPTY = 0;
const BLACK = 1;
const WHITE = 2;
const EDGE = 3;

const NAMES = ['', 'black', 'white'];
const CAPITALS = ['', 'Black', 'White'];
const SGF_COLOUR = ['', 'B', 'W'];

/* ------------------------------------------------------------------ */
/* Randomness                                                          */
/* ------------------------------------------------------------------ */

/**
 * xorshift32, seeded from the position: the same position at the same level
 * answers the same move, which is what makes a test of the engine a test and
 * not a coin toss. One statement a draw, because the sandbox counts them and a
 * playout draws on every move.
 */
function random(seed) {
  let state = seed >>> 0 || 0x9e3779b9;
  return () => ((state ^= state << 13), (state ^= state >>> 17), (state ^= state << 5), (state >>> 0) / 4294967296);
}

/** FNV-1a over a string, as a seed. */
function hashOf(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  }
  return hash >>> 0;
}

/* ------------------------------------------------------------------ */
/* The board                                                           */
/* ------------------------------------------------------------------ */

/**
 * A position, padded with a ring of EDGE so no neighbour needs a bounds check.
 *
 * Groups are kept as a circular list of stones under a head, with
 * pseudo-liberties - every (stone, empty neighbour) pair - and the sum and the
 * sum of squares of those liberties' indices. That is the trick that makes
 * atari an O(1) question: a group has exactly one liberty precisely when every
 * pseudo-liberty is the same point, which is when count * sum-of-squares
 * equals sum squared. Playouts ask it on every move, so it has to be cheap.
 */
class Board {
  constructor(n) {
    if (n === undefined) {
      return;
    }
    const w = n + 2;
    const len = w * w;
    this.n = n;
    this.w = w;
    this.len = len;
    this.color = new Uint8Array(len);
    this.head = new Int32Array(len);
    this.next = new Int32Array(len);
    this.size = new Int32Array(len);
    this.pl = new Int32Array(len);
    this.ls = new Float64Array(len);
    this.ls2 = new Float64Array(len);
    this.empties = new Int32Array(len);
    this.emptyAt = new Int32Array(len);
    this.mark = new Int32Array(len);
    this.stamp = 0;
    this.nEmpty = 0;
    this.ko = 0;
    this.last = 0;
    this.caps = [0, 0, 0];
    this.dirs = [-w, 1, w, -1];
    this.diags = [-w - 1, -w + 1, w - 1, w + 1];
    this.points = new Int32Array(n * n);
    let k = 0;
    for (let y = 0; y < w; y++) {
      for (let x = 0; x < w; x++) {
        const p = y * w + x;
        if (x === 0 || y === 0 || x === w - 1 || y === w - 1) {
          this.color[p] = EDGE;
        } else {
          this.points[k++] = p;
          this.emptyAt[p] = this.nEmpty;
          this.empties[this.nEmpty++] = p;
        }
      }
    }
  }

  copy() {
    const b = new Board();
    b.n = this.n;
    b.w = this.w;
    b.len = this.len;
    b.color = this.color.slice();
    b.head = this.head.slice();
    b.next = this.next.slice();
    b.size = this.size.slice();
    b.pl = this.pl.slice();
    b.ls = this.ls.slice();
    b.ls2 = this.ls2.slice();
    b.empties = this.empties.slice();
    b.emptyAt = this.emptyAt.slice();
    b.mark = new Int32Array(this.len);
    b.stamp = 0;
    b.nEmpty = this.nEmpty;
    b.ko = this.ko;
    b.last = this.last;
    b.caps = this.caps.slice();
    b.dirs = this.dirs;
    b.diags = this.diags;
    b.points = this.points;
    return b;
  }

  /** The same position into an existing board of the same size, without allocating. */
  copyInto(b) {
    b.color.set(this.color);
    b.head.set(this.head);
    b.next.set(this.next);
    b.size.set(this.size);
    b.pl.set(this.pl);
    b.ls.set(this.ls);
    b.ls2.set(this.ls2);
    b.empties.set(this.empties);
    b.emptyAt.set(this.emptyAt);
    b.nEmpty = this.nEmpty;
    b.ko = this.ko;
    b.last = this.last;
    b.caps[1] = this.caps[1];
    b.caps[2] = this.caps[2];
  }

  at(x, y) {
    return (y + 1) * this.w + x + 1;
  }

  xOf(p) {
    return (p % this.w) - 1;
  }

  yOf(p) {
    return ((p / this.w) | 0) - 1;
  }

  /** The colours alone, as a string: what a position is, for superko. */
  key() {
    return String.fromCharCode.apply(null, this.color);
  }

  addLib(g, p) {
    this.pl[g]++;
    this.ls[g] += p;
    this.ls2[g] += p * p;
  }

  removeLib(g, p) {
    this.pl[g]--;
    this.ls[g] -= p;
    this.ls2[g] -= p * p;
  }

  inAtari(g) {
    const n = this.pl[g], s = this.ls[g];
    return n > 0 && n * this.ls2[g] === s * s;
  }

  /** The one liberty of a group in atari. */
  atariLib(g) {
    return this.ls[g] / this.pl[g];
  }

  removeEmpty(p) {
    const i = this.emptyAt[p], last = this.empties[--this.nEmpty];
    (this.empties[i] = last), (this.emptyAt[last] = i);
  }

  addEmpty(p) {
    (this.emptyAt[p] = this.nEmpty), (this.empties[this.nEmpty++] = p);
  }

  /*
   * The hot paths below - legal, play, isEye, libertiesAfter, playoutMove -
   * are written with the four neighbours spelled out and with several
   * assignments to a statement. That is not style: the sandbox stops a call
   * after a number of *statements*, so a playout's cost is counted in them, and
   * writing these out roughly halved what a playout move costs - twice the
   * playouts for the same limit.
   */

  /** Whether c may play at p: empty, not the ko, and not suicide. */
  legal(p, c) {
    const color = this.color;
    if (color[p] !== EMPTY || p === this.ko) return false;
    const w = this.w;
    const a = color[p - w], b = color[p + 1], d = color[p + w], e = color[p - 1];
    if (a === EMPTY || b === EMPTY || d === EMPTY || e === EMPTY) return true;
    return this.keeps(a, p - w, c) || this.keeps(b, p + 1, c) || this.keeps(d, p + w, c) || this.keeps(e, p - 1, c);
  }

  /**
   * Whether the stone at q, of colour k, leaves c's move beside it a liberty:
   * a friendly group with a liberty elsewhere, or an enemy group the move
   * captures.
   */
  keeps(k, q, c) {
    if (k === EDGE) return false;
    const g = this.head[q], n = this.pl[g], s = this.ls[g];
    return k === c ? n * this.ls2[g] !== s * s : n * this.ls2[g] === s * s;
  }

  /** Plays a legal move, answering how many stones it captured. */
  play(p, c) {
    const color = this.color, head = this.head, w = this.w, o = 3 - c;
    this.removeEmpty(p);
    (color[p] = c), (head[p] = p), (this.next[p] = p), (this.size[p] = 1), (this.pl[p] = 0), (this.ls[p] = 0), (this.ls2[p] = 0);
    this.touch(p - w, p), this.touch(p + 1, p), this.touch(p + w, p), this.touch(p - 1, p);
    if (color[p - w] === c && head[p - w] !== head[p]) this.merge(head[p - w], head[p]);
    if (color[p + 1] === c && head[p + 1] !== head[p]) this.merge(head[p + 1], head[p]);
    if (color[p + w] === c && head[p + w] !== head[p]) this.merge(head[p + w], head[p]);
    if (color[p - 1] === c && head[p - 1] !== head[p]) this.merge(head[p - 1], head[p]);
    let captured = 0, at = 0;
    if (color[p - w] === o && this.pl[head[p - w]] === 0) (captured += this.size[head[p - w]]), (at = p - w), this.removeGroup(head[p - w]);
    if (color[p + 1] === o && this.pl[head[p + 1]] === 0) (captured += this.size[head[p + 1]]), (at = p + 1), this.removeGroup(head[p + 1]);
    if (color[p + w] === o && this.pl[head[p + w]] === 0) (captured += this.size[head[p + w]]), (at = p + w), this.removeGroup(head[p + w]);
    if (color[p - 1] === o && this.pl[head[p - 1]] === 0) (captured += this.size[head[p - 1]]), (at = p - 1), this.removeGroup(head[p - 1]);
    const g = head[p];
    (this.ko = captured === 1 && this.size[g] === 1 && this.inAtari(g) ? at : 0), (this.caps[c] += captured), (this.last = p);
    return captured;
  }

  /** What a new stone at p does to its neighbour q: a liberty for its own group, one fewer for a group beside it. */
  touch(q, p) {
    const k = this.color[q];
    if (k === EMPTY) (this.pl[p]++), (this.ls[p] += q), (this.ls2[p] += q * q);
    else if (k !== EDGE) {
      const g = this.head[q];
      (this.pl[g]--), (this.ls[g] -= p), (this.ls2[g] -= p * p);
    }
  }

  pass() {
    this.ko = 0;
    this.last = 0;
  }

  merge(a, b) {
    const head = this.head;
    const next = this.next;
    let big = a;
    let small = b;
    if (this.size[a] < this.size[b]) {
      big = b;
      small = a;
    }
    let s = small;
    do {
      head[s] = big;
      s = next[s];
    } while (s !== small);
    const t = next[big];
    next[big] = next[small];
    next[small] = t;
    this.size[big] += this.size[small];
    this.pl[big] += this.pl[small];
    this.ls[big] += this.ls[small];
    this.ls2[big] += this.ls2[small];
  }

  removeGroup(g) {
    const color = this.color;
    const next = this.next;
    const dirs = this.dirs;
    let s = g;
    do {
      color[s] = EMPTY;
      this.addEmpty(s);
      s = next[s];
    } while (s !== g);
    s = g;
    do {
      for (let d = 0; d < 4; d++) {
        const r = s + dirs[d];
        const k = color[r];
        if (k === BLACK || k === WHITE) {
          this.addLib(this.head[r], s);
        }
      }
      s = next[s];
    } while (s !== g);
  }

  /** A group's real liberties, counted up to `most`. */
  liberties(g, most) {
    const color = this.color;
    const next = this.next;
    const dirs = this.dirs;
    const mark = this.mark;
    const stamp = ++this.stamp;
    let count = 0;
    let s = g;
    do {
      for (let d = 0; d < 4; d++) {
        const r = s + dirs[d];
        if (color[r] === EMPTY && mark[r] !== stamp) {
          mark[r] = stamp;
          if (++count >= most) {
            return count;
          }
        }
      }
      s = next[s];
    } while (s !== g);
    return count;
  }

  /** The stones of a group, as board indices. */
  stones(g) {
    const found = [];
    let s = g;
    do {
      found.push(s);
      s = this.next[s];
    } while (s !== g);
    return found;
  }

  /**
   * Whether p is an eye of c's: every neighbour c's or the edge, and the
   * diagonals not held by the other side - none of them on the edge, at most
   * one in the middle of the board.
   */
  isEye(p, c) {
    const color = this.color, w = this.w;
    const a = color[p - w], b = color[p + 1], d = color[p + w], e = color[p - 1];
    if ((a !== c && a !== EDGE) || (b !== c && b !== EDGE) || (d !== c && d !== EDGE) || (e !== c && e !== EDGE)) return false;
    const o = 3 - c;
    const f = color[p - w - 1], g = color[p - w + 1], h = color[p + w - 1], i = color[p + w + 1];
    return (f === EDGE || g === EDGE || h === EDGE || i === EDGE ? 1 : 0) + (f === o) + (g === o) + (h === o) + (i === o) < 2;
  }

  /**
   * Roughly how many liberties c's stone at p would have, quickly: its empty
   * neighbours, one more for a friendly group that has a liberty elsewhere,
   * and one for each enemy group it captures. Good enough for a playout; the
   * tree asks `exactLibertiesAfter` where it matters. Leaves `grown`, roughly
   * how large the group would be.
   */
  libertiesAfter(p, c) {
    const color = this.color, w = this.w;
    this.grown = 1;
    return this.libertyFrom(color[p - w], p - w, c) + this.libertyFrom(color[p + 1], p + 1, c) + this.libertyFrom(color[p + w], p + w, c) + this.libertyFrom(color[p - 1], p - 1, c);
  }

  libertyFrom(k, q, c) {
    if (k === EMPTY) return 1;
    if (k === EDGE) return 0;
    const g = this.head[q], n = this.pl[g], s = this.ls[g];
    if (k !== c) return n * this.ls2[g] === s * s ? 1 : 0;
    this.grown += this.size[g];
    return n * this.ls2[g] === s * s ? 0 : 1;
  }

  /** How many liberties c's stone at p would really have, counted up to `most`, by playing it on a copy. */
  exactLibertiesAfter(p, c, most) {
    const trial = this.scratch === undefined || this.scratch.n !== this.n ? (this.scratch = this.copy()) : this.scratch;
    this.copyInto(trial);
    trial.play(p, c);
    const g = trial.head[p];
    this.grownExact = trial.size[g];
    return trial.liberties(g, most);
  }

  /** How many stones c's move at p captures, counted by group. */
  captures(p, c) {
    const color = this.color;
    const head = this.head;
    const dirs = this.dirs;
    const o = 3 - c;
    let taken = 0;
    let seen1 = 0;
    let seen2 = 0;
    let seen3 = 0;
    for (let d = 0; d < 4; d++) {
      const q = p + dirs[d];
      if (color[q] === o) {
        const g = head[q];
        if (g !== seen1 && g !== seen2 && g !== seen3 && this.inAtari(g)) {
          taken += this.size[g];
        }
        if (d === 0) seen1 = g;
        else if (d === 1) seen2 = g;
        else seen3 = g;
      }
    }
    return taken;
  }

  /**
   * One move of a light playout: take a group that just stepped into atari,
   * save one of ours the last move put there, and otherwise a random legal
   * move that neither fills our own eye nor walks a group of three or more
   * into atari. 0 is a pass, when nothing is left.
   */
  playoutMove(c, rand) {
    const last = this.last;
    if (last !== 0 && this.color[last] === 3 - c) {
      const urgent = this.urgent(last, c);
      if (urgent !== 0) return urgent;
    }
    const empties = this.empties, emptyAt = this.emptyAt;
    let k = this.nEmpty;
    while (k > 0) {
      const i = (rand() * k) | 0, p = empties[i];
      if (!this.isEye(p, c) && this.legal(p, c) && (this.libertiesAfter(p, c) >= 2 || this.grown < 3)) return p;
      k--, (empties[i] = empties[k]), (emptyAt[empties[i]] = i), (empties[k] = p), (emptyAt[p] = k);
    }
    return 0;
  }

  /** The answer to the last move, at `last`, where one is forced: take what it left in atari, or save what it put there. */
  urgent(last, c) {
    const head = this.head, color = this.color, w = this.w;
    const g = head[last];
    if (this.inAtari(g)) {
      const lib = this.atariLib(g);
      if (this.legal(lib, c)) return lib;
    }
    for (const q of [last - w, last + 1, last + w, last - 1]) {
      if (color[q] === c && this.inAtari(head[q])) {
        const lib = this.atariLib(head[q]);
        if (this.legal(lib, c) && this.libertiesAfter(lib, c) >= 2) return lib;
      }
    }
    return 0;
  }

  /**
   * Black's margin by area once a playout has ended: stones, and every empty
   * point whose neighbours are one colour's. A playout leaves only small eyes
   * empty, so that is the whole count. When `own` is given, each point's owner
   * is added into it, +1 Black and -1 White.
   */
  areaMargin(own) {
    const color = this.color, points = this.points, w = this.w;
    let margin = 0;
    for (let i = 0; i < points.length; i++) {
      const p = points[i];
      let k = color[p];
      if (k === EMPTY) {
        const a = color[p - w], b = color[p + 1], d = color[p + w], e = color[p - 1];
        const black = a === BLACK || b === BLACK || d === BLACK || e === BLACK;
        const white = a === WHITE || b === WHITE || d === WHITE || e === WHITE;
        k = black && !white ? BLACK : white && !black ? WHITE : EMPTY;
      }
      if (k === BLACK) (margin++), own !== undefined && own[p]++;
      else if (k === WHITE) (margin--), own !== undefined && own[p]--;
    }
    return margin;
  }
}

/**
 * Plays a position out from c to move, answering how many moves it took.
 * `amaf` records which colour first played each point, for RAVE.
 */
function playout(b, c, rand, amaf, most) {
  let passes = 0, moves = 0;
  while (passes < 2 && moves < most) {
    const p = b.playoutMove(c, rand);
    if (p === 0) (passes++), b.pass();
    else (passes = 0), b.play(p, c), amaf !== null && amaf[p] === 0 && (amaf[p] = c);
    (c = 3 - c), moves++;
  }
  return moves;
}

/* ------------------------------------------------------------------ */
/* Points and their names                                              */
/* ------------------------------------------------------------------ */

function pointName(x, y, n) {
  return LETTERS[x] + String(n - y);
}

function nameOf(b, p) {
  return pointName(b.xOf(p), b.yOf(p), b.n);
}

function sgfPoint(x, y) {
  return String.fromCharCode(97 + x) + String.fromCharCode(97 + y);
}

/**
 * A move as a person or a model writes it: `D4`, `d4`, `pass`, `resign`, or
 * an SGF point like `dd`. Answers `{ x, y }`, `'pass'` or `'resign'`, or
 * throws saying what was wrong with it.
 */
function parseMove(given, n) {
  const written = typeof given === 'string' ? given.trim() : String(given ?? '').trim();
  const lower = written.toLowerCase();
  if (lower === 'pass') {
    return 'pass';
  }
  if (lower === 'resign' || lower === 'resigns') {
    return 'resign';
  }
  if (written === '') {
    throw new Error('no move was given - write a point like D4, or pass, or resign');
  }
  const human = /^([A-Za-z])\s*-?\s*(\d{1,2})$/.exec(written);
  if (human !== null) {
    const letter = human[1].toUpperCase();
    if (letter === 'I') {
      throw new Error(`there is no column I on a Go board - the columns skip it, so H is followed by J`);
    }
    const x = LETTERS.indexOf(letter);
    const row = Number(human[2]);
    if (x < 0 || x >= n || row < 1 || row > n) {
      throw new Error(`${written} is off the ${n}x${n} board - columns run A to ${LETTERS[n - 1]} (no I) and rows 1 to ${n}`);
    }
    return { x, y: n - row };
  }
  if (/^[a-z]{2}$/.test(written)) {
    if (written === 'tt' && n <= 19) {
      return 'pass';
    }
    const x = written.charCodeAt(0) - 97;
    const y = written.charCodeAt(1) - 97;
    if (x < n && y < n) {
      return { x, y };
    }
  }
  throw new Error(`"${written}" is not a move - write a point like D4 (a column letter, no I, then a row number), or pass, or resign`);
}

/** Where the star points are, as (x, row-from-the-bottom) lines. */
function starLines(n) {
  if (n === 9) return [2, 4, 6];
  if (n === 13) return [3, 6, 9];
  if (n === 19) return [3, 9, 15];
  return [];
}

function starPoints(n) {
  const lines = starLines(n);
  const found = [];
  for (const x of lines) {
    for (const y of lines) {
      found.push({ x, y });
    }
  }
  return found;
}

/**
 * The fixed handicap points, in the order they are added: the two opposite
 * corners first, then the other two, the middle on an odd count, and the
 * sides for six and more - as Japanese and Chinese rules both place them.
 */
function handicapPoints(n, count) {
  const [lo, mid, hi] = starLines(n);
  const at = (x, row) => ({ x, y: n - 1 - row });
  const corners = [at(hi, hi), at(lo, lo), at(hi, lo), at(lo, hi)];
  const centre = at(mid, mid);
  const sidesLR = [at(lo, mid), at(hi, mid)];
  const sidesTB = [at(mid, lo), at(mid, hi)];
  if (count <= 1) return [];
  if (count <= 4) return corners.slice(0, count);
  if (count === 5) return [...corners, centre];
  if (count === 6) return [...corners, ...sidesLR];
  if (count === 7) return [...corners, ...sidesLR, centre];
  if (count === 8) return [...corners, ...sidesLR, ...sidesTB];
  return [...corners, ...sidesLR, ...sidesTB, centre];
}

/* ------------------------------------------------------------------ */
/* SGF                                                                 */
/* ------------------------------------------------------------------ */

/**
 * The main line of an SGF game tree, as a list of nodes, each a map of a
 * property to its values. Variations are read past - the first one at every
 * branch is the game - because a game in a chat has one line.
 */
function parseSgfNodes(text) {
  let i = text.indexOf('(');
  if (i < 0) {
    throw new Error('that is not SGF - a game record starts with "(;"');
  }
  const nodes = [];

  function skipSpace() {
    while (i < text.length && /\s/.test(text[i])) i++;
  }

  function value() {
    /* At '[': read to the matching unescaped ']'. */
    i++;
    let out = '';
    while (i < text.length && text[i] !== ']') {
      if (text[i] === '\\') {
        i++;
        if (text[i] === '\n' || text[i] === '\r') {
          /* A soft line break: an escaped newline is nothing. */
          if (text[i] === '\r' && text[i + 1] === '\n') i++;
          i++;
          continue;
        }
      }
      out += text[i];
      i++;
    }
    if (i >= text.length) {
      throw new Error('the SGF ends inside a property value - a "]" is missing');
    }
    i++;
    return out;
  }

  function node() {
    /* At ';'. */
    i++;
    const props = {};
    skipSpace();
    while (i < text.length && /[A-Za-z]/.test(text[i])) {
      let ident = '';
      while (i < text.length && /[A-Za-z]/.test(text[i])) {
        /* FF[3] allowed lower case inside an identifier; only the capitals name the property. */
        if (text[i] >= 'A' && text[i] <= 'Z') ident += text[i];
        i++;
      }
      skipSpace();
      const values = [];
      while (text[i] === '[') {
        values.push(value());
        skipSpace();
      }
      if (values.length === 0) {
        throw new Error(`the SGF property ${ident} has no value`);
      }
      props[ident] = (props[ident] ?? []).concat(values);
    }
    return props;
  }

  /** A game tree: '(' then nodes then sub-trees then ')'. Only the first sub-tree is the main line. */
  function tree(mainLine) {
    i++;
    skipSpace();
    while (text[i] === ';') {
      const read = node();
      if (mainLine) nodes.push(read);
      skipSpace();
    }
    let first = true;
    while (text[i] === '(') {
      tree(mainLine && first);
      first = false;
      skipSpace();
    }
    if (text[i] !== ')') {
      throw new Error(`the SGF is not well formed near character ${i + 1}`);
    }
    i++;
  }

  tree(true);
  if (nodes.length === 0) {
    throw new Error('the SGF holds no game');
  }
  return nodes;
}

function escapeSgf(text) {
  return String(text).replace(/\\/g, '\\\\').replace(/]/g, '\\]');
}

/** Points of a setup property, with FF[4]'s compressed rectangles opened up. */
function setupPoints(values, n) {
  const found = [];
  for (const raw of values) {
    const v = raw.trim();
    const box = /^([a-z]{2}):([a-z]{2})$/.exec(v);
    const corners = box === null ? [v, v] : [box[1], box[2]];
    if (!/^[a-z]{2}$/.test(corners[0]) || !/^[a-z]{2}$/.test(corners[1])) {
      throw new Error(`"${v}" is not an SGF point`);
    }
    const x1 = corners[0].charCodeAt(0) - 97;
    const y1 = corners[0].charCodeAt(1) - 97;
    const x2 = corners[1].charCodeAt(0) - 97;
    const y2 = corners[1].charCodeAt(1) - 97;
    for (let x = Math.min(x1, x2); x <= Math.max(x1, x2); x++) {
      for (let y = Math.min(y1, y2); y <= Math.max(y1, y2); y++) {
        if (x >= n || y >= n) {
          throw new Error(`the setup point ${v} is off a ${n}x${n} board`);
        }
        found.push({ x, y });
      }
    }
  }
  return found;
}

function rulesOf(text) {
  const said = String(text ?? '').trim().toLowerCase();
  if (said === '' || said === 'chinese' || said === 'area' || said === 'cn') return 'chinese';
  if (said === 'japanese' || said === 'territory' || said === 'jp' || said === 'korean') return 'japanese';
  /* AGA, New Zealand and Tromp-Taylor all count area. */
  if (/aga|nz|new zealand|tromp|ing/.test(said)) return 'chinese';
  return null;
}

function defaultKomi(rules, handicap) {
  if (handicap >= 1) return 0.5;
  return rules === 'japanese' ? 6.5 : 7.5;
}

/**
 * A game, read from SGF: size, rules, komi, handicap, the stones set up
 * before the first move, who plays which side, the moves and the result.
 */
function parseGame(text) {
  const nodes = parseSgfNodes(text);
  const root = nodes[0];
  const one = (props, name) => (props[name] === undefined ? undefined : props[name][0]);
  const gm = one(root, 'GM');
  if (gm !== undefined && gm.trim() !== '1') {
    throw new Error(`that SGF is a record of game ${gm}, not of Go (GM[1])`);
  }
  const sz = (one(root, 'SZ') ?? '19').trim();
  if (sz.includes(':')) {
    throw new Error('a rectangular board is not something this plugin plays on');
  }
  const n = Number(sz);
  if (!SIZES.includes(n)) {
    throw new Error(`a ${sz}x${sz} board is not one this plugin plays on - 9, 13 or 19`);
  }
  const rules = rulesOf(one(root, 'RU')) ?? 'chinese';
  const handicap = Math.max(0, Math.floor(Number(one(root, 'HA') ?? 0)) || 0);
  /* KM[] says nothing, and Number('') would read it as no komi at all. */
  const kmText = (one(root, 'KM') ?? '').trim();
  const km = kmText === '' ? NaN : Number(kmText);
  const komi = Number.isFinite(km) ? km : defaultKomi(rules, handicap);
  const game = {
    n,
    rules,
    komi,
    handicap,
    setup: { 1: [], 2: [] },
    first: BLACK,
    moves: [],
    result: (one(root, 'RE') ?? '').trim() || null,
    pb: (one(root, 'PB') ?? '').trim(),
    pw: (one(root, 'PW') ?? '').trim(),
  };
  let firstMoveSeen = false;
  for (const props of nodes) {
    /* Points cleared before the first move take back what an earlier node set up there. */
    if (props.AE !== undefined && !firstMoveSeen) {
      const cleared = new Set(setupPoints(props.AE, n).map((pt) => pt.x + ',' + pt.y));
      for (const colour of [BLACK, WHITE]) {
        game.setup[colour] = game.setup[colour].filter((pt) => !cleared.has(pt.x + ',' + pt.y));
      }
    }
    for (const [name, colour] of [['AB', BLACK], ['AW', WHITE]]) {
      if (props[name] !== undefined) {
        if (firstMoveSeen) {
          throw new Error('stones set up in the middle of the game are not something this plugin replays');
        }
        for (const point of setupPoints(props[name], n)) game.setup[colour].push(point);
      }
    }
    if (props.AE !== undefined && firstMoveSeen) {
      throw new Error('stones taken off in the middle of the game are not something this plugin replays');
    }
    if (props.PL !== undefined && !firstMoveSeen) {
      game.first = props.PL[0].trim().toUpperCase() === 'W' ? WHITE : BLACK;
    }
    for (const [name, colour] of [['B', BLACK], ['W', WHITE]]) {
      if (props[name] !== undefined) {
        const v = props[name][0].trim();
        if (!firstMoveSeen && game.moves.length === 0) {
          game.first = colour;
        }
        firstMoveSeen = true;
        if (v === '' || (v === 'tt' && n <= 19)) {
          game.moves.push({ c: colour, x: -1, y: -1 });
        } else {
          if (!/^[a-z]{2}$/.test(v)) {
            throw new Error(`"${v}" is not an SGF move`);
          }
          const x = v.charCodeAt(0) - 97;
          const y = v.charCodeAt(1) - 97;
          if (x >= n || y >= n) {
            throw new Error(`the move ${v} is off a ${n}x${n} board`);
          }
          game.moves.push({ c: colour, x, y });
        }
      }
    }
  }
  /* A record that says the handicap and sets up nothing gets the fixed points. */
  if (handicap >= 2 && game.setup[BLACK].length === 0 && game.moves.length === 0) {
    game.setup[BLACK] = handicapPoints(n, handicap);
    game.first = WHITE;
  }
  if (game.handicap >= 2 && game.setup[BLACK].length > 0 && nodes[0].PL === undefined && game.moves.length === 0) {
    game.first = WHITE;
  }
  return game;
}

/** A game as SGF: one line, the root's properties and then every move. */
function writeSgf(game) {
  let root = `;GM[1]FF[4]CA[UTF-8]AP[Orknux Go:${VERSION}]SZ[${game.n}]`;
  root += `RU[${game.rules === 'japanese' ? 'Japanese' : 'Chinese'}]KM[${game.komi}]`;
  if (game.handicap > 0) root += `HA[${game.handicap}]`;
  if (game.pb !== '') root += `PB[${escapeSgf(game.pb)}]`;
  if (game.pw !== '') root += `PW[${escapeSgf(game.pw)}]`;
  if (game.result !== null) root += `RE[${escapeSgf(game.result)}]`;
  for (const colour of [BLACK, WHITE]) {
    if (game.setup[colour].length > 0) {
      root += (colour === BLACK ? 'AB' : 'AW') + game.setup[colour].map((pt) => `[${sgfPoint(pt.x, pt.y)}]`).join('');
    }
  }
  const setupGiven = game.setup[BLACK].length + game.setup[WHITE].length > 0;
  /* With no moves, PL is the only thing saying who starts: White, on an empty board, is said too. */
  if ((setupGiven || game.first !== BLACK) && game.moves.length === 0) {
    root += `PL[${SGF_COLOUR[game.first]}]`;
  }
  let moves = '';
  for (const m of game.moves) {
    moves += `;${SGF_COLOUR[m.c]}[${m.x < 0 ? '' : sgfPoint(m.x, m.y)}]`;
  }
  return `(${root}${moves})`;
}

/* ------------------------------------------------------------------ */
/* Replaying a game                                                    */
/* ------------------------------------------------------------------ */

/** Why c may not play at p, in a sentence, or null where it may. */
function illegality(b, p, c, history, superko) {
  const name = nameOf(b, p);
  if (b.color[p] !== EMPTY) {
    return `${name} already holds a ${NAMES[b.color[p]]} stone`;
  }
  if (p === b.ko) {
    return `${name} would take the ko straight back - ${NAMES[c]} has to play somewhere else first, and may retake it after`;
  }
  if (!b.legal(p, c)) {
    return `${name} would leave the stone with no liberties and capture nothing, and suicide is not allowed`;
  }
  if (superko && history !== null) {
    const trial = b.copy();
    trial.play(p, c);
    if (history.has(trial.key())) {
      return `${name} would repeat an earlier whole-board position, which the superko rule forbids`;
    }
  }
  return null;
}

/**
 * The position a game has reached: the board, whose turn it is, the
 * positions seen (for superko), consecutive passes and the last move.
 * A record holding an illegal move is refused, naming it.
 */
function replay(game) {
  const n = game.n;
  const b = new Board(n);
  for (const colour of [BLACK, WHITE]) {
    for (const pt of game.setup[colour]) {
      const p = b.at(pt.x, pt.y);
      if (b.color[p] !== EMPTY) {
        throw new Error(`the record sets up two stones on ${pointName(pt.x, pt.y, n)}`);
      }
      b.play(p, colour);
    }
  }
  b.ko = 0;
  b.last = 0;
  b.caps[1] = 0;
  b.caps[2] = 0;
  const superko = game.rules === 'chinese';
  const history = new Set([b.key()]);
  let toMove = game.first;
  let passes = 0;
  let lastMove = null;
  game.moves.forEach((m, i) => {
    if (m.x < 0) {
      b.pass();
      passes++;
      lastMove = { c: m.c, p: 0 };
    } else {
      const p = b.at(m.x, m.y);
      const why = illegality(b, p, m.c, history, superko);
      if (why !== null) {
        throw new Error(`move ${i + 1} of the record (${CAPITALS[m.c]} ${pointName(m.x, m.y, n)}) is not legal: ${why}`);
      }
      b.play(p, m.c);
      history.add(b.key());
      passes = 0;
      lastMove = { c: m.c, p };
    }
    toMove = 3 - m.c;
  });
  return { board: b, toMove, history, passes, lastMove, superko };
}

/**
 * Whether the record's result decides the game, by the SGF spec: a win
 * (B+..., W+...) or a draw (0, Draw). `?` (unknown) and `Void` (no result)
 * are kept and written back, but leave the game going.
 */
function isDecided(game) {
  const result = game.result === null ? '' : game.result.trim();
  return /^[BW]\+/i.test(result) || /^(0|draw)$/i.test(result);
}

/** Which colour, if any, the engine plays in this game, by the names on the record. */
function engineColour(game) {
  if (game.pw === ENGINE && game.pb !== ENGINE) return WHITE;
  if (game.pb === ENGINE && game.pw !== ENGINE) return BLACK;
  return 0;
}

/* ------------------------------------------------------------------ */
/* Scoring                                                             */
/* ------------------------------------------------------------------ */

/**
 * Plays the position out many times and answers how often each point ended
 * up Black's (+1) or White's (-1), averaged, and how often Black won.
 */
function ownership(b, toMove, komi, budgetMoves, deadline, rand) {
  const own = new Float64Array(b.len);
  const trial = b.copy();
  const most = b.n * b.n * 3;
  let spent = 0;
  let playouts = 0;
  let blackWins = 0;
  while ((spent < budgetMoves && Date.now() < deadline) || playouts < 8) {
    b.copyInto(trial);
    spent += playout(trial, toMove, rand, null, most) + Math.ceil((b.n * b.n * 6 + 100) / STATEMENTS_PER_MOVE);
    if (trial.areaMargin(own) - komi > 0) blackWins++;
    playouts++;
    if (playouts >= 2000) break;
  }
  for (let p = 0; p < own.length; p++) own[p] /= playouts;
  return { own, playouts, blackWinRate: blackWins / playouts };
}

/** Groups whose stones the playouts mostly gave to the other side. */
function deadFromOwnership(b, own) {
  const dead = new Set();
  const seen = new Set();
  for (const p of b.points) {
    const c = b.color[p];
    if (c !== BLACK && c !== WHITE) continue;
    const g = b.head[p];
    if (seen.has(g)) continue;
    seen.add(g);
    const stones = b.stones(g);
    let sum = 0;
    for (const s of stones) sum += own[s];
    const average = sum / stones.length;
    if ((c === BLACK && average < -0.2) || (c === WHITE && average > 0.2)) {
      for (const s of stones) dead.add(s);
    }
  }
  return dead;
}

/** Dead stones named by the players: any stone of a group marks the whole group. */
function deadFromNames(b, text) {
  const dead = new Set();
  const said = String(text ?? '').trim();
  if (said === '' || /^none$/i.test(said)) return dead;
  for (const word of said.split(/[\s,;]+/).filter(Boolean)) {
    const pt = parseMove(word, b.n);
    if (typeof pt === 'string') {
      throw new Error(`"${word}" is not a point - name dead stones like C3 D4`);
    }
    const p = b.at(pt.x, pt.y);
    if (b.color[p] !== BLACK && b.color[p] !== WHITE) {
      throw new Error(`${word.toUpperCase()} is empty, so there is no stone there to call dead`);
    }
    for (const s of b.stones(b.head[p])) dead.add(s);
  }
  return dead;
}

/**
 * The count, with the dead stones taken off: each empty region (and the
 * points the dead stones stood on) bordered by one colour's live stones only
 * is that colour's; a region touching both is nobody's. Area rules count
 * stones and territory; territory rules count territory and prisoners.
 */
function count(b, dead, komi, rules, own) {
  const n = b.n;
  const color = b.color;
  const dirs = b.dirs;
  const owner = new Uint8Array(b.len);
  const seen = new Uint8Array(b.len);
  const live = (p) => (color[p] === BLACK || color[p] === WHITE) && !dead.has(p);
  const tally = {
    black: { stones: 0, territory: 0, prisoners: b.caps[BLACK], dead: 0 },
    white: { stones: 0, territory: 0, prisoners: b.caps[WHITE], dead: 0 },
  };
  for (const p of b.points) {
    if (live(p)) {
      if (color[p] === BLACK) tally.black.stones++;
      else tally.white.stones++;
      owner[p] = color[p];
      continue;
    }
    if (seen[p]) continue;
    const region = [p];
    seen[p] = 1;
    let touchesB = false;
    let touchesW = false;
    for (let i = 0; i < region.length; i++) {
      const q = region[i];
      for (let d = 0; d < 4; d++) {
        const r = q + dirs[d];
        if (color[r] === EDGE) continue;
        if (live(r)) {
          if (color[r] === BLACK) touchesB = true;
          else touchesW = true;
        } else if (!seen[r]) {
          seen[r] = 1;
          region.push(r);
        }
      }
    }
    const who = touchesB && !touchesW ? BLACK : touchesW && !touchesB ? WHITE : EMPTY;
    for (const q of region) {
      /* A game still going has open regions; there the playouts' view of each point is the better guess. */
      const leans = own === undefined ? who : own[q] > 0.4 ? BLACK : own[q] < -0.4 ? WHITE : who;
      owner[q] = leans;
      if (leans === BLACK) tally.black.territory++;
      else if (leans === WHITE) tally.white.territory++;
    }
  }
  for (const p of dead) {
    if (color[p] === BLACK) tally.black.dead++;
    else if (color[p] === WHITE) tally.white.dead++;
  }
  let black;
  let white;
  if (rules === 'japanese') {
    /* Territory, plus prisoners: those captured in play and the dead stones taken off at the end. */
    black = tally.black.territory + tally.black.prisoners + tally.white.dead;
    white = tally.white.territory + tally.white.prisoners + tally.black.dead + komi;
  } else {
    black = tally.black.stones + tally.black.territory;
    white = tally.white.stones + tally.white.territory + komi;
  }
  const margin = black - white;
  const result = margin > 0 ? `B+${fmt(margin)}` : margin < 0 ? `W+${fmt(-margin)}` : 'Draw';
  return { tally, black, white, margin, result, owner, n };
}

function fmt(value) {
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 10) / 10);
}

/* ------------------------------------------------------------------ */
/* The engine                                                          */
/* ------------------------------------------------------------------ */

const EXPAND_AT = 8;
const RAVE_EQUIV = 3500;
const PRIOR_EVEN = 10;
const PRIOR_CAPTURE_ONE = 15;
const PRIOR_CAPTURE_MANY = 30;
const PRIOR_SAVE = 30;
const PRIOR_SELF_ATARI = 10;
const PRIOR_NEAR = [0, 24, 22, 8];
const PRIOR_EMPTY_AREA = 10;

class SearchNode {
  constructor(p, mover) {
    this.p = p;
    this.mover = mover;
    this.n = 0;
    this.w = 0;
    this.rn = 0;
    this.rw = 0;
    this.v = 0;
    this.vw = 0;
    this.kids = null;
    this.tactical = false;
  }
}

/** Whether anything stands within Manhattan distance three of p. */
function quietAround(b, p) {
  const x0 = b.xOf(p);
  const y0 = b.yOf(p);
  const n = b.n;
  for (let dy = -3; dy <= 3; dy++) {
    const y = y0 + dy;
    if (y < 0 || y >= n) continue;
    const reach = 3 - Math.abs(dy);
    for (let dx = -reach; dx <= reach; dx++) {
      const x = x0 + dx;
      if (x < 0 || x >= n) continue;
      const k = b.color[b.at(x, y)];
      if (k === BLACK || k === WHITE) return false;
    }
  }
  return true;
}

/**
 * Every move c may sensibly make here, each with its prior: virtual visits
 * and wins that steer the search before any playout has said anything.
 */
function expand(node, b, c) {
  const kids = [];
  let exact = 0;
  const n = b.n;
  const last = b.last;
  const lx = last === 0 ? -9 : b.xOf(last);
  const ly = last === 0 ? -9 : b.yOf(last);
  const head = b.head;
  const dirs = b.dirs;
  for (const p of b.points) {
    if (b.color[p] !== EMPTY || !b.legal(p, c) || b.isEye(p, c)) continue;
    const kid = new SearchNode(p, c);
    let pn = PRIOR_EVEN;
    let pw = PRIOR_EVEN / 2;
    const taken = b.captures(p, c);
    if (taken > 0) {
      const bonus = taken > 1 ? PRIOR_CAPTURE_MANY : PRIOR_CAPTURE_ONE;
      pn += bonus;
      pw += bonus;
      kid.tactical = true;
    }
    let saves = false;
    for (let d = 0; d < 4; d++) {
      const q = p + dirs[d];
      if (b.color[q] === c && b.inAtari(head[q])) saves = true;
    }
    if (saves || b.libertiesAfter(p, c) <= 2) {
      exact++;
      const libs = b.exactLibertiesAfter(p, c, 3);
      if (saves && libs >= 2) {
        const bonus = PRIOR_SAVE + Math.min(30, 4 * b.grownExact);
        pn += bonus;
        pw += bonus;
        kid.tactical = true;
      }
      if (libs <= 1 && taken === 0) {
        pn += PRIOR_SELF_ATARI * Math.min(4, b.grownExact);
      }
    }
    if (last !== 0) {
      const x = b.xOf(p);
      const y = b.yOf(p);
      const d = Math.abs(x - lx) + Math.abs(y - ly);
      if (d <= 3) {
        pn += PRIOR_NEAR[d];
        pw += PRIOR_NEAR[d];
      }
    }
    const x = b.xOf(p);
    const y = b.yOf(p);
    const line = Math.min(x, y, n - 1 - x, n - 1 - y);
    if (line <= 1 || line === 2 || (line === 3 && n >= 13)) {
      if (quietAround(b, p)) {
        pn += PRIOR_EMPTY_AREA;
        if (line >= 2) pw += PRIOR_EMPTY_AREA;
      }
    }
    kid.n = pn;
    kid.w = pw;
    kid.rn = pn;
    kid.rw = pw;
    kids.push(kid);
  }
  node.kids = kids;
  /* What that cost, in playout moves: the budget is kept in those. */
  return Math.ceil((b.n * b.n * 12 + kids.length * 30 + exact * 100) / STATEMENTS_PER_MOVE);
}

function pick(node) {
  const kids = node.kids;
  let best = null, bestValue = -1;
  for (let i = 0; i < kids.length; i++) {
    const k = kids[i], beta = k.rn / (k.rn + k.n + (k.rn * k.n) / RAVE_EQUIV), value = (1 - beta) * (k.w / k.n) + beta * (k.rw / k.rn);
    if (value > bestValue) (bestValue = value), (best = k);
  }
  return best;
}

/**
 * The search itself: from `b` with c to move, until the playout-move budget
 * or the clock runs out. Answers the root, with its children counted, and
 * the ownership every playout saw.
 */
function search(b, c, komi, budgetMoves, deadline, rand) {
  const root = new SearchNode(0, 3 - c);
  let spent = expand(root, b, c);
  /* Counting what every iteration costs besides its moves - choosing, scoring, RAVE - which a short late-game playout is mostly made of. */
  const perLevel = Math.ceil((b.n * b.n * 7) / STATEMENTS_PER_MOVE);
  const perIteration = Math.ceil((b.n * b.n * 6 + 200) / STATEMENTS_PER_MOVE);
  root.v = 1;
  const own = new Float64Array(b.len);
  const amaf = new Uint8Array(b.len);
  const trial = b.copy();
  const most = b.n * b.n * 3;
  const path = [];
  let playouts = 0;
  if (root.kids.length === 0) {
    return { root, own, playouts };
  }
  while ((spent < budgetMoves && Date.now() < deadline) || playouts < 16) {
    b.copyInto(trial);
    amaf.fill(0);
    path.length = 0;
    path.push(root);
    let node = root;
    let colour = c;
    while (node.kids !== null && node.kids.length > 0) {
      const kid = pick(node);
      trial.play(kid.p, colour);
      if (amaf[kid.p] === 0) amaf[kid.p] = colour;
      path.push(kid);
      node = kid;
      colour = 3 - colour;
      spent++;
    }
    if (node.kids === null && node.v >= EXPAND_AT) {
      spent += expand(node, trial, colour);
      if (node.kids.length > 0) {
        const kid = pick(node);
        trial.play(kid.p, colour);
        if (amaf[kid.p] === 0) amaf[kid.p] = colour;
        path.push(kid);
        colour = 3 - colour;
      }
    }
    spent += playout(trial, colour, rand, amaf, most) + perIteration + perLevel * path.length;
    const blackWon = trial.areaMargin(own) - komi > 0;
    const winner = blackWon ? BLACK : WHITE;
    for (let i = 0; i < path.length; i++) {
      const x = path[i], won = x.mover === winner ? 1 : 0;
      (x.v++), (x.vw += won), (x.n++), (x.w += won);
      const kids = x.kids;
      if (kids !== null) {
        for (let j = 0; j < kids.length; j++) {
          const k = kids[j];
          if (amaf[k.p] === k.mover) (k.rn++), (k.rw += k.mover === winner ? 1 : 0);
        }
      }
    }
    playouts++;
  }
  for (let p = 0; p < own.length; p++) own[p] /= Math.max(1, playouts);
  return { root, own, playouts };
}

/** Strength levels: a share of the budget, and a cap on the clock. */
const LEVELS = {
  1: { share: 0.08, ms: 1500, label: 'beginner' },
  2: { share: 0.25, ms: 4000, label: 'casual' },
  3: { share: 0.55, ms: 8000, label: 'club' },
  4: { share: 0.8, ms: 13000, label: 'strong' },
  5: { share: 1.0, ms: MOST_THINKING_MS, label: 'strongest' },
};

/**
 * What the engine plays: a point, a pass or a resignation, with its win rate
 * and how much it looked.
 */
function engineMove(state, game, level, budgetMoves, now) {
  const b = state.board;
  const c = state.toMove;
  const n = b.n;
  const setting = LEVELS[level];
  const rand = random(hashOf(writeSgf(game)) ^ (level * 0x9e3779b1));
  const deadline = now + setting.ms;
  const budget = Math.max(400, Math.floor(budgetMoves * setting.share));
  const found = search(b, c, game.komi, budget, deadline, rand);
  const kids = found.root.kids.slice().sort((a, z) => z.v - a.v || z.w / z.n - a.w / a.n);
  const moveNumber = game.moves.length + 1;
  const opponentPassed = state.lastMove !== null && state.lastMove.p === 0 && state.lastMove.c !== c;

  /* Superko: the best move that does not repeat a position. */
  let chosen = null;
  for (const kid of kids) {
    if (illegality(b, kid.p, c, state.history, state.superko) === null) {
      chosen = kid;
      break;
    }
  }
  if (level === 1 && chosen !== null) {
    /* The beginner's level picks among the moves it looked at, by how much it looked. */
    const pool = kids.filter((k) => k.v >= chosen.v * 0.35 && illegality(b, k.p, c, state.history, state.superko) === null);
    let total = 0;
    for (const k of pool) total += k.v;
    let roll = rand() * total;
    for (const k of pool) {
      roll -= k.v;
      if (roll <= 0) {
        chosen = k;
        break;
      }
    }
  }
  const winRate = chosen === null || chosen.v === 0 ? 0.5 : chosen.vw / chosen.v;
  const looked = { playouts: found.playouts, level, levelName: setting.label };
  if (chosen === null) {
    return { kind: 'pass', winRate, looked, why: 'no move left that does not fill its own eye' };
  }

  /* Count what the playouts believe, so passing is a judgement and not a guess. */
  const dead = deadFromOwnership(b, found.own);
  const estimate = count(b, dead, game.komi, game.rules);
  const ahead = c === BLACK ? estimate.margin > 0 : estimate.margin < 0;
  let unsettled = 0;
  let atari = false;
  for (const p of b.points) {
    if (b.color[p] === EMPTY && Math.abs(found.own[p]) < 0.7) unsettled++;
    if (b.color[p] !== EMPTY && b.inAtari(b.head[p])) atari = true;
  }
  /*
   * Answering a pass with a pass ends the game, so only where it is nearly
   * decided: a beginner who passes on move five has misunderstood something,
   * and winning on komi over an empty board teaches them nothing.
   */
  if (opponentPassed && ahead && (unsettled <= n * n * 0.15 || moveNumber > (n * n) / 2)) {
    return { kind: 'pass', winRate, looked, why: 'the opponent passed and the count is in its favour' };
  }
  if (unsettled === 0 && !atari && !chosen.tactical && moveNumber > (n * n) / 3) {
    return { kind: 'pass', winRate, looked, why: 'every point is settled' };
  }
  if (winRate < 0.08 && found.playouts >= 150 && moveNumber > (n * n) / 4) {
    return { kind: 'resign', winRate, looked, why: 'it cannot see a way to win' };
  }
  return { kind: 'move', p: chosen.p, winRate, looked };
}

/* ------------------------------------------------------------------ */
/* Text board                                                          */
/* ------------------------------------------------------------------ */

/**
 * The position in text: X Black, O White, + a star point, the last move in
 * parentheses. With a count, dead stones are x and o and territory is a
 * lower-case b or w.
 */
function textBoard(b, last, counted, dead) {
  const n = b.n;
  const stars = new Set(starPoints(n).map((pt) => b.at(pt.x, n - 1 - pt.y)));
  const letters = '   ' + LETTERS.slice(0, n).split('').join(' ');
  const lines = [letters];
  for (let y = 0; y < n; y++) {
    const label = String(n - y).padStart(2, ' ');
    let line = label;
    let prevLast = false;
    for (let x = 0; x < n; x++) {
      const p = b.at(x, y);
      const k = b.color[p];
      let ch;
      if (k === BLACK) ch = dead !== undefined && dead.has(p) ? 'x' : 'X';
      else if (k === WHITE) ch = dead !== undefined && dead.has(p) ? 'o' : 'O';
      else if (counted !== undefined && counted.owner[p] === BLACK) ch = 'b';
      else if (counted !== undefined && counted.owner[p] === WHITE) ch = 'w';
      else ch = stars.has(p) ? '+' : '.';
      const isLast = p === last && last !== 0;
      line += (isLast ? '(' : prevLast ? ')' : ' ') + ch;
      prevLast = isLast;
    }
    line += (prevLast ? ')' : ' ') + label.trim();
    lines.push(line);
  }
  lines.push(letters);
  return lines.join('\n');
}

/* ------------------------------------------------------------------ */
/* Picture                                                             */
/* ------------------------------------------------------------------ */

/* A 5x7 font for the coordinates: digits and the column letters, a row of five bits each. */
const GLYPHS = {
  0: ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  1: ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  2: ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  3: ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  4: ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  5: ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  6: ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
  7: ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  8: ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  9: ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  C: ['01110', '10001', '10000', '10000', '10000', '10001', '01110'],
  D: ['11100', '10010', '10001', '10001', '10001', '10010', '11100'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  G: ['01110', '10001', '10000', '10111', '10001', '10001', '01111'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  J: ['00111', '00010', '00010', '00010', '00010', '10010', '01100'],
  K: ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  N: ['10001', '10001', '11001', '10101', '10011', '10001', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  Q: ['01110', '10001', '10001', '10001', '10101', '10010', '01101'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
};

/** Two looks, both readable on a dark chat: the board is wood either way, the frame around it is not. */
const THEMES = {
  dark: {
    frame: [22, 25, 29],
    wood: [205, 164, 98],
    line: [48, 36, 22],
    label: [178, 186, 196],
    black: [20, 21, 24],
    white: [238, 236, 230],
    rim: [96, 88, 76],
    marker: [229, 83, 61],
  },
  light: {
    frame: [244, 238, 226],
    wood: [220, 179, 92],
    line: [40, 30, 18],
    label: [60, 52, 44],
    black: [20, 21, 24],
    white: [246, 244, 238],
    rim: [96, 88, 76],
    marker: [214, 56, 40],
  },
};

/** A palette of at most 256 colours, with blends between them cached by level. */
class Palette {
  constructor() {
    this.colors = [];
    this.index = new Map();
    this.blends = new Map();
  }

  of(rgb) {
    const key = (rgb[0] << 16) | (rgb[1] << 8) | rgb[2];
    let i = this.index.get(key);
    if (i === undefined) {
      if (this.colors.length >= 256) {
        return this.nearest(rgb);
      }
      i = this.colors.length;
      this.colors.push(rgb);
      this.index.set(key, i);
    }
    return i;
  }

  nearest(rgb) {
    let best = 0;
    let bestD = Infinity;
    this.colors.forEach((c, i) => {
      const d = (c[0] - rgb[0]) ** 2 + (c[1] - rgb[1]) ** 2 + (c[2] - rgb[2]) ** 2;
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    });
    return best;
  }

  /** `rgb` over the colour at index `under`, at coverage t (quantised to eighths). */
  blend(under, rgb, t) {
    const level = Math.round(t * 8);
    if (level <= 0) return under;
    if (level >= 8) return this.of(rgb);
    const key = under * 16777216 * 16 + ((rgb[0] << 16) | (rgb[1] << 8) | rgb[2]) * 16 + level;
    let i = this.blends.get(key);
    if (i === undefined) {
      const u = this.colors[under];
      const f = level / 8;
      i = this.of([
        Math.round(u[0] + (rgb[0] - u[0]) * f),
        Math.round(u[1] + (rgb[1] - u[1]) * f),
        Math.round(u[2] + (rgb[2] - u[2]) * f),
      ]);
      this.blends.set(key, i);
    }
    return i;
  }
}

/** A filled, anti-aliased disc: whole rows filled in one call, only the rim worked out per pixel. */
function disc(img, cx, cy, r, rgb) {
  const { px, W, H, pal } = img;
  const full = pal.of(rgb);
  const top = Math.max(0, Math.floor(cy - r - 1));
  const bottom = Math.min(H - 1, Math.ceil(cy + r + 1));
  const ro = (r + 0.5) * (r + 0.5);
  const ri = (r - 0.5) * (r - 0.5);
  for (let y = top; y <= bottom; y++) {
    const dy = y + 0.5 - cy;
    const dy2 = dy * dy;
    if (dy2 >= ro) continue;
    const row = y * W;
    const outer = Math.sqrt(ro - dy2);
    const inner = dy2 < ri ? Math.sqrt(ri - dy2) : -1;
    let fa = 1;
    let fb = 0;
    if (inner > 0) {
      fa = Math.max(0, Math.ceil(cx - inner - 0.5));
      fb = Math.min(W - 1, Math.floor(cx + inner - 0.5));
      if (fb >= fa) px.fill(full, row + fa, row + fb + 1);
    }
    const ea = Math.max(0, Math.floor(cx - outer - 0.5));
    const eb = Math.min(W - 1, Math.ceil(cx + outer - 0.5));
    for (let x = ea; x <= eb; x++) {
      if (x >= fa && x <= fb) {
        x = fb;
        continue;
      }
      const dx = x + 0.5 - cx;
      const cover = r + 0.5 - Math.sqrt(dx * dx + dy2);
      if (cover <= 0) continue;
      px[row + x] = cover >= 1 ? full : pal.blend(px[row + x], rgb, cover);
    }
  }
}

function square(img, cx, cy, half, index) {
  const { px, W } = img;
  const x0 = Math.round(cx - half);
  const x1 = Math.round(cx + half);
  for (let y = Math.round(cy - half); y < Math.round(cy + half); y++) {
    px.fill(index, y * W + x0, y * W + x1);
  }
}

function text(img, words, cx, cy, scale, index) {
  const { px, W } = img;
  const width = words.length * 6 * scale - scale;
  let x = Math.round(cx - width / 2);
  const y0 = Math.round(cy - (7 * scale) / 2);
  for (const ch of words) {
    const glyph = GLYPHS[ch];
    if (glyph !== undefined) {
      for (let row = 0; row < 7; row++) {
        const bits = glyph[row];
        for (let col = 0; col < 5; col++) {
          if (bits[col] === '1') {
            for (let s = 0; s < scale; s++) {
              const at = (y0 + row * scale + s) * W + x + col * scale;
              px.fill(index, at, at + scale);
            }
          }
        }
      }
    }
    x += 6 * scale;
  }
}

/**
 * The board as palette pixels: the frame, the wood, the grid, the star
 * points, the coordinates, the stones, the last move's marker, and - after a
 * count - territory squares and the dead stones faded.
 */
function drawBoard(b, last, themeName, counted, dead) {
  const theme = THEMES[themeName] ?? THEMES.dark;
  const n = b.n;
  const cs = n <= 9 ? 40 : n <= 13 ? 32 : 24;
  const pad = Math.round(cs * 0.7);
  const band = 26;
  const span = (n - 1) * cs;
  const lw = cs >= 32 ? 2 : 1;
  const W = 2 * band + 2 * pad + span + lw;
  const H = W;
  const pal = new Palette();
  const img = { px: new Uint8Array(W * H), W, H, pal };
  const FRAME = pal.of(theme.frame);
  const WOOD = pal.of(theme.wood);
  const LINE = pal.of(theme.line);
  const LABEL = pal.of(theme.label);
  img.px.fill(FRAME);
  for (let y = band; y < H - band; y++) {
    img.px.fill(WOOD, y * W + band, y * W + W - band);
  }
  const start = band + pad;
  const centre = (i) => start + i * cs + lw / 2;
  for (let i = 0; i < n; i++) {
    const at = start + i * cs;
    for (let t = 0; t < lw; t++) {
      img.px.fill(LINE, (at + t) * W + start, (at + t) * W + start + span + lw);
    }
    for (let y = start; y < start + span + lw; y++) {
      img.px.fill(LINE, y * W + at, y * W + at + lw);
    }
  }
  for (const pt of starPoints(n)) {
    disc(img, centre(pt.x), centre(n - 1 - pt.y), cs * 0.09 + 1.2, theme.line);
  }
  const scale = 2;
  for (let i = 0; i < n; i++) {
    const letter = LETTERS[i];
    const number = String(n - i);
    text(img, letter, centre(i), band / 2 + 1, scale, LABEL);
    text(img, letter, centre(i), H - band / 2, scale, LABEL);
    text(img, number, band / 2 + 1, centre(i), scale, LABEL);
    text(img, number, W - band / 2, centre(i), scale, LABEL);
  }
  const r = cs * 0.47;
  const faded = (rgb) => rgb.map((v, i) => Math.round(v + (theme.wood[i] - v) * 0.55));
  for (const p of b.points) {
    const k = b.color[p];
    if (k !== BLACK && k !== WHITE) continue;
    const cx = centre(b.xOf(p));
    const cy = centre(b.yOf(p));
    const isDead = dead !== undefined && dead.has(p);
    if (k === BLACK) {
      disc(img, cx, cy, r, isDead ? faded(theme.black) : theme.black);
    } else {
      disc(img, cx, cy, r, isDead ? faded(theme.rim) : theme.rim);
      disc(img, cx, cy, r - (cs >= 32 ? 1.6 : 1.2), isDead ? faded(theme.white) : theme.white);
    }
  }
  if (counted !== undefined) {
    const half = cs * 0.17;
    const BLACK_MARK = pal.of(theme.black);
    const RIM_MARK = pal.of(theme.rim);
    const WHITE_MARK = pal.of(theme.white);
    for (const p of b.points) {
      const who = counted.owner[p];
      const live = (b.color[p] === BLACK || b.color[p] === WHITE) && !(dead !== undefined && dead.has(p));
      if (who === EMPTY || live) continue;
      const cx = centre(b.xOf(p));
      const cy = centre(b.yOf(p));
      if (who === BLACK) {
        square(img, cx, cy, half, BLACK_MARK);
      } else {
        square(img, cx, cy, half + 1, RIM_MARK);
        square(img, cx, cy, half, WHITE_MARK);
      }
    }
  }
  if (last !== 0 && b.color[last] !== EMPTY) {
    disc(img, centre(b.xOf(last)), centre(b.yOf(last)), Math.max(3, cs * 0.16), theme.marker);
  }
  return img;
}

/* PNG, by hand: CRC-32, Adler-32 and a fixed-Huffman deflate that only looks one row up or one byte back. */

let CRC_TABLE = null;

function crc32(bytes, from, to) {
  if (CRC_TABLE === null) {
    CRC_TABLE = new Int32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[i] = c;
    }
  }
  let crc = -1;
  for (let i = from; i < to; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 255] ^ (crc >>> 8);
  return (crc ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  let i = 0;
  const len = bytes.length;
  while (i < len) {
    const end = Math.min(len, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function reversed(code, len) {
  let out = 0;
  for (let i = 0; i < len; i++) {
    out = (out << 1) | (code & 1);
    code >>>= 1;
  }
  return out;
}

const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

/** The fixed Huffman code of a literal/length symbol, as [bits, length] ready to write LSB first. */
function literalCode(symbol) {
  if (symbol < 144) return [reversed(0x30 + symbol, 8), 8];
  if (symbol < 256) return [reversed(0x190 + symbol - 144, 9), 9];
  if (symbol < 280) return [reversed(symbol - 256, 7), 7];
  return [reversed(0xc0 + symbol - 280, 8), 8];
}

function distanceCode(d) {
  let i = DIST_BASE.length - 1;
  while (DIST_BASE[i] > d) i--;
  const extra = DIST_EXTRA[i];
  return [reversed(i, 5) | ((d - DIST_BASE[i]) << 5), 5 + extra];
}

/**
 * Deflate, one fixed-Huffman block. The only matches it looks for are the
 * row above and the byte before - which is nearly everything a board is.
 */
function deflate(raw, stride) {
  const litBits = new Int32Array(286);
  const litLen = new Int32Array(286);
  for (let s = 0; s < 286; s++) {
    const [bits, len] = literalCode(s);
    litBits[s] = bits;
    litLen[s] = len;
  }
  const lenBits = new Int32Array(259);
  const lenLen = new Int32Array(259);
  for (let i = 0; i < LENGTH_BASE.length; i++) {
    const upTo = i + 1 < LENGTH_BASE.length ? LENGTH_BASE[i + 1] : 259;
    for (let L = LENGTH_BASE[i]; L < upTo && L <= 258; L++) {
      const s = 257 + i;
      lenBits[L] = litBits[s] | ((L - LENGTH_BASE[i]) << litLen[s]);
      lenLen[L] = litLen[s] + LENGTH_EXTRA[i];
    }
  }
  const [upBits, upLen] = distanceCode(stride);
  const [backBits, backLen] = distanceCode(1);
  const L = raw.length;
  const out = new Uint8Array(L + (L >> 3) + 64);
  let o = 0;
  let bits = 3;
  let nb = 3;
  let i = 0;
  while (i < L) {
    let best = 0;
    let up = true;
    if (i >= stride) {
      const lim = Math.min(258, L - i);
      let k = 0;
      while (k < lim && raw[i + k] === raw[i + k - stride]) k++;
      best = k;
    }
    if (best < 32 && i >= 1) {
      const lim = Math.min(258, L - i);
      let k = 0;
      while (k < lim && raw[i + k] === raw[i + k - 1]) k++;
      if (k > best) {
        best = k;
        up = false;
      }
    }
    if (best >= 3) {
      bits |= lenBits[best] << nb;
      nb += lenLen[best];
      while (nb >= 8) {
        out[o++] = bits & 255;
        bits >>>= 8;
        nb -= 8;
      }
      bits |= (up ? upBits : backBits) << nb;
      nb += up ? upLen : backLen;
      i += best;
    } else {
      const v = raw[i];
      bits |= litBits[v] << nb;
      nb += litLen[v];
      i++;
    }
    while (nb >= 8) {
      out[o++] = bits & 255;
      bits >>>= 8;
      nb -= 8;
    }
  }
  bits |= litBits[256] << nb;
  nb += litLen[256];
  while (nb > 0) {
    out[o++] = bits & 255;
    bits >>>= 8;
    nb -= 8;
  }
  return out.subarray(0, o);
}

function png(img) {
  const { px, W, H, pal } = img;
  const stride = W + 1;
  const raw = new Uint8Array(H * stride);
  for (let y = 0; y < H; y++) raw.set(px.subarray(y * W, y * W + W), y * stride + 1);
  const compressed = deflate(raw, stride);
  const adler = adler32(raw);
  const colours = pal.colors;
  const idatLen = compressed.length + 6;
  const total = 8 + (12 + 13) + (12 + colours.length * 3) + (12 + idatLen) + 12;
  const out = new Uint8Array(total);
  let o = 0;
  const u32 = (v) => {
    out[o++] = (v >>> 24) & 255;
    out[o++] = (v >>> 16) & 255;
    out[o++] = (v >>> 8) & 255;
    out[o++] = v & 255;
  };
  const chunk = (type, length, fill) => {
    u32(length);
    const from = o;
    for (let i = 0; i < 4; i++) out[o++] = type.charCodeAt(i);
    fill();
    u32(crc32(out, from, o));
  };
  [137, 80, 78, 71, 13, 10, 26, 10].forEach((v) => {
    out[o++] = v;
  });
  chunk('IHDR', 13, () => {
    u32(W);
    u32(H);
    out[o++] = 8;
    out[o++] = 3;
    out[o++] = 0;
    out[o++] = 0;
    out[o++] = 0;
  });
  chunk('PLTE', colours.length * 3, () => {
    for (const c of colours) {
      out[o++] = c[0];
      out[o++] = c[1];
      out[o++] = c[2];
    }
  });
  chunk('IDAT', idatLen, () => {
    out[o++] = 0x78;
    out[o++] = 0x01;
    out.set(compressed, o);
    o += compressed.length;
    u32(adler);
  });
  chunk('IEND', 0, () => {});
  return out;
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function base64(bytes) {
  const parts = [];
  const len = bytes.length;
  let i = 0;
  for (; i + 2 < len; i += 3) {
    const v = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    parts.push(B64[v >> 18] + B64[(v >> 12) & 63] + B64[(v >> 6) & 63] + B64[v & 63]);
  }
  if (i < len) {
    const v = (bytes[i] << 16) | ((i + 1 < len ? bytes[i + 1] : 0) << 8);
    parts.push(B64[v >> 18] + B64[(v >> 12) & 63] + (i + 1 < len ? B64[(v >> 6) & 63] : '=') + '=');
  }
  return parts.join('');
}

/* ------------------------------------------------------------------ */
/* Answers                                                             */
/* ------------------------------------------------------------------ */

function sessionStore() {
  try {
    if (typeof orknux === 'object' && orknux !== null && orknux.session && orknux.session.store) {
      return orknux.session.store;
    }
  } catch (absent) {
    /* No helpers at all: no store. */
  }
  return null;
}

/**
 * The game a call is about: the SGF it was handed, or - handed nothing - the
 * one this session is playing.
 */
function gameFrom(given) {
  const written = typeof given === 'string' ? given.trim() : '';
  if (written.startsWith('(')) {
    return parseGame(written);
  }
  if (written === '' || written === GAME_KEY) {
    const store = sessionStore();
    const held = store === null ? null : store.get(GAME_KEY);
    if (typeof held === 'string' && held.trim().startsWith('(')) {
      return parseGame(held.trim());
    }
    throw new Error(
      'there is no game in this conversation yet - start one with go_new_game, or pass the game record (its SGF) as game',
    );
  }
  throw new Error('game has to be the SGF record the last answer gave, starting "(;", or left empty for the game this conversation is playing');
}

/** Keeps the record in the session's store, answering the key, or null outside a session. */
function keep(sgf) {
  const store = sessionStore();
  if (store === null) return null;
  try {
    const put = store.put(GAME_KEY, sgf, { contentType: 'application/x-go-sgf', binary: false });
    return put && put.ok === true ? GAME_KEY : null;
  } catch (refused) {
    return null;
  }
}

function settingsOf(plugin) {
  const held = plugin !== undefined && plugin !== null ? plugin.settings : undefined;
  return held !== undefined && held !== null ? held : {};
}

function statementsOf(settings) {
  const given = Number(settings.statementLimit);
  return Number.isFinite(given) && given >= 1000000 ? given : DEFAULT_STATEMENTS;
}

function themeOf(settings) {
  return settings.boardTheme === 'light' ? 'light' : 'dark';
}

/** What a picture of this size costs in statements, roughly - measured, then rounded up. */
function pictureCost(n) {
  return n <= 9 ? 1200000 : n <= 13 ? 1800000 : 2600000;
}

/**
 * The picture, put where pictures go: into the answer for the chat to show,
 * and into the session store under a key for anything that sends a file.
 */
function picture(answer, b, last, theme, counted, dead, moveNumber) {
  const img = drawBoard(b, last, theme, counted, dead);
  const encoded = base64(png(img));
  answer.picture = encoded;
  answer.pictureType = 'image/png';
  answer.pictureSize = { width: img.W, height: img.H };
  const store = sessionStore();
  if (store !== null) {
    const key = `go.board.${moveNumber}${counted !== undefined ? '.counted' : ''}.png`;
    try {
      const put = store.put(key, encoded, { contentType: 'image/png', binary: true });
      if (put && put.ok === true) {
        answer.pictureKey = key;
        answer.contentKey = key;
      }
    } catch (refused) {
      /* Shown, if not kept. */
    }
  }
}

/** The answer every call shares: the record and everything derived from it. */
function describe(game, state, extra) {
  const b = state.board;
  const n = game.n;
  const engine = engineColour(game);
  const person = engine === 0 ? 0 : 3 - engine;
  const last = state.lastMove;
  const over = isDecided(game) || state.passes >= 2;
  const sgf = writeSgf(game);
  const answer = {
    sgf,
    size: n,
    rules: game.rules,
    komi: game.komi,
    handicap: game.handicap,
    moveNumber: game.moves.length,
    toMove: over ? null : NAMES[state.toMove],
    you: person === 0 ? null : NAMES[person],
    engine: engine === 0 ? null : NAMES[engine],
    lastMove: last === null ? null : { color: NAMES[last.c], move: last.p === 0 ? 'pass' : nameOf(b, last.p) },
    captures: { black: b.caps[BLACK], white: b.caps[WHITE] },
    ko: b.ko === 0 ? null : nameOf(b, b.ko),
    consecutivePasses: state.passes,
    over,
    result: game.result,
    ...extra,
  };
  const key = keep(sgf);
  if (key !== null) answer.gameKey = key;
  answer.board = textBoard(b, last === null ? 0 : last.p, extra.counted, extra.deadSet);
  delete answer.counted;
  delete answer.deadSet;
  return answer;
}

/** What comes next, said for the agent: whose turn, and what to call. */
function nextStep(game, state) {
  if (isDecided(game)) return `The game is over: ${game.result}.`;
  if (state.passes >= 2) return 'Both sides passed: the game is over - count it with go_score.';
  const engine = engineColour(game);
  const side = CAPITALS[state.toMove];
  if (engine === state.toMove) return `${side} (${ENGINE}) to move: call go_engine_move.`;
  if (engine !== 0) return `${side} (you) to move.`;
  return `${side} to move.`;
}

function asBoolean(value, fallback) {
  if (value === true || value === false) return value;
  if (typeof value === 'string') {
    const said = value.trim().toLowerCase();
    if (said === 'true' || said === 'yes') return true;
    if (said === 'false' || said === 'no') return false;
  }
  return fallback;
}

function levelOf(value) {
  const level = Math.round(Number(value));
  return Number.isFinite(level) ? Math.min(5, Math.max(1, level)) : 3;
}

/** One move into the record, by whoever is to move: the person, or the engine. */
function applyMove(game, state, move, by) {
  const n = game.n;
  const c = state.toMove;
  if (move === 'resign') {
    game.result = `${SGF_COLOUR[3 - c]}+R`;
    return { said: `${CAPITALS[c]}${by} resigned. ${CAPITALS[3 - c]} wins.` };
  }
  if (move === 'pass') {
    game.moves.push({ c, x: -1, y: -1 });
    const after = replay(game);
    const ends = after.passes >= 2;
    return {
      said: `${CAPITALS[c]}${by} passed.` + (ends ? ' Both sides have passed: the game is over - count it with go_score.' : ' ' + nextStep(game, after)),
      state: after,
    };
  }
  const p = state.board.at(move.x, move.y);
  const why = illegality(state.board, p, c, state.history, state.superko);
  if (why !== null) {
    return { refused: why };
  }
  const before = state.board.color.slice();
  game.moves.push({ c, x: move.x, y: move.y });
  const after = replay(game);
  const taken = [];
  for (const q of after.board.points) {
    if (before[q] === 3 - c && after.board.color[q] === EMPTY) taken.push(nameOf(after.board, q));
  }
  const name = pointName(move.x, move.y, n);
  let said = `${CAPITALS[c]}${by} played ${name}`;
  if (taken.length > 0) said += `, capturing ${taken.length === 1 ? 'the stone at ' + taken[0] : taken.length + ' stones (' + taken.join(' ') + ')'}`;
  said += '.';
  const ataris = [];
  const seen = new Set();
  for (const q of after.board.points) {
    const k = after.board.color[q];
    if (k !== 3 - c) continue;
    const g = after.board.head[q];
    if (seen.has(g)) continue;
    seen.add(g);
    if (after.board.inAtari(g)) ataris.push(nameOf(after.board, g));
  }
  if (ataris.length > 0) said += ` ${CAPITALS[3 - c]} is in atari at ${ataris.join(', ')}.`;
  said += ' ' + nextStep(game, after);
  return { said, state: after, captured: taken };
}

/* ------------------------------------------------------------------ */
/* The plugin                                                          */
/* ------------------------------------------------------------------ */

const GAME_PARAM = {
  name: 'game',
  type: 'string',
  required: false,
  default: '',
  description:
    'The game record (SGF) the last answer gave. Leave it empty inside a chat to use the game this conversation is playing.',
};

const SKILL = `# Playing Go with somebody in a chat

You are running a game of Go between the person and the engine these tools
bring. You are the referee and the voice of the engine: the tools decide what
is legal and what the engine plays, never you. Do not invent moves, captures or
scores - read them off the answers.

## Starting

Ask only what you need, and default the rest: a 9x9 board, Chinese (area)
rules, the person plays Black, no handicap. A beginner should be offered 9x9
and a handicap on 13x13 or 19x19.

\`go_new_game\` with \`{"size": 9, "color": "black"}\`

\`go_new_game\` with \`{"size": 19, "color": "black", "rules": "japanese", "handicap": 4}\`

If the answer says it is the engine's turn - the person took White, or Black
has handicap stones so White moves first - call \`go_engine_move\` straight
away.

## The game record

Every answer carries \`sgf\`, the whole game. Inside a chat the plugin also
keeps it for this conversation, so you may leave \`game\` out and every tool
uses the latest one. If you ever pass \`game\`, pass the \`sgf\` of the most
recent answer exactly as it was - never write or edit a record yourself.

## Every turn

1. The person names a move. Read it as a point - a column letter A to T
   without I, then a row number counted from the bottom, like D4 or Q16 - or
   "pass" or "resign". If what they wrote is ambiguous (a word, "the corner",
   "top left"), ask which point they mean rather than guessing.
2. \`go_play\` with \`{"move": "D4"}\`. If the answer has \`played: false\`,
   tell them why in their words (\`refused\` - occupied, suicide, ko) and ask
   for another move. Do not call the engine.
3. \`go_engine_move\` with \`{"level": 3}\`. It plays for the side to move and
   answers the picture of the board after its move.
4. Tell the person the engine's move by its point, anything captured, and any
   atari (\`said\` has it), and that it is their turn. The picture is shown to
   them; do not draw the board again in text unless they cannot see pictures.

Keep each turn short: one or two sentences and the picture. Do not explain
every move unless they ask for a comment or a lesson.

## Levels

\`level\` is 1 (beginner) to 5 (strongest). Start at 3 unless the person said
they are new to Go, then 1 or 2. If they win easily, offer to raise it; if
they lose badly, offer to lower it or give a handicap. Be honest when asked:
the engine is a beginner's opponent on 9x9 and weak on 19x19.

## Showing the board

\`go_board\` with \`{}\` draws the current position whenever they ask to see
it. \`board\` in every answer is the same position in text - use it to read
the position yourself, not to show it.

## Taking a move back

If they ask to undo, \`go_undo\` with \`{}\` takes back their last move and the
engine's reply to it, so it is their turn again. \`{"moves": 1}\` takes back
exactly one move. After a resignation \`{}\` takes back the resignation alone,
and play goes on from where it stopped.

## Pass, resign and the end

- When the person passes, \`go_play\` with \`{"move": "pass"}\`, then the engine
  answers as usual - it passes too when nothing is left to play. A pass early
  in the game is usually a misunderstanding: ask whether they meant it first.
- When both have passed in a row, the game is over: call \`go_score\` with
  \`{}\`. It guesses which stones are dead by playing the position out, and
  answers the count and a picture with territory marked and dead stones
  faded. Show the result and ask the person whether they agree with the dead
  stones.
- If they disagree, ask which groups are dead and call
  \`go_score\` with \`{"dead": "C3 G7"}\` naming one stone of each dead group, or
  \`{"dead": "none"}\` when nothing is dead. The latest count is the result.
- If the engine resigns (\`resigned: true\`) or the person resigns, the game is
  over and \`result\` says who won.
- At any point \`go_score\` with \`{}\` before the end gives an estimate, which is
  only that.

## Coming back to a game

A person can paste an SGF from anywhere: \`go_load_sgf\` with \`{"sgf": "...",
"color": "black"}\` loads it with them playing that colour, and the game goes
on from its last move.

At the end, offer the record: the \`sgf\` of the last answer is the whole game,
which any Go program opens.`;

export default class Go extends OrknuxPlugin {
  id() {
    return 'go';
  }

  apiVersion() {
    return 1;
  }

  parameters() {
    return [
      new OrknuxParameter({
        name: 'statementLimit',
        description:
          "The installation's plugin statement limit (Admin Settings, Limits), if it was raised from 10,000,000. " +
          'The engine sizes its search to fit inside it; a higher limit lets it look further.',
        type: 'number',
        required: false,
      }),
      new OrknuxParameter({
        name: 'boardTheme',
        description: 'How the board picture is framed: dark (the default) or light.',
        type: 'string',
        required: false,
        options: ['dark', 'light'],
      }),
    ];
  }

  permissions() {
    return [];
  }

  capabilities() {
    return [];
  }

  tools() {
    return [
      new OrknuxFunctionTool({ function: 'new_game' }),
      new OrknuxFunctionTool({ function: 'play' }),
      new OrknuxFunctionTool({ function: 'engine_move' }),
      new OrknuxFunctionTool({ function: 'board' }),
      new OrknuxFunctionTool({ function: 'score' }),
      new OrknuxFunctionTool({ function: 'undo' }),
      new OrknuxFunctionTool({ function: 'load_sgf' }),
    ];
  }

  skills() {
    return [
      new OrknuxSkill({
        id: 'go-in-chat',
        name: 'Playing Go with somebody in a chat',
        description:
          'Running a game of Go against the engine: starting it, checking each move, answering with the engine, showing the board, undo, passing and counting.',
        content: SKILL,
      }),
    ];
  }

  functions() {
    return [
      new OrknuxFunction({
        name: 'new_game',
        description:
          'Starts a game of Go between the person and the engine, and answers the empty board (with any handicap ' +
          'stones) as a picture and its record as SGF. Black moves first, except with handicap stones, where White does.',
        params: [
          { name: 'size', type: 'number', required: false, default: 9, description: 'The board: 9, 13 or 19.' },
          {
            name: 'color',
            type: 'string',
            required: false,
            default: 'black',
            description: 'The colour the person plays - black or white; the engine takes the other. "none" for a game between two people.',
          },
          {
            name: 'rules',
            type: 'string',
            required: false,
            default: 'chinese',
            description: 'chinese (area: stones and territory count) or japanese (territory and prisoners count).',
          },
          {
            name: 'handicap',
            type: 'number',
            required: false,
            default: 0,
            description: 'Black stones placed on the star points before White moves first, 2 to 9.',
          },
          {
            name: 'komi',
            type: 'number',
            required: false,
            description: "White's compensation. Left out: 7.5 under Chinese rules, 6.5 under Japanese, 0.5 with a handicap.",
          },
        ],
        returnType: 'map',
        run(size, color, rules, handicap, komi) {
          const n = Number(size ?? 9);
          if (!SIZES.includes(n)) {
            throw new Error(`a ${size}x${size} board is not one this plugin plays on - choose 9, 13 or 19`);
          }
          const ruleset = rulesOf(rules ?? 'chinese');
          if (ruleset === null) {
            throw new Error(`"${rules}" is not a ruleset this plugin counts by - chinese (area) or japanese (territory)`);
          }
          const stones = Math.floor(Number(handicap ?? 0)) || 0;
          if (stones < 0 || stones > 9) {
            throw new Error('a handicap is 2 to 9 stones, or none');
          }
          const side = String(color ?? 'black').trim().toLowerCase();
          if (!['black', 'white', 'b', 'w', 'none', ''].includes(side)) {
            throw new Error(`"${color}" is not a colour - the person plays black or white`);
          }
          const given = Number(komi);
          const game = {
            n,
            rules: ruleset,
            komi: komi !== null && komi !== undefined && komi !== '' && Number.isFinite(given) ? given : defaultKomi(ruleset, stones),
            handicap: stones,
            setup: { 1: stones >= 2 ? handicapPoints(n, stones) : [], 2: [] },
            first: stones >= 2 ? WHITE : BLACK,
            moves: [],
            result: null,
            pb: '',
            pw: '',
          };
          if (side === 'black' || side === 'b') {
            game.pb = 'You';
            game.pw = ENGINE;
          } else if (side === 'white' || side === 'w') {
            game.pb = ENGINE;
            game.pw = 'You';
          }
          const state = replay(game);
          const answer = describe(game, state, {
            said:
              `A new ${n}x${n} game under ${ruleset === 'japanese' ? 'Japanese' : 'Chinese'} rules, komi ${game.komi}` +
              (stones >= 2 ? `, Black with ${stones} handicap stones` : '') +
              '. ' +
              nextStep(game, state),
          });
          picture(answer, state.board, 0, themeOf(settingsOf(this)), undefined, undefined, 0);
          return answer;
        },
      }),

      new OrknuxFunction({
        name: 'play',
        description:
          "Plays the person's move - a point like D4 (column letter without I, row from the bottom), pass, or resign - " +
          'for the side to move, after checking it is legal: not occupied, not suicide, not retaking a ko at once (and, ' +
          'under Chinese rules, not repeating a position). Answers played false and the reason when it is not.',
        params: [
          { name: 'move', type: 'string', description: 'D4, Q16, pass or resign.' },
          {
            name: 'picture',
            type: 'boolean',
            required: false,
            default: false,
            description: 'Whether to answer a picture of the board as well. Usually not: the engine\'s reply answers one.',
          },
          GAME_PARAM,
        ],
        returnType: 'map',
        run(move, withPicture, given) {
          const game = gameFrom(given);
          const state = replay(game);
          if (isDecided(game) || state.passes >= 2) {
            throw new Error(
              `the game is already over${isDecided(game) ? ' (' + game.result + ')' : ' - both sides passed'}: count it with go_score, or go_undo to take moves back and play on`,
            );
          }
          const engine = engineColour(game);
          if (engine !== 0 && state.toMove === engine) {
            throw new Error(`it is ${CAPITALS[engine]}'s turn, and ${ENGINE} plays ${CAPITALS[engine]} - call go_engine_move for its move`);
          }
          const parsed = parseMove(move, game.n);
          const done = applyMove(game, state, parsed, engine === 0 ? '' : ' (you)');
          if (done.refused !== undefined) {
            const answer = describe(game, state, {
              played: false,
              refused: done.refused,
              said: `That move is not legal: ${done.refused}. ${nextStep(game, state)}`,
            });
            return answer;
          }
          const after = done.state ?? replay(game);
          const answer = describe(game, after, { played: true, said: done.said, captured: done.captured ?? [] });
          if (asBoolean(withPicture, false)) {
            picture(answer, after.board, after.lastMove === null ? 0 : after.lastMove.p, themeOf(settingsOf(this)), undefined, undefined, game.moves.length);
          }
          return answer;
        },
      }),

      new OrknuxFunction({
        name: 'engine_move',
        description:
          "The engine's move for the side to move, by Monte-Carlo tree search: a point, a pass when nothing is left " +
          'worth playing, or a resignation when it cannot win. Plays it into the record and answers the board as a ' +
          'picture. Level 1 is a beginner, 5 the strongest it gets - a weak amateur at best, weaker on 19x19.',
        params: [
          { name: 'level', type: 'number', required: false, default: 3, description: 'How hard it tries, 1 to 5.' },
          {
            name: 'picture',
            type: 'boolean',
            required: false,
            default: true,
            description: 'Whether to answer a picture of the board after the move.',
          },
          GAME_PARAM,
        ],
        returnType: 'map',
        run(level, withPicture, given) {
          const started = Date.now();
          const game = gameFrom(given);
          const state = replay(game);
          if (isDecided(game) || state.passes >= 2) {
            throw new Error(
              `the game is already over${isDecided(game) ? ' (' + game.result + ')' : ' - both sides passed'}: count it with go_score`,
            );
          }
          const engine = engineColour(game);
          if (engine !== 0 && state.toMove !== engine) {
            throw new Error(
              `it is ${CAPITALS[state.toMove]}'s turn, and the person plays ${CAPITALS[state.toMove]} - play their move with go_play first`,
            );
          }
          const settings = settingsOf(this);
          const drawing = asBoolean(withPicture, true);
          const chosen = levelOf(level);
          const n = game.n;
          /* The statement limit, less what replaying, drawing and a margin take, in playout moves. */
          const spare = statementsOf(settings) * 0.8 - (drawing ? pictureCost(n) : 0) - game.moves.length * n * n * 4 - 400000;
          const budget = Math.max(2000, Math.floor(spare / STATEMENTS_PER_MOVE));
          const by = engine === state.toMove ? ` (${ENGINE})` : '';
          const decided = engineMove(state, game, chosen, budget, started);
          let done;
          if (decided.kind === 'resign') {
            done = applyMove(game, state, 'resign', by);
          } else if (decided.kind === 'pass') {
            done = applyMove(game, state, 'pass', by);
          } else {
            const b = state.board;
            done = applyMove(game, state, { x: b.xOf(decided.p), y: b.yOf(decided.p) }, by);
          }
          const after = done.state ?? replay(game);
          const answer = describe(game, after, {
            said: done.said,
            move: decided.kind === 'move' ? nameOf(state.board, decided.p) : decided.kind,
            resigned: decided.kind === 'resign',
            captured: done.captured ?? [],
            engineWinRate: Math.round(decided.winRate * 100) / 100,
            looked: { ...decided.looked, milliseconds: Date.now() - started },
            ...(decided.why !== undefined ? { why: decided.why } : {}),
          });
          if (drawing) {
            picture(answer, after.board, after.lastMove === null ? 0 : after.lastMove.p, themeOf(settings), undefined, undefined, game.moves.length);
          }
          return answer;
        },
      }),

      new OrknuxFunction({
        name: 'board',
        description:
          'Draws the current position as a picture for the person - coordinates on all four sides, the last move ' +
          'marked - and answers it in text as well.',
        params: [GAME_PARAM],
        returnType: 'map',
        run(given) {
          const game = gameFrom(given);
          const state = replay(game);
          const answer = describe(game, state, { said: nextStep(game, state) });
          picture(answer, state.board, state.lastMove === null ? 0 : state.lastMove.p, themeOf(settingsOf(this)), undefined, undefined, game.moves.length);
          return answer;
        },
      }),

      new OrknuxFunction({
        name: 'score',
        description:
          'Counts the game. After both sides passed it is the final count, written into the record as its result; ' +
          'before that it is an estimate. Dead stones are guessed by playing the position out many times, unless the ' +
          'players name them. Answers the count, the result and a picture with territory marked and dead stones faded.',
        params: [
          {
            name: 'dead',
            type: 'string',
            required: false,
            default: '',
            description:
              'Dead stones the players agree on: one stone of each dead group, like "C3 G7", or "none". Left empty, the engine guesses.',
          },
          GAME_PARAM,
        ],
        returnType: 'map',
        run(deadNamed, given) {
          const started = Date.now();
          const game = gameFrom(given);
          const state = replay(game);
          const b = state.board;
          const n = game.n;
          const settings = settingsOf(this);
          const named = String(deadNamed ?? '').trim();
          let dead;
          let winRate = null;
          let guessed = false;
          let seenOwn;
          if (named !== '') {
            dead = deadFromNames(b, named);
          } else {
            const spare = statementsOf(settings) * 0.6 - pictureCost(n) - game.moves.length * n * n * 4;
            const budget = Math.max(2000, Math.floor(spare / STATEMENTS_PER_MOVE));
            const seen = ownership(b, state.toMove, game.komi, budget, started + 8000, random(hashOf(writeSgf(game))));
            dead = deadFromOwnership(b, seen.own);
            winRate = seen.blackWinRate;
            seenOwn = seen.own;
            guessed = true;
          }
          const ended = state.passes >= 2 || (isDecided(game) && !/\+R$/.test(game.result));
          const counted = count(b, dead, game.komi, game.rules, ended ? undefined : seenOwn);
          const deadNames = [];
          const seenGroups = new Set();
          for (const p of dead) {
            const g = b.head[p];
            if (seenGroups.has(g)) continue;
            seenGroups.add(g);
            deadNames.push(`${nameOf(b, g)} (${NAMES[b.color[p]]}, ${b.size[g]} stone${b.size[g] === 1 ? '' : 's'})`);
          }
          if (ended) {
            /* The latest count is the result; a recount after a dispute replaces it. */
            game.result = counted.result;
          }
          const t = counted.tally;
          const lines =
            game.rules === 'japanese'
              ? `Black: ${t.black.territory} territory + ${t.black.prisoners + t.white.dead} prisoners = ${fmt(counted.black)}. ` +
                `White: ${t.white.territory} territory + ${t.white.prisoners + t.black.dead} prisoners + ${game.komi} komi = ${fmt(counted.white)}.`
              : `Black: ${t.black.stones} stones + ${t.black.territory} territory = ${fmt(counted.black)}. ` +
                `White: ${t.white.stones} stones + ${t.white.territory} territory + ${game.komi} komi = ${fmt(counted.white)}.`;
          const answer = describe(game, state, {
            final: ended,
            estimate: !ended,
            score: {
              black: counted.black,
              white: counted.white,
              margin: counted.margin,
              result: counted.result,
              black_detail: t.black,
              white_detail: t.white,
            },
            dead: deadNames,
            deadGuessed: guessed,
            ...(winRate !== null && !ended ? { blackWinRate: Math.round(winRate * 100) / 100 } : {}),
            said:
              (ended ? `Final count: ${counted.result}. ` : `Estimate, with the game still going: ${counted.result}. `) +
              lines +
              (deadNames.length > 0 ? ` Dead: ${deadNames.join(', ')}.` : ' No stones counted dead.') +
              (ended && guessed ? ' The dead stones are a guess - if the players disagree, count again naming them.' : ''),
            counted,
            deadSet: dead,
          });
          if (ended) answer.over = true;
          picture(answer, b, 0, themeOf(settings), counted, dead, game.moves.length);
          return answer;
        },
      }),

      new OrknuxFunction({
        name: 'undo',
        description:
          "Takes moves back. Left without a number, takes back the person's last move and the engine's reply, so it " +
          'is their turn again - or, after a resignation, the resignation alone. A result (a resignation or a count) ' +
          'is taken back with any moves.',
        params: [
          { name: 'moves', type: 'number', required: false, description: 'Exactly how many moves to take back.' },
          GAME_PARAM,
        ],
        returnType: 'map',
        run(moves, given) {
          const game = gameFrom(given);
          const engine = engineColour(game);
          const hadResult = game.result !== null;
          /*
           * A game ended by a resignation, not by passing: the default takes
           * back the resignation alone, so play goes on from where it stopped.
           * A number still takes back that many moves with it.
           */
          const resignedOnly = isDecided(game) && replay(game).passes < 2;
          game.result = null;
          const asked = Number(moves);
          const counted = moves !== null && moves !== undefined && moves !== '' && Number.isFinite(asked);
          let removed = 0;
          if (counted) {
            const k = Math.max(0, Math.floor(asked));
            removed = Math.min(k, game.moves.length);
            game.moves.length -= removed;
          } else if (!resignedOnly) {
            const person = engine === 0 ? 0 : 3 - engine;
            while (game.moves.length > 0) {
              const m = game.moves.pop();
              removed++;
              if (person === 0 || m.c === person) break;
            }
          }
          if (removed === 0 && !hadResult) {
            throw new Error('there is nothing to take back - no move has been played');
          }
          const state = replay(game);
          const answer = describe(game, state, {
            undone: removed,
            said:
              (removed === 0
                ? 'Took back the result; no move was taken back.'
                : `Took back ${removed} move${removed === 1 ? '' : 's'}${hadResult ? ' and the result' : ''}.`) + ` ${nextStep(game, state)}`,
          });
          picture(answer, state.board, state.lastMove === null ? 0 : state.lastMove.p, themeOf(settingsOf(this)), undefined, undefined, game.moves.length);
          return answer;
        },
      }),

      new OrknuxFunction({
        name: 'load_sgf',
        description:
          "Loads a game from its SGF record - from another program, or pasted by the person - checking every move, " +
          'and makes it the game this conversation is playing. Only the main line is read.',
        params: [
          { name: 'sgf', type: 'string', description: 'The record, starting "(;".' },
          {
            name: 'color',
            type: 'string',
            required: false,
            default: '',
            description: 'The colour the person plays from here, black or white, the engine taking the other. Empty keeps the players the record names.',
          },
        ],
        returnType: 'map',
        run(sgf, color) {
          const written = typeof sgf === 'string' ? sgf.trim() : '';
          if (!written.startsWith('(')) {
            throw new Error('that is not an SGF record - one starts with "(;"');
          }
          const game = parseGame(written);
          const side = String(color ?? '').trim().toLowerCase();
          if (side === 'black' || side === 'b') {
            game.pb = 'You';
            game.pw = ENGINE;
          } else if (side === 'white' || side === 'w') {
            game.pb = ENGINE;
            game.pw = 'You';
          } else if (side !== '') {
            throw new Error(`"${color}" is not a colour - black or white, or empty to keep the record's players`);
          }
          const state = replay(game);
          const answer = describe(game, state, {
            said: `Loaded a ${game.n}x${game.n} game of ${game.moves.length} moves. ${nextStep(game, state)}`,
          });
          picture(answer, state.board, state.lastMove === null ? 0 : state.lastMove.p, themeOf(settingsOf(this)), undefined, undefined, game.moves.length);
          return answer;
        },
      }),
    ];
  }
}
