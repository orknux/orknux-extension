/*
 * Checkers - draughts - as a plugin: a game a person plays in a chat, with an
 * agent keeping the board and an engine answering their moves.
 *
 * Everything here is arithmetic. No call reaches anything outside the
 * sandbox, so the plugin asks for no permission and no capability: the rules,
 * the engine, the PDN reader and writer and the picture of the board are all
 * computed in the plugin itself.
 *
 * ## Where the game lives
 *
 * In the conversation, as text. Every answer carries the position as a PDN FEN
 * (`B:W21,22,K30:B1,2,3`) and the whole game as PDN - tags, the moves in the
 * standard numeric notation (`11-15`, `15x24x31`) and the result - and every
 * tool takes that text back. Nothing is kept on the server between calls but
 * one thing: inside an AI session the game is also put in the session's own
 * store (`orknux.session.store`), which only that conversation can read and
 * which ends with it. That is what lets an agent leave the game argument
 * empty and go on with the game it is playing, instead of copying a FEN back
 * by hand on every move - the place a model would get a square wrong. A game
 * given as an argument always wins over the kept one, and becomes the kept
 * one, which is how a game is restored, switched or loaded.
 *
 * ## Rules, as a table
 *
 * Every variant is a row in VARIANTS: the board's size, who moves first,
 * whether men capture backwards, whether kings fly, whether the most pieces
 * must be taken, and what happens to a man that reaches the far row in the
 * middle of a capture. One move generator reads the row, so a variant whose
 * rules are a combination of those is a line, not a module.
 *
 * ## The engine
 *
 * Alpha-beta with iterative deepening, a transposition table, killer moves and
 * a capture extension - captures are compulsory, so a position where one is
 * pending is never judged as it stands. It counts the positions it looks at
 * and stops at a budget chosen to fit the sandbox's statement limit with the
 * picture of the board still to draw, keeping the best move of the last depth
 * it finished.
 *
 * ## The picture
 *
 * The sandbox has no canvas and no rasteriser, and the server's SVG renderer
 * is a capability somebody would have to grant. A board is squares and
 * circles, so it is drawn here, into a palette PNG compressed with a small
 * deflate of its own, and handed back as `picture` - which the agent loop
 * lifts out of the answer and puts in the conversation, where the person sees
 * it. `pictureKey` is the same for every board, so one turn that moves twice
 * shows the board once, as it ended.
 *
 * Licensed under the Apache License, Version 2.0.
 * SPDX-License-Identifier: Apache-2.0
 */

/** What this is, as released; kept in step with plugin.json. */
const VERSION = '0.1.0';

/** Where a game is kept in an AI session's store. */
const STORE_KEY = 'checkers.game';

/** The one key every board picture carries, so the last one drawn in a turn is the one shown. */
const PICTURE_KEY = 'checkers-board';

/* Pieces on the board array. Positive is White, negative is Black; a king is a man doubled. */
const WHITE = 1;
const BLACK = -1;

/* Directions: up-left, up-right, down-left, down-right. White's men move up, Black's down. */
const DR = [-1, -1, 1, 1];
const DC = [-1, 1, -1, 1];

/**
 * The variants, one row each.
 *
 * - `size`: squares on a side; `rows`: rows of men each side starts with.
 * - `first`: who moves first.
 * - `menBack`: whether a man may capture backwards.
 * - `flying`: whether a king moves and captures along a whole diagonal.
 * - `majority`: whether the capture taking the most pieces is compulsory.
 * - `crown`: a man reaching the far row in the middle of a capture -
 *   `stop` is crowned and the move ends; `continue` is crowned and goes on
 *   capturing as a king; `pass` goes on capturing as a man and is crowned only
 *   if the move ends on that row.
 * - `notation`: numeric (1 to 32, 50, 72) or algebraic (a1 to h8).
 * - `quiet`: half-moves of king moves without a capture or a man moving after
 *   which the game is drawn.
 * - `king`: what the engine thinks a king is worth, a man being 100.
 */
const VARIANTS = {
  english: {
    key: 'english',
    name: 'English draughts (American checkers)',
    size: 8,
    rows: 3,
    first: BLACK,
    gameType: '21',
    menBack: false,
    flying: false,
    majority: false,
    crown: 'stop',
    notation: 'numeric',
    capture: 'x',
    quiet: 80,
    king: 150,
    rules:
      '8x8, Black moves first. Men move and capture forwards only; kings move and capture one square in any ' +
      'direction. Capturing is compulsory and a capture must be finished, but any capture may be chosen. A man ' +
      'reaching the far row is crowned and the move ends there. Drawn after 40 moves each without a capture or a ' +
      'man moving, or on the third repetition of a position.',
  },
  international: {
    key: 'international',
    name: 'International draughts (10x10)',
    size: 10,
    rows: 4,
    first: WHITE,
    gameType: '20',
    menBack: true,
    flying: true,
    majority: true,
    crown: 'pass',
    notation: 'numeric',
    capture: 'x',
    quiet: 50,
    king: 320,
    rules:
      '10x10, White moves first. Men move forwards and capture forwards and backwards; kings fly along a whole ' +
      'diagonal. The capture taking the most pieces is compulsory, and pieces are taken off only when it ends. ' +
      'A man is crowned only if its move ends on the far row. Drawn after 25 moves each with only kings and no ' +
      'capture, or on the third repetition.',
  },
  brazilian: {
    key: 'brazilian',
    name: 'Brazilian draughts (international rules on 8x8)',
    size: 8,
    rows: 3,
    first: WHITE,
    gameType: '26',
    menBack: true,
    flying: true,
    majority: true,
    crown: 'pass',
    notation: 'algebraic',
    capture: 'x',
    quiet: 50,
    king: 300,
    rules:
      '8x8 with the international rules: White first, men capture backwards, flying kings, the capture taking ' +
      'the most pieces is compulsory, and a man is crowned only if its move ends on the far row.',
  },
  russian: {
    key: 'russian',
    name: 'Russian draughts (shashki)',
    size: 8,
    rows: 3,
    first: WHITE,
    gameType: '25',
    menBack: true,
    flying: true,
    majority: false,
    crown: 'continue',
    notation: 'algebraic',
    capture: ':',
    quiet: 30,
    king: 300,
    rules:
      '8x8, White moves first. Men capture backwards too and kings fly. Capturing is compulsory but any capture ' +
      'may be chosen, and it must be finished. A man reaching the far row in a capture is crowned at once and ' +
      'goes on capturing as a king. Drawn after 15 moves each with only kings and no capture, or on the third ' +
      'repetition.',
  },
  canadian: {
    key: 'canadian',
    name: 'Canadian draughts (international rules on 12x12)',
    size: 12,
    rows: 5,
    first: WHITE,
    gameType: '27',
    menBack: true,
    flying: true,
    majority: true,
    crown: 'pass',
    notation: 'numeric',
    capture: 'x',
    quiet: 50,
    king: 320,
    rules: '12x12 with the international rules: flying kings, men capture backwards, the most pieces compulsory.',
  },
};

/** What a variant is also called, as a person or a PDN file may write it. */
const ALIASES = {
  english: 'english', american: 'english', checkers: 'english', draughts: 'english', uk: 'english', us: 'english',
  international: 'international', polish: 'international', '10x10': 'international', world: 'international',
  brazilian: 'brazilian', brazil: 'brazilian',
  russian: 'russian', shashki: 'russian', russia: 'russian',
  canadian: 'canadian', '12x12': 'canadian',
};

/** A variant by any of its names, or a sentence naming the ones there are. */
function variantOf(named) {
  const asked = String(named ?? '').trim().toLowerCase();
  if (asked.length === 0) {
    return VARIANTS.english;
  }
  const word = asked.replace(/\s+(draughts|checkers)$/, '').replace(/[^a-z0-9]/g, '');
  const key = ALIASES[word] ?? ALIASES[asked];
  if (key === undefined) {
    throw new Error(`"${named}" is not a variant this plays - it plays ${Object.keys(VARIANTS).join(', ')}`);
  }
  return VARIANTS[key];
}

/** A variant by its PDN GameType tag, whose first number is the type. */
function variantOfGameType(tag) {
  const number = String(tag ?? '').trim().split(',')[0];
  for (const key of Object.keys(VARIANTS)) {
    if (VARIANTS[key].gameType === number) {
      return VARIANTS[key];
    }
  }
  throw new Error(`GameType ${number} is not one this plays - it plays English (21), international (20), Russian (25), Brazilian (26) and Canadian (27)`);
}

/* ------------------------------------------------------------------------ */
/* The board's geometry                                                      */
/* ------------------------------------------------------------------------ */

const GEOMETRY = {};

/**
 * One board size's squares and how they connect.
 *
 * Squares are numbered from the top row - Black's side - left to right, and
 * only the dark ones: 1 to 32 on 8x8, as English checkers and every numeric
 * notation count them, with a dark square in each player's left-hand corner.
 * Index `s` here is square number `s + 1`.
 */
function geometry(size) {
  const held = GEOMETRY[size];
  if (held !== undefined) {
    return held;
  }
  const half = size / 2;
  const count = size * half;
  const row = new Int8Array(count);
  const col = new Int8Array(count);
  const at = new Int16Array(size * size).fill(-1);
  for (let s = 0; s < count; s++) {
    const r = Math.floor(s / half);
    const c = 2 * (s % half) + (r % 2 === 0 ? 1 : 0);
    row[s] = r;
    col[s] = c;
    at[r * size + c] = s;
  }
  const next = new Int16Array(count * 4).fill(-1);
  const rays = new Array(count * 4);
  for (let s = 0; s < count; s++) {
    for (let d = 0; d < 4; d++) {
      const ray = [];
      let r = row[s] + DR[d];
      let c = col[s] + DC[d];
      while (r >= 0 && r < size && c >= 0 && c < size) {
        ray.push(at[r * size + c]);
        r += DR[d];
        c += DC[d];
      }
      rays[s * 4 + d] = ray;
      if (ray.length > 0) {
        next[s * 4 + d] = ray[0];
      }
    }
  }
  const made = { size, half, count, row, col, at, next, rays, taken: new Uint8Array(count) };
  GEOMETRY[size] = made;
  return made;
}

/** A square as the variant writes it: `11`, or `c3`. */
function label(v, g, s) {
  if (v.notation === 'algebraic') {
    return 'abcdefghijkl'[g.col[s]] + String(g.size - g.row[s]);
  }
  return String(s + 1);
}

/** A square read from either notation, or -1 where the text names none. */
function squareOf(g, text) {
  if (/^\d{1,2}$/.test(text)) {
    const number = Number(text);
    return number >= 1 && number <= g.count ? number - 1 : -1;
  }
  const algebraic = /^([a-l])(\d{1,2})$/.exec(text);
  if (algebraic !== null) {
    const c = algebraic[1].charCodeAt(0) - 97;
    const r = g.size - Number(algebraic[2]);
    if (c >= g.size || r < 0 || r >= g.size) {
      return -1;
    }
    return g.at[r * g.size + c];
  }
  return -1;
}

/* ------------------------------------------------------------------------ */
/* Moves                                                                      */
/* ------------------------------------------------------------------------ */

/**
 * Every legal move for `side`, as `{ from, to, path, captured, promote }`.
 *
 * Captures first, because when there is one nothing else is legal. A piece
 * being captured stays on the board until the move ends - it cannot be jumped
 * twice and nothing lands on it - and the moving piece's own square is empty
 * for the whole move, so a capture may pass back over it. Two captures that
 * go from the same square to the same square taking the same pieces are one
 * move, which is how every perft count is made.
 */
function generate(v, g, board, side) {
  const moves = [];
  for (let s = 0; s < g.count; s++) {
    const piece = board[s];
    if (piece * side <= 0) {
      continue;
    }
    board[s] = 0;
    const king = piece === 2 || piece === -2;
    const path = [s];
    const caps = [];
    if (king && v.flying) {
      flyingJumps(v, g, board, side, s, path, caps, moves, false);
    } else {
      stepJumps(v, g, board, side, s, king, false, path, caps, moves, !king);
    }
    board[s] = piece;
  }
  if (moves.length > 0) {
    return distinct(v, moves);
  }
  for (let s = 0; s < g.count; s++) {
    const piece = board[s];
    if (piece * side <= 0) {
      continue;
    }
    if (piece === 1 || piece === -1) {
      const far = side === WHITE ? 0 : g.size - 1;
      for (let d = side === WHITE ? 0 : 2, last = d + 2; d < last; d++) {
        const n = g.next[s * 4 + d];
        if (n >= 0 && board[n] === 0) {
          moves.push({ from: s, to: n, path: [s, n], captured: [], promote: g.row[n] === far });
        }
      }
    } else if (v.flying) {
      for (let d = 0; d < 4; d++) {
        const ray = g.rays[s * 4 + d];
        for (let i = 0; i < ray.length && board[ray[i]] === 0; i++) {
          moves.push({ from: s, to: ray[i], path: [s, ray[i]], captured: [], promote: false });
        }
      }
    } else {
      for (let d = 0; d < 4; d++) {
        const n = g.next[s * 4 + d];
        if (n >= 0 && board[n] === 0) {
          moves.push({ from: s, to: n, path: [s, n], captured: [], promote: false });
        }
      }
    }
  }
  return moves;
}

/** Whether a man of `side` on square `s` stands on the row it is crowned on. */
function farRow(g, side, s) {
  return g.row[s] === (side === WHITE ? 0 : g.size - 1);
}

/**
 * The captures a man, or a king that moves one square, can make from `at`.
 * Answers whether there was any, so a caller knows the move ends here.
 */
function stepJumps(v, g, board, side, at, king, crowned, path, caps, moves, wasMan) {
  let any = false;
  const taken = g.taken;
  for (let d = 0; d < 4; d++) {
    if (!king && !v.menBack && (side === WHITE ? d > 1 : d < 2)) {
      continue;
    }
    const n = g.next[at * 4 + d];
    if (n < 0 || board[n] * side >= 0 || taken[n] === 1) {
      continue;
    }
    const land = g.next[n * 4 + d];
    if (land < 0 || board[land] !== 0) {
      continue;
    }
    any = true;
    taken[n] = 1;
    caps.push(n);
    path.push(land);
    const reaches = !king && farRow(g, side, land);
    if (reaches && v.crown === 'stop') {
      record(path, caps, true, moves);
    } else if (reaches && v.crown === 'continue') {
      const more = v.flying
        ? flyingJumps(v, g, board, side, land, path, caps, moves, true)
        : stepJumps(v, g, board, side, land, true, true, path, caps, moves, wasMan);
      if (!more) {
        record(path, caps, true, moves);
      }
    } else if (!stepJumps(v, g, board, side, land, king, crowned, path, caps, moves, wasMan)) {
      record(path, caps, crowned || (wasMan && farRow(g, side, land)), moves);
    }
    path.pop();
    caps.pop();
    taken[n] = 0;
  }
  return any;
}

/**
 * The captures a flying king can make from `at`: along each diagonal, over
 * empty squares to one enemy piece, and onto any empty square beyond it. Where
 * some of those squares let the capture go on, it must, so only those are
 * taken further; where none do, each is a move of its own.
 */
function flyingJumps(v, g, board, side, at, path, caps, moves, crowned) {
  let any = false;
  const taken = g.taken;
  for (let d = 0; d < 4; d++) {
    const ray = g.rays[at * 4 + d];
    let i = 0;
    while (i < ray.length && board[ray[i]] === 0) {
      i++;
    }
    if (i >= ray.length) {
      continue;
    }
    const n = ray[i];
    if (board[n] * side >= 0 || taken[n] === 1) {
      continue;
    }
    let j = i + 1;
    if (j >= ray.length || board[ray[j]] !== 0) {
      continue;
    }
    any = true;
    taken[n] = 1;
    caps.push(n);
    let went = false;
    const first = j;
    for (; j < ray.length && board[ray[j]] === 0; j++) {
      path.push(ray[j]);
      if (flyingJumps(v, g, board, side, ray[j], path, caps, moves, crowned)) {
        went = true;
      }
      path.pop();
    }
    if (!went) {
      for (let k = first; k < j; k++) {
        path.push(ray[k]);
        record(path, caps, crowned, moves);
        path.pop();
      }
    }
    caps.pop();
    taken[n] = 0;
  }
  return any;
}

function record(path, caps, promote, moves) {
  moves.push({ from: path[0], to: path[path.length - 1], path: path.slice(), captured: caps.slice(), promote });
}

/** The captures that count: the most pieces where the variant says so, and each distinct one once. */
function distinct(v, moves) {
  let kept = moves;
  if (v.majority) {
    let most = 0;
    for (const move of moves) {
      most = Math.max(most, move.captured.length);
    }
    kept = moves.filter((move) => move.captured.length === most);
  }
  if (kept.length < 2) {
    return kept;
  }
  const seen = new Set();
  const out = [];
  for (const move of kept) {
    const key = move.from + '>' + move.to + ':' + move.captured.slice().sort((a, b) => a - b).join(',');
    if (!seen.has(key)) {
      seen.add(key);
      out.push(move);
    }
  }
  return out;
}

/** Plays a move on a board, answering what it needs to be taken back. */
function play(board, move) {
  const piece = board[move.from];
  const removed = [];
  board[move.from] = 0;
  for (const s of move.captured) {
    removed.push(board[s]);
    board[s] = 0;
  }
  board[move.to] = move.promote && (piece === 1 || piece === -1) ? piece * 2 : piece;
  return { piece, removed };
}

/** A move as the variant writes it: the short form, or the whole path where the short one is ambiguous. */
function notate(v, g, move, legal) {
  const mark = move.captured.length > 0 ? v.capture : '-';
  const short = label(v, g, move.from) + mark + label(v, g, move.to);
  let shared = 0;
  for (const other of legal) {
    if (other.from === move.from && other.to === move.to) {
      shared++;
    }
  }
  if (shared < 2) {
    return short;
  }
  return move.path.map((s) => label(v, g, s)).join(mark);
}

/* ------------------------------------------------------------------------ */
/* Positions and FEN                                                          */
/* ------------------------------------------------------------------------ */

function startBoard(v) {
  const g = geometry(v.size);
  const board = new Int8Array(g.count);
  const each = v.rows * g.half;
  for (let s = 0; s < each; s++) {
    board[s] = -1;
    board[g.count - 1 - s] = 1;
  }
  return board;
}

/** The PDN FEN of a position: side to move, then each side's pieces, a king marked K. */
function fenOf(v, g, board, side) {
  const list = (who) => {
    const out = [];
    for (let s = 0; s < g.count; s++) {
      if (board[s] * who > 0) {
        out.push((board[s] === 2 || board[s] === -2 ? 'K' : '') + label(v, g, s));
      }
    }
    return out.join(',');
  };
  return `${side === WHITE ? 'W' : 'B'}:W${list(WHITE)}:B${list(BLACK)}`;
}

/**
 * The largest square number a FEN names, and whether it names any square in
 * algebraic. Read item by item, after the side to move and each list's colour
 * letter and the K of a king are off: `WK46` is a king on 46, not the square
 * k46, and `B45` is Black's list starting at 45, not the square b45.
 */
function fenSquares(fen) {
  let most = 0;
  let algebraic = false;
  const parts = String(fen).trim().replace(/^"|"$/g, '').replace(/\.$/, '').split(':');
  for (const part of parts.slice(1)) {
    const colour = part.trim().charAt(0).toUpperCase();
    if (colour !== 'W' && colour !== 'B') {
      continue;
    }
    for (const raw of part.trim().slice(1).split(',')) {
      const item = raw.trim().toLowerCase().replace(/^k/, '');
      if (/^[a-l]\d{1,2}$/.test(item)) {
        algebraic = true;
        continue;
      }
      for (const found of item.matchAll(/\d+/g)) {
        most = Math.max(most, Number(found[0]));
      }
    }
  }
  return { most, algebraic };
}

/**
 * A PDN FEN read into a board. Squares may be numbers, ranges (`1-12`) or
 * algebraic; anything after the two piece lists - move counters some programs
 * add - is ignored.
 */
function readFen(v, text) {
  const g = geometry(v.size);
  const fen = String(text).trim().replace(/^"|"$/g, '').replace(/\.$/, '').trim();
  const parts = fen.split(':').map((part) => part.trim());
  const turn = parts[0].toUpperCase();
  if (turn !== 'W' && turn !== 'B') {
    throw new Error(`"${text}" is not a FEN: it should start with W or B, the side to move, as in W:W21-32:B1-12`);
  }
  const board = new Int8Array(g.count);
  const placed = new Uint8Array(g.count);
  for (const part of parts.slice(1)) {
    const colour = part.charAt(0).toUpperCase();
    if (colour !== 'W' && colour !== 'B') {
      continue;
    }
    const who = colour === 'W' ? WHITE : BLACK;
    for (const raw of part.slice(1).split(',')) {
      let item = raw.trim().toLowerCase();
      if (item.length === 0) {
        continue;
      }
      const king = item.startsWith('k');
      if (king) {
        item = item.slice(1);
      }
      const range = /^(\d+)-(\d+)$/.exec(item);
      const squares = [];
      if (range !== null) {
        for (let n = Number(range[1]); n <= Number(range[2]); n++) {
          squares.push(squareOf(g, String(n)));
        }
      } else {
        squares.push(squareOf(g, item));
      }
      for (const s of squares) {
        if (s < 0) {
          throw new Error(`"${raw.trim()}" in the FEN is not a square of the ${v.size}x${v.size} board`);
        }
        if (placed[s] !== 0) {
          throw new Error(`"${raw.trim()}" in the FEN puts a second piece on ${label(v, g, s)}, which already has one`);
        }
        if (!king && farRow(g, who, s)) {
          throw new Error(`"${raw.trim()}" in the FEN puts a ${sideName(who)} man on ${label(v, g, s)}, the row it is crowned on - a man there is a king, written K${label(v, g, s)}`);
        }
        placed[s] = 1;
        board[s] = king ? who * 2 : who;
      }
    }
  }
  return { board, side: turn === 'W' ? WHITE : BLACK };
}

/* ------------------------------------------------------------------------ */
/* Games and PDN                                                              */
/* ------------------------------------------------------------------------ */

/** The tags a game is written with, in the order they are written. */
const TAG_ORDER = ['Event', 'Site', 'Date', 'Round', 'White', 'Black', 'GameType', 'FEN', 'Engine', 'Level', 'Result', 'Termination'];

function sideName(side) {
  return side === WHITE ? 'white' : 'black';
}

function title(word) {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

/** The result as PDN writes it, White's score first: 2-0 on boards that score two a win, 1-0 on the rest. */
function resultText(v, winner) {
  const two = v.key === 'international' || v.key === 'brazilian' || v.key === 'canadian';
  if (winner === WHITE) return two ? '2-0' : '1-0';
  if (winner === BLACK) return two ? '0-2' : '0-1';
  return two ? '1-1' : '1/2-1/2';
}

const RESULTS = new Set(['1-0', '0-1', '2-0', '0-2', '1-1', '1/2-1/2', '*', '0-0']);

/**
 * A game read out of text: a whole PDN, its move text alone, or a FEN.
 * Answers `{ v, tags, start, tokens, result }`, nothing yet played.
 */
function readGame(text, variantAsked) {
  const given = String(text ?? '').trim();
  if (given.length === 0) {
    throw new Error('there is no game in what was given');
  }
  const tags = {};
  for (const found of given.matchAll(/\[\s*(\w+)\s+"([^"]*)"\s*\]/g)) {
    tags[found[1]] = found[2];
  }
  let body = given.replace(/\[\s*\w+\s+"[^"]*"\s*\]/g, ' ');
  /* A bare FEN, with nothing else: a position with no moves behind it. */
  if (Object.keys(tags).length === 0 && /^"?[WB]\s*:/i.test(body.trim())) {
    tags.FEN = body.trim();
    body = '';
  }
  let v;
  let guessed = false;
  if (String(variantAsked ?? '').trim().length > 0) {
    v = variantOf(variantAsked);
  } else if (tags.GameType !== undefined) {
    v = variantOfGameType(tags.GameType);
  } else if (tags.FEN !== undefined) {
    /*
     * A guess, and said to be one: squares up to 32 fit English, Russian,
     * Brazilian and an international ending alike, so the answer names the
     * variant it read and how to say another.
     */
    const { most } = fenSquares(tags.FEN);
    v = most > 50 ? VARIANTS.canadian : most > 32 ? VARIANTS.international : VARIANTS.english;
    guessed = true;
  } else {
    v = VARIANTS.english;
  }
  const start = tags.FEN !== undefined ? readFen(v, tags.FEN) : { board: startBoard(v), side: v.first };
  /* Comments, variations, annotations and move numbers are not moves. */
  body = body.replace(/\{[^}]*\}/g, ' ').replace(/;[^\n]*/g, ' ');
  let before;
  do {
    before = body;
    body = body.replace(/\([^()]*\)/g, ' ');
  } while (body !== before);
  const words = body.replace(/\$\d+/g, ' ').replace(/\b\d+\.(\.\.)?/g, ' ').split(/\s+/).filter(Boolean);
  let result = tags.Result !== undefined && RESULTS.has(tags.Result) ? tags.Result : '*';
  const tokens = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i].replace(/[!?]+$/, '');
    if (RESULTS.has(word) && i === words.length - 1) {
      result = word;
      continue;
    }
    if (word === '...' || word.length === 0) {
      continue;
    }
    tokens.push(word);
  }
  return { v, tags, start, tokens, result, guessed };
}

/**
 * A move a person wrote, matched to the one legal move it means.
 *
 * `11-15`, `15x24`, `15x24x31`, `c3-d4`, `c3:e5` - any separator, any case.
 * The first and last squares have to be the move's; squares between, where
 * given, have to be landings on its way in that order. Answers the move, or a
 * sentence saying why there is none - in the words a person would want to
 * hear: that a capture is compulsory, that the capture goes on, that the
 * piece there is not theirs.
 */
function matchMove(v, g, board, side, text, legal) {
  let written = String(text ?? '')
    .trim()
    .toLowerCase()
    .replace(/[×:*]/g, 'x')
    .replace(/–|—/g, '-')
    .replace(/\s*([-x])\s*/g, '$1')
    .replace(/\s+/g, '-');
  if (written.length === 0) {
    return { error: 'no move was given' };
  }
  /* `c3d4`, algebraic squares written with nothing between them, can only be read one way. */
  if (/^([a-l]\d{1,2}){2,}$/.test(written)) {
    written = written.match(/[a-l]\d{1,2}/g).join('-');
  }
  const pieces = written.split(/[-x]/);
  const squares = pieces.map((piece) => squareOf(g, piece));
  if (pieces.length < 2 || squares.some((s) => s < 0)) {
    const range = v.notation === 'algebraic' ? 'a1 to h8 style squares, like c3-d4' : `squares 1 to ${g.count}, like ${v.first === BLACK ? '11-15' : '32-28'}`;
    return { error: `"${text}" is not a move this board can read: write it with ${range}, and x between the squares of a capture` };
  }
  const from = squares[0];
  const to = squares[squares.length - 1];
  const between = squares.slice(1, -1);
  /*
   * Every landing written out is that capture and no other, even where its
   * squares are also a subsequence of a longer one's: a5:c3:a1 is the short
   * capture, not one of two. This is what notate() writes when the ends are
   * shared, so it is what lets a game's own record be read back.
   */
  if (between.length > 0) {
    const whole = legal.filter((move) => move.path.length === squares.length && move.path.every((s, i) => s === squares[i]));
    if (whole.length === 1) {
      return { move: whole[0] };
    }
  }
  const found = legal.filter((move) => {
    if (move.from !== from || move.to !== to) {
      return false;
    }
    let at = 1;
    for (const s of between) {
      while (at < move.path.length - 1 && move.path[at] !== s) {
        at++;
      }
      if (at >= move.path.length - 1) {
        return false;
      }
      at++;
    }
    return true;
  });
  if (found.length === 1) {
    return { move: found[0] };
  }
  const say = (moves) => moves.map((move) => notate(v, g, move, legal)).join(', ');
  if (found.length > 1) {
    return { error: `${text} could be more than one capture - say which, with the squares it lands on: ${say(found)}` };
  }
  const piece = board[from];
  if (piece === 0) {
    return { error: `there is no piece on ${label(v, g, from)}` };
  }
  if (piece * side < 0) {
    return { error: `the piece on ${label(v, g, from)} is ${title(sideName(-side))}'s, and it is ${title(sideName(side))} to move` };
  }
  const capturing = legal.length > 0 && legal[0].captured.length > 0;
  const mine = legal.filter((move) => move.from === from);
  if (capturing) {
    const through = mine.filter((move) => move.path.indexOf(to) > 0 && move.to !== to);
    if (through.length > 0) {
      return { error: `the capture does not stop on ${label(v, g, to)} - it has to go on: ${say(through)}` };
    }
    const most = legal[0].captured.length;
    if (v.majority && most > 1) {
      return { error: `a capture is compulsory, and the one taking the most pieces (${most}) at that: ${say(legal)}` };
    }
    return { error: `a capture is compulsory: ${say(legal)}` };
  }
  if (mine.length === 0) {
    return { error: `the piece on ${label(v, g, from)} cannot move - the moves there are: ${say(legal)}` };
  }
  return { error: `${text} is not a legal move - the piece on ${label(v, g, from)} can play ${say(mine)}` };
}

/**
 * A game read and played through: every move checked, the position it ended
 * in, and what that position means - whose turn, what is legal, whether it is
 * over. Everything an answer says is in here.
 */
function replay(read) {
  const v = read.v;
  const g = geometry(v.size);
  const board = Int8Array.from(read.start.board);
  let side = read.start.side;
  const played = [];
  const seen = [fenOf(v, g, board, side)];
  let quiet = 0;
  for (let i = 0; i < read.tokens.length; i++) {
    const legal = generate(v, g, board, side);
    if (legal.length === 0) {
      throw new Error(`the game has a move after it ended: ${read.tokens[i]} comes after ${title(sideName(side))} has no move left`);
    }
    const matched = matchMove(v, g, board, side, read.tokens[i], legal);
    if (matched.error !== undefined) {
      throw new Error(`move ${i + 1} of the game, ${read.tokens[i]}, cannot be played: ${matched.error}`);
    }
    const move = matched.move;
    const man = board[move.from] === 1 || board[move.from] === -1;
    played.push({ move, notation: notate(v, g, move, legal), side, man });
    play(board, move);
    side = -side;
    if (move.captured.length > 0 || man) {
      quiet = 0;
      seen.length = 0;
    } else {
      quiet++;
    }
    seen.push(fenOf(v, g, board, side));
  }
  const game = { v, g, tags: read.tags, start: read.start, played, board, side, quiet, seen, result: read.result, guessed: read.guessed === true };
  game.legal = generate(v, g, board, side);
  settle(game);
  return game;
}

/** Whether the game is over, and why: no move, repetition, the quiet-move rule, or a result already written. */
function settle(game) {
  const { v, legal, side } = game;
  game.over = null;
  if (game.result !== '*') {
    const reason = game.tags.Termination ?? 'the result was recorded';
    game.over = { result: game.result, winner: winnerOf(game.result), reason };
    return;
  }
  // A position set up with one side already bare: the side to move may still have moves, but the game is won.
  if (!game.board.some((piece) => piece * -side > 0)) {
    game.over = {
      result: resultText(v, side),
      winner: side,
      reason: `${title(sideName(-side))} has no pieces left`,
    };
  } else if (legal.length === 0) {
    game.over = {
      result: resultText(v, -side),
      winner: -side,
      reason: `${title(sideName(side))} has no move left`,
    };
  } else {
    const now = game.seen[game.seen.length - 1];
    let times = 0;
    for (const one of game.seen) {
      if (one === now) times++;
    }
    if (times >= 3) {
      game.over = { result: resultText(v, 0), winner: 0, reason: 'the same position came up a third time' };
    } else if (game.quiet >= v.quiet) {
      game.over = {
        result: resultText(v, 0),
        winner: 0,
        reason: `${v.quiet / 2} moves each went by with only kings moving and nothing captured`,
      };
    }
  }
  if (game.over !== null) {
    game.result = game.over.result;
    game.tags.Result = game.over.result;
    game.tags.Termination = game.over.reason;
  }
}

function winnerOf(result) {
  if (result === '1-0' || result === '2-0') return WHITE;
  if (result === '0-1' || result === '0-2') return BLACK;
  return 0;
}

/** Plays one more move on a game, already matched. */
function advance(game, move) {
  const { v, g } = game;
  const man = game.board[move.from] === 1 || game.board[move.from] === -1;
  game.played.push({ move, notation: notate(v, g, move, game.legal), side: game.side, man });
  play(game.board, move);
  game.side = -game.side;
  if (move.captured.length > 0 || man) {
    game.quiet = 0;
    game.seen = [];
  } else {
    game.quiet++;
  }
  game.seen.push(fenOf(v, g, game.board, game.side));
  game.legal = generate(v, g, game.board, game.side);
  settle(game);
}

/** The whole game as PDN: tags, then the moves numbered in pairs, then the result. */
function pdnOf(game) {
  const { v, g } = game;
  const tags = Object.assign({}, game.tags);
  tags.GameType = v.gameType;
  tags.Result = game.result;
  const startFen = fenOf(v, g, game.start.board, game.start.side);
  const standard = fenOf(v, g, startBoard(v), v.first);
  if (startFen !== standard) {
    tags.FEN = startFen;
  } else {
    delete tags.FEN;
  }
  const lines = [];
  for (const name of TAG_ORDER) {
    if (tags[name] !== undefined && tags[name] !== '') {
      lines.push(`[${name} "${String(tags[name]).replace(/"/g, "'")}"]`);
    }
  }
  for (const name of Object.keys(tags)) {
    if (!TAG_ORDER.includes(name) && tags[name] !== '') {
      lines.push(`[${name} "${String(tags[name]).replace(/"/g, "'")}"]`);
    }
  }
  const words = [];
  let number = 1;
  game.played.forEach((one, i) => {
    if (one.side === v.first) {
      words.push(`${number}.`, one.notation);
    } else {
      if (i === 0) {
        words.push(`${number}...`);
      }
      words.push(one.notation);
      number++;
    }
  });
  words.push(game.result);
  const text = [];
  let line = '';
  for (const word of words) {
    if (line.length + word.length + 1 > 78) {
      text.push(line);
      line = word;
    } else {
      line = line.length === 0 ? word : `${line} ${word}`;
    }
  }
  text.push(line);
  return `${lines.join('\n')}\n\n${text.join('\n')}`;
}

/* ------------------------------------------------------------------------ */
/* The engine                                                                 */
/* ------------------------------------------------------------------------ */

const WIN = 100000;
const INFINITE = 1000000;
const MOST_PLY = 64;

/**
 * How hard each level tries: how much work it may do, how deep it goes at
 * most, and how far from the best move it may stray on purpose.
 *
 * The work is counted in the sandbox's own currency. A plugin call is held to
 * a statement limit - ten million by default - that counts loading the
 * plugin, replaying the game and drawing the picture (about a million
 * together) as well as the search, so the strongest level is given six and a
 * half million and the rest is margin for a long game. What a position costs
 * was measured in the server's engine: under two hundred statements on the
 * bitboards English checkers is searched on, and several times that through
 * the general generator, growing with the board (`costOf`) - so the same level
 * looks at about thirty thousand positions in English checkers and five or six
 * thousand in international draughts.
 */
const LEVELS = [
  null,
  { name: 'beginner', work: 100000, depth: 2, stray: 90 },
  { name: 'casual', work: 600000, depth: 4, stray: 35 },
  { name: 'club', work: 2000000, depth: 12, stray: 0 },
  { name: 'strong', work: 4000000, depth: 24, stray: 0 },
  { name: 'strongest', work: 6500000, depth: 40, stray: 0 },
];

/** What one searched position costs in statements, as measured: flat on the bitboards, growing with the squares elsewhere. */
function costOf(v, g) {
  return v.key === 'english' ? 200 : 20 * g.count + 250;
}

const DEFAULT_LEVEL = 3;

/** Stops a search once its wall clock is spent, whatever the budget says - the call has thirty seconds in all. */
const SEARCH_MILLIS = 12000;

/** Numbers that are the same on every call, so a search is repeatable. */
function zobrist(count) {
  let seed = 0x2545f491;
  const next = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed | 0;
  };
  const a = new Int32Array(count * 4);
  const b = new Int32Array(count * 4);
  for (let i = 0; i < a.length; i++) {
    a[i] = next();
    b[i] = next();
  }
  return { a, b, sideA: next(), sideB: next() };
}

function pieceIndex(piece) {
  return piece === 1 ? 0 : piece === 2 ? 1 : piece === -1 ? 2 : 3;
}

/** The searcher's key for a position: two hashes folded into one number a Map can hold exactly. */
function positionKey(z, count, board, side) {
  let a = 0;
  let b = 0;
  for (let s = 0; s < count; s++) {
    if (board[s] !== 0) {
      const at = pieceIndex(board[s]) * count + s;
      a ^= z.a[at];
      b ^= z.b[at];
    }
  }
  if (side === BLACK) {
    a ^= z.sideA;
    b ^= z.sideB;
  }
  return { a, b, key: a * 4096 + (b & 4095) };
}

/**
 * What each square is worth to a White man and a White king, beyond the
 * piece itself; Black's are the same tables turned round. A man gains as it
 * advances and more on the last rows, keeps a little for guarding its own
 * back row, and likes the centre; a king likes the centre and dislikes the
 * edge.
 */
function squareValues(v, g) {
  const man = new Int16Array(g.count);
  const king = new Int16Array(g.count);
  const n = g.size;
  for (let s = 0; s < g.count; s++) {
    const r = g.row[s];
    const c = g.col[s];
    const advanced = n - 1 - r;
    const edge = Math.min(c, n - 1 - c);
    const ring = Math.min(r, n - 1 - r, c, n - 1 - c);
    let value = advanced * 3 + (advanced >= n - 3 ? 6 : 0);
    if (r === n - 1) value += 10;
    if (edge === 0) value -= 4;
    else if (edge >= 2) value += 3;
    man[s] = value;
    king[s] = ring * 6 - (ring === 0 ? 4 : 0);
  }
  return { man, king };
}

/** The squares of each double corner, which a lone king runs to. */
function doubleCorners(g) {
  const n = g.size;
  const corners = [];
  for (let s = 0; s < g.count; s++) {
    const r = g.row[s];
    const c = g.col[s];
    if ((r <= 1 && c <= 1) || (r >= n - 2 && c >= n - 2)) {
      corners.push(s);
    }
  }
  return corners;
}

/**
 * A searcher for one position: the board it changes, what it remembers while
 * searching, and the five things that differ between the two ways of
 * searching - moves, whether a capture is pending, the score, and making and
 * taking back a move.
 */
function searcher(v, g, board, side, history, level) {
  const z = zobrist(g.count);
  const start = positionKey(z, g.count, board, side);
  const keys = history.slice();
  keys.push(start.key);
  const fast = v.key === 'english';
  const E = {
    v,
    g,
    board,
    side,
    z,
    a: start.a,
    b: start.b,
    keys,
    since: [0],
    tt: new Map(),
    killers: new Int32Array(MOST_PLY * 2).fill(-1),
    history: new Int32Array(g.count * g.count),
    nodes: 0,
    budget: Math.floor(level.work / costOf(v, g)),
    deadline: Date.now() + SEARCH_MILLIS,
    stopped: false,
    values: squareValues(v, g),
    corners: doubleCorners(g),
  };
  tally(E, board);
  if (fast) {
    toBits(E);
    E.moves = bitMoves;
    E.captures = bitCaptures;
    E.evaluate = bitEvaluate;
    E.make = bitMake;
    E.unmake = bitUnmake;
  } else {
    E.moves = (S) => generate(S.v, S.g, S.board, S.side);
    E.captures = anyCapture;
    E.evaluate = evaluate;
    E.make = make;
    E.unmake = unmake;
  }
  return E;
}

function signature(move) {
  return move.from * 1000000 + move.to * 1000 + ((move.mask >>> 0) % 997);
}

/** The squares a move captures on, as one number - every board this searches has at most 72, so two numbers would do, but a hash is enough. */
function maskOf(captured) {
  let mask = 0;
  for (const s of captured) mask = (mask * 31 + s + 1) | 0;
  return mask;
}

function make(E, move) {
  const { board, z, g } = E;
  const was = { a: E.a, b: E.b, placed: E.placed, wm: E.cwm, wk: E.cwk, bm: E.cbm, bk: E.cbk, piece: 0, removed: [], resets: false };
  const piece = board[move.from];
  was.piece = piece;
  let at = pieceIndex(piece) * g.count + move.from;
  E.a ^= z.a[at];
  E.b ^= z.b[at];
  E.placed -= worth(E, piece, move.from);
  board[move.from] = 0;
  for (const s of move.captured) {
    const gone = board[s];
    was.removed.push(gone);
    at = pieceIndex(gone) * g.count + s;
    E.a ^= z.a[at];
    E.b ^= z.b[at];
    E.placed -= worth(E, gone, s);
    if (gone === 1) E.cwm--;
    else if (gone === 2) E.cwk--;
    else if (gone === -1) E.cbm--;
    else E.cbk--;
    board[s] = 0;
  }
  const man = piece === 1 || piece === -1;
  const landed = move.promote && man ? piece * 2 : piece;
  if (landed !== piece) {
    if (piece === 1) {
      E.cwm--;
      E.cwk++;
    } else {
      E.cbm--;
      E.cbk++;
    }
  }
  board[move.to] = landed;
  E.placed += worth(E, landed, move.to);
  at = pieceIndex(landed) * g.count + move.to;
  E.a ^= z.a[at] ^ z.sideA;
  E.b ^= z.b[at] ^ z.sideB;
  E.side = -E.side;
  E.keys.push(E.a * 4096 + (E.b & 4095));
  was.resets = move.captured.length > 0 || man;
  if (was.resets) {
    E.since.push(E.keys.length - 1);
  }
  return was;
}

function unmake(E, move, undo) {
  const board = E.board;
  board[move.to] = 0;
  for (let i = 0; i < move.captured.length; i++) {
    board[move.captured[i]] = undo.removed[i];
  }
  board[move.from] = undo.piece;
  restore(E, undo);
}

/** What every unmake puts back the same way: the hashes, the counts, the squares' worth and the side. */
function restore(E, undo) {
  E.a = undo.a;
  E.b = undo.b;
  E.placed = undo.placed;
  E.cwm = undo.wm;
  E.cwk = undo.wk;
  E.cbm = undo.bm;
  E.cbk = undo.bk;
  E.side = -E.side;
  E.keys.pop();
  if (undo.resets) {
    E.since.pop();
  }
}

/** What a piece standing on a square adds to White's score beyond itself - Black's counted against. */
function worth(E, piece, s) {
  const values = E.values;
  if (piece === 1) return values.man[s];
  if (piece === 2) return values.king[s];
  if (piece === -1) return -values.man[E.g.count - 1 - s];
  return -values.king[E.g.count - 1 - s];
}

/**
 * Whether the side to move has a capture, without listing any: what a leaf
 * asks, and most positions searched are leaves. One enemy piece next to one
 * of ours with an empty square behind it is enough for a man or a short king;
 * a flying king looks along its diagonals.
 */
function anyCapture(E) {
  const { v, g, board, side } = E;
  const next = g.next;
  for (let s = 0; s < g.count; s++) {
    const p = board[s];
    if (p * side <= 0) continue;
    const king = p === 2 || p === -2;
    if (king && v.flying) {
      for (let d = 0; d < 4; d++) {
        const ray = g.rays[s * 4 + d];
        let i = 0;
        while (i < ray.length && board[ray[i]] === 0) i++;
        if (i + 1 < ray.length && board[ray[i]] * side < 0 && board[ray[i + 1]] === 0) return true;
      }
      continue;
    }
    for (let d = 0; d < 4; d++) {
      if (!king && !v.menBack && (side === WHITE ? d > 1 : d < 2)) continue;
      const n = next[s * 4 + d];
      if (n < 0 || board[n] * side >= 0) continue;
      const land = next[n * 4 + d];
      if (land >= 0 && board[land] === 0) return true;
    }
  }
  return false;
}

/**
 * How good the position is for White, in hundredths of a man.
 *
 * Material first, kings worth what the variant makes them. Then where each
 * piece stands. Ahead, trading is good - the same lead counts for more with
 * fewer pieces left - and in an ending where the other side has only kings,
 * the stronger side wants its kings near them and them out of the double
 * corners, which is how a won ending is actually won rather than circled.
 */
function evaluate(E) {
  return judge(E, E.cwm, E.cwk, E.cbm, E.cbk, E.placed);
}

/**
 * The counts and the squares' worth, added up from scratch once per search;
 * every move after that changes them by what it moves, which is what keeps a
 * leaf cheap.
 */
function tally(E, board) {
  E.cwm = 0;
  E.cwk = 0;
  E.cbm = 0;
  E.cbk = 0;
  E.placed = 0;
  for (let s = 0; s < E.g.count; s++) {
    const p = board[s];
    if (p === 0) continue;
    E.placed += worth(E, p, s);
    if (p === 1) E.cwm++;
    else if (p === 2) E.cwk++;
    else if (p === -1) E.cbm++;
    else E.cbk++;
  }
}

/** The part of the score both searchers share, from the counts and the squares' worth. */
function judge(E, wm, wk, bm, bk, placed) {
  const material = (wm - bm) * 100 + (wk - bk) * E.v.king;
  const total = wm + wk + bm + bk;
  let score = material + placed;
  if (material !== 0 && total > 0) {
    score += Math.trunc((material * 6) / total);
  }
  if (material >= 100 && wk > 0 && bm === 0) {
    score += mopUp(E, WHITE);
  } else if (material <= -100 && bk > 0 && wm === 0) {
    score -= mopUp(E, BLACK);
  }
  return score;
}

/** What the stronger side gains for closing in on a side left with only kings. */
function mopUp(E, strong) {
  const board = E.bits === undefined ? E.board : fromBits(E);
  const { g, corners } = E;
  let near = 0;
  let cornered = 0;
  for (let s = 0; s < g.count; s++) {
    if (board[s] !== strong * 2) continue;
    let closest = 99;
    for (let t = 0; t < g.count; t++) {
      if (board[t] * strong < 0) {
        const d = Math.max(Math.abs(g.row[s] - g.row[t]), Math.abs(g.col[s] - g.col[t]));
        if (d < closest) closest = d;
      }
    }
    near -= closest * 4;
  }
  for (const s of corners) {
    if (board[s] * strong < 0) cornered -= 12;
  }
  return near + cornered;
}

/* English checkers on bitboards: bit s is square s + 1, so a whole side is one 32-bit number. */

/* The rows that start on the right of a dark square and the ones that start on the left, and each row's end squares. */
const EVEN_ROWS = 0x0f0f0f0f;
const ODD_ROWS = 0xf0f0f0f0 | 0;
const FIRST_IN_ROW = 0x11111111;
const LAST_IN_ROW = 0x88888888 | 0;

/* One step of every piece on a bitboard at once, in each direction. */
function upLeft(b) {
  return ((b & EVEN_ROWS) >>> 4) | ((b & ODD_ROWS & ~FIRST_IN_ROW) >>> 5);
}
function upRight(b) {
  return ((b & EVEN_ROWS & ~LAST_IN_ROW) >>> 3) | ((b & ODD_ROWS) >>> 4);
}
function downLeft(b) {
  return ((b & EVEN_ROWS) << 4) | ((b & ODD_ROWS & ~FIRST_IN_ROW) << 3);
}
function downRight(b) {
  return ((b & EVEN_ROWS & ~LAST_IN_ROW) << 5) | ((b & ODD_ROWS) << 4);
}
const STEPS = [upLeft, upRight, downLeft, downRight];

/* The rows each side crowns on. */
const WHITE_CROWNS = 0x0000000f;
const BLACK_CROWNS = 0xf0000000 | 0;

function toBits(E) {
  let wm = 0;
  let wk = 0;
  let bm = 0;
  let bk = 0;
  for (let s = 0; s < 32; s++) {
    const p = E.board[s];
    if (p === 1) wm |= 1 << s;
    else if (p === 2) wk |= 1 << s;
    else if (p === -1) bm |= 1 << s;
    else if (p === -2) bk |= 1 << s;
  }
  E.bits = true;
  E.wm = wm;
  E.wk = wk;
  E.bm = bm;
  E.bk = bk;
}

function fromBits(E) {
  const board = new Int8Array(32);
  for (let s = 0; s < 32; s++) {
    const bit = 1 << s;
    if (E.wm & bit) board[s] = 1;
    else if (E.wk & bit) board[s] = 2;
    else if (E.bm & bit) board[s] = -1;
    else if (E.bk & bit) board[s] = -2;
  }
  return board;
}

/**
 * The squares of the side to move that can capture, each direction's at once:
 * a square jumps up-left when the square up-left of it holds an enemy and the
 * one beyond is empty - so the jumpers are the empty squares stepped back
 * down-right twice through the enemies.
 */
function bitJumpers(E) {
  const empty = ~(E.wm | E.wk | E.bm | E.bk);
  if (E.side === WHITE) {
    const enemy = E.bm | E.bk;
    const all = E.wm | E.wk;
    return (
      (downRight(downRight(empty) & enemy) & all) |
      (downLeft(downLeft(empty) & enemy) & all) |
      (upRight(upRight(empty) & enemy) & E.wk) |
      (upLeft(upLeft(empty) & enemy) & E.wk)
    );
  }
  const enemy = E.wm | E.wk;
  const all = E.bm | E.bk;
  return (
    (upRight(upRight(empty) & enemy) & all) |
    (upLeft(upLeft(empty) & enemy) & all) |
    (downRight(downRight(empty) & enemy) & E.bk) |
    (downLeft(downLeft(empty) & enemy) & E.bk)
  );
}

function bitCaptures(E) {
  return bitJumpers(E) !== 0;
}

const WHITE_MAN_WAYS = [0, 1];
const BLACK_MAN_WAYS = [2, 3];
const KING_WAYS = [0, 1, 2, 3];

/**
 * The moves on bitboards, as `{ from, to, man, promote, men, kings, mask }`
 * where `men` and `kings` are what it captures. The same moves `generate`
 * finds for English checkers - a test holds the two together square for
 * square - only cheaper to find.
 */
function bitMoves(E) {
  const white = E.side === WHITE;
  const ownMen = white ? E.wm : E.bm;
  const ownKings = white ? E.wk : E.bk;
  const occupied = E.wm | E.wk | E.bm | E.bk;
  const empty = ~occupied;
  const moves = [];
  const jumpers = bitJumpers(E);
  const next = E.g.next;
  const crowns = white ? WHITE_CROWNS : BLACK_CROWNS;
  if (jumpers !== 0) {
    const enemyMen = white ? E.bm : E.wm;
    const enemyKings = white ? E.bk : E.wk;
    let left = jumpers;
    while (left !== 0) {
      const low = left & -left;
      left ^= low;
      const from = 31 - Math.clz32(low);
      const king = (ownKings & low) !== 0;
      bitJump(next, from, from, king, king ? KING_WAYS : white ? WHITE_MAN_WAYS : BLACK_MAN_WAYS, enemyMen, enemyKings, empty | low, 0, 0, crowns, moves);
    }
    if (moves.length > 1) {
      const seen = new Set();
      return moves.filter((move) => {
        const key = move.from * 64 + move.to + ':' + move.men + ':' + move.kings;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    }
    return moves;
  }
  const ways = white ? WHITE_MAN_WAYS : BLACK_MAN_WAYS;
  for (let i = 0; i < 2; i++) {
    const d = ways[i];
    let targets = STEPS[d](ownMen) & empty;
    while (targets !== 0) {
      const low = targets & -targets;
      targets ^= low;
      const to = 31 - Math.clz32(low);
      moves.push({ from: next[to * 4 + 3 - d], to, man: true, promote: (low & crowns) !== 0, men: 0, kings: 0, mask: 0 });
    }
  }
  if (ownKings !== 0) {
    for (let d = 0; d < 4; d++) {
      let targets = STEPS[d](ownKings) & empty;
      while (targets !== 0) {
        const low = targets & -targets;
        targets ^= low;
        const to = 31 - Math.clz32(low);
        moves.push({ from: next[to * 4 + 3 - d], to, man: false, promote: false, men: 0, kings: 0, mask: 0 });
      }
    }
  }
  return moves;
}

/** The captures from one square on, as `stepJumps` makes them: the captured stay on the board until the move ends. */
function bitJump(next, from, at, king, ways, enemyMen, enemyKings, empty, men, kings, crowns, moves) {
  let any = false;
  for (let i = 0; i < ways.length; i++) {
    const d = ways[i];
    const over = next[at * 4 + d];
    if (over < 0) continue;
    const bit = 1 << over;
    if (((enemyMen | enemyKings) & bit) === 0 || ((men | kings) & bit) !== 0) continue;
    const land = next[over * 4 + d];
    if (land < 0 || ((empty >>> land) & 1) === 0) continue;
    any = true;
    const tookMen = (enemyMen & bit) !== 0 ? men | bit : men;
    const tookKings = (enemyKings & bit) !== 0 ? kings | bit : kings;
    const landed = 1 << land;
    if (!king && (landed & crowns) !== 0) {
      moves.push({ from, to: land, man: true, promote: true, men: tookMen, kings: tookKings, mask: tookMen | tookKings });
      continue;
    }
    if (!bitJump(next, from, land, king, ways, enemyMen, enemyKings, empty, tookMen, tookKings, crowns, moves)) {
      moves.push({ from, to: land, man: !king, promote: false, men: tookMen, kings: tookKings, mask: tookMen | tookKings });
    }
  }
  return any;
}

/* Zobrist keys index the same way as the general searcher's: piece kind times 32, plus the square. */
function bitMake(E, move) {
  const z = E.z;
  const values = E.values;
  const was = { a: E.a, b: E.b, placed: E.placed, wm: E.cwm, wk: E.cwk, bm: E.cbm, bk: E.cbk, resets: false };
  const from = 1 << move.from;
  const to = 1 << move.to;
  const white = E.side === WHITE;
  const before = move.man ? (white ? 0 : 2) : white ? 1 : 3;
  const after = move.man && !move.promote ? before : before | 1;
  let placed = E.placed;
  if (white) {
    if (move.man) E.wm &= ~from;
    else E.wk &= ~from;
    if (after === 0) E.wm |= to;
    else E.wk |= to;
    E.bm &= ~move.men;
    E.bk &= ~move.kings;
    placed += (after === 0 ? values.man[move.to] : values.king[move.to]) - (before === 0 ? values.man[move.from] : values.king[move.from]);
    if (after !== before) {
      E.cwm--;
      E.cwk++;
    }
  } else {
    if (move.man) E.bm &= ~from;
    else E.bk &= ~from;
    if (after === 2) E.bm |= to;
    else E.bk |= to;
    E.wm &= ~move.men;
    E.wk &= ~move.kings;
    placed -= (after === 2 ? values.man[31 - move.to] : values.king[31 - move.to]) - (before === 2 ? values.man[31 - move.from] : values.king[31 - move.from]);
    if (after !== before) {
      E.cbm--;
      E.cbk++;
    }
  }
  let a = E.a ^ z.a[before * 32 + move.from] ^ z.a[after * 32 + move.to] ^ z.sideA;
  let b = E.b ^ z.b[before * 32 + move.from] ^ z.b[after * 32 + move.to] ^ z.sideB;
  if (move.mask !== 0) {
    const menKind = white ? 2 : 0;
    let x = move.men;
    while (x !== 0) {
      const low = x & -x;
      x ^= low;
      const s = 31 - Math.clz32(low);
      a ^= z.a[menKind * 32 + s];
      b ^= z.b[menKind * 32 + s];
      if (white) {
        placed += values.man[31 - s];
        E.cbm--;
      } else {
        placed -= values.man[s];
        E.cwm--;
      }
    }
    x = move.kings;
    while (x !== 0) {
      const low = x & -x;
      x ^= low;
      const s = 31 - Math.clz32(low);
      a ^= z.a[(menKind + 1) * 32 + s];
      b ^= z.b[(menKind + 1) * 32 + s];
      if (white) {
        placed += values.king[31 - s];
        E.cbk--;
      } else {
        placed -= values.king[s];
        E.cwk--;
      }
    }
  }
  E.placed = placed;
  E.a = a;
  E.b = b;
  E.side = -E.side;
  E.keys.push(a * 4096 + (b & 4095));
  was.resets = move.mask !== 0 || move.man;
  if (was.resets) E.since.push(E.keys.length - 1);
  return was;
}

function bitUnmake(E, move, undo) {
  const from = 1 << move.from;
  const to = 1 << move.to;
  if (E.side === BLACK) {
    E.wm &= ~to;
    E.wk &= ~to;
    if (move.man) E.wm |= from;
    else E.wk |= from;
    E.bm |= move.men;
    E.bk |= move.kings;
  } else {
    E.bm &= ~to;
    E.bk &= ~to;
    if (move.man) E.bm |= from;
    else E.bk |= from;
    E.wm |= move.men;
    E.wk |= move.kings;
  }
  restore(E, undo);
}

function bitEvaluate(E) {
  return judge(E, E.cwm, E.cwk, E.cbm, E.cbk, E.placed);
}

function order(E, moves, ply, best) {
  const k1 = E.killers[ply * 2];
  const k2 = E.killers[ply * 2 + 1];
  const scored = [];
  for (const move of moves) {
    if (move.mask === undefined) move.mask = maskOf(move.captured);
    const sig = signature(move);
    let rank = move.promote ? 1000000 : E.history[move.from * E.g.count + move.to];
    if (sig === best) rank += 100000000;
    else if (sig === k1) rank += 4000000;
    else if (sig === k2) rank += 3000000;
    scored.push({ move, sig, rank });
  }
  if (scored.length > 1) scored.sort((x, y) => y.rank - x.rank);
  return scored;
}

function negamax(E, depth, alpha, beta, ply) {
  E.nodes++;
  if (E.nodes > E.budget || ((E.nodes & 255) === 0 && Date.now() > E.deadline)) {
    E.stopped = true;
    return 0;
  }
  if (repeated(E)) {
    return 0;
  }
  /* A leaf with nothing to capture is scored as it stands; one with a capture pending is not a leaf. */
  if ((depth <= 0 && !E.captures(E)) || ply >= MOST_PLY - 1) {
    return E.side * E.evaluate(E);
  }
  const moves = E.moves(E);
  if (moves.length === 0) {
    return -WIN + ply;
  }
  const capturing = moves[0].mask !== undefined ? moves[0].mask !== 0 : moves[0].captured.length > 0;
  const key = E.keys[E.keys.length - 1];
  const held = E.tt.get(key);
  let best = -1;
  if (held !== undefined) {
    best = held.move;
    if (held.depth >= depth) {
      let score = held.score;
      if (score > WIN - 1000) score -= ply;
      else if (score < -WIN + 1000) score += ply;
      if (held.flag === 0) return score;
      if (held.flag === 1 && score >= beta) return score;
      if (held.flag === 2 && score <= alpha) return score;
    }
  }
  const next = moves.length === 1 ? depth : depth - 1;
  const ordered = order(E, moves, ply, best);
  const from = alpha;
  let top = -INFINITE;
  let topSig = -1;
  for (const one of ordered) {
    const undo = E.make(E, one.move);
    const score = -negamax(E, next, -beta, -alpha, ply + 1);
    E.unmake(E, one.move, undo);
    if (E.stopped) {
      return 0;
    }
    if (score > top) {
      top = score;
      topSig = one.sig;
    }
    if (score > alpha) {
      alpha = score;
    }
    if (alpha >= beta) {
      if (!capturing) {
        if (E.killers[ply * 2] !== one.sig) {
          E.killers[ply * 2 + 1] = E.killers[ply * 2];
          E.killers[ply * 2] = one.sig;
        }
        E.history[one.move.from * E.g.count + one.move.to] += depth * depth;
      }
      break;
    }
  }
  let stored = top;
  if (stored > WIN - 1000) stored += ply;
  else if (stored < -WIN + 1000) stored -= ply;
  E.tt.set(key, { depth, score: stored, flag: top <= from ? 2 : top >= beta ? 1 : 0, move: topSig });
  return top;
}

/** Whether the position on top of the stack has stood before with the same side to move, since the last move that cannot be undone. */
function repeated(E) {
  const keys = E.keys;
  const top = keys.length - 1;
  const floor = E.since[E.since.length - 1];
  for (let i = top - 4; i >= floor; i -= 2) {
    if (keys[i] === keys[top]) {
      return true;
    }
  }
  return false;
}

/**
 * The engine's move in a position, with what it thinks of it.
 *
 * Iterative deepening: depth one, then two, and so on until the level's depth
 * or its budget runs out - a depth left unfinished is thrown away and the last
 * finished one answers. At the lower levels every root move is searched with
 * a full window, so their scores are exact and the level can choose among the
 * moves nearly as good as the best on purpose.
 *
 * Answers the move and the line it expects as the general generator's moves,
 * whichever way it searched.
 */
function think(v, g, board, side, history, levelNumber, random) {
  const level = LEVELS[levelNumber];
  const legal = generate(v, g, board, side);
  if (legal.length === 0) {
    return null;
  }
  if (legal.length === 1) {
    return { move: legal[0], score: null, depth: 0, nodes: 0, line: [legal[0]], forced: true };
  }
  const E = searcher(v, g, Int8Array.from(board), side, history, level);
  const root = E.moves(E);
  const exact = level.stray > 0;
  let chosen = root[0];
  let chosenScore = 0;
  let reached = 0;
  let scores = null;
  let previous = -1;
  for (let depth = 1; depth <= level.depth; depth++) {
    const ordered = order(E, root, 0, previous);
    let alpha = -INFINITE;
    let top = -INFINITE;
    let topMove = null;
    let topSig = -1;
    const these = [];
    for (const one of ordered) {
      const undo = E.make(E, one.move);
      const score = -negamax(E, depth - 1, -INFINITE, exact ? INFINITE : -alpha, 1);
      E.unmake(E, one.move, undo);
      if (E.stopped) break;
      these.push({ move: one.move, score });
      if (score > top) {
        top = score;
        topMove = one.move;
        topSig = one.sig;
      }
      if (score > alpha) alpha = score;
    }
    if (E.stopped) break;
    chosen = topMove;
    chosenScore = top;
    previous = topSig;
    reached = depth;
    scores = these;
    E.tt.set(E.keys[E.keys.length - 1], { depth, score: top, flag: 0, move: topSig });
    if (Math.abs(top) > WIN - 1000) break;
  }
  if (exact && scores !== null) {
    const near = scores.filter((one) => one.score >= chosenScore - level.stray && Math.abs(one.score) < WIN - 1000);
    if (near.length > 1) {
      const pick = near[Math.floor(random() * near.length) % near.length];
      chosen = pick.move;
      chosenScore = pick.score;
    }
  }
  const line = principal(E, chosen);
  return { move: general(v, g, board, side, chosen), score: chosenScore, depth: reached, nodes: E.nodes, line: generalLine(v, g, board, side, line), forced: false };
}

/** A searcher's move as the general generator's, by where it goes from and to and what it takes. */
function general(v, g, board, side, move) {
  const legal = generate(v, g, board, side);
  if (move.captured !== undefined) {
    return legal.find((one) => one.from === move.from && one.to === move.to && maskOf(one.captured) === maskOf(move.captured)) ?? legal[0];
  }
  return (
    legal.find((one) => {
      if (one.from !== move.from || one.to !== move.to) return false;
      let mask = 0;
      for (const s of one.captured) mask |= 1 << s;
      return mask === move.mask;
    }) ?? legal[0]
  );
}

function generalLine(v, g, board, side, line) {
  const copy = Int8Array.from(board);
  let turn = side;
  const out = [];
  for (const move of line) {
    const found = general(v, g, copy, turn, move);
    out.push(found);
    play(copy, found);
    turn = -turn;
  }
  return out;
}

/** The line the engine expects, read back out of its table. */
function principal(E, first) {
  const line = [first];
  const undos = [E.make(E, first)];
  for (let i = 0; i < 8; i++) {
    const held = E.tt.get(E.keys[E.keys.length - 1]);
    if (held === undefined || held.move < 0) break;
    const legal = E.moves(E);
    let next;
    for (const move of legal) {
      if (move.mask === undefined) move.mask = maskOf(move.captured);
      if (signature(move) === held.move) next = move;
    }
    if (next === undefined) break;
    line.push(next);
    undos.push(E.make(E, next));
    if (repeated(E)) break;
  }
  for (let i = line.length - 1; i >= 0; i--) {
    E.unmake(E, line[i], undos[i]);
  }
  return line;
}

/** The searcher's keys for the positions a game has been through since the last move that cannot be undone. */
function historyKeys(game) {
  const z = zobrist(game.g.count);
  return game.seen.slice(0, -1).map((fen) => {
    const position = readFen(game.v, fen);
    return positionKey(z, game.g.count, position.board, position.side).key;
  });
}

/* ------------------------------------------------------------------------ */
/* Drawing the board                                                          */
/* ------------------------------------------------------------------------ */

const COLOURS = {
  light: [0xee, 0xdc, 0xb8],
  dark: [0xa0, 0x6c, 0x3e],
  moved: [0xc8, 0x9a, 0x32],
  taken: [0xb0, 0x52, 0x3c],
  frame: [0x3a, 0x2a, 0x1c],
  blackRim: [0x0c, 0x0c, 0x0c],
  blackBody: [0x2e, 0x2e, 0x30],
  whiteRim: [0x8a, 0x7a, 0x60],
  whiteBody: [0xf8, 0xf4, 0xea],
  gold: [0xe2, 0xae, 0x2c],
  number: [0xf6, 0xea, 0xd0],
  halo: [0x2a, 0x1a, 0x0e],
  coordinate: [0xe8, 0xd8, 0xbc],
};

/** Three-by-five glyphs for the digits and the files, a row of three bits each. */
const GLYPHS = {
  0: [7, 5, 5, 5, 7],
  1: [2, 6, 2, 2, 7],
  2: [7, 1, 7, 4, 7],
  3: [7, 1, 7, 1, 7],
  4: [5, 5, 7, 1, 1],
  5: [7, 4, 7, 1, 7],
  6: [7, 4, 7, 5, 7],
  7: [7, 1, 2, 2, 2],
  8: [7, 5, 7, 5, 7],
  9: [7, 5, 7, 1, 7],
  a: [2, 5, 7, 5, 5],
  b: [6, 5, 6, 5, 6],
  c: [3, 4, 4, 4, 3],
  d: [6, 5, 5, 5, 6],
  e: [7, 4, 6, 4, 7],
  f: [7, 4, 6, 4, 4],
  g: [3, 4, 5, 5, 3],
  h: [5, 5, 7, 5, 5],
  i: [7, 2, 2, 2, 7],
  j: [1, 1, 1, 5, 2],
  k: [5, 5, 6, 5, 5],
  l: [4, 4, 4, 4, 7],
};

/** A palette that grows as colours are asked for, up to the 256 a PNG palette holds. */
function palette() {
  const index = new Map();
  const rgb = [];
  return {
    rgb,
    of(colour) {
      const key = (colour[0] << 16) | (colour[1] << 8) | colour[2];
      let at = index.get(key);
      if (at === undefined) {
        at = rgb.length / 3;
        if (at >= 256) {
          throw new Error('the board picture needs more than 256 colours');
        }
        index.set(key, at);
        rgb.push(colour[0], colour[1], colour[2]);
      }
      return at;
    },
  };
}

function blend(under, over, amount) {
  if (amount <= 0) return under;
  if (amount >= 1) return over;
  return [
    Math.round(under[0] + (over[0] - under[0]) * amount),
    Math.round(under[1] + (over[1] - under[1]) * amount),
    Math.round(under[2] + (over[2] - under[2]) * amount),
  ];
}

/** How much of a pixel a disc of `radius` covers, in eighths, so the edges are smooth with few colours. */
function cover(radius, distance) {
  const amount = radius - distance + 0.5;
  if (amount <= 0) return 0;
  if (amount >= 1) return 1;
  return Math.round(amount * 8) / 8;
}

/**
 * One square, drawn once for each kind there is - its colour and what stands
 * on it - as palette indices; the board is then these copied into place. A
 * disc on a plain square is the same in each quarter, so one quarter is
 * worked out and mirrored into the other three.
 */
function drawCell(size, ground, piece, colours) {
  const cell = new Uint8Array(size * size);
  if (piece === 0) {
    return cell.fill(colours.of(ground));
  }
  const centre = size / 2;
  const outer = size * 0.4;
  const inner = outer - Math.max(2, size * 0.06);
  const ringOut = outer * 0.52;
  const ringIn = outer * 0.34;
  const white = piece > 0;
  const rim = white ? COLOURS.whiteRim : COLOURS.blackRim;
  const body = white ? COLOURS.whiteBody : COLOURS.blackBody;
  const king = piece === 2 || piece === -2;
  const half = Math.ceil(size / 2);
  for (let y = 0; y < half; y++) {
    for (let x = 0; x < half; x++) {
      const dx = x + 0.5 - centre;
      const dy = y + 0.5 - centre;
      const distance = Math.sqrt(dx * dx + dy * dy);
      let colour = ground;
      if (distance < outer + 1) {
        colour = blend(colour, rim, cover(outer, distance));
        colour = blend(colour, body, cover(inner, distance));
        if (king) {
          colour = blend(colour, COLOURS.gold, cover(ringOut, distance) - cover(ringIn, distance));
        }
      }
      const index = colours.of(colour);
      const mx = size - 1 - x;
      const my = size - 1 - y;
      cell[y * size + x] = index;
      cell[y * size + mx] = index;
      cell[my * size + x] = index;
      cell[my * size + mx] = index;
    }
  }
  return cell;
}

/** Writes text in the glyphs above, at a scale, with a one-pixel halo where asked so it reads on anything. */
function write(image, width, text, x0, y0, scale, ink, halo) {
  for (let pass = halo < 0 ? 1 : 0; pass < 2; pass++) {
    let x = x0;
    for (const char of text) {
      const glyph = GLYPHS[char];
      if (glyph !== undefined) {
        for (let gy = 0; gy < 5; gy++) {
          for (let gx = 0; gx < 3; gx++) {
            if ((glyph[gy] >> (2 - gx)) & 1) {
              const px = x + gx * scale;
              const py = y0 + gy * scale;
              if (pass === 0) {
                for (let hy = -1; hy <= scale; hy++) {
                  image.fill(halo, (py + hy) * width + px - 1, (py + hy) * width + px + scale + 1);
                }
              } else {
                for (let sy = 0; sy < scale; sy++) {
                  image.fill(ink, (py + sy) * width + px, (py + sy) * width + px + scale);
                }
              }
            }
          }
        }
      }
      x += 4 * scale;
    }
  }
}

/**
 * The board as a PNG, in base64.
 *
 * The person's side at the bottom. Dark squares carry their number in the
 * corner on the numeric boards, and the files and ranks run along the edge on
 * the algebraic ones. The last move's squares are lit, and the squares it
 * captured on are marked red.
 *
 * Every step here is paid for in the sandbox's statements, a picture is a few
 * hundred thousand bytes, and so the costs are per row or per four bytes
 * wherever they can be: squares are copied a row at a time, the width is
 * chosen so a row is a whole number of four-byte words, and the compressor
 * and its checksum read words rather than bytes.
 */
function drawBoard(v, g, board, last, flipped) {
  const n = g.size;
  const cellSize = n === 8 ? 46 : n === 10 ? 38 : 32;
  const algebraic = v.notation === 'algebraic';
  const margin = algebraic ? 22 : 6;
  const drawn = n * cellSize + margin * 2;
  /* One more column of frame on the right and the bottom where it takes that to make a PNG row - a byte longer than the image - a multiple of four. */
  const width = drawn + ((((3 - drawn) % 4) + 4) % 4);
  const height = width;
  const colours = palette();
  const frame = colours.of(COLOURS.frame);
  const image = new Uint8Array(width * height).fill(frame);
  const moved = new Set();
  const taken = new Set();
  if (last !== null) {
    for (const s of last.path) moved.add(s);
    for (const s of last.captured) taken.add(s);
  }
  const cells = new Map();
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      const br = flipped ? n - 1 - r : r;
      const bc = flipped ? n - 1 - c : c;
      const s = g.at[br * n + bc];
      let ground = 'light';
      let piece = 0;
      if (s >= 0) {
        ground = taken.has(s) ? 'taken' : moved.has(s) ? 'moved' : 'dark';
        piece = board[s];
      }
      const kind = ground + piece;
      let cell = cells.get(kind);
      if (cell === undefined) {
        cell = drawCell(cellSize, COLOURS[ground], piece, colours);
        cells.set(kind, cell);
      }
      const x0 = margin + c * cellSize;
      const y0 = margin + r * cellSize;
      for (let y = 0; y < cellSize; y++) {
        image.set(cell.subarray(y * cellSize, (y + 1) * cellSize), (y0 + y) * width + x0);
      }
    }
  }
  if (algebraic) {
    const ink = colours.of(COLOURS.coordinate);
    for (let i = 0; i < n; i++) {
      const file = 'abcdefghijkl'[flipped ? n - 1 - i : i];
      const rank = String(flipped ? i + 1 : n - i);
      write(image, width, file, margin + i * cellSize + Math.floor(cellSize / 2) - 3, margin + n * cellSize + 6, 2, ink, -1);
      write(image, width, rank, rank.length > 1 ? 1 : 7, margin + i * cellSize + Math.floor(cellSize / 2) - 5, 2, ink, -1);
    }
  } else {
    const ink = colours.of(COLOURS.number);
    const halo = colours.of(COLOURS.halo);
    const scale = cellSize >= 38 ? 2 : 1;
    for (let s = 0; s < g.count; s++) {
      const r = flipped ? n - 1 - g.row[s] : g.row[s];
      const c = flipped ? n - 1 - g.col[s] : g.col[s];
      write(image, width, String(s + 1), margin + c * cellSize + 3, margin + r * cellSize + 3, scale, ink, halo);
    }
  }
  return png(width, height, image, colours.rgb);
}

/* PNG, by hand: a palette image, one IDAT compressed with fixed-Huffman deflate. */

let CRC_TABLE = null;

function crc32(bytes, from, to) {
  if (CRC_TABLE === null) {
    CRC_TABLE = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      CRC_TABLE[n] = c;
    }
  }
  let crc = -1;
  for (let i = from; i < to; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ -1) >>> 0;
}

/** A byte buffer that grows, with a bit writer for deflate on the side. */
function bytes() {
  let data = new Uint8Array(8192);
  let length = 0;
  let bits = 0;
  let held = 0;
  const room = (more) => {
    if (length + more > data.length) {
      const bigger = new Uint8Array(Math.max(data.length * 2, length + more));
      bigger.set(data.subarray(0, length));
      data = bigger;
    }
  };
  return {
    byte(value) {
      room(1);
      data[length++] = value & 0xff;
    },
    u32(value) {
      room(4);
      data[length++] = (value >>> 24) & 0xff;
      data[length++] = (value >>> 16) & 0xff;
      data[length++] = (value >>> 8) & 0xff;
      data[length++] = value & 0xff;
    },
    all(values) {
      room(values.length);
      data.set(values, length);
      length += values.length;
    },
    /** `count` bits of `value`, least significant first, as deflate packs them. */
    bits(value, count) {
      held |= value << bits;
      bits += count;
      if (bits >= 16) {
        room(2);
        data[length++] = held & 0xff;
        data[length++] = (held >>> 8) & 0xff;
        held >>>= 16;
        bits -= 16;
      }
    },
    flush() {
      while (bits > 0) {
        room(1);
        data[length++] = held & 0xff;
        held >>>= 8;
        bits = Math.max(0, bits - 8);
      }
    },
    get length() {
      return length;
    },
    get data() {
      return data;
    },
  };
}

const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DISTANCE_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073];
const DISTANCE_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10];

let FIXED = null;

/**
 * The fixed Huffman code, worked out once: each literal or length symbol's
 * bits already reversed into the order deflate writes them, and for each
 * match length its symbol, extra bits and their count.
 */
function fixedCodes() {
  if (FIXED !== null) return FIXED;
  const reversed = (code, length) => {
    let out = 0;
    for (let i = 0; i < length; i++) {
      out = (out << 1) | (code & 1);
      code >>= 1;
    }
    return out;
  };
  const code = new Int32Array(288);
  const size = new Int8Array(288);
  for (let value = 0; value < 288; value++) {
    if (value < 144) {
      code[value] = reversed(0x30 + value, 8);
      size[value] = 8;
    } else if (value < 256) {
      code[value] = reversed(0x190 + value - 144, 9);
      size[value] = 9;
    } else if (value < 280) {
      code[value] = reversed(value - 256, 7);
      size[value] = 7;
    } else {
      code[value] = reversed(0xc0 + value - 280, 8);
      size[value] = 8;
    }
  }
  /* Every length from 3 to 258 as one bit string: its symbol's code, then its extra bits. */
  const lengthBits = new Int32Array(259);
  const lengthSize = new Int8Array(259);
  let symbol = 0;
  for (let length = 3; length <= 258; length++) {
    while (symbol < 28 && LENGTH_BASE[symbol + 1] <= length) symbol++;
    const value = 257 + symbol;
    lengthBits[length] = code[value] | ((length - LENGTH_BASE[symbol]) << size[value]);
    lengthSize[length] = size[value] + LENGTH_EXTRA[symbol];
  }
  FIXED = { code, size, lengthBits, lengthSize, reversed };
  return FIXED;
}

/** A distance as the bits deflate writes for it: its five-bit code, reversed, then its extra bits. */
function distanceBits(fixed, distance) {
  let d = 0;
  while (d < 23 && DISTANCE_BASE[d + 1] <= distance) d++;
  return { bits: fixed.reversed(d, 5) | ((distance - DISTANCE_BASE[d]) << 5), size: 5 + DISTANCE_EXTRA[d] };
}

/**
 * How far the bytes from `i` repeat the ones `distance` before them, up to
 * `most` - a byte at a time to a word boundary, then a word at a time, which
 * is where nearly all of a board's bytes are matched.
 */
function matched(raw, words, i, distance, most) {
  let k = 0;
  while (k < most && ((i + k) & 3) !== 0) {
    if (raw[i + k] !== raw[i + k - distance]) return k;
    k++;
  }
  if ((distance & 3) === 0) {
    const back = distance >> 2;
    let w = (i + k) >> 2;
    while (k + 4 <= most && words[w] === words[w - back]) {
      k += 4;
      w++;
    }
  }
  while (k < most && raw[i + k] === raw[i + k - distance]) k++;
  return k;
}

/** How far the byte before `i` runs on, up to `most`: a run of one colour. */
function run(raw, words, i, most) {
  const byte = raw[i - 1];
  let k = 0;
  while (k < most && ((i + k) & 3) !== 0) {
    if (raw[i + k] !== byte) return k;
    k++;
  }
  const word = (byte * 0x01010101) >>> 0;
  let w = (i + k) >> 2;
  while (k + 4 <= most && words[w] === word) {
    k += 4;
    w++;
  }
  while (k < most && raw[i + k] === byte) k++;
  return k;
}

/**
 * Deflate, fixed codes, looking back only one row and one byte: a board is
 * rows the same as the row above and runs of one colour, which those two
 * distances find, and nothing else is worth what searching for it costs here.
 */
function deflate(raw, words, length, stride, out) {
  const fixed = fixedCodes();
  const { code, size, lengthBits, lengthSize } = fixed;
  const up = distanceBits(fixed, stride);
  const left = distanceBits(fixed, 1);
  out.bits(1, 1);
  out.bits(1, 2);
  let i = 0;
  while (i < length) {
    const most = Math.min(258, length - i);
    let best = i >= stride ? matched(raw, words, i, stride, most) : 0;
    let distance = up;
    if (best < 32 && i >= 1) {
      const along = run(raw, words, i, most);
      if (along > best) {
        best = along;
        distance = left;
      }
    }
    if (best >= 3) {
      out.bits(lengthBits[best], lengthSize[best]);
      out.bits(distance.bits, distance.size);
      i += best;
    } else {
      out.bits(code[raw[i]], size[raw[i]]);
      i++;
    }
  }
  out.bits(code[256], size[256]);
  out.flush();
}

/** Adler-32 four bytes at a time, folding the sums before they can lose a bit. */
function adler32(raw, words, length) {
  let a = 1;
  let b = 0;
  const whole = length >> 2;
  let w = 0;
  while (w < whole) {
    const end = Math.min(whole, w + 1000);
    for (; w < end; w++) {
      const x = words[w];
      b += 4 * a + 4 * (x & 255) + 3 * ((x >>> 8) & 255) + 2 * ((x >>> 16) & 255) + (x >>> 24);
      a += (x & 255) + ((x >>> 8) & 255) + ((x >>> 16) & 255) + (x >>> 24);
    }
    a %= 65521;
    b %= 65521;
  }
  for (let i = whole * 4; i < length; i++) {
    a = (a + raw[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function chunk(out, type, body) {
  out.u32(body.length);
  const start = out.length;
  for (let i = 0; i < 4; i++) out.byte(type.charCodeAt(i));
  out.all(body);
  out.u32(crc32(out.data, start, out.length));
}

/**
 * The PNG itself. Each row is its filter byte - none - and then its pixels,
 * and the width the board chose makes that a multiple of four, so the words
 * the compressor compares sit on the same boundaries in every row. The words
 * are read in the machine's order, which every engine this runs in is little
 * end first; the checksum reads them that way.
 */
function png(width, height, image, rgb) {
  const stride = width + 1;
  const length = stride * height;
  const buffer = new ArrayBuffer(length + 4 - (length % 4));
  const raw = new Uint8Array(buffer);
  const words = new Uint32Array(buffer);
  for (let y = 0; y < height; y++) {
    raw.set(image.subarray(y * width, (y + 1) * width), y * stride + 1);
  }
  const z = bytes();
  z.byte(0x78);
  z.byte(0x01);
  deflate(raw, words, length, stride, z);
  z.u32(adler32(raw, words, length));
  const out = bytes();
  out.all([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const header = new Uint8Array(13);
  header.set([width >>> 24, (width >>> 16) & 255, (width >>> 8) & 255, width & 255, height >>> 24, (height >>> 16) & 255, (height >>> 8) & 255, height & 255, 8, 3, 0, 0, 0]);
  chunk(out, 'IHDR', header);
  chunk(out, 'PLTE', Uint8Array.from(rgb));
  chunk(out, 'IDAT', z.data.subarray(0, z.length));
  chunk(out, 'IEND', new Uint8Array(0));
  return base64(out.data, out.length);
}

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function base64(data, length) {
  const out = [];
  let i = 0;
  for (; i + 2 < length; i += 3) {
    const n = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
    out.push(BASE64[n >> 18] + BASE64[(n >> 12) & 63] + BASE64[(n >> 6) & 63] + BASE64[n & 63]);
  }
  if (i < length) {
    const n = (data[i] << 16) | ((i + 1 < length ? data[i + 1] : 0) << 8);
    out.push(BASE64[n >> 18] + BASE64[(n >> 12) & 63] + (i + 1 < length ? BASE64[(n >> 6) & 63] : '=') + '=');
  }
  return out.join('');
}

/**
 * The board as text: a row per line, a dark square showing its piece - `b`
 * and `w` for men, `B` and `W` for kings - or its number when it is empty,
 * and the piece that moved last in brackets.
 */
function textBoard(v, g, board, last, flipped) {
  const n = g.size;
  const algebraic = v.notation === 'algebraic';
  const lines = [];
  for (let r = 0; r < n; r++) {
    let line = algebraic ? String(flipped ? r + 1 : n - r).padStart(2) + ' ' : '';
    for (let c = 0; c < n; c++) {
      const br = flipped ? n - 1 - r : r;
      const bc = flipped ? n - 1 - c : c;
      const s = g.at[br * n + bc];
      if (s < 0) {
        line += '  .';
        continue;
      }
      const p = board[s];
      if (p === 0) {
        line += algebraic ? '  _' : String(s + 1).padStart(3);
      } else {
        const mark = p === 1 ? 'w' : p === 2 ? 'W' : p === -1 ? 'b' : 'B';
        line += last !== null && last.to === s ? `[${mark}]` : `  ${mark}`;
      }
    }
    lines.push(line.replace(/\s+$/, ''));
  }
  if (algebraic) {
    let files = '   ';
    for (let c = 0; c < n; c++) files += '  ' + 'abcdefghijkl'[flipped ? n - 1 - c : c];
    lines.push(files);
  }
  return lines.join('\n');
}

/* ------------------------------------------------------------------------ */
/* Talking to the agent                                                       */
/* ------------------------------------------------------------------------ */

/** Who plays what, read off the tags: the engine's side, or 0 where no engine plays. */
function engineSide(game) {
  const said = String(game.tags.Engine ?? '').toLowerCase();
  return said === 'white' ? WHITE : said === 'black' ? BLACK : 0;
}

function levelOf(game, asked) {
  const wanted = Math.floor(Number(asked));
  if (Number.isFinite(wanted) && wanted >= 1 && wanted <= 5) {
    return wanted;
  }
  const kept = Math.floor(Number(game.tags.Level));
  return Number.isFinite(kept) && kept >= 1 && kept <= 5 ? kept : DEFAULT_LEVEL;
}

/** What a FEN handed back as the game takes from the kept game: who plays, and the engine's level. */
const INHERITED_TAGS = ['Event', 'Site', 'Date', 'Round', 'White', 'Black', 'Engine', 'Level'];

/** Whether the text is a FEN alone, with no tags and no moves. */
function isBareFen(text) {
  return !/\[\s*\w+\s+"/.test(text) && /^"?[WB]\s*:/i.test(text.trim());
}

/** The game this call is about: the one given, or the one this conversation keeps. */
function gameFrom(given) {
  const text = String(given ?? '').trim();
  if (text.length > 0) {
    /*
     * A FEN says where the pieces stand and nothing else - not the variant,
     * not who the engine is. Handed back as the game of a conversation that
     * keeps one, it is a position of that game: the kept game's variant and
     * players, never a variant guessed from the square numbers, which read a
     * Russian position as an English one and handed the engine's side over.
     */
    const kept = isBareFen(text) ? keptGame() : null;
    if (kept !== null) {
      const before = readGame(kept);
      const read = readGame(text, before.v.key);
      for (const name of INHERITED_TAGS) {
        if (before.tags[name] !== undefined) {
          read.tags[name] = before.tags[name];
        }
      }
      return replay(read);
    }
    return replay(readGame(text));
  }
  const kept = keptGame();
  if (kept === null) {
    throw new Error('there is no game here yet - start one with checkers_new_game, or pass a game as its PDN or FEN');
  }
  return replay(readGame(kept));
}

function keptGame() {
  const store = globalThis.orknux?.session?.store;
  if (store === undefined) {
    return null;
  }
  try {
    const held = store.get(STORE_KEY);
    return held !== null && typeof held === 'object' && typeof held.pdn === 'string' ? held.pdn : null;
  } catch (ignored) {
    return null;
  }
}

/** Keeps the game in the session's store, where there is one; elsewhere the answer's PDN is the only copy. */
function keep(pdn) {
  const store = globalThis.orknux?.session?.store;
  if (store === undefined) {
    return false;
  }
  try {
    const done = store.put(STORE_KEY, { pdn, version: VERSION });
    return done !== null && typeof done === 'object' && done.ok === true;
  } catch (ignored) {
    return false;
  }
}

/** Which way up the board is drawn: the person's side at the bottom, White's where nobody is named. */
function flippedFor(game, perspective) {
  const asked = String(perspective ?? '').trim().toLowerCase();
  if (asked === 'white') return false;
  if (asked === 'black') return true;
  const engine = engineSide(game);
  return engine === WHITE;
}

/**
 * Everything an answer says about a game: the position, whose turn, what is
 * legal, how it stands, what to do next - and the board, as text and as the
 * picture the person sees.
 */
function describe(game, options) {
  const { v, g } = game;
  const pdn = pdnOf(game);
  const kept = options.keep ? keep(pdn) : false;
  const last = game.played.length > 0 ? game.played[game.played.length - 1] : null;
  const engine = engineSide(game);
  const turn = sideName(game.side);
  const capturing = game.legal.length > 0 && game.legal[0].captured.length > 0;
  const answer = {};
  if (options.lead !== undefined) Object.assign(answer, options.lead);
  answer.variant = v.key;
  if (game.guessed) {
    answer.variantGuessed =
      `The FEN did not say which variant it is, so it was read as ${v.name} from its square numbers. ` +
      'If that is wrong, load it again with checkers_load_pdn and the variant.';
  }
  answer.status = game.over === null ? 'playing' : 'over';
  if (game.over !== null) {
    answer.result = game.over.result;
    answer.winner = game.over.winner === 0 ? 'draw' : sideName(game.over.winner);
    answer.reason = game.over.reason;
  } else {
    answer.turn = turn;
    answer.mustCapture = capturing;
    answer.legalMoves = game.legal.map((move) => notate(v, g, move, game.legal));
  }
  if (engine !== 0) {
    answer.engine = sideName(engine);
    answer.person = sideName(-engine);
    answer.level = levelOf(game, 0);
  }
  if (last !== null) {
    answer.lastMove = {
      move: last.notation,
      by: sideName(last.side),
      captured: last.move.captured.map((s) => label(v, g, s)),
      crowned: last.move.promote && last.man,
    };
  }
  answer.moveCount = game.played.length;
  answer.fen = fenOf(v, g, game.board, game.side);
  answer.pdn = pdn;
  answer.board = textBoard(v, g, game.board, last === null ? null : last.move, flippedFor(game, options.perspective));
  answer.next = nextStep(game, capturing);
  answer.kept = kept
    ? 'This game is kept in this conversation: leave game empty to go on with it.'
    : 'Nothing keeps this game between calls here: pass pdn back as game on the next call.';
  if (options.picture !== false) {
    answer.picture = drawBoard(v, g, game.board, last === null ? null : last.move, flippedFor(game, options.perspective));
    answer.pictureType = 'image/png';
    answer.pictureKey = PICTURE_KEY;
  }
  return answer;
}

/** The one sentence that says what happens now, so an agent does not have to work it out. */
function nextStep(game, capturing) {
  if (game.over !== null) {
    const who = game.over.winner === 0 ? 'It is a draw' : `${title(sideName(game.over.winner))} wins`;
    return `The game is over: ${who} - ${game.over.reason}. Say so, and offer another game.`;
  }
  const engine = engineSide(game);
  const turn = title(sideName(game.side));
  const forced = capturing ? ` A capture is compulsory: ${game.legal.map((move) => notate(game.v, game.g, move, game.legal)).join(', ')} - tell them.` : '';
  if (engine !== 0 && game.side === engine) {
    return `It is the engine's turn (${turn}): call checkers_engine_move.`;
  }
  if (engine !== 0) {
    return `It is the person's turn (${turn}). Show the board and ask for their move.${forced}`;
  }
  return `${turn} to move.${forced}`;
}

/** A refusal that leaves the game as it was, with what is legal - data, not a throw, so a turn carries on. */
function refusal(game, reason) {
  return {
    accepted: false,
    reason,
    turn: sideName(game.side),
    legalMoves: game.legal.map((move) => notate(game.v, game.g, move, game.legal)),
    fen: fenOf(game.v, game.g, game.board, game.side),
  };
}

function engineReply(game, level) {
  const thought = think(game.v, game.g, game.board, game.side, historyKeys(game), level, Math.random);
  const notation = notate(game.v, game.g, thought.move, game.legal);
  const line = [];
  {
    const board = Int8Array.from(game.board);
    let side = game.side;
    for (const move of thought.line) {
      const legal = generate(game.v, game.g, board, side);
      line.push(notate(game.v, game.g, move, legal));
      play(board, move);
      side = -side;
    }
  }
  advance(game, thought.move);
  return {
    engineMove: notation,
    engineSide: sideName(-game.side),
    level: level,
    levelName: LEVELS[level].name,
    evaluation: thought.score === null ? null : evaluationText(thought.score),
    depth: thought.depth,
    positions: thought.nodes,
    expects: line,
  };
}

/** A score, as the engine's side sees it, in men - or the number of moves to a forced win. */
function evaluationText(score) {
  if (score > WIN - 1000) return `wins in ${Math.ceil((WIN - score) / 2)}`;
  if (score < -WIN + 1000) return `loses in ${Math.ceil((WIN + score) / 2)}`;
  return (score >= 0 ? '+' : '') + (score / 100).toFixed(2);
}

function today() {
  const now = new Date();
  return `${now.getUTCFullYear()}.${String(now.getUTCMonth() + 1).padStart(2, '0')}.${String(now.getUTCDate()).padStart(2, '0')}`;
}

/** Who plays which side, from what a person said: a colour, `first`, `second`, or `both` for no engine. */
function personSide(v, asked) {
  const said = String(asked ?? '').trim().toLowerCase();
  if (said === '' || said === 'first') return v.first;
  if (said === 'second') return -v.first;
  /* Red is the dark side of an American set, the one that moves first in English checkers. */
  if (said === 'white') return WHITE;
  if (said === 'black' || said === 'dark' || said === 'red') return BLACK;
  if (said === 'both' || said === 'none') return 0;
  throw new Error(`"${asked}" is not a side - say white, black, first, second, or both for a game with no engine`);
}

function setPlayers(game, person, level) {
  const tags = game.tags;
  if (person === 0) {
    tags.Engine = 'none';
    tags.White = tags.White ?? 'Person';
    tags.Black = tags.Black ?? 'Person';
    delete tags.Level;
    return;
  }
  const engine = -person;
  tags.Engine = sideName(engine);
  tags.Level = String(level);
  tags[title(sideName(engine))] = `Orknux checkers engine, level ${level} (${LEVELS[level].name})`;
  tags[title(sideName(person))] = tags[title(sideName(person))] && !/^Orknux/.test(tags[title(sideName(person))]) ? tags[title(sideName(person))] : 'Person';
}

/* ------------------------------------------------------------------------ */
/* The plugin                                                                 */
/* ------------------------------------------------------------------------ */

const GAME_PARAM = {
  name: 'game',
  type: 'string',
  required: false,
  default: '',
  description:
    'The game: the pdn the last answer gave, or a FEN such as W:W21-32:B1-12. Leave it empty to go on with the game this conversation is playing.',
};

export default class Checkers extends OrknuxPlugin {
  id() {
    return 'checkers';
  }

  apiVersion() {
    return 1;
  }

  permissions() {
    return [];
  }

  capabilities() {
    return [];
  }

  /* The agents' surface: every function, fronted, so each answers as itself. */
  tools() {
    return [
      new OrknuxFunctionTool({ function: 'new_game' }),
      new OrknuxFunctionTool({ function: 'move' }),
      new OrknuxFunctionTool({ function: 'engine_move' }),
      new OrknuxFunctionTool({ function: 'legal_moves' }),
      new OrknuxFunctionTool({ function: 'board' }),
      new OrknuxFunctionTool({ function: 'load_pdn' }),
      new OrknuxFunctionTool({ function: 'undo' }),
      new OrknuxFunctionTool({ function: 'end_game' }),
    ];
  }

  skills() {
    return [
      new OrknuxSkill({
        id: 'checkers-in-chat',
        name: 'Playing checkers with somebody in a chat',
        description:
          'Running a game of checkers or draughts with a person: the board after every move, their moves checked, the engine answering, and resigning, draws and taking back.',
        content: SKILL,
      }),
    ];
  }

  functions() {
    return [
      new OrknuxFunction({
        name: 'new_game',
        description:
          'Starts a game of checkers (draughts) and shows the board. Answers the position as a FEN, the game as PDN, ' +
          'whose turn it is, the legal moves, the board as text and as a picture the person sees, and what to do next. ' +
          'Variants: english (8x8 American checkers, the default), international (10x10), russian, brazilian, canadian (12x12).',
        params: [
          {
            name: 'variant',
            type: 'string',
            required: false,
            default: 'english',
            description: 'english, international, russian, brazilian or canadian.',
          },
          {
            name: 'person',
            type: 'string',
            required: false,
            default: 'first',
            description:
              'Which side the person plays: white, black, first (the side that moves first - Black in English checkers, White elsewhere), second, or both for a game between two people with no engine.',
          },
          { name: 'level', type: 'number', required: false, default: DEFAULT_LEVEL, description: 'How well the engine plays, 1 (beginner) to 5 (strongest).' },
        ],
        returnType: 'map',
        run: (variant, person, level) => {
          const v = variantOf(variant);
          const side = personSide(v, person);
          const strength = Math.min(5, Math.max(1, Math.floor(Number(level)) || DEFAULT_LEVEL));
          const read = { v, tags: { Event: 'Checkers in Orknux', Date: today() }, start: { board: startBoard(v), side: v.first }, tokens: [], result: '*' };
          const game = replay(read);
          setPlayers(game, side, strength);
          return describe(game, { keep: true, lead: { started: v.name, rules: v.rules } });
        },
      }),

      new OrknuxFunction({
        name: 'move',
        description:
          "Plays the person's move and answers the new position. The move is in the game's notation - 11-15, a " +
          'capture 15x24, a multiple capture 15x24x31 (or just its first and last squares where that is unambiguous), ' +
          'c3-d4 on algebraic boards. An illegal move changes nothing and answers accepted false with the reason - a ' +
          'compulsory capture, a capture that has to go on - and the legal moves. On the engine\'s turn it is refused: ' +
          'call checkers_engine_move. With reply true the engine answers in the same call.',
        params: [
          { name: 'move', type: 'string', description: 'The move, as the person wrote it: 11-15, 15x24x31, c3-d4.' },
          { ...GAME_PARAM },
          {
            name: 'reply',
            type: 'boolean',
            required: false,
            default: false,
            description: "True to have the engine answer with its own move in the same call, when it is the engine's turn after this one.",
          },
        ],
        returnType: 'map',
        run: (move, given, reply) => {
          const game = gameFrom(given);
          if (game.over !== null) {
            return refusal(game, `the game is over - ${game.over.reason}; start a new one or take moves back with checkers_undo`);
          }
          const engine = engineSide(game);
          if (engine !== 0 && game.side === engine) {
            return refusal(game, `it is ${title(sideName(engine))}'s turn, and the engine plays ${title(sideName(engine))} - call checkers_engine_move for its move`);
          }
          const matched = matchMove(game.v, game.g, game.board, game.side, move, game.legal);
          if (matched.error !== undefined) {
            return refusal(game, matched.error);
          }
          const played = notate(game.v, game.g, matched.move, game.legal);
          advance(game, matched.move);
          const lead = { accepted: true, played };
          if (reply === true && game.over === null && engineSide(game) === game.side) {
            Object.assign(lead, engineReply(game, levelOf(game, 0)));
          }
          return describe(game, { keep: true, lead });
        },
      }),

      new OrknuxFunction({
        name: 'engine_move',
        description:
          "Has the engine choose and play the move for the side to move, and answers the new position with the move, " +
          "the engine's evaluation from its own side (in men; +1.00 is a man ahead), how deep it looked and the line it expects. " +
          "Where the engine plays one side it is refused on the person's turn; in a game between two people it plays for either.",
        params: [
          {
            name: 'level',
            type: 'number',
            required: false,
            default: 0,
            description: "1 (beginner) to 5 (strongest); 0 for the game's own level.",
          },
          { ...GAME_PARAM },
        ],
        returnType: 'map',
        run: (level, given) => {
          const game = gameFrom(given);
          if (game.over !== null) {
            return refusal(game, `the game is over - ${game.over.reason}`);
          }
          const engine = engineSide(game);
          if (engine !== 0 && game.side !== engine) {
            return refusal(game, `it is ${title(sideName(game.side))}'s turn, and the person plays ${title(sideName(game.side))} - play their move with checkers_move first`);
          }
          const lead = engineReply(game, levelOf(game, level));
          return describe(game, { keep: true, lead });
        },
      }),

      new OrknuxFunction({
        name: 'legal_moves',
        description:
          'Lists the legal moves in the position, each with the squares it lands on and the pieces it captures, and ' +
          'says whether a capture is compulsory. Changes nothing and draws nothing.',
        params: [
          { ...GAME_PARAM },
          { name: 'square', type: 'string', required: false, default: '', description: 'Only the moves of the piece on this square.' },
        ],
        returnType: 'map',
        run: (given, square) => {
          const game = gameFrom(given);
          const { v, g } = game;
          let legal = game.legal;
          const asked = String(square ?? '').trim().toLowerCase();
          if (asked.length > 0) {
            const s = squareOf(g, asked);
            if (s < 0) throw new Error(`"${square}" is not a square of this board`);
            legal = legal.filter((move) => move.from === s);
          }
          return {
            turn: game.over === null ? sideName(game.side) : null,
            status: game.over === null ? 'playing' : 'over',
            mustCapture: game.legal.length > 0 && game.legal[0].captured.length > 0,
            count: legal.length,
            moves: legal.map((move) => ({
              move: notate(v, g, move, game.legal),
              path: move.path.map((s) => label(v, g, s)),
              captures: move.captured.map((s) => label(v, g, s)),
              crowns: move.promote && (game.board[move.from] === 1 || game.board[move.from] === -1),
            })),
            fen: fenOf(v, g, game.board, game.side),
          };
        },
      }),

      new OrknuxFunction({
        name: 'board',
        description:
          'Shows the board as it stands - a picture the person sees, and the same board as text - with the last move ' +
          'marked. Use it whenever somebody asks to see the board.',
        params: [
          { ...GAME_PARAM },
          {
            name: 'perspective',
            type: 'string',
            required: false,
            default: '',
            description: "white or black at the bottom; empty for the person's own side.",
          },
        ],
        returnType: 'map',
        run: (given, perspective) => describe(gameFrom(given), { keep: false, perspective }),
      }),

      new OrknuxFunction({
        name: 'load_pdn',
        description:
          'Loads a game from PDN - tags, moves and result, as other programs and sites export it - or a position from ' +
          'a FEN, checks every move, and makes it the game this conversation is playing, ready to go on from.',
        params: [
          { name: 'pdn', type: 'string', description: 'The PDN text, or a FEN such as B:W18,24,27,28,K10:B12,16,20,K22.' },
          { name: 'variant', type: 'string', required: false, default: '', description: 'The variant, where the PDN has no GameType tag: english, international, russian, brazilian, canadian.' },
          { name: 'person', type: 'string', required: false, default: '', description: 'Which side the person plays from here: white, black or both; empty keeps what the PDN says.' },
          { name: 'level', type: 'number', required: false, default: 0, description: "The engine's level, 1 to 5; 0 keeps the game's own." },
        ],
        returnType: 'map',
        run: (pdn, variant, person, level) => {
          const game = replay(readGame(pdn, variant));
          if (String(person ?? '').trim().length > 0) {
            setPlayers(game, personSide(game.v, person), levelOf(game, level));
          } else if (game.tags.Engine === undefined) {
            /* Nothing says who is who: the person has the move, rather than the engine moving for them. */
            setPlayers(game, game.side, levelOf(game, level));
          } else if (Number(level) >= 1) {
            setPlayers(game, -engineSide(game), levelOf(game, level));
          }
          return describe(game, { keep: true, lead: { loaded: game.played.length } });
        },
      }),

      new OrknuxFunction({
        name: 'undo',
        description:
          "Takes moves back. Left at 0 it takes back the person's last move and the engine's answer to it, so it is the " +
          "person's turn again; or give how many half-moves to take back.",
        params: [
          { name: 'plies', type: 'number', required: false, default: 0, description: 'How many half-moves to take back; 0 for back to the person\'s last turn.' },
          { ...GAME_PARAM },
        ],
        returnType: 'map',
        run: (plies, given) => {
          const game = gameFrom(given);
          let count = Math.floor(Number(plies)) || 0;
          if (count <= 0) {
            const engine = engineSide(game);
            const last = game.played[game.played.length - 1];
            count = engine !== 0 && last !== undefined && last.side === engine && game.played.length >= 2 ? 2 : 1;
          }
          if (game.played.length === 0) {
            return refusal(game, 'there is no move to take back');
          }
          count = Math.min(count, game.played.length);
          const tags = Object.assign({}, game.tags);
          delete tags.Termination;
          const read = {
            v: game.v,
            tags,
            start: game.start,
            tokens: game.played.slice(0, game.played.length - count).map((one) => one.notation),
            result: '*',
          };
          tags.Result = '*';
          const back = replay(read);
          return describe(back, { keep: true, lead: { tookBack: game.played.slice(-count).map((one) => one.notation) } });
        },
      }),

      new OrknuxFunction({
        name: 'end_game',
        description:
          'Ends the game with a result nobody played to: a side resigning, or a draw agreed. Writes it into the PDN ' +
          'and answers the final position.',
        params: [
          { name: 'result', type: 'string', description: 'Who won: white, black, or draw.' },
          { name: 'reason', type: 'string', required: false, default: '', description: 'Why, in a few words: "Black resigned", "draw agreed".' },
          { ...GAME_PARAM },
        ],
        returnType: 'map',
        run: (result, reason, given) => {
          const game = gameFrom(given);
          if (game.over !== null) {
            return refusal(game, `the game is already over - ${game.over.reason}`);
          }
          const said = String(result ?? '').trim().toLowerCase();
          const winner = said === 'white' ? WHITE : said === 'black' ? BLACK : said === 'draw' ? 0 : null;
          if (winner === null) {
            throw new Error(`"${result}" is not a result - say white, black or draw`);
          }
          game.result = resultText(game.v, winner);
          game.tags.Result = game.result;
          game.tags.Termination = String(reason ?? '').trim() || (winner === 0 ? 'draw agreed' : `${title(sideName(-winner))} resigned`);
          settle(game);
          return describe(game, { keep: true });
        },
      }),
    ];
  }
}

/**
 * What lets a test or a curious reader reach the rules without going through
 * a tool: the generator, the board, the engine. Not part of the plugin's
 * contract with the server, which only ever asks the class what it declares.
 */
Checkers.rules = { VARIANTS, LEVELS, geometry, generate, play, startBoard, readFen, fenOf, readGame, replay, notate, think, searcher, drawBoard, textBoard, pdnOf };

const SKILL = `# Playing checkers with somebody in a chat

You are keeping the board and running the engine; the person is playing. The
\`checkers_*\` tools know the rules, so never decide yourself whether a move is
legal, never work out a position in your head, and never write a board from
memory - every answer of a tool carries the board, and that is the board.

## Starting

Ask, or take from what they said: which variant (English checkers unless they
say international, Russian, Brazilian or Canadian), which side they play, and
how strong the engine should be (1 beginner to 5 strongest, 3 if they do not
say). Then:

\`checkers_new_game\` with \`{"variant": "english", "person": "black", "level": 3}\`

In English checkers Black moves first; everywhere else White does. When the
answer's \`next\` says it is the engine's turn, call \`checkers_engine_move\`
straight away.

## Every move

1. The person says a move - \`11-15\`, \`15x24\`, \`15x24x31\`, \`c3-d4\`. Pass
   it exactly as they wrote it, with the engine answering in the same call:

   \`checkers_move\` with \`{"move": "11-15", "reply": true}\`

2. If the answer says \`"accepted": false\`, nothing changed. Tell them the
   \`reason\` in a sentence - a compulsory capture, a capture that has to go on
   - and the moves they do have, and wait for another.

3. Otherwise say what happened: their move, the engine's move
   (\`engineMove\`) and anything captured or crowned. The board picture is
   already in the conversation - do not describe every piece - but the text
   \`board\` is yours to read when you want to talk about the position.

4. Read \`next\`. When \`mustCapture\` is true on their turn, tell them a
   capture is compulsory and which ones there are, before they try something
   else.

Leave \`game\` empty: the game is kept in this conversation between calls.
Only where an answer's \`kept\` says nothing keeps it, pass its \`pdn\` back as
\`game\` on the next call, whole and unchanged.

## When the game ends

An answer with \`"status": "over"\` has the \`winner\` and the \`reason\`: no
moves left, a third repetition, or too many king moves without a capture. Say
it plainly, give them the final \`pdn\` if they want to keep the game, and offer
another.

## What they may ask instead of a move

- **To see the board**: \`checkers_board\` with \`{}\`; add
  \`{"perspective": "white"}\` to turn it round.
- **Which moves they have**: \`checkers_legal_moves\` with \`{}\`, or with
  \`{"square": "11"}\` for one piece.
- **To take a move back**: \`checkers_undo\` with \`{}\` takes back their last
  move and the engine's answer. Allow it unless they asked you not to.
- **To resign**: confirm once, then \`checkers_end_game\` with
  \`{"result": "white", "reason": "Black resigned"}\` - the result is the side
  that wins.
- **A draw**: the engine accepts a draw when its \`evaluation\` is about level
  or worse for it (0.00 or below), and declines when it is ahead. Agreed, it is
  \`checkers_end_game\` with \`{"result": "draw", "reason": "draw agreed"}\`.
- **A hint**: \`checkers_legal_moves\`, then say which move you would think
  about and why - but do not call \`checkers_engine_move\` for them, which
  would play it.
- **A stronger or weaker engine**: \`checkers_engine_move\` takes a
  \`level\` from 1 to 5 for one move; for the rest of the game, load it again
  with \`checkers_load_pdn\` with the answer's \`pdn\` and the new \`level\`.
- **A game from elsewhere**: \`checkers_load_pdn\` with the PDN or FEN they
  pasted; it checks every move and carries on from the end of it.

## Things not to do

- Do not play a move for the person, and do not change a move they wrote. If
  it is ambiguous the tool says so and lists the possibilities; ask them.
- Do not tell them their move is illegal before the tool does.
- Do not invent the engine's move or its evaluation: they come from
  \`checkers_engine_move\` or \`checkers_move\` with \`reply\`, nowhere else.`;
