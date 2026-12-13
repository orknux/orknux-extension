/*
 * Chess, as a plugin: a game played in a chat, against an engine that lives in
 * this file.
 *
 * What this exists for is a person saying "let's play chess" to an agent and
 * getting a real game: every move checked against the rules, a reply that is
 * a search rather than a guess, the board drawn after each move, and the
 * game ending when the rules say it does - mate, stalemate, the third
 * repetition, fifty moves, nothing left to mate with. A language model is
 * good company and a poor referee; it loses track of where the pieces are
 * within a dozen moves. So the model talks, and this file keeps the board.
 *
 * ## Where the game lives
 *
 * In the conversation, and in the session's own store beside it.
 *
 * Every tool answers the game as a PGN - the starting position when it is not
 * the usual one, and every move since - and the position it reached as a FEN.
 * A PGN rather than a FEN because a FEN forgets: it cannot say the position
 * has been seen twice before, and the third repetition is a rule. Any tool
 * takes that PGN back as `game`, so the game can be carried anywhere a string
 * can - a workflow, another conversation, another chess program.
 *
 * Inside an AI session the game is also kept in `orknux.session.store` under
 * `chess.game`, and a tool handed no `game` continues that one. That store is
 * what the server offers for exactly this - one conversation's state, gone
 * with the conversation, seen by no other - and it spares a model copying a
 * forty-move PGN into every call, which is where a model would drop a move.
 * A `game` passed explicitly always wins, and becomes the kept one.
 *
 * ## The engine
 *
 * A 0x88 board, a negamax alpha-beta search with iterative deepening,
 * principal-variation search, a transposition table, null-move pruning,
 * late-move reductions, futility pruning, killer and history move ordering, a
 * quiescence search over captures, and a tapered evaluation kept incrementally
 * as moves are made - material, piece-square tables, the bishop pair, and driving a bare
 * king to the edge so an ending is actually won.
 *
 * It is written for the sandbox it runs in, which counts statements and stops
 * a call at its limit (ten million unless an administrator changed it). So
 * the search is bounded by nodes as well as by time, every level's budget
 * fits inside that limit with room to spare, and the hot paths lean on what
 * the engine does natively - a typed array sorted without a comparator costs
 * one statement, where a hand-written sort would cost hundreds per node.
 *
 * No library is vendored: the rules and the engine are this file's own, and
 * so are the pieces the board picture draws.
 *
 * Licensed under the Apache License, Version 2.0.
 * SPDX-License-Identifier: Apache-2.0
 */

/* ------------------------------------------------------------------------ */
/* The board                                                                 */
/* ------------------------------------------------------------------------ */

const WHITE = 8;
const BLACK = 16;
const COLOUR = 24;

const PAWN = 1;
const KNIGHT = 2;
const BISHOP = 3;
const ROOK = 4;
const QUEEN = 5;
const KING = 6;

/* What a move carries besides its squares. */
const F_CAPTURE = 1;
const F_EN_PASSANT = 2;
const F_CASTLE = 4;
const F_DOUBLE = 8;
const F_PROMOTION = 16;

/* Castling rights, as FEN orders them. */
const WK = 1;
const WQ = 2;
const BK = 4;
const BQ = 8;

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

/*
 * The longest game kept, in half-moves; room is kept above it for the search.
 * Five hundred moves each is twice the longest game ever played in a
 * tournament, and reading a PGN that long is most of what one call may spend.
 */
const MOST_PLIES = 1000;
const SEARCH_PLIES = 96;
const STACK = MOST_PLIES + SEARCH_PLIES + 8;

/** The 64 squares of the 0x88 board, a1 first. */
const SQUARES = [];
for (let rank = 0; rank < 8; rank++) {
  for (let file = 0; file < 8; file++) {
    SQUARES.push(rank * 16 + file);
  }
}

const KNIGHT_STEPS = [33, 31, 18, 14, -33, -31, -18, -14];
const KING_STEPS = [1, -1, 16, -16, 15, 17, -15, -17];
const DIAGONALS = [15, 17, -15, -17];
const LINES = [1, -1, 16, -16];

const LETTERS = ['', 'P', 'N', 'B', 'R', 'Q', 'K'];
const NAMES = ['', 'pawn', 'knight', 'bishop', 'rook', 'queen', 'king'];

function squareName(square) {
  return 'abcdefgh'[square & 7] + String((square >> 4) + 1);
}

function squareAt(name) {
  if (typeof name !== 'string' || !/^[a-h][1-8]$/.test(name)) {
    return -1;
  }
  return (name.charCodeAt(1) - 49) * 16 + (name.charCodeAt(0) - 97);
}

function colourName(colour) {
  return colour === WHITE ? 'white' : 'black';
}

/*
 * Rights lost when a square is moved from or to: the king's square loses
 * both of its side's, a rook's corner loses its own.
 */
const CASTLE_KEPT = new Int8Array(128).fill(15);
CASTLE_KEPT[4] = 15 & ~(WK | WQ);
CASTLE_KEPT[0] = 15 & ~WQ;
CASTLE_KEPT[7] = 15 & ~WK;
CASTLE_KEPT[116] = 15 & ~(BK | BQ);
CASTLE_KEPT[112] = 15 & ~BQ;
CASTLE_KEPT[119] = 15 & ~BK;

/* ------------------------------------------------------------------------ */
/* Hashing                                                                   */
/* ------------------------------------------------------------------------ */

/*
 * Zobrist keys, 64 bits as two 32-bit halves - a JavaScript number cannot
 * xor more than 32 at once. Drawn from a fixed seed so that a position hashes
 * the same on every call, which the repetition rule needs and tests like.
 */
let seed = 0x2545f491;
function random32() {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return seed | 0;
}

const Z_PIECE_LO = new Int32Array(24 * 128);
const Z_PIECE_HI = new Int32Array(24 * 128);
for (const colour of [WHITE, BLACK]) {
  for (let type = PAWN; type <= KING; type++) {
    for (const square of SQUARES) {
      Z_PIECE_LO[(colour | type) * 128 + square] = random32();
      Z_PIECE_HI[(colour | type) * 128 + square] = random32();
    }
  }
}
const Z_CASTLE_LO = new Int32Array(16);
const Z_CASTLE_HI = new Int32Array(16);
for (let rights = 1; rights < 16; rights++) {
  Z_CASTLE_LO[rights] = random32();
  Z_CASTLE_HI[rights] = random32();
}
const Z_EP_LO = new Int32Array(8);
const Z_EP_HI = new Int32Array(8);
for (let file = 0; file < 8; file++) {
  Z_EP_LO[file] = random32();
  Z_EP_HI[file] = random32();
}
const Z_SIDE_LO = random32();
const Z_SIDE_HI = random32();

/* ------------------------------------------------------------------------ */
/* Evaluation tables                                                         */
/* ------------------------------------------------------------------------ */

/*
 * Material and placement, in centipawns, for the middlegame and for the
 * ending; the score is blended between the two by how much is left on the
 * board. Written from white's side with the eighth rank first, so each table
 * reads as the board does.
 */
const MATERIAL_MG = [0, 100, 320, 335, 480, 960, 0];
const MATERIAL_EG = [0, 125, 300, 320, 530, 960, 0];
const PHASE = [0, 0, 1, 1, 2, 4, 0];

const PLACEMENT_MG = [
  null,
  /* pawn */ [
    0, 0, 0, 0, 0, 0, 0, 0,
    45, 50, 50, 55, 55, 50, 50, 45,
    10, 12, 20, 32, 32, 20, 12, 10,
    4, 6, 12, 26, 26, 12, 6, 4,
    0, 0, 6, 22, 22, 2, 0, 0,
    4, -4, -8, 4, 4, -8, -4, 4,
    4, 10, 10, -22, -22, 10, 10, 4,
    0, 0, 0, 0, 0, 0, 0, 0,
  ],
  /* knight */ [
    -50, -38, -30, -30, -30, -30, -38, -50,
    -38, -18, 0, 4, 4, 0, -18, -38,
    -30, 4, 12, 16, 16, 12, 4, -30,
    -30, 6, 16, 22, 22, 16, 6, -30,
    -30, 2, 16, 20, 20, 16, 2, -30,
    -30, 6, 12, 14, 14, 12, 6, -30,
    -38, -18, 0, 6, 6, 0, -18, -38,
    -50, -36, -30, -30, -30, -30, -36, -50,
  ],
  /* bishop */ [
    -20, -10, -10, -10, -10, -10, -10, -20,
    -10, 0, 0, 0, 0, 0, 0, -10,
    -10, 0, 6, 10, 10, 6, 0, -10,
    -10, 6, 6, 12, 12, 6, 6, -10,
    -10, 0, 12, 12, 12, 12, 0, -10,
    -10, 10, 10, 10, 10, 10, 10, -10,
    -10, 8, 0, 2, 2, 0, 8, -10,
    -20, -10, -12, -10, -10, -12, -10, -20,
  ],
  /* rook */ [
    4, 6, 6, 8, 8, 6, 6, 4,
    12, 16, 16, 16, 16, 16, 16, 12,
    -4, 0, 0, 2, 2, 0, 0, -4,
    -6, 0, 0, 2, 2, 0, 0, -6,
    -6, 0, 0, 2, 2, 0, 0, -6,
    -6, 0, 0, 2, 2, 0, 0, -6,
    -8, -2, 0, 2, 2, 0, -2, -8,
    -4, 0, 2, 8, 8, 6, 0, -4,
  ],
  /* queen */ [
    -20, -10, -10, -5, -5, -10, -10, -20,
    -10, 0, 0, 0, 0, 0, 0, -10,
    -10, 0, 5, 5, 5, 5, 0, -10,
    -5, 0, 5, 5, 5, 5, 0, -5,
    -5, 0, 5, 5, 5, 5, 0, -5,
    -10, 4, 5, 5, 5, 5, 0, -10,
    -10, 0, 4, 0, 0, 0, 0, -10,
    -20, -10, -10, 0, -5, -10, -10, -20,
  ],
  /* king */ [
    -30, -40, -40, -50, -50, -40, -40, -30,
    -30, -40, -40, -50, -50, -40, -40, -30,
    -30, -40, -40, -50, -50, -40, -40, -30,
    -30, -40, -40, -50, -50, -40, -40, -30,
    -20, -30, -30, -40, -40, -30, -30, -20,
    -10, -20, -20, -24, -24, -20, -20, -10,
    16, 16, -4, -10, -10, -4, 16, 16,
    18, 30, 14, -6, 0, 6, 32, 20,
  ],
];

const PLACEMENT_EG = [
  null,
  /* pawn: the further on, the more it is worth - a passer is how an ending is won */ [
    0, 0, 0, 0, 0, 0, 0, 0,
    90, 90, 85, 80, 80, 85, 90, 90,
    55, 55, 50, 45, 45, 50, 55, 55,
    30, 28, 24, 20, 20, 24, 28, 30,
    14, 12, 10, 8, 8, 10, 12, 14,
    4, 4, 2, 0, 0, 2, 4, 4,
    0, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 0, 0, 0, 0, 0, 0,
  ],
  /* knight */ [
    -40, -30, -20, -20, -20, -20, -30, -40,
    -30, -10, 0, 2, 2, 0, -10, -30,
    -20, 0, 10, 14, 14, 10, 0, -20,
    -20, 2, 14, 20, 20, 14, 2, -20,
    -20, 2, 14, 20, 20, 14, 2, -20,
    -20, 0, 10, 14, 14, 10, 0, -20,
    -30, -10, 0, 2, 2, 0, -10, -30,
    -40, -30, -20, -20, -20, -20, -30, -40,
  ],
  /* bishop */ [
    -14, -10, -8, -6, -6, -8, -10, -14,
    -10, -2, 0, 2, 2, 0, -2, -10,
    -8, 0, 6, 8, 8, 6, 0, -8,
    -6, 2, 8, 12, 12, 8, 2, -6,
    -6, 2, 8, 12, 12, 8, 2, -6,
    -8, 0, 6, 8, 8, 6, 0, -8,
    -10, -2, 0, 2, 2, 0, -2, -10,
    -14, -10, -8, -6, -6, -8, -10, -14,
  ],
  /* rook */ [
    8, 8, 8, 8, 8, 8, 8, 8,
    12, 12, 12, 12, 12, 12, 12, 12,
    4, 4, 4, 4, 4, 4, 4, 4,
    2, 2, 2, 2, 2, 2, 2, 2,
    0, 0, 0, 0, 0, 0, 0, 0,
    -2, -2, -2, -2, -2, -2, -2, -2,
    -4, -4, -4, -4, -4, -4, -4, -4,
    -4, -2, 0, 0, 0, 0, -2, -4,
  ],
  /* queen */ [
    -10, -6, -4, -2, -2, -4, -6, -10,
    -6, 0, 4, 6, 6, 4, 0, -6,
    -4, 4, 8, 10, 10, 8, 4, -4,
    -2, 6, 10, 14, 14, 10, 6, -2,
    -2, 6, 10, 14, 14, 10, 6, -2,
    -4, 4, 8, 10, 10, 8, 4, -4,
    -6, 0, 4, 6, 6, 4, 0, -6,
    -10, -6, -4, -2, -2, -4, -6, -10,
  ],
  /* king: to the middle once the queens are off */ [
    -50, -36, -28, -22, -22, -28, -36, -50,
    -30, -12, -4, 0, 0, -4, -12, -30,
    -24, -2, 16, 22, 22, 16, -2, -24,
    -22, 0, 22, 30, 30, 22, 0, -22,
    -22, 0, 22, 30, 30, 22, 0, -22,
    -24, -2, 16, 22, 22, 16, -2, -24,
    -30, -16, -6, 0, 0, -6, -16, -30,
    -50, -36, -28, -22, -22, -28, -36, -50,
  ],
];

/*
 * The tables above folded with material into one lookup per piece and
 * square, signed from white's side: a black piece's entry is negative and
 * read from the mirrored square.
 */
const SCORE_MG = new Int16Array(24 * 128);
const SCORE_EG = new Int16Array(24 * 128);
for (let type = PAWN; type <= KING; type++) {
  for (const square of SQUARES) {
    const rank = square >> 4;
    const file = square & 7;
    const asWhite = (7 - rank) * 8 + file;
    const asBlack = rank * 8 + file;
    SCORE_MG[(WHITE | type) * 128 + square] = MATERIAL_MG[type] + PLACEMENT_MG[type][asWhite];
    SCORE_EG[(WHITE | type) * 128 + square] = MATERIAL_EG[type] + PLACEMENT_EG[type][asWhite];
    SCORE_MG[(BLACK | type) * 128 + square] = -(MATERIAL_MG[type] + PLACEMENT_MG[type][asBlack]);
    SCORE_EG[(BLACK | type) * 128 + square] = -(MATERIAL_EG[type] + PLACEMENT_EG[type][asBlack]);
  }
}

/** How far a square is from the middle of the board, 0 to 6. */
function centreDistance(square) {
  const rank = square >> 4;
  const file = square & 7;
  return Math.max(3 - rank, rank - 4) + Math.max(3 - file, file - 4);
}

/* ------------------------------------------------------------------------ */
/* The position                                                              */
/* ------------------------------------------------------------------------ */

class Position {
  constructor() {
    this.board = new Int8Array(128);
    this.side = WHITE;
    this.castle = 0;
    this.ep = -1;
    this.half = 0;
    this.full = 1;
    this.king = new Int16Array(24);
    this.count = new Int8Array(24);
    this.mg = 0;
    this.eg = 0;
    this.phase = 0;
    this.lo = 0;
    this.hi = 0;
    this.ply = 0;
    /* What each made move needs to be unmade, and every position's hash for the repetition rule. */
    this.uMove = new Int32Array(STACK);
    this.uCaptured = new Int8Array(STACK);
    this.uCastle = new Int8Array(STACK);
    this.uEp = new Int16Array(STACK);
    this.uHalf = new Int32Array(STACK);
    this.uFull = new Int32Array(STACK);
    this.uMg = new Int32Array(STACK);
    this.uEg = new Int32Array(STACK);
    this.uPhase = new Int8Array(STACK);
    this.hLo = new Int32Array(STACK);
    this.hHi = new Int32Array(STACK);
    /*
     * Where each side's pieces stand, so generating moves visits sixteen
     * squares rather than sixty-four: white's in the first half, black's in
     * the second, and `where` is each occupied square's place in its half.
     */
    this.list = new Int16Array(32);
    this.where = new Int8Array(128);
    this.size = new Int8Array(24);
  }
}

/* The first slot of a side's half of the piece list. */
function base(colour) {
  return colour === WHITE ? 0 : 16;
}

function listAdd(position, square, colour) {
  const at = position.size[colour]++;
  position.list[base(colour) + at] = square;
  position.where[square] = at;
}

function listRemove(position, square, colour) {
  const from = base(colour);
  const at = position.where[square];
  const last = --position.size[colour];
  const moved = position.list[from + last];
  position.list[from + at] = moved;
  position.where[moved] = at;
}

function listMove(position, from, to, colour) {
  const at = position.where[from];
  position.where[to] = at;
  position.list[base(colour) + at] = to;
}

function place(position, square, piece) {
  position.board[square] = piece;
  listAdd(position, square, piece & COLOUR);
  const at = piece * 128 + square;
  position.lo ^= Z_PIECE_LO[at];
  position.hi ^= Z_PIECE_HI[at];
  position.mg += SCORE_MG[at];
  position.eg += SCORE_EG[at];
  position.phase += PHASE[piece & 7];
  position.count[piece]++;
}

function lift(position, square, piece) {
  position.board[square] = 0;
  listRemove(position, square, piece & COLOUR);
  const at = piece * 128 + square;
  position.lo ^= Z_PIECE_LO[at];
  position.hi ^= Z_PIECE_HI[at];
  position.mg -= SCORE_MG[at];
  position.eg -= SCORE_EG[at];
  position.phase -= PHASE[piece & 7];
  position.count[piece]--;
}

/** A piece moving from one square to another, unchanged: one list slot, two hash keys, one score difference. */
function shift(position, from, to, piece) {
  position.board[from] = 0;
  position.board[to] = piece;
  listMove(position, from, to, piece & COLOUR);
  const a = piece * 128 + from;
  const b = piece * 128 + to;
  position.lo ^= Z_PIECE_LO[a] ^ Z_PIECE_LO[b];
  position.hi ^= Z_PIECE_HI[a] ^ Z_PIECE_HI[b];
  position.mg += SCORE_MG[b] - SCORE_MG[a];
  position.eg += SCORE_EG[b] - SCORE_EG[a];
}

/*
 * Which differences between two squares lie on a line a queen could move
 * along. A piece that was not on one with its own king cannot have been
 * shielding it, so moving it cannot expose the king - most moves need no
 * check for legality at all.
 */
const ALIGNED = new Int8Array(240);
for (const step of KING_STEPS) {
  for (let distance = 1; distance < 8; distance++) ALIGNED[step * distance + 119] = 1;
}

/*
 * What can attack along a difference between two squares, as bits by piece:
 * the 0x88 board's one real gift is that a difference names a direction and a
 * distance uniquely, so "could this piece reach that square" is one lookup and
 * only a slider's path is left to walk. `STEP_OF` is the direction to walk.
 */
const BIT_WHITE_PAWN = 1 << 1;
const BIT_BLACK_PAWN = 1 << 7;
const ATTACKERS = new Int16Array(240);
const STEP_OF = new Int8Array(240);
const PIECE_BIT = new Int16Array(24);
for (let type = KNIGHT; type <= KING; type++) {
  PIECE_BIT[WHITE | type] = 1 << type;
  PIECE_BIT[BLACK | type] = 1 << type;
}
PIECE_BIT[WHITE | PAWN] = BIT_WHITE_PAWN;
PIECE_BIT[BLACK | PAWN] = BIT_BLACK_PAWN;
for (const step of KNIGHT_STEPS) ATTACKERS[step + 119] |= 1 << KNIGHT;
for (const step of KING_STEPS) {
  const diagonal = step === 15 || step === 17 || step === -15 || step === -17;
  ATTACKERS[step + 119] |= 1 << KING;
  for (let distance = 1; distance < 8; distance++) {
    ATTACKERS[step * distance + 119] |= (1 << QUEEN) | (diagonal ? 1 << BISHOP : 1 << ROOK);
    STEP_OF[step * distance + 119] = step;
  }
}
/* A pawn attacks forward diagonally: white's up the board, black's down it. */
ATTACKERS[15 + 119] |= BIT_WHITE_PAWN;
ATTACKERS[17 + 119] |= BIT_WHITE_PAWN;
ATTACKERS[-15 + 119] |= BIT_BLACK_PAWN;
ATTACKERS[-17 + 119] |= BIT_BLACK_PAWN;
const SLIDERS = (1 << BISHOP) | (1 << ROOK) | (1 << QUEEN);

/** Whether `square` is attacked by any piece of colour `by`. */
function attacked(position, square, by) {
  const board = position.board;
  const list = position.list;
  const first = by === WHITE ? 0 : 16;
  const last = first + position.size[by];
  for (let i = first; i < last; i++) {
    const from = list[i];
    const bit = PIECE_BIT[board[from]] & ATTACKERS[square - from + 119];
    if (bit === 0) continue;
    if ((bit & SLIDERS) === 0) return true;
    const step = STEP_OF[square - from + 119];
    let at = from + step;
    while (at !== square && board[at] === 0) at += step;
    if (at === square) return true;
  }
  return false;
}

/**
 * Whether the move just made checks the side now to move: the piece that
 * moved, looking at the king, or a line it opened. Cheaper than asking
 * whether the king is attacked from anywhere, which is what lets every node
 * of the search know it is in check without looking.
 */
function givesCheck(position, move) {
  const board = position.board;
  const king = position.king[position.side];
  if ((move >>> 17) & (F_CASTLE | F_EN_PASSANT | F_PROMOTION)) {
    return attacked(position, king, position.side ^ COLOUR);
  }
  const to = (move >> 7) & 127;
  const bit = PIECE_BIT[board[to]] & ATTACKERS[king - to + 119];
  if (bit !== 0) {
    if ((bit & SLIDERS) === 0) return true;
    const step = STEP_OF[king - to + 119];
    let at = to + step;
    while (at !== king && board[at] === 0) at += step;
    if (at === king) return true;
  }
  if (ALIGNED[king - (move & 127) + 119] !== 0) return attacked(position, king, position.side ^ COLOUR);
  return false;
}

function inCheck(position) {
  return attacked(position, position.king[position.side], position.side ^ COLOUR);
}

function encode(from, to, promotion, flags) {
  return from | (to << 7) | (promotion << 14) | (flags << 17);
}

function moveFrom(move) {
  return move & 127;
}

function moveTo(move) {
  return (move >> 7) & 127;
}

function movePromotion(move) {
  return (move >> 14) & 7;
}

function moveFlags(move) {
  return move >>> 17;
}

/* Each square's knight and king targets on the board, so a step off the edge is never tried. */
const KNIGHT_TARGETS = [];
const KING_TARGETS = [];
for (let square = 0; square < 128; square++) {
  KNIGHT_TARGETS.push((square & 0x88) !== 0 ? [] : KNIGHT_STEPS.map((step) => square + step).filter((to) => (to & 0x88) === 0));
  KING_TARGETS.push((square & 0x88) !== 0 ? [] : KING_STEPS.map((step) => square + step).filter((to) => (to & 0x88) === 0));
}

const CAPTURE = F_CAPTURE << 17;
const DOUBLE = F_DOUBLE << 17;

/**
 * Every pseudo-legal move for the side to move, written into `out` from `n`;
 * answers where the list now ends. Without `quiet` only captures and queen
 * promotions, which is what the quiescence search looks at.
 *
 * Written for statements rather than for looks: the sandbox counts every one,
 * and this is the function every node of the search runs.
 */
function generate(position, out, n, quiet) {
  const board = position.board;
  const us = position.side;
  const them = us ^ COLOUR;
  const forward = us === WHITE ? 16 : -16;
  const homeRank = us === WHITE ? 1 : 6;
  const lastRank = us === WHITE ? 6 : 1;
  const list = position.list;
  const first = us === WHITE ? 0 : 16;
  const last = first + position.size[us];
  for (let i = first; i < last; i++) {
    const from = list[i];
    const type = board[from] & 7;
    if (type === PAWN) {
      const promoting = from >> 4 === lastRank;
      const ahead = from + forward;
      if (board[ahead] === 0) {
        if (promoting) {
          out[n++] = encode(from, ahead, QUEEN, F_PROMOTION);
          if (quiet) {
            out[n++] = encode(from, ahead, KNIGHT, F_PROMOTION);
            out[n++] = encode(from, ahead, ROOK, F_PROMOTION);
            out[n++] = encode(from, ahead, BISHOP, F_PROMOTION);
          }
        } else if (quiet) {
          out[n++] = from | (ahead << 7);
          if (from >> 4 === homeRank && board[ahead + forward] === 0) out[n++] = from | ((ahead + forward) << 7) | DOUBLE;
        }
      }
      for (let to = ahead - 1; to <= ahead + 1; to += 2) {
        if ((to & 0x88) !== 0) continue;
        if ((board[to] & them) !== 0) {
          if (promoting) {
            out[n++] = encode(from, to, QUEEN, F_CAPTURE | F_PROMOTION);
            out[n++] = encode(from, to, KNIGHT, F_CAPTURE | F_PROMOTION);
            out[n++] = encode(from, to, ROOK, F_CAPTURE | F_PROMOTION);
            out[n++] = encode(from, to, BISHOP, F_CAPTURE | F_PROMOTION);
          } else {
            out[n++] = from | (to << 7) | CAPTURE;
          }
        } else if (to === position.ep) {
          out[n++] = encode(from, to, 0, F_CAPTURE | F_EN_PASSANT);
        }
      }
    } else if (type === KNIGHT || type === KING) {
      const targets = type === KNIGHT ? KNIGHT_TARGETS[from] : KING_TARGETS[from];
      for (let t = 0; t < targets.length; t++) {
        const to = targets[t];
        const target = board[to];
        if (target === 0) {
          if (quiet) out[n++] = from | (to << 7);
        } else if ((target & them) !== 0) {
          out[n++] = from | (to << 7) | CAPTURE;
        }
      }
    } else {
      const start = type === BISHOP ? 4 : 0;
      const end = type === ROOK ? 4 : 8;
      for (let s = start; s < end; s++) {
        const step = KING_STEPS[s];
        let to = from + step;
        if (quiet) {
          while ((to & 0x88) === 0 && board[to] === 0) {
            out[n++] = from | (to << 7);
            to += step;
          }
        } else {
          while ((to & 0x88) === 0 && board[to] === 0) to += step;
        }
        if ((to & 0x88) === 0 && (board[to] & them) !== 0) out[n++] = from | (to << 7) | CAPTURE;
      }
    }
  }
  if (quiet && position.castle !== 0) {
    if (us === WHITE) {
      if ((position.castle & WK) !== 0 && board[5] === 0 && board[6] === 0 &&
          !attacked(position, 4, them) && !attacked(position, 5, them)) {
        out[n++] = encode(4, 6, 0, F_CASTLE);
      }
      if ((position.castle & WQ) !== 0 && board[3] === 0 && board[2] === 0 && board[1] === 0 &&
          !attacked(position, 4, them) && !attacked(position, 3, them)) {
        out[n++] = encode(4, 2, 0, F_CASTLE);
      }
    } else {
      if ((position.castle & BK) !== 0 && board[117] === 0 && board[118] === 0 &&
          !attacked(position, 116, them) && !attacked(position, 117, them)) {
        out[n++] = encode(116, 118, 0, F_CASTLE);
      }
      if ((position.castle & BQ) !== 0 && board[115] === 0 && board[114] === 0 && board[113] === 0 &&
          !attacked(position, 116, them) && !attacked(position, 115, them)) {
        out[n++] = encode(116, 114, 0, F_CASTLE);
      }
    }
  }
  return n;
}

/**
 * Plays a move. Answers whether it was legal - whether the side that moved
 * left its own king out of check; the move is made either way, and an illegal
 * one has to be taken back with `unmake`.
 *
 * `checked` is whether the mover was in check before it, where the caller
 * knows: then a move by a piece not lined up with its own king is legal
 * without looking. Left out, every move is looked at.
 */
function make(position, move, checked) {
  const board = position.board;
  const ply = position.ply;
  const from = move & 127;
  const to = (move >> 7) & 127;
  const flags = move >>> 17;
  const piece = board[from];
  const us = position.side;
  const them = us ^ COLOUR;

  position.uMove[ply] = move;
  position.uCastle[ply] = position.castle;
  position.uEp[ply] = position.ep;
  position.uHalf[ply] = position.half;
  position.uFull[ply] = position.full;
  position.uMg[ply] = position.mg;
  position.uEg[ply] = position.eg;
  position.uPhase[ply] = position.phase;
  position.hLo[ply] = position.lo;
  position.hHi[ply] = position.hi;

  if (position.ep >= 0) {
    position.lo ^= Z_EP_LO[position.ep & 7];
    position.hi ^= Z_EP_HI[position.ep & 7];
    position.ep = -1;
  }

  let captured = 0;
  if ((flags & F_EN_PASSANT) !== 0) {
    const taken = to - (us === WHITE ? 16 : -16);
    captured = board[taken];
    lift(position, taken, captured);
  } else if (board[to] !== 0) {
    captured = board[to];
    lift(position, to, captured);
  }
  position.uCaptured[ply] = captured;

  const promotion = (move >> 14) & 7;
  if (promotion !== 0) {
    lift(position, from, piece);
    place(position, to, us | promotion);
  } else {
    shift(position, from, to, piece);
  }

  if ((flags & F_CASTLE) !== 0) {
    if (to === 6) shift(position, 7, 5, us | ROOK);
    else if (to === 2) shift(position, 0, 3, us | ROOK);
    else if (to === 118) shift(position, 119, 117, us | ROOK);
    else shift(position, 112, 115, us | ROOK);
  }
  const king = (piece & 7) === KING;
  if (king) {
    position.king[us] = to;
  }

  const rights = position.castle & CASTLE_KEPT[from] & CASTLE_KEPT[to];
  if (rights !== position.castle) {
    position.lo ^= Z_CASTLE_LO[position.castle] ^ Z_CASTLE_LO[rights];
    position.hi ^= Z_CASTLE_HI[position.castle] ^ Z_CASTLE_HI[rights];
    position.castle = rights;
  }

  /*
   * The en-passant square only where a pawn could take on it: two positions
   * that differ only in a capture nobody can make are the same position, for
   * the repetition rule and for the FEN.
   */
  if ((flags & F_DOUBLE) !== 0) {
    const enemyPawn = them | PAWN;
    if ((((to + 1) & 0x88) === 0 && board[to + 1] === enemyPawn) ||
        (((to - 1) & 0x88) === 0 && board[to - 1] === enemyPawn)) {
      position.ep = (from + to) >> 1;
      position.lo ^= Z_EP_LO[position.ep & 7];
      position.hi ^= Z_EP_HI[position.ep & 7];
    }
  }

  position.half = (piece & 7) === PAWN || captured !== 0 ? 0 : position.half + 1;
  if (us === BLACK) position.full++;
  position.side = them;
  position.lo ^= Z_SIDE_LO;
  position.hi ^= Z_SIDE_HI;
  position.ply = ply + 1;
  if (checked === false && !king && (flags & F_EN_PASSANT) === 0 && ALIGNED[from - position.king[us] + 119] === 0) {
    return true;
  }
  return !attacked(position, position.king[us], them);
}

function unmake(position) {
  const ply = --position.ply;
  const board = position.board;
  const move = position.uMove[ply];
  const from = move & 127;
  const to = (move >> 7) & 127;
  const flags = move >>> 17;
  const them = position.side;
  const us = them ^ COLOUR;
  const captured = position.uCaptured[ply];
  const moved = board[to];
  const piece = (move >> 14) & 7 ? (us | PAWN) : moved;

  if (piece !== moved) {
    position.count[moved]--;
    position.count[piece]++;
  }
  board[to] = 0;
  board[from] = piece;
  listMove(position, to, from, us);
  if (captured !== 0) {
    position.count[captured]++;
    const square = (flags & F_EN_PASSANT) !== 0 ? to - (us === WHITE ? 16 : -16) : to;
    board[square] = captured;
    listAdd(position, square, them);
  }
  if ((flags & F_CASTLE) !== 0) {
    let rookFrom;
    let rookTo;
    if (to === 6) { rookFrom = 7; rookTo = 5; }
    else if (to === 2) { rookFrom = 0; rookTo = 3; }
    else if (to === 118) { rookFrom = 119; rookTo = 117; }
    else { rookFrom = 112; rookTo = 115; }
    board[rookFrom] = us | ROOK;
    board[rookTo] = 0;
    listMove(position, rookTo, rookFrom, us);
  }
  if ((piece & 7) === KING) {
    position.king[us] = from;
  }
  position.side = us;
  position.castle = position.uCastle[ply];
  position.ep = position.uEp[ply];
  position.half = position.uHalf[ply];
  position.full = position.uFull[ply];
  position.mg = position.uMg[ply];
  position.eg = position.uEg[ply];
  position.phase = position.uPhase[ply];
  position.lo = position.hLo[ply];
  position.hi = position.hHi[ply];
}

/** Passes the move to the other side, for the null-move search. */
function makeNull(position) {
  const ply = position.ply;
  position.uMove[ply] = 0;
  position.uEp[ply] = position.ep;
  position.uHalf[ply] = position.half;
  position.hLo[ply] = position.lo;
  position.hHi[ply] = position.hi;
  if (position.ep >= 0) {
    position.lo ^= Z_EP_LO[position.ep & 7];
    position.hi ^= Z_EP_HI[position.ep & 7];
    position.ep = -1;
  }
  /* A pass is irreversible as far as repetition goes: nothing before it is looked at. */
  position.half = 0;
  position.side ^= COLOUR;
  position.lo ^= Z_SIDE_LO;
  position.hi ^= Z_SIDE_HI;
  position.ply = ply + 1;
}

function unmakeNull(position) {
  const ply = --position.ply;
  position.side ^= COLOUR;
  position.ep = position.uEp[ply];
  position.half = position.uHalf[ply];
  position.lo = position.hLo[ply];
  position.hi = position.hHi[ply];
}

/** The legal moves, as numbers. */
function legalMoves(position) {
  const list = new Int32Array(256);
  const n = generate(position, list, 0, true);
  const checked = inCheck(position);
  const legal = [];
  for (let i = 0; i < n; i++) {
    if (make(position, list[i], checked)) legal.push(list[i]);
    unmake(position);
  }
  return legal;
}

function hasLegalMove(position) {
  const list = new Int32Array(256);
  const n = generate(position, list, 0, true);
  const checked = inCheck(position);
  for (let i = 0; i < n; i++) {
    const legal = make(position, list[i], checked);
    unmake(position);
    if (legal) return true;
  }
  return false;
}

/** Counts the leaf positions `depth` moves deep - the standard check of a move generator. */
function perft(position, depth) {
  if (depth === 0) return 1;
  const list = new Int32Array(256);
  const n = generate(position, list, 0, true);
  const checked = inCheck(position);
  let total = 0;
  for (let i = 0; i < n; i++) {
    if (make(position, list[i], checked)) {
      total += depth === 1 ? 1 : perft(position, depth - 1);
    }
    unmake(position);
  }
  return total;
}

/**
 * Whether neither side has anything left to mate with: bare kings, a lone
 * minor piece, or bishops all on squares of one colour.
 */
function insufficientMaterial(position) {
  const c = position.count;
  if (c[WHITE | PAWN] + c[BLACK | PAWN] + c[WHITE | ROOK] + c[BLACK | ROOK] + c[WHITE | QUEEN] + c[BLACK | QUEEN] > 0) {
    return false;
  }
  const knights = c[WHITE | KNIGHT] + c[BLACK | KNIGHT];
  const bishops = c[WHITE | BISHOP] + c[BLACK | BISHOP];
  if (knights + bishops <= 1) return true;
  if (knights > 0) return false;
  /* Only bishops: a draw when every one of them stands on the same colour. */
  let light = 0;
  let dark = 0;
  for (const square of SQUARES) {
    if ((position.board[square] & 7) === BISHOP) {
      if (((square >> 4) + (square & 7)) % 2 === 0) dark++;
      else light++;
    }
  }
  return light === 0 || dark === 0;
}

/** How many times the current position has stood on the board, this time included. */
function occurrences(position) {
  let seen = 1;
  const oldest = Math.max(0, position.ply - position.half);
  for (let at = position.ply - 2; at >= oldest; at -= 2) {
    if (position.hLo[at] === position.lo && position.hHi[at] === position.hi) seen++;
  }
  return seen;
}

/* ------------------------------------------------------------------------ */
/* FEN                                                                       */
/* ------------------------------------------------------------------------ */

const FEN_PIECES = { p: PAWN, n: KNIGHT, b: BISHOP, r: ROOK, q: QUEEN, k: KING };

/**
 * A position from a FEN, checked: one king each, no pawn on the first or
 * last rank, the side not to move not in check. Castling rights a position
 * cannot have - no king or no rook where they start - are dropped rather
 * than refused, because hand-written FENs get them wrong all the time.
 */
function fromFen(fen) {
  if (typeof fen !== 'string') throw new Error('a FEN has to be text');
  const fields = fen.trim().split(/\s+/);
  if (fields.length < 1 || fields[0] === '') throw new Error('the FEN is empty');
  const rows = fields[0].split('/');
  if (rows.length !== 8) {
    throw new Error(`"${fen}" is not a FEN: its board has ${rows.length} ranks, not 8`);
  }
  const position = new Position();
  for (let row = 0; row < 8; row++) {
    const rank = 7 - row;
    let file = 0;
    for (const char of rows[row]) {
      if (char >= '1' && char <= '8') {
        file += Number(char);
        continue;
      }
      const type = FEN_PIECES[char.toLowerCase()];
      if (type === undefined) {
        throw new Error(`"${fen}" is not a FEN: "${char}" is not a piece`);
      }
      if (file > 7) {
        throw new Error(`"${fen}" is not a FEN: rank ${rank + 1} has more than 8 squares`);
      }
      const colour = char === char.toUpperCase() ? WHITE : BLACK;
      place(position, rank * 16 + file, colour | type);
      if (type === KING) position.king[colour] = rank * 16 + file;
      file++;
    }
    if (file !== 8) {
      throw new Error(`"${fen}" is not a FEN: rank ${rank + 1} has ${file} squares, not 8`);
    }
  }
  const side = (fields[1] || 'w').toLowerCase();
  if (side !== 'w' && side !== 'b') {
    throw new Error(`"${fen}" is not a FEN: "${fields[1]}" should say whose move it is, w or b`);
  }
  position.side = side === 'w' ? WHITE : BLACK;

  if (position.count[WHITE | KING] !== 1 || position.count[BLACK | KING] !== 1) {
    throw new Error(`the position has ${position.count[WHITE | KING]} white and ${position.count[BLACK | KING]} black kings - it needs one each`);
  }
  for (let file = 0; file < 8; file++) {
    if ((position.board[file] & 7) === PAWN || (position.board[112 + file] & 7) === PAWN) {
      throw new Error('the position has a pawn on the first or the last rank, where none can stand');
    }
  }

  let rights = 0;
  const castling = fields[2] || '-';
  if (castling !== '-') {
    for (const char of castling) {
      if (char === 'K') rights |= WK;
      else if (char === 'Q') rights |= WQ;
      else if (char === 'k') rights |= BK;
      else if (char === 'q') rights |= BQ;
      else throw new Error(`"${fen}" is not a FEN: "${castling}" is not castling rights`);
    }
  }
  const board = position.board;
  if (board[4] !== (WHITE | KING)) rights &= ~(WK | WQ);
  if (board[7] !== (WHITE | ROOK)) rights &= ~WK;
  if (board[0] !== (WHITE | ROOK)) rights &= ~WQ;
  if (board[116] !== (BLACK | KING)) rights &= ~(BK | BQ);
  if (board[119] !== (BLACK | ROOK)) rights &= ~BK;
  if (board[112] !== (BLACK | ROOK)) rights &= ~BQ;
  position.castle = rights;
  position.lo ^= Z_CASTLE_LO[rights];
  position.hi ^= Z_CASTLE_HI[rights];

  const passant = fields[3] || '-';
  if (passant !== '-') {
    const square = squareAt(passant);
    if (square < 0) throw new Error(`"${fen}" is not a FEN: "${passant}" is not an en-passant square`);
    /* Kept only where it means something: behind a pawn that just moved two, with a pawn beside it to take. */
    const pushed = square + (position.side === WHITE ? -16 : 16);
    const mover = position.side === WHITE ? BLACK : WHITE;
    const takers = position.side | PAWN;
    const rankOk = (square >> 4) === (position.side === WHITE ? 5 : 2);
    if (rankOk && board[pushed] === (mover | PAWN) && board[square] === 0 &&
        ((((pushed + 1) & 0x88) === 0 && board[pushed + 1] === takers) || (((pushed - 1) & 0x88) === 0 && board[pushed - 1] === takers))) {
      position.ep = square;
      position.lo ^= Z_EP_LO[square & 7];
      position.hi ^= Z_EP_HI[square & 7];
    }
  }
  /* Clamped: a counter is kept in a typed array to be unmade, and a FEN can say any number at all. */
  position.half = Math.min(MOST_COUNTER, Math.max(0, Math.floor(Number(fields[4] || 0)) || 0));
  position.full = Math.min(MOST_COUNTER, Math.max(1, Math.floor(Number(fields[5] || 1)) || 1));
  if (position.side === BLACK) {
    position.lo ^= Z_SIDE_LO;
    position.hi ^= Z_SIDE_HI;
  }
  if (attacked(position, position.king[position.side ^ COLOUR], position.side)) {
    throw new Error(`the position cannot happen: ${colourName(position.side ^ COLOUR)} is in check with ${colourName(position.side)} to move`);
  }
  return position;
}

function toFen(position) {
  const rows = [];
  for (let rank = 7; rank >= 0; rank--) {
    let row = '';
    let empty = 0;
    for (let file = 0; file < 8; file++) {
      const piece = position.board[rank * 16 + file];
      if (piece === 0) {
        empty++;
        continue;
      }
      if (empty > 0) row += String(empty);
      empty = 0;
      const letter = LETTERS[piece & 7];
      row += (piece & WHITE) !== 0 ? letter : letter.toLowerCase();
    }
    if (empty > 0) row += String(empty);
    rows.push(row);
  }
  let rights = '';
  if (position.castle & WK) rights += 'K';
  if (position.castle & WQ) rights += 'Q';
  if (position.castle & BK) rights += 'k';
  if (position.castle & BQ) rights += 'q';
  return [
    rows.join('/'),
    position.side === WHITE ? 'w' : 'b',
    rights || '-',
    position.ep >= 0 ? squareName(position.ep) : '-',
    String(position.half),
    String(position.full),
  ].join(' ');
}

/* ------------------------------------------------------------------------ */
/* Notation                                                                  */
/* ------------------------------------------------------------------------ */

function uciOf(move) {
  const promotion = movePromotion(move);
  return squareName(moveFrom(move)) + squareName(moveTo(move)) + (promotion ? LETTERS[promotion].toLowerCase() : '');
}

/** The move in standard algebraic notation, check and mate marks included. `legal` is the position's legal moves. */
function sanOf(position, move, legal) {
  const from = moveFrom(move);
  const to = moveTo(move);
  const flags = moveFlags(move);
  const type = position.board[from] & 7;
  let text;
  if ((flags & F_CASTLE) !== 0) {
    text = (to & 7) === 6 ? 'O-O' : 'O-O-O';
  } else if (type === PAWN) {
    text = (flags & F_CAPTURE) !== 0 ? `${'abcdefgh'[from & 7]}x${squareName(to)}` : squareName(to);
    const promotion = movePromotion(move);
    if (promotion !== 0) text += `=${LETTERS[promotion]}`;
  } else {
    let sameFile = false;
    let sameRank = false;
    let ambiguous = false;
    for (const other of legal) {
      if (other === move || moveTo(other) !== to || moveFrom(other) === from) continue;
      if ((position.board[moveFrom(other)] & 7) !== type) continue;
      ambiguous = true;
      if ((moveFrom(other) & 7) === (from & 7)) sameFile = true;
      if ((moveFrom(other) >> 4) === (from >> 4)) sameRank = true;
    }
    let disambiguation = '';
    if (ambiguous) {
      if (!sameFile) disambiguation = 'abcdefgh'[from & 7];
      else if (!sameRank) disambiguation = String((from >> 4) + 1);
      else disambiguation = squareName(from);
    }
    text = LETTERS[type] + disambiguation + ((flags & F_CAPTURE) !== 0 ? 'x' : '') + squareName(to);
  }
  make(position, move);
  if (inCheck(position)) {
    text += hasLegalMove(position) ? '+' : '#';
  }
  unmake(position);
  return text;
}

/** The largest half-move or full-move number a FEN is read with; far past any game, well inside an Int32Array. */
const MOST_COUNTER = 1000000;

/* Piece letters as people write them in other languages, and as figurines. */
const FIGURINES = {
  '♔': 'K', '♚': 'K', '♕': 'Q', '♛': 'Q', '♖': 'R', '♜': 'R',
  '♗': 'B', '♝': 'B', '♘': 'N', '♞': 'N', '♙': '', '♟': '',
};

/**
 * Finds the legal move a person meant, however they wrote it: SAN (`Nf3`,
 * `exd5`, `e8=Q`, `O-O`), long algebraic (`Ng1-f3`, `e7xd8Q`), UCI (`g1f3`,
 * `e7e8q`), with or without check marks, annotations and figurines, and
 * castling as the king's two-square move or as the king taking its rook.
 *
 * Answers `{ move }`, or `{ problem }` saying what was wrong in words a
 * person can act on - ambiguous between two pieces, not a move at all, or a
 * move the rules forbid here and why.
 */
function parseMove(position, written, legal) {
  if (typeof written !== 'string' || written.trim() === '') {
    return { problem: 'no move was given' };
  }
  let text = written.trim();
  for (const [figurine, letter] of Object.entries(FIGURINES)) {
    text = text.split(figurine).join(letter);
  }
  text = text
    .replace(/\uFE0F|\uFE0E/g, '')
    .replace(/^\s*\d+\s*\.+\s*/, '')
    .replace(/[+#!?]+$/g, '')
    .replace(/\s*(e\.?p\.?)$/i, '')
    .replace(/\.+$/, '')
    .replace(/[+#!?]+$/g, '')
    .replace(/\s+/g, '')
    /* a8(Q) and a8/Q are a promotion to a queen, as a8=Q is. */
    .replace(/[(/]([QRBNqrbn])\)?$/, '=$1');

  /* Castling, in every way it is written. */
  const castling = text.replace(/0/g, 'O').toUpperCase();
  if (castling === 'O-O' || castling === 'OO' || castling === 'O-O-O' || castling === 'OOO') {
    const long = castling.length > 3 || castling === 'O-O-O';
    const found = legal.find((move) => (moveFlags(move) & F_CASTLE) !== 0 && ((moveTo(move) & 7) === 2) === long);
    if (found !== undefined) return { move: found };
    return { problem: `${long ? 'castling long' : 'castling short'} is not allowed here: ${whyNoCastling(position, long)}` };
  }

  /* UCI and long algebraic: two squares, and a promotion. */
  /* Squares in capitals too - E2E4 - which cannot be confused with a piece once both squares are there. */
  const long = /^([KQRBNP]?)([a-hA-H][1-8])[-x:]?([a-hA-H][1-8])=?([qrbnQRBN]?)$/.exec(text);
  if (long !== null) {
    long[2] = long[2].toLowerCase();
    long[3] = long[3].toLowerCase();
    const from = squareAt(long[2]);
    let to = squareAt(long[3]);
    const promotion = long[4] ? FEN_PIECES[long[4].toLowerCase()] : 0;
    /* The king onto its own rook is how some programs write castling. */
    const own = position.board[from];
    if ((own & 7) === KING && (position.board[to] & COLOUR) === (own & COLOUR) && (position.board[to] & 7) === ROOK) {
      to = (to & 7) === 7 ? from + 2 : from - 2;
    }
    const found = legal.find((move) => moveFrom(move) === from && moveTo(move) === to && movePromotion(move) === promotion);
    if (found !== undefined) return { move: found };
    const promotions = legal.filter((move) => moveFrom(move) === from && moveTo(move) === to && movePromotion(move) !== 0);
    if (promotions.length > 0 && promotion === 0) {
      return { problem: `${long[2]}${long[3]} promotes: say to what, like ${long[2]}${long[3]}q for a queen` };
    }
    return { problem: whyNot(position, from, to, legal, written) };
  }

  /* SAN - with a piece letter typed in lower case taken as meant, except b, which is a file. */
  if (/^[nrqk][a-h1-8x]/.test(text)) text = text[0].toUpperCase() + text.slice(1);
  /* Pe4 and Pxd5: a pawn named, which SAN leaves unsaid. */
  if (/^P[a-hx]/.test(text)) text = text.slice(1);
  const san = /^([KQRBN]?)([a-h]?)([1-8]?)[x:]?([a-h][1-8])(?:=?([QRBNqrbn]))?$/.exec(text);
  if (san === null) {
    return { problem: `"${written}" is not a move I can read - write it like e4, Nf3, exd5, O-O, e8=Q, or as two squares like g1f3` };
  }
  const type = san[1] ? FEN_PIECES[san[1].toLowerCase()] : PAWN;
  const fromFile = san[2] ? san[2].charCodeAt(0) - 97 : -1;
  const fromRank = san[3] ? Number(san[3]) - 1 : -1;
  const to = squareAt(san[4]);
  const promotion = san[5] ? FEN_PIECES[san[5].toLowerCase()] : 0;
  const matches = legal.filter((move) => {
    const from = moveFrom(move);
    if (moveTo(move) !== to || (position.board[from] & 7) !== type) return false;
    if (fromFile >= 0 && (from & 7) !== fromFile) return false;
    if (fromRank >= 0 && (from >> 4) !== fromRank) return false;
    if (type === PAWN && movePromotion(move) !== promotion) return false;
    return true;
  });
  if (matches.length === 1) return { move: matches[0] };
  if (matches.length > 1) {
    const choices = matches.map((move) => sanOf(position, move, legal)).join(' or ');
    return { problem: `"${written}" could be more than one move - ${choices}` };
  }
  if (type === PAWN && promotion === 0 && legal.some((move) => moveTo(move) === to && movePromotion(move) !== 0)) {
    return { problem: `a pawn reaching ${san[4]} promotes: say to what, like ${san[4]}=Q` };
  }
  /* Nothing matched: say why in the terms of the piece that was meant. */
  const pieces = [];
  for (const square of SQUARES) {
    const piece = position.board[square];
    if ((piece & position.side) !== 0 && (piece & 7) === type &&
        (fromFile < 0 || (square & 7) === fromFile) && (fromRank < 0 || (square >> 4) === fromRank)) {
      pieces.push(square);
    }
  }
  if (pieces.length === 0) {
    return { problem: `${colourName(position.side)} has no ${NAMES[type]} that could play ${written}` };
  }
  return { problem: whyNot(position, pieces.length === 1 ? pieces[0] : -1, to, legal, written, type) };
}

/** Why a move from one square to another is not legal, as a person would be told. */
function whyNot(position, from, to, legal, written, type) {
  const prefix = `${written} is not legal here`;
  if (from >= 0) {
    const piece = position.board[from];
    if (piece === 0) return `${prefix}: there is no piece on ${squareName(from)}`;
    if ((piece & position.side) === 0) {
      return `${prefix}: the ${NAMES[piece & 7]} on ${squareName(from)} is ${colourName(piece & COLOUR)}'s, and it is ${colourName(position.side)} to move`;
    }
  }
  if (to >= 0 && (position.board[to] & position.side) !== 0) {
    return `${prefix}: ${squareName(to)} holds ${colourName(position.side)}'s own ${NAMES[position.board[to] & 7]}`;
  }
  /* A move the piece could make if it were not for the king. */
  const list = new Int32Array(256);
  const n = generate(position, list, 0, true);
  for (let i = 0; i < n; i++) {
    const move = list[i];
    if (moveTo(move) !== to) continue;
    if (from >= 0 && moveFrom(move) !== from) continue;
    if (from < 0 && type !== undefined && (position.board[moveFrom(move)] & 7) !== type) continue;
    if (legal.includes(move)) continue;
    if (inCheck(position)) return `${prefix}: ${colourName(position.side)} is in check, and that does not get out of it`;
    return `${prefix}: it would leave ${colourName(position.side)}'s king in check`;
  }
  if (inCheck(position)) return `${prefix}: ${colourName(position.side)} is in check and has to deal with that first`;
  if (from >= 0) return `${prefix}: the ${NAMES[position.board[from] & 7]} on ${squareName(from)} cannot reach ${squareName(to)}`;
  return `${prefix}: no ${colourName(position.side)} ${NAMES[type] || 'piece'} can reach ${squareName(to)}`;
}

function whyNoCastling(position, long) {
  const right = position.side === WHITE ? (long ? WQ : WK) : (long ? BQ : BK);
  if ((position.castle & right) === 0) {
    return `${colourName(position.side)} has lost the right to - the king or that rook has moved`;
  }
  if (inCheck(position)) return 'you cannot castle out of check';
  const home = position.side === WHITE ? 0 : 112;
  const between = long ? [home + 1, home + 2, home + 3] : [home + 5, home + 6];
  if (between.some((square) => position.board[square] !== 0)) {
    return 'there are pieces between the king and the rook';
  }
  return 'the king would pass through or land on an attacked square';
}

/* ------------------------------------------------------------------------ */
/* Games, and PGN                                                            */
/* ------------------------------------------------------------------------ */

/**
 * A game: the position it started from, the moves since, and the PGN tags.
 * `position` is the position the moves reached, with every earlier one's
 * hash behind it - which is what the repetition rule reads.
 */
class Game {
  constructor(startFen, tags) {
    this.startFen = startFen;
    this.position = fromFen(startFen);
    this.moves = [];
    this.sans = [];
    this.tags = tags || {};
    /* What reading the game back cost, in the search's unit of work - which the search then has less of. */
    this.cost = 0;
  }

  play(move, san) {
    if (this.moves.length >= MOST_PLIES) {
      throw new Error(`this game has reached ${MOST_PLIES} half-moves, the most kept`);
    }
    make(this.position, move);
    this.moves.push(move);
    this.sans.push(san);
  }

  takeBack() {
    unmake(this.position);
    this.moves.pop();
    this.sans.pop();
  }
}

/** Where a position stands: on, or over and why. */
function statusOf(game) {
  const position = game.position;
  const checked = inCheck(position);
  const any = hasLegalMove(position);
  const mover = colourName(position.side);
  const other = colourName(position.side ^ COLOUR);
  if (!any && checked) {
    return { status: 'checkmate', result: position.side === WHITE ? '0-1' : '1-0', reason: `${mover} is checkmated - ${other} wins`, check: true };
  }
  if (!any) {
    return { status: 'stalemate', result: '1/2-1/2', reason: `${mover} has no legal move and is not in check: stalemate, a draw`, check: false };
  }
  if (insufficientMaterial(position)) {
    return { status: 'draw', result: '1/2-1/2', reason: 'neither side has enough material left to checkmate: a draw', check: checked };
  }
  if (occurrences(position) >= 3) {
    return { status: 'draw', result: '1/2-1/2', reason: 'the same position has now stood three times: a draw by repetition', check: checked };
  }
  if (position.half >= 100) {
    return { status: 'draw', result: '1/2-1/2', reason: 'fifty moves each without a capture or a pawn move: a draw by the fifty-move rule', check: checked };
  }
  const ended = game.tags.Result;
  if (ended === '1-0' || ended === '0-1' || ended === '1/2-1/2') {
    return { status: 'ended', result: ended, reason: game.tags.Termination || `the game was ended ${ended}`, check: checked };
  }
  return { status: 'playing', result: '*', reason: '', check: checked };
}

const TAG_ORDER = ['Event', 'Site', 'Date', 'Round', 'White', 'Black', 'Result'];

function escapeTag(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]+/g, ' ');
}

/** The game as PGN: the seven tags, the start position where it is not the usual one, and the moves wrapped at 80. */
function toPgn(game) {
  const status = statusOf(game);
  const tags = { Event: 'Casual game', Site: 'Orknux', Date: '????.??.??', Round: '-', White: '?', Black: '?', ...game.tags };
  tags.Result = status.result;
  if (game.startFen !== START) {
    tags.SetUp = '1';
    tags.FEN = game.startFen;
  } else {
    delete tags.SetUp;
    delete tags.FEN;
  }
  const lines = [];
  for (const name of TAG_ORDER) lines.push(`[${name} "${escapeTag(tags[name])}"]`);
  for (const [name, value] of Object.entries(tags)) {
    if (!TAG_ORDER.includes(name) && /^[A-Za-z0-9_]+$/.test(name)) lines.push(`[${name} "${escapeTag(value)}"]`);
  }
  const start = fromFen(game.startFen);
  let number = start.full;
  let white = start.side === WHITE;
  const words = [];
  game.sans.forEach((san, index) => {
    if (white) words.push(`${number}.`);
    else if (index === 0) words.push(`${number}...`);
    words.push(san);
    if (!white) number++;
    white = !white;
  });
  words.push(status.result);
  const text = [];
  let line = '';
  for (const word of words) {
    if (line.length > 0 && line.length + 1 + word.length > 80) {
      text.push(line);
      line = word;
    } else {
      line = line.length > 0 ? `${line} ${word}` : word;
    }
  }
  if (line.length > 0) text.push(line);
  return `${lines.join('\n')}\n\n${text.join('\n')}`;
}

/** The movetext with comments, variations, annotations and numbers taken out: just the moves, and a result if there is one. */
function movetextTokens(movetext) {
  let plain = '';
  let depth = 0;
  for (let i = 0; i < movetext.length; i++) {
    const char = movetext[i];
    if (char === '{') {
      const end = movetext.indexOf('}', i);
      i = end < 0 ? movetext.length : end;
      plain += ' ';
      continue;
    }
    if (char === ';') {
      const end = movetext.indexOf('\n', i);
      i = end < 0 ? movetext.length : end;
      plain += ' ';
      continue;
    }
    if (char === '(') {
      depth++;
      continue;
    }
    if (char === ')') {
      depth = Math.max(0, depth - 1);
      plain += ' ';
      continue;
    }
    if (depth === 0) plain += char;
  }
  return plain
    .replace(/\$\d+/g, ' ')
    .replace(/\d+\s*\.(\s*\.\.)?/g, ' ')
    .split(/\s+/)
    .filter((token) => token.length > 0 && token !== '..' && token !== '...');
}

const RESULTS = ['1-0', '0-1', '1/2-1/2', '½-½', '*'];

/**
 * A game from PGN - or a FEN, which is a game with no moves yet. Only the
 * first game of a file and only its main line; a move that is not legal stops
 * the reading with the move's number and what was wrong with it.
 */
function readGame(text) {
  if (typeof text !== 'string' || text.trim() === '') throw new Error('there is no game: the PGN or FEN is empty');
  const trimmed = text.trim();
  if (/^[1-8pnbrqkPNBRQK]+(\/[1-8pnbrqkPNBRQK]+){7}(\s|$)/.test(trimmed)) {
    return new Game(normaliseFen(trimmed), {});
  }
  const tags = {};
  const tagPattern = /\[\s*([A-Za-z0-9_]+)\s+"((?:[^"\\]|\\.)*)"\s*\]/g;
  let lastTag = 0;
  let found;
  /* Tags are the lines before the moves; a second game's tags are not read. */
  while ((found = tagPattern.exec(trimmed)) !== null) {
    const between = trimmed.slice(lastTag, found.index);
    if (lastTag > 0 && /[^\s]/.test(between)) break;
    if (!(found[1] in tags)) tags[found[1]] = found[2].replace(/\\(.)/g, '$1');
    lastTag = tagPattern.lastIndex;
  }
  const tokens = movetextTokens(trimmed.slice(lastTag));
  const startFen = typeof tags.FEN === 'string' && tags.FEN.trim() !== '' ? normaliseFen(tags.FEN) : START;
  delete tags.FEN;
  delete tags.SetUp;
  const declared = tags.Result;
  delete tags.Result;
  const game = new Game(startFen, tags);
  for (const token of tokens) {
    if (RESULTS.includes(token)) break;
    if (statusOf(game).status !== 'playing') {
      throw new Error(`the PGN goes on after the game ended (${statusOf(game).reason}), at "${token}"`);
    }
    const legal = legalMoves(game.position);
    const parsed = parseMove(game.position, token, legal);
    if (parsed.move === undefined) {
      const number = game.position.full;
      const dots = game.position.side === WHITE ? '.' : '...';
      throw new Error(`move ${number}${dots} ${token} in the PGN cannot be played: ${parsed.problem}`);
    }
    game.play(parsed.move, sanOf(game.position, parsed.move, legal));
  }
  game.cost = game.moves.length * WORK_READ;
  /* A game the PGN says was decided by something other than the board - a resignation, an agreement - stays decided. */
  if ((declared === '1-0' || declared === '0-1' || declared === '1/2-1/2') && statusOf(game).status === 'playing') {
    game.tags.Result = declared;
    if (!game.tags.Termination) game.tags.Termination = `ended ${declared}`;
  }
  return game;
}

/**
 * A game this plugin kept, played back from its own record: the moves as UCI,
 * each made directly. They were checked when they were played, and checking
 * them again cost six thousand statements a move - a long game read back that
 * way left the engine less than half its budget.
 */
function replayKept(record) {
  const game = new Game(record.start, { ...record.tags });
  const moves = record.uci.length > 0 ? record.uci.split(' ') : [];
  if (moves.length !== record.sans.length) throw new Error('the kept game does not agree with itself');
  for (let i = 0; i < moves.length; i++) {
    game.play(moveOfUci(game.position, moves[i]), record.sans[i]);
  }
  game.cost = moves.length * WORK_REPLAY;
  return game;
}

/** A move written as UCI, with the flags the board says it carries. */
function moveOfUci(position, uci) {
  const from = squareAt(uci.slice(0, 2));
  const to = squareAt(uci.slice(2, 4));
  const promotion = uci.length > 4 ? FEN_PIECES[uci[4]] || 0 : 0;
  const piece = position.board[from];
  if (from < 0 || to < 0 || (piece & position.side) === 0) throw new Error(`the kept game holds a move that cannot be played: ${uci}`);
  let flags = 0;
  if (position.board[to] !== 0) flags |= F_CAPTURE;
  if ((piece & 7) === PAWN) {
    if (to === position.ep) flags |= F_CAPTURE | F_EN_PASSANT;
    if (Math.abs(to - from) === 32) flags |= F_DOUBLE;
    if (promotion !== 0) flags |= F_PROMOTION;
  }
  if ((piece & 7) === KING && Math.abs(to - from) === 2) flags |= F_CASTLE;
  return encode(from, to, promotion, flags);
}

/** A FEN with the fields people leave out put back, so it can be compared and stored. */
function normaliseFen(fen) {
  return toFen(fromFen(fen));
}

/* ------------------------------------------------------------------------ */
/* The engine                                                                */
/* ------------------------------------------------------------------------ */

const INFINITE = 32000;
const MATE = 31000;
const MATE_BOUND = MATE - 512;

const TT_BITS = 16;
const TT_SIZE = 1 << TT_BITS;
const TT_EXACT = 1;
const TT_LOWER = 2;
const TT_UPPER = 3;

/*
 * The levels. `work` is the budget in the search's estimate of statements
 * (see WORK_NODE below), which is what keeps a call inside the sandbox's
 * statement limit: measured on the server, the search is stopped at about
 * 8.1 million of these in the most expensive middlegames, so the top level
 * spends 6 million of the default 10 and leaves room for everything around
 * it. `depth` caps the iterations; `noise` is a random spread in centipawns
 * added to each root move, which is how a low level makes human mistakes
 * rather than random ones; `millis` is a wall clock the sandbox's own speed
 * never reaches, kept in case a server is far slower than the one measured.
 */
const LEVELS = [
  null,
  { depth: 1, work: 300000, noise: 260, millis: 3000 },
  { depth: 2, work: 500000, noise: 160, millis: 3000 },
  { depth: 2, work: 800000, noise: 90, millis: 4000 },
  { depth: 3, work: 1200000, noise: 50, millis: 4000 },
  { depth: 4, work: 1800000, noise: 25, millis: 5000 },
  { depth: 5, work: 2600000, noise: 10, millis: 6000 },
  { depth: 6, work: 3500000, noise: 5, millis: 7000 },
  { depth: 8, work: 4500000, noise: 0, millis: 8000 },
  { depth: 12, work: 5300000, noise: 0, millis: 9000 },
  { depth: 64, work: 6000000, noise: 0, millis: 10000 },
];

/** The statement limit the budgets above were sized for: the server's default. */
const DEFAULT_STATEMENTS = 10000000;
const DEFAULT_LEVEL = 5;

const VICTIM = [0, 100, 300, 310, 500, 900, 2000];

/*
 * What the search spends, in roughly the sandbox's own unit: statements. A
 * node budget alone was wrong by four times between a full middlegame and a
 * rook ending, because generating moves costs by the piece and by the move.
 * These weights were fitted to where the server actually stopped the search.
 */
const WORK_NODE = 60;
const WORK_PIECE = 30;
const WORK_MOVE = 9;
const WORK_MAKE = 150;

/*
 * Reading a game back, per half-move: from a PGN, checking each move as a
 * person's would be (about six thousand statements, measured), and from this
 * plugin's own record (about 160).
 */
const WORK_READ = 5000;
const WORK_REPLAY = 200;

/*
 * The most one call's search and the reading of its game may spend between
 * them, in work: about eight million statements, the same margin under the
 * default limit the top level keeps.
 */
const WORK_CEILING = 6600000;

class Search {
  constructor(position, limits) {
    this.position = position;
    this.maxNodes = limits.nodes || 1e9;
    this.deadline = Date.now() + limits.millis;
    this.nodes = 0;
    this.work = 0;
    this.maxWork = limits.work * (limits.scale || 1);
    this.stopped = false;
    this.ttLo = new Int32Array(TT_SIZE);
    this.ttHi = new Int32Array(TT_SIZE);
    this.ttMove = new Int32Array(TT_SIZE);
    this.ttScore = new Int16Array(TT_SIZE);
    this.ttDepth = new Int8Array(TT_SIZE);
    this.ttFlag = new Int8Array(TT_SIZE);
    this.moves = new Int32Array(SEARCH_PLIES * 256);
    this.keys = new Float64Array(SEARCH_PLIES * 256);
    this.killerA = new Int32Array(SEARCH_PLIES);
    this.killerB = new Int32Array(SEARCH_PLIES);
    this.history = new Int32Array(24 * 128);
    this.pv = new Int32Array(SEARCH_PLIES * SEARCH_PLIES);
    this.pvLength = new Int32Array(SEARCH_PLIES);
    this.rootPly = position.ply;
  }

  /** The score of the position for the side to move. */
  evaluate() {
    const p = this.position;
    const phase = p.phase > 24 ? 24 : p.phase;
    let score = ((p.mg * phase + p.eg * (24 - phase)) / 24) | 0;
    const c = p.count;
    if (c[WHITE | BISHOP] >= 2) score += 30;
    if (c[BLACK | BISHOP] >= 2) score -= 30;
    /*
     * A bare king is mated at the edge, so drive it there and bring the other
     * king up: without this the engine wanders with a queen it cannot win with.
     */
    const whiteMen = c[WHITE | PAWN] + c[WHITE | KNIGHT] + c[WHITE | BISHOP] + c[WHITE | ROOK] + c[WHITE | QUEEN];
    const blackMen = c[BLACK | PAWN] + c[BLACK | KNIGHT] + c[BLACK | BISHOP] + c[BLACK | ROOK] + c[BLACK | QUEEN];
    if (blackMen === 0 && whiteMen > 0 && c[WHITE | ROOK] + c[WHITE | QUEEN] > 0) {
      score += 300 + this.mopUp(p.king[BLACK], p.king[WHITE]);
    } else if (whiteMen === 0 && blackMen > 0 && c[BLACK | ROOK] + c[BLACK | QUEEN] > 0) {
      score -= 300 + this.mopUp(p.king[WHITE], p.king[BLACK]);
    }
    return (p.side === WHITE ? score : -score) + 10;
  }

  mopUp(loser, winner) {
    const apart = Math.abs((loser >> 4) - (winner >> 4)) + Math.abs((loser & 7) - (winner & 7));
    return 12 * centreDistance(loser) + 6 * (14 - apart);
  }

  timeUp() {
    if (this.nodes >= this.maxNodes || this.work >= this.maxWork || ((this.nodes & 255) === 0 && Date.now() > this.deadline)) {
      this.stopped = true;
    }
    return this.stopped;
  }

  /** Orders the moves in `moves[start..end)` best first, by writing sortable keys and sorting them natively. */
  order(start, end, ply, hashMove, quiescence) {
    const p = this.position;
    const board = p.board;
    const moves = this.moves;
    const keys = this.keys;
    const killerA = this.killerA[ply];
    const killerB = this.killerB[ply];
    for (let i = start; i < end; i++) {
      const move = moves[i];
      let score;
      if (move === hashMove) {
        score = 4000000;
      } else if ((move & (F_CAPTURE << 17)) !== 0) {
        const victim = (move & (F_EN_PASSANT << 17)) !== 0 ? PAWN : board[(move >> 7) & 127] & 7;
        score = 2000000 + VICTIM[victim] * 8 - (board[move & 127] & 7);
      } else if ((move >> 14) & 7) {
        score = 1900000;
      } else if (quiescence) {
        score = 0;
      } else if (move === killerA) {
        score = 1800000;
      } else if (move === killerB) {
        score = 1700000;
      } else {
        score = this.history[board[move & 127] * 128 + ((move >> 7) & 127)];
        if (score > 1600000) score = 1600000;
      }
      /* Highest score first, then the generation order: an ascending sort of (big - score, index). */
      keys[i] = (5000000 - score) * 512 + (i - start);
    }
    keys.subarray(start, end).sort();
  }

  /**
   * Captures only, until the position is quiet - so a search never stops in
   * the middle of an exchange and calls it even. In check there is no
   * standing still: every evasion is looked at, which is also how a mate
   * delivered by a capture is seen.
   */
  quiesce(alpha, beta, ply, checked) {
    this.nodes++;
    this.work += WORK_NODE;
    if (this.work >= this.maxWork || ((this.nodes & 255) === 0 && this.timeUp())) {
      this.stopped = true;
      return 0;
    }
    this.pvLength[ply] = 0;
    const standing = checked ? -INFINITE : this.evaluate();
    if (!checked) {
      if (standing >= beta) return standing;
      /* Not even winning a queen would reach alpha: nothing here is worth generating. */
      if (standing + 1100 < alpha) return alpha;
      if (standing > alpha) alpha = standing;
    }
    if (ply >= SEARCH_PLIES - 2) return this.evaluate();
    const p = this.position;
    const board = p.board;
    const start = ply * 256;
    const end = generate(p, this.moves, start, checked);
    this.work += WORK_PIECE * p.size[p.side] + WORK_MOVE * (end - start);
    if (end === start) return checked ? -MATE + ply : alpha;
    this.order(start, end, ply, 0, true);
    const keys = this.keys;
    const moves = this.moves;
    const enemyPawn = (p.side ^ COLOUR) | PAWN;
    const forward = p.side === WHITE ? 16 : -16;
    let legal = 0;
    for (let i = start; i < end; i++) {
      const move = moves[start + (keys[i] % 512)];
      if (!checked && ((move >> 14) & 7) === 0) {
        const to = (move >> 7) & 127;
        const victim = (move & (F_EN_PASSANT << 17)) !== 0 ? PAWN : board[to] & 7;
        /* A capture that cannot lift the score to alpha even winning the piece outright is not worth looking at. */
        if (standing + VICTIM[victim] + 200 < alpha && p.phase > 6) continue;
        /* Nor a big piece taking a smaller one that a pawn guards - it loses the difference. */
        const attacker = board[move & 127] & 7;
        if (VICTIM[attacker] > VICTIM[victim] + 50 &&
            ((((to + forward + 1) & 0x88) === 0 && board[to + forward + 1] === enemyPawn) ||
             (((to + forward - 1) & 0x88) === 0 && board[to + forward - 1] === enemyPawn))) {
          continue;
        }
      }
      this.work += WORK_MAKE;
      if (!make(p, move, checked)) {
        unmake(p);
        continue;
      }
      legal++;
      const score = -this.quiesce(-beta, -alpha, ply + 1, givesCheck(p, move));
      unmake(p);
      if (this.stopped) return 0;
      if (score > alpha) {
        if (score >= beta) return score;
        alpha = score;
      }
    }
    if (checked && legal === 0) return -MATE + ply;
    return alpha;
  }

  /** One node of the main search: `checked` is whether the side to move is in check, which the parent knows. */
  search(depth, alpha, beta, ply, nullAllowed, checked) {
    const p = this.position;
    this.pvLength[ply] = 0;
    if (ply > 0) {
      if (p.half >= 100 || this.repeated() || insufficientMaterial(p)) return 0;
      /* No line can do better than mating right now, or worse than being mated right now. */
      if (alpha < -MATE + ply) alpha = -MATE + ply;
      if (beta > MATE - ply - 1) beta = MATE - ply - 1;
      if (alpha >= beta) return alpha;
    }
    if (checked) depth++;
    if (depth <= 0) return this.quiesce(alpha, beta, ply, checked);
    this.nodes++;
    this.work += WORK_NODE;
    if (this.work >= this.maxWork || ((this.nodes & 255) === 0 && this.timeUp())) {
      this.stopped = true;
      return 0;
    }
    if (ply >= SEARCH_PLIES - 4) return this.evaluate();

    const slot = p.lo & (TT_SIZE - 1);
    let hashMove = 0;
    if (this.ttLo[slot] === p.lo && this.ttHi[slot] === p.hi) {
      hashMove = this.ttMove[slot];
      if (ply > 0 && this.ttDepth[slot] >= depth) {
        let stored = this.ttScore[slot];
        if (stored > MATE_BOUND) stored -= ply;
        else if (stored < -MATE_BOUND) stored += ply;
        const flag = this.ttFlag[slot];
        if (flag === TT_EXACT || (flag === TT_LOWER && stored >= beta) || (flag === TT_UPPER && stored <= alpha)) {
          return stored;
        }
      }
    }

    const pvNode = beta - alpha > 1;
    /* Null move: if passing still beats beta, a real move surely does. Not in check, not with only pawns left. */
    if (nullAllowed && !pvNode && !checked && depth >= 3 && ply > 0) {
      const us = p.side;
      const pieces = p.count[us | KNIGHT] + p.count[us | BISHOP] + p.count[us | ROOK] + p.count[us | QUEEN];
      if (pieces > 0 && this.evaluate() >= beta) {
        makeNull(p);
        const score = -this.search(depth - 3, -beta, -beta + 1, ply + 1, false, false);
        unmakeNull(p);
        if (this.stopped) return 0;
        if (score >= beta) return score > MATE_BOUND ? beta : score;
      }
    }

    const originalAlpha = alpha;
    let best = -INFINITE;
    let bestMove = 0;
    let legal = 0;

    /*
     * The move the table remembers first, before generating anything: it is
     * the best move of the same position found earlier, and it refutes often
     * enough that the generation it saves is most of a node's cost.
     */
    if (hashMove !== 0) {
      this.work += WORK_MAKE;
      if (make(p, hashMove, checked)) {
        legal++;
        const score = -this.search(depth - 1, -beta, -alpha, ply + 1, true, givesCheck(p, hashMove));
        unmake(p);
        if (this.stopped) return 0;
        best = score;
        bestMove = hashMove;
        if (score > alpha) {
          alpha = score;
          this.recordPv(ply, hashMove);
          if (score >= beta) {
            this.reward(hashMove, ply, depth);
            this.store(slot, best, bestMove, depth, ply, TT_LOWER);
            return best;
          }
        }
      } else {
        unmake(p);
      }
    }

    const start = ply * 256;
    const end = generate(p, this.moves, start, true);
    this.work += WORK_PIECE * p.size[p.side] + WORK_MOVE * (end - start);
    this.order(start, end, ply, hashMove, false);
    const keys = this.keys;
    const moves = this.moves;
    /*
     * Near the leaves a quiet move cannot make up a large deficit: when the
     * position stands well below alpha, only captures, promotions and checks
     * are looked at - and late in the list, at the last two plies, quiet moves
     * are not looked at at all. Each skipped move is a whole quiescence
     * search the sandbox's statement budget does not spend.
     */
    const frontier = !pvNode && !checked && depth <= 2 && Math.abs(alpha) < MATE_BOUND;
    const futile = frontier && this.evaluate() + (depth === 1 ? 150 : 320) <= alpha;
    const lateLimit = frontier ? (depth === 1 ? 8 : 14) : 1000;
    let quietSeen = 0;
    for (let i = start; i < end; i++) {
      const move = moves[start + (keys[i] % 512)];
      if (move === hashMove) continue;
      const quiet = (move & ((F_CAPTURE | F_PROMOTION) << 17)) === 0;
      if (quiet) quietSeen++;
      this.work += WORK_MAKE;
      if (!make(p, move, checked)) {
        unmake(p);
        continue;
      }
      legal++;
      const gives = givesCheck(p, move);
      if (quiet && !gives && legal > 1 && (futile || quietSeen > lateLimit) && move !== this.killerA[ply]) {
        unmake(p);
        continue;
      }
      let score;
      if (legal === 1) {
        score = -this.search(depth - 1, -beta, -alpha, ply + 1, true, gives);
      } else {
        /* Late quiet moves are looked at less deeply first, and only searched properly if they surprise. */
        let reduction = 0;
        if (quiet && !checked && !gives && depth >= 3 && legal > 3 && move !== this.killerA[ply] && move !== this.killerB[ply]) {
          reduction = legal > 8 ? 2 : 1;
        }
        score = -this.search(depth - 1 - reduction, -alpha - 1, -alpha, ply + 1, true, gives);
        if (score > alpha && reduction > 0) {
          score = -this.search(depth - 1, -alpha - 1, -alpha, ply + 1, true, gives);
        }
        if (score > alpha && score < beta) {
          score = -this.search(depth - 1, -beta, -alpha, ply + 1, true, gives);
        }
      }
      unmake(p);
      if (this.stopped) return 0;
      if (score > best) {
        best = score;
        bestMove = move;
        if (score > alpha) {
          alpha = score;
          this.recordPv(ply, move);
          if (score >= beta) {
            this.reward(move, ply, depth);
            break;
          }
        }
      }
    }
    if (legal === 0) {
      return checked ? -MATE + ply : 0;
    }
    this.store(slot, best, bestMove, depth, ply, best >= beta ? TT_LOWER : best > originalAlpha ? TT_EXACT : TT_UPPER);
    return best;
  }

  /** A quiet move that refuted something is tried early in its siblings next time. */
  reward(move, ply, depth) {
    if ((move & ((F_CAPTURE | F_PROMOTION) << 17)) !== 0) return;
    if (this.killerA[ply] !== move) {
      this.killerB[ply] = this.killerA[ply];
      this.killerA[ply] = move;
    }
    this.history[this.position.board[move & 127] * 128 + ((move >> 7) & 127)] += depth * depth;
  }

  store(slot, score, move, depth, ply, flag) {
    const p = this.position;
    let stored = score;
    if (stored > MATE_BOUND) stored += ply;
    else if (stored < -MATE_BOUND) stored -= ply;
    this.ttLo[slot] = p.lo;
    this.ttHi[slot] = p.hi;
    this.ttMove[slot] = move;
    this.ttScore[slot] = stored;
    this.ttDepth[slot] = depth;
    this.ttFlag[slot] = flag;
  }

  recordPv(ply, move) {
    const pv = this.pv;
    const row = ply * SEARCH_PLIES;
    const next = (ply + 1) * SEARCH_PLIES;
    pv[row] = move;
    const length = ply + 1 < SEARCH_PLIES ? this.pvLength[ply + 1] : 0;
    for (let i = 0; i < length && i + 1 < SEARCH_PLIES; i++) pv[row + 1 + i] = pv[next + i];
    this.pvLength[ply] = length + 1;
  }

  /** Whether this position stood before since the last irreversible move - in the search a single repetition is a draw. */
  repeated() {
    const p = this.position;
    const oldest = Math.max(0, p.ply - p.half);
    for (let at = p.ply - 2; at >= oldest; at -= 2) {
      if (p.hLo[at] === p.lo && p.hHi[at] === p.hi) return true;
    }
    return false;
  }
}

/**
 * The engine's choice in a position, at a level from 1 to 10.
 *
 * Iterative deepening: depth 1, then 2, and on while the level's depth, node
 * budget and time allow; an iteration cut short keeps the best move it had
 * already proved, which is never worse than the previous iteration's because
 * that move is searched first.
 *
 * A level with a spread (`noise`) needs more than the best move: it needs an
 * exact score for every move that the spread could lift above the best. So
 * each root move is searched with its window opened down to the best score
 * less twice the spread - anything that fails below that could never be
 * chosen and costs only a null-window look. With no spread that is plain
 * principal-variation search. Either way a weak level plays plausible moves
 * rather than throwing pieces away at random, and a mate is never given up
 * for the spread's sake.
 */
function think(position, level, random, scale, spent) {
  const factor = scale || 1;
  const limits = { ...LEVELS[level], scale: 1 };
  limits.work = Math.max(100000, Math.min(LEVELS[level].work * factor, WORK_CEILING * factor - (spent || 0)));
  const search = new Search(position, limits);
  const legal = legalMoves(position);
  if (legal.length === 0) return null;
  const roll = random || Math.random;
  const margin = 2 * limits.noise;
  let scored = legal.map((move) => ({ move, score: -INFINITE, line: [move], searched: 0 }));
  let depthReached = 0;

  for (let depth = 1; depth <= limits.depth; depth++) {
    let best = -INFINITE;
    for (let index = 0; index < scored.length; index++) {
      const entry = scored[index];
      const lower = index === 0 ? -INFINITE : Math.max(-INFINITE, best - margin);
      make(position, entry.move);
      const gives = givesCheck(position, entry.move);
      let score;
      if (index === 0) {
        score = -search.search(depth - 1, -INFINITE, INFINITE, 1, true, gives);
      } else {
        score = -search.search(depth - 1, -lower - 1, -lower, 1, true, gives);
        if (!search.stopped && score > lower) score = -search.search(depth - 1, -INFINITE, -lower, 1, true, gives);
      }
      unmake(position);
      if (search.stopped) break;
      entry.score = score;
      entry.searched = depth;
      entry.exact = score > lower;
      if (entry.exact) {
        const line = [entry.move];
        for (let i = 0; i < search.pvLength[1]; i++) line.push(search.pv[SEARCH_PLIES + i]);
        entry.line = line;
      }
      if (score > best) best = score;
    }
    /*
     * Moves searched this time first, best first, so a cut-short iteration
     * still leads with what it proved; the rest keep last time's order.
     */
    scored = scored
      .map((entry, index) => ({ entry, index }))
      .sort((a, b) => (b.entry.searched - a.entry.searched) || (b.entry.score - a.entry.score) || (a.index - b.index))
      .map((one) => one.entry);
    if (scored[0].searched === depth) depthReached = depth;
    if (search.stopped) break;
    /* A forced mate found needs no deeper look; a single legal move needs no look at all. */
    if (best > MATE_BOUND || scored.length === 1) break;
  }

  const top = scored[0];
  let chosen = top;
  if (limits.noise > 0 && Math.abs(top.score) <= MATE_BOUND) {
    let bestNoisy = -Infinity;
    for (const entry of scored) {
      if (entry.searched !== top.searched || !entry.exact || entry.score < top.score - margin) continue;
      if (entry.score < -MATE_BOUND) continue;
      const noisy = entry.score + (roll() * 2 - 1) * limits.noise;
      if (noisy > bestNoisy) {
        bestNoisy = noisy;
        chosen = entry;
      }
    }
  }
  return {
    move: chosen.move,
    score: chosen.score,
    best: top.score,
    line: chosen.line,
    depth: Math.max(1, depthReached),
    nodes: search.nodes,
    work: search.work,
  };
}

/** A score in words and numbers: pawns from white's side, or a mate in moves. */
function describeScore(score, side) {
  const forWhite = side === WHITE ? score : -score;
  if (Math.abs(score) > MATE_BOUND) {
    const plies = MATE - Math.abs(score);
    const moves = Math.ceil(plies / 2);
    const winner = forWhite > 0 ? 'white' : 'black';
    return { pawns: forWhite > 0 ? 99 : -99, mateIn: moves, winner, text: `${winner} mates in ${moves}` };
  }
  const pawns = Math.round(forWhite) / 100;
  let text;
  const size = Math.abs(pawns);
  const ahead = pawns > 0 ? 'white' : 'black';
  if (size < 0.3) text = 'about level';
  else if (size < 1) text = `${ahead} is slightly better`;
  else if (size < 2.5) text = `${ahead} is better`;
  else text = `${ahead} is winning`;
  return { pawns, mateIn: null, winner: null, text: `${text} (${pawns > 0 ? '+' : ''}${pawns.toFixed(2)})` };
}

/** A line of moves as SAN with move numbers, played out on the position and taken back. */
function lineText(position, line) {
  const sans = [];
  let played = 0;
  let number = position.full;
  let white = position.side === WHITE;
  const words = [];
  for (const move of line) {
    const legal = legalMoves(position);
    if (!legal.includes(move)) break;
    const san = sanOf(position, move, legal);
    if (white) words.push(`${number}.`);
    else if (played === 0) words.push(`${number}...`);
    words.push(san);
    sans.push(san);
    make(position, move);
    played++;
    if (!white) number++;
    white = !white;
  }
  for (let i = 0; i < played; i++) unmake(position);
  return { sans, text: words.join(' ') };
}

/* ------------------------------------------------------------------------ */
/* The board, drawn                                                          */
/* ------------------------------------------------------------------------ */

/*
 * The text board, for anywhere a picture cannot go. ♟ is followed by U+FE0E
 * because it alone among the pieces has an emoji form, and a chat would
 * otherwise draw one pawn in colour and the size of a button.
 */
const GLYPHS = {
  [WHITE]: ['', '♙', '♘', '♗', '♖', '♕', '♔'],
  [BLACK]: ['', '♟︎', '♞', '♝', '♜', '♛', '♚'],
};

/**
 * The board as lines of text, from `view`'s side: files along the top and
 * bottom, ranks down both edges, and the last move's two squares in brackets.
 */
function textBoard(position, lastMove, view, style) {
  const letters = style === 'letters';
  const files = view === WHITE ? [0, 1, 2, 3, 4, 5, 6, 7] : [7, 6, 5, 4, 3, 2, 1, 0];
  const ranks = view === WHITE ? [7, 6, 5, 4, 3, 2, 1, 0] : [0, 1, 2, 3, 4, 5, 6, 7];
  const marked = lastMove ? [moveFrom(lastMove), moveTo(lastMove)] : [];
  const edge = `   ${files.map((file) => ` ${'abcdefgh'[file]} `).join('')}`.trimEnd();
  const lines = [edge];
  for (const rank of ranks) {
    let line = `${rank + 1}  `;
    for (const file of files) {
      const square = rank * 16 + file;
      const piece = position.board[square];
      let shown;
      if (piece === 0) shown = letters ? '.' : '·';
      else if (letters) shown = (piece & WHITE) !== 0 ? LETTERS[piece & 7] : LETTERS[piece & 7].toLowerCase();
      else shown = GLYPHS[piece & COLOUR][piece & 7];
      line += marked.includes(square) ? `[${shown}]` : ` ${shown} `;
    }
    lines.push(`${line}  ${rank + 1}`);
  }
  lines.push(edge);
  return lines.join('\n');
}

/*
 * The pieces, drawn here for this plugin on a 45-unit square. Each is a
 * silhouette and a few detail strokes; white is a light body with a dark
 * outline, black a dark body whose details are drawn light so they still
 * read.
 */
const PIECE_SHAPES = {
  [PAWN]: {
    body: [
      'M22.5 9a4.5 4.5 0 0 0-3.6 7.2c-1.9 1.2-3.1 3.2-3.1 5.6c0 2.1 .9 3.9 2.4 5.1c-3.1 1.3-6.7 4.5-6.7 10.6h22c0-6.1-3.6-9.3-6.7-10.6c1.5-1.2 2.4-3 2.4-5.1c0-2.4-1.2-4.4-3.1-5.6A4.5 4.5 0 0 0 22.5 9z',
    ],
    details: [],
  },
  [ROOK]: {
    body: [
      'M9.5 38.5h26v-3.5h-26z',
      'M12.5 35l1.5-3h17l1.5 3z',
      'M14 32l1-15.5h15l1 15.5z',
      'M12 16.5l3-3h15l3 3z',
      'M12 13.5v-5h4v2.5h4.5v-2.5h5v2.5h4.5v-2.5h4v5z',
    ],
    details: ['M15 16.5h15', 'M14.3 29h16.4'],
  },
  [KNIGHT]: {
    body: [
      'M12 35.5h23.5v3h-23.5z',
      'M15.5 35.5h19c0-7-1.2-12.5-4-17c-2.5-4.2-6.3-7-10.5-8l-1.5-3l-2 3.5c-3.5 1.5-6 4.5-7.5 8.5l-3 5c-.6 1 0 2.3 1 2.6l2.5.8c1 .3 2-.1 2.6-.9l1.4-2c1.8-.3 3.6-1.2 5-2.8c-.2 4.6-3.5 7-5.4 9.6c-1.6 2.2-1.6 3.6-1.6 3.7z',
    ],
    details: ['M16.6 15.4a.9.9 0 1 0 1.8 0a.9.9 0 1 0-1.8 0', 'M24.5 12.8c3 2.2 5 6 5.6 11.2'],
  },
  [BISHOP]: {
    body: [
      'M10 38.5h25c0-2.2-1.6-3.5-3.5-3.5h-18c-1.9 0-3.5 1.3-3.5 3.5z',
      'M14.5 35c0-2.5 2-4 3.5-5c-3.5-2.5-5-6-5-9.5c0-5 4.5-9 9.5-12c5 3 9.5 7 9.5 12c0 3.5-1.5 7-5 9.5c1.5 1 3.5 2.5 3.5 5z',
      'M25 6.5a2.5 2.5 0 1 1-5 0a2.5 2.5 0 1 1 5 0z',
    ],
    details: ['M18 30h9', 'M25.5 14l-4.5 6'],
  },
  [QUEEN]: {
    body: [
      'M9.5 35.5h26v3h-26z',
      'M11 31h23l1.5 4.5h-26z',
      'M11 31L8 16l7 9l2-12l3 10l2.5-12l2.5 12l3-10l2 12l7-9l-3 15z',
      'M10 15a2 2 0 1 1-4 0a2 2 0 1 1 4 0z',
      'M19 12a2 2 0 1 1-4 0a2 2 0 1 1 4 0z',
      'M24.5 10a2 2 0 1 1-4 0a2 2 0 1 1 4 0z',
      'M30 12a2 2 0 1 1-4 0a2 2 0 1 1 4 0z',
      'M39 15a2 2 0 1 1-4 0a2 2 0 1 1 4 0z',
    ],
    details: [],
  },
  [KING]: {
    body: [
      'M22.5 4v7.5M19.5 7.2h6',
      'M9.5 35.5h26v3h-26z',
      'M12 31h21l1.5 4.5h-24z',
      'M12 31c-3-2-5.5-5-5.5-8.5c0-4 3-6.5 6.5-6.5c4 0 7.5 3 9.5 6c2-3 5.5-6 9.5-6c3.5 0 6.5 2.5 6.5 6.5c0 3.5-2.5 6.5-5.5 8.5z',
      'M19.5 15c0-1.7 1.3-3.2 3-3.2s3 1.5 3 3.2c0 1.6-1.1 3-3 5c-1.9-2-3-3.4-3-5z',
    ],
    details: ['M22.5 22v9'],
  },
};

function pieceDefinition(colour, type) {
  const shape = PIECE_SHAPES[type];
  const light = colour === WHITE;
  const fill = light ? '#fafafa' : '#262626';
  const line = light ? '#1a1a1a' : '#0d0d0d';
  const detail = light ? '#1a1a1a' : '#e8e8e8';
  const id = (light ? 'w' : 'b') + LETTERS[type];
  const body = shape.body
    .map((d) => `<path d="${d}" fill="${fill}" stroke="${line}" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"/>`)
    .join('');
  const details = shape.details
    .map((d) => `<path d="${d}" fill="none" stroke="${detail}" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"/>`)
    .join('');
  return `<g id="${id}">${body}${details}</g>`;
}

const SQUARE = 60;
const MARGIN = 24;
const BOARD = SQUARE * 8 + MARGIN * 2;

/**
 * The board as an SVG, from `view`'s side: coordinates in the frame, the last
 * move's squares tinted, and a red glow under a king in check. Every size is
 * stated on the root - width, height and a viewBox of the same shape - because
 * the server's rasteriser fits the drawing into the declared size and letterboxes
 * one that declares none.
 */
function svgBoard(position, lastMove, view, width) {
  const files = view === WHITE ? [0, 1, 2, 3, 4, 5, 6, 7] : [7, 6, 5, 4, 3, 2, 1, 0];
  const ranks = view === WHITE ? [7, 6, 5, 4, 3, 2, 1, 0] : [0, 1, 2, 3, 4, 5, 6, 7];
  const marked = lastMove ? [moveFrom(lastMove), moveTo(lastMove)] : [];
  const checked = inCheck(position) ? position.king[position.side] : -1;
  const used = new Set();
  const parts = [];
  parts.push(`<rect x="0" y="0" width="${BOARD}" height="${BOARD}" fill="#2b2926"/>`);
  ranks.forEach((rank, row) => {
    files.forEach((file, column) => {
      const square = rank * 16 + file;
      const x = MARGIN + column * SQUARE;
      const y = MARGIN + row * SQUARE;
      const dark = (rank + file) % 2 === 0;
      parts.push(`<rect x="${x}" y="${y}" width="${SQUARE}" height="${SQUARE}" fill="${dark ? '#b58863' : '#f0d9b5'}"/>`);
      if (marked.includes(square)) {
        parts.push(`<rect x="${x}" y="${y}" width="${SQUARE}" height="${SQUARE}" fill="#9bc700" fill-opacity="0.45"/>`);
      }
      if (square === checked) {
        parts.push(`<rect x="${x}" y="${y}" width="${SQUARE}" height="${SQUARE}" fill="url(#check)"/>`);
      }
      const piece = position.board[square];
      if (piece !== 0) {
        const id = ((piece & WHITE) !== 0 ? 'w' : 'b') + LETTERS[piece & 7];
        used.add(piece);
        parts.push(`<use xlink:href="#${id}" transform="translate(${x} ${y}) scale(${SQUARE / 45})"/>`);
      }
    });
  });
  const font = 'font-family="DejaVu Sans, Helvetica, Arial, sans-serif" font-size="14" font-weight="bold" fill="#d9d4cc" text-anchor="middle"';
  files.forEach((file, column) => {
    const x = MARGIN + column * SQUARE + SQUARE / 2;
    parts.push(`<text x="${x}" y="${MARGIN + 8 * SQUARE + 17}" ${font}>${'abcdefgh'[file]}</text>`);
  });
  ranks.forEach((rank, row) => {
    const y = MARGIN + row * SQUARE + SQUARE / 2 + 5;
    parts.push(`<text x="${MARGIN / 2}" y="${y}" ${font}>${rank + 1}</text>`);
  });
  const definitions = [...used].sort((a, b) => a - b).map((piece) => pieceDefinition(piece & COLOUR, piece & 7));
  const gradient = '<radialGradient id="check" cx="50%" cy="50%" r="50%">' +
    '<stop offset="0%" stop-color="#ff0000" stop-opacity="1"/>' +
    '<stop offset="25%" stop-color="#e70000" stop-opacity="1"/>' +
    '<stop offset="90%" stop-color="#a90000" stop-opacity="0"/>' +
    '<stop offset="100%" stop-color="#9e0000" stop-opacity="0"/></radialGradient>';
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" ` +
    `width="${width}" height="${width}" viewBox="0 0 ${BOARD} ${BOARD}">` +
    `<defs>${gradient}${definitions.join('')}</defs>${parts.join('')}</svg>`;
}

/* ------------------------------------------------------------------------ */
/* The game in a conversation                                                */
/* ------------------------------------------------------------------------ */

/** Where a session keeps the game it is playing. */
const STORE_KEY = 'chess.game';

/** What the engine is called in a PGN; a side named this is the engine's, and the other the person's. */
const ENGINE = 'Orknux';

/**
 * How much more the engine may spend than the default limit allows: the
 * installation's statement limit over the one the levels were sized for.
 * Never less than the default - a lower limit is not something the levels
 * could fit by shrinking, it is a refusal the search would hit anyway.
 */
function budgetScale(settings) {
  const limit = settings !== null && typeof settings === 'object' ? settings.statementLimit : undefined;
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= DEFAULT_STATEMENTS) return 1;
  return Math.min(limit / DEFAULT_STATEMENTS, 50);
}

/**
 * An evaluation as the conversation needs it: from white's side as chess
 * writes it, and from the player's and the engine's - because "+1.5" read by
 * a model that does not know which side is white is read the wrong way round,
 * and a draw offer it should have taken is declined.
 */
function judged(score, side, player) {
  const seen = describeScore(score, side);
  const engine = player === '' ? '' : player === 'white' ? 'black' : 'white';
  const forPlayer = player === '' ? null : player === 'white' ? seen.pawns : -seen.pawns;
  let text = seen.text;
  if (player !== '') {
    if (seen.mateIn !== null) text += seen.winner === player ? ' - the player wins' : ' - the engine wins';
    else if (Math.abs(seen.pawns) >= 0.3) text += (seen.pawns > 0) === (player === 'white') ? ' - the player is ahead' : ' - the engine is ahead';
  }
  return {
    pawns: seen.pawns,
    forPlayer,
    forEngine: engine === '' ? null : -forPlayer,
    mateIn: seen.mateIn,
    text,
  };
}

/** The width the board picture is drawn at, in pixels. */
const PICTURE_WIDTH = 528;

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function levelOf(value, fallback) {
  const number = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : NaN;
  if (Number.isNaN(number) || number === 0) return fallback;
  if (number < 1 || number > 10) {
    throw new Error(`the level is from 1 (a beginner) to 10 (the strongest), not ${value}`);
  }
  return number;
}

function today() {
  const now = new Date();
  const two = (number) => String(number).padStart(2, '0');
  return `${now.getUTCFullYear()}.${two(now.getUTCMonth() + 1)}.${two(now.getUTCDate())}`;
}

/** The game this conversation keeps, or null where it keeps none - or cannot keep anything at all. */
function keptRecord() {
  try {
    const held = orknux.session.store.get(STORE_KEY);
    return held !== null && typeof held === 'object' && typeof held.pgn === 'string' ? held : null;
  } catch (ignored) {
    return null;
  }
}

/** Keeps the game for the next call in this conversation; answers whether there was anywhere to keep it. */
function keep(game, player, level) {
  try {
    const put = orknux.session.store.put(
      STORE_KEY,
      {
        pgn: toPgn(game),
        start: game.startFen,
        uci: game.moves.map(uciOf).join(' '),
        sans: game.sans,
        tags: game.tags,
        player: player || '',
        level,
      },
      { contentType: 'application/json', binary: false },
    );
    return put !== null && typeof put === 'object' && put.error === undefined;
  } catch (ignored) {
    return false;
  }
}

/** Which side a PGN's tags say the person has: the one not named for the engine. */
function playerFromTags(tags) {
  const white = String(tags.White || '');
  const black = String(tags.Black || '');
  if (white.startsWith(ENGINE) && !black.startsWith(ENGINE)) return 'black';
  if (black.startsWith(ENGINE) && !white.startsWith(ENGINE)) return 'white';
  return '';
}

function levelFromTags(tags) {
  const named = /^Orknux \(level (\d+)\)$/.exec(String(tags.White || '')) || /^Orknux \(level (\d+)\)$/.exec(String(tags.Black || ''));
  return named === null ? 0 : Number(named[1]);
}

/**
 * The game a call is about: the one it was handed, or the one this
 * conversation keeps. A game handed over becomes the kept one at the next
 * change, so an agent that passes a PGN once can stop passing it.
 */
function resolve(given) {
  const written = text(given);
  const record = keptRecord();
  if (written.length > 0) {
    const game = readGame(written);
    const player = playerFromTags(game.tags) || (record !== null ? record.player : '');
    const level = levelFromTags(game.tags) || (record !== null ? Number(record.level) || DEFAULT_LEVEL : DEFAULT_LEVEL);
    return { game, player, level };
  }
  if (record === null) {
    throw new Error(
      'there is no game in this conversation yet: start one with new_game, or pass the game as `game` - a PGN, or a FEN for a position',
    );
  }
  let game;
  try {
    game = typeof record.uci === 'string' && Array.isArray(record.sans) && typeof record.start === 'string'
      ? replayKept(record)
      : readGame(record.pgn);
  } catch (ignored) {
    /* A record that does not play back is read the slow way, from the PGN beside it. */
    game = readGame(record.pgn);
  }
  return { game, player: record.player || '', level: Number(record.level) || DEFAULT_LEVEL };
}

function lastOf(game) {
  return game.moves.length > 0 ? game.moves[game.moves.length - 1] : 0;
}

/** The numbered SAN of the last move played, like "12... Nf6". */
function lastText(game) {
  if (game.moves.length === 0) return '';
  const position = game.position;
  const blackMoved = position.side === WHITE;
  const number = blackMoved ? position.full - 1 : position.full;
  return `${number}${blackMoved ? '...' : '.'} ${game.sans[game.sans.length - 1]}`;
}

/** What every answer carries: the game, where it stands, and the board as text. */
function report(game, context, extra) {
  const position = game.position;
  const status = statusOf(game);
  const turn = colourName(position.side);
  let next;
  if (status.status !== 'playing') next = 'nobody';
  else if (context.player === '') next = turn;
  else next = turn === context.player ? 'player' : 'engine';
  const view = context.player === 'black' ? BLACK : WHITE;
  return {
    ...extra,
    status: status.status,
    result: status.result,
    reason: status.reason,
    check: status.check,
    turn,
    next,
    player: context.player,
    level: context.level,
    moveNumber: position.full,
    lastMove: lastText(game),
    board: textBoard(position, lastOf(game), view, 'unicode'),
    fen: toFen(position),
    pgn: toPgn(game),
    kept: keep(game, context.player, context.level),
  };
}

/* ------------------------------------------------------------------------ */
/* The plugin                                                                */
/* ------------------------------------------------------------------------ */

const GAME = {
  name: 'game',
  type: 'string',
  required: false,
  default: '',
  description:
    'The game as a PGN, or a position as a FEN. Leave it out to go on with the game this conversation is playing.',
};

const SKILL = `# Playing chess with somebody in a chat

You are the opponent and the host; the chess tools are the board, the
referee and the engine. Never decide on your own whether a move is legal,
what the position is, or whether the game is over - you will lose track of
the pieces within a few moves. Ask the tools every time.

## Starting

Ask which colour they want and how strong you should be, unless they said.
Level 1 is a beginner who blunders, 5 a club player, 10 as strong as this
engine gets. Then:

\`chess_new_game\` with \`{"side": "white", "level": 4}\`

\`side\` is the person's colour - \`"random"\` if they do not mind. To start
from a position they describe, pass it as \`fen\`; to go on with a game they
paste, use \`chess_load_pgn\` with \`{"pgn": "1. e4 e5 2. Nf3 ..."}\`.
A PGN whose result says the game was decided - a resignation, an agreed
draw - loads as over. To play on from it, \`chess_undo\` with
\`{"plies": 1}\` takes back its last move and reopens the game.

The game is kept in this conversation, so you never have to copy the PGN
into a call. Every answer still carries \`pgn\` and \`fen\`; where an answer
says \`"kept": false\` (no conversation store here), pass that \`pgn\` back as
\`game\` in every call after it.

If they play black, the engine moves first: call \`chess_engine_move\` with
\`{}\` straight away.

## Every move

1. They tell you a move, in any notation - "e4", "knight to f3", "Nxe5",
   "castle", "g1f3". Turn words into a move yourself ("knight to f3" is
   \`Nf3\`, "castle kingside" is \`O-O\`), then:

   \`chess_move\` with \`{"move": "Nf3"}\`

2. If the answer says \`"legal": false\`, tell them why in one sentence from
   \`problem\`, and ask again. Offer a few of \`legalMoves\` when it helps.
   Never play a different move than the one they meant.

3. If \`status\` is still \`"playing"\`, reply at once:

   \`chess_engine_move\` with \`{}\`

4. Show the position after your reply - see below - and say your move in
   words and notation ("I play 7... Nf6, defending the pawn on e4").
   Mention check when \`check\` is true.

Keep the engine's \`line\` and the moves it expects to yourself unless they
ask for advice: telling them is playing their moves for them.

Do not hold the game up asking whether they are ready; play your move in
the same turn as theirs.

## Showing the board

After every exchange of moves, show the board once.

Where you can put a picture in front of them (a chat that takes attached
files), call \`chess_board\` with \`{}\` and attach the picture: pass the
\`contentKey\` it answers - never one you made up - to the tool you have that
attaches a file to your answer, naming it like \`board.png\`. Where \`chess_board\` answers a
\`pictureError\`, or you cannot attach files, paste \`board\` from the last
answer instead, inside a code block so it stays aligned:

\`\`\`
    a  b  c  d  e  f  g  h
8   ♜  ♞  ♝  ♛  ♚  ♝  ♞  ♜   8
...
\`\`\`

The last move's two squares are in [brackets]. White's pieces are the
outlined glyphs, black's the solid ones. If they find the glyphs hard to
read, \`chess_board\` with \`{"style": "letters"}\` draws K Q R B N P for white
and k q r b n p for black.

## When the game ends

Every answer has \`status\`. \`"checkmate"\`, \`"stalemate"\` and \`"draw"\`
mean the game is over - say so with \`reason\` and the \`result\`, and offer
another game. A draw by repetition, the fifty-move rule or too little
material is the rules', not a choice.

## Resigning, draws and taking back

- **They resign**: \`chess_end_game\` with \`{"how": "player-resigns"}\`.
- **They offer a draw**: ask \`chess_analyse\` with \`{}\`. Accept when
  \`evaluation.forEngine\` is below +0.5 - you are not better - and say so;
  then \`chess_end_game\` with \`{"how": "draw-agreed"}\`. Otherwise decline
  politely and play on. Go by \`forEngine\`, never by the sign of \`pawns\`:
  that is from white's side, whoever you are.
- **You are lost**: when \`chess_analyse\` says they mate you, or
  \`forEngine\` is below -9 with no counterplay, you may resign with
  \`chess_end_game\` with \`{"how": "engine-resigns"}\` - or play on if they
  are enjoying finishing it.
- **They want a move back**: \`chess_undo\` with \`{}\` takes back their last
  move and your reply. Allow it in a friendly game; say so if they ask often.

## Talking about the game

\`chess_analyse\` says who stands better and the best line. Use it when they
ask how they are doing or what they should have played - not after every
move unprompted, and never to play their moves for them. \`chess_legal_moves\`
with \`{"square": "e2"}\` answers "what can this piece do?".

Keep the talk short and friendly: one or two sentences around each move.
`;

export default class Chess extends OrknuxPlugin {
  id() {
    return 'chess';
  }

  apiVersion() {
    return 1;
  }

  /*
   * One setting, and only for an installation that changed a default: the
   * engine is sized for the sandbox's statement limit, which an administrator
   * can raise, and nothing in a plugin can read it back.
   */
  parameters() {
    return [
      {
        name: 'statementLimit',
        type: 'number',
        required: false,
        description:
          "The installation's plugin statement limit, where an administrator raised it from the default 10,000,000 " +
          '(ORKNUX_TUNING_PLUGIN_STATEMENT_LIMIT). The engine looks further in proportion. Leave empty otherwise.',
      },
    ];
  }

  permissions() {
    return [];
  }

  capabilities() {
    // Only to draw the board as a picture: the SVG this file writes goes to
    // the server's rasteriser and a PNG comes back. Without it the board is text.
    return ['RENDER_PNG'];
  }

  tools() {
    return [
      new OrknuxFunctionTool({ function: 'new_game' }),
      new OrknuxFunctionTool({ function: 'move' }),
      new OrknuxFunctionTool({ function: 'engine_move' }),
      new OrknuxFunctionTool({ function: 'board' }),
      new OrknuxFunctionTool({ function: 'legal_moves' }),
      new OrknuxFunctionTool({ function: 'analyse' }),
      new OrknuxFunctionTool({ function: 'undo' }),
      new OrknuxFunctionTool({ function: 'end_game' }),
      new OrknuxFunctionTool({ function: 'load_pgn' }),
    ];
  }

  skills() {
    return [
      new OrknuxSkill({
        id: 'chess-in-chat',
        name: 'Playing chess with somebody in a chat',
        description:
          'How to run a game of chess against the person you are talking to: checking their moves, replying, showing the board, and ending the game.',
        content: SKILL,
      }),
    ];
  }

  functions() {
    return [
      new OrknuxFunction({
        name: 'new_game',
        description:
          'Starts a game of chess between the person and the engine, from the usual starting position or a FEN, ' +
          'and keeps it in this conversation. Answers the position, whose move it is and the board as text; ' +
          'when the person takes black, the engine is to move first.',
        params: [
          {
            name: 'side',
            type: 'string',
            required: false,
            default: 'white',
            options: ['white', 'black', 'random'],
            description: "The person's colour.",
          },
          {
            name: 'level',
            type: 'number',
            required: false,
            default: DEFAULT_LEVEL,
            description: "The engine's strength, 1 (a beginner who blunders) to 10 (its strongest).",
          },
          {
            name: 'fen',
            type: 'string',
            required: false,
            default: '',
            description: 'A position to start from, as a FEN, instead of the usual start.',
          },
        ],
        returnType: 'map',
        run: (side, level, fen) => {
          const chosen = text(side).toLowerCase() || 'white';
          if (!['white', 'black', 'random'].includes(chosen)) {
            throw new Error(`side is white, black or random, not "${side}"`);
          }
          const player = chosen === 'random' ? (Math.random() < 0.5 ? 'white' : 'black') : chosen;
          const strength = levelOf(level, DEFAULT_LEVEL);
          const start = text(fen).length > 0 ? normaliseFen(text(fen)) : START;
          const engineName = `${ENGINE} (level ${strength})`;
          const game = new Game(start, {
            Event: 'Casual game',
            Site: 'Orknux',
            Date: today(),
            Round: '-',
            White: player === 'white' ? 'Player' : engineName,
            Black: player === 'black' ? 'Player' : engineName,
          });
          return report(game, { player, level: strength }, { started: true });
        },
      }),
      new OrknuxFunction({
        name: 'move',
        description:
          "Plays the person's move, after checking it is legal. Takes SAN (e4, Nf3, exd5, O-O, e8=Q), long algebraic " +
          '(Ng1-f3) or UCI (g1f3, e7e8q). Answers legal: false with the reason and the legal moves when it is not; ' +
          'otherwise the new position, check, and whether the game is over - checkmate, stalemate, or a draw by ' +
          'repetition, the fifty-move rule or too little material. Refused on the engine\'s turn: that move is ' +
          'chess_engine_move\'s.',
        params: [
          { name: 'move', type: 'string', description: 'The move, in SAN, long algebraic or UCI.' },
          GAME,
        ],
        returnType: 'map',
        run: (move, given) => {
          const context = resolve(given);
          const game = context.game;
          const before = statusOf(game);
          if (before.status !== 'playing') {
            return { legal: false, problem: `the game is over: ${before.reason}`, status: before.status, result: before.result, fen: toFen(game.position) };
          }
          const legal = legalMoves(game.position);
          const turn = colourName(game.position.side);
          if (context.player !== '' && turn !== context.player) {
            return {
              legal: false,
              problem: `it is ${turn}'s turn, and the engine plays ${turn} - call chess_engine_move for its move`,
              turn,
              next: 'engine',
              fen: toFen(game.position),
            };
          }
          const parsed = parseMove(game.position, text(move), legal);
          if (parsed.move === undefined) {
            return {
              legal: false,
              problem: parsed.problem,
              turn: colourName(game.position.side),
              check: inCheck(game.position),
              legalMoves: legal.map((one) => sanOf(game.position, one, legal)),
              fen: toFen(game.position),
            };
          }
          const by = colourName(game.position.side);
          const san = sanOf(game.position, parsed.move, legal);
          const uci = uciOf(parsed.move);
          game.play(parsed.move, san);
          return report(game, context, { legal: true, played: san, uci, by });
        },
      }),
      new OrknuxFunction({
        name: 'engine_move',
        description:
          "Has the engine choose and play the move for the side to move - the agent's own reply in a game. A real " +
          'search, at the game\'s level unless another is given. Answers the move, the new position, whether the game ' +
          'is over, and how the engine sees it - in pawns from white\'s side, and as forPlayer and forEngine. ' +
          "Refused on the person's turn: it never plays their move for them.",
        params: [
          {
            name: 'level',
            type: 'number',
            required: false,
            default: 0,
            description: "A strength from 1 to 10 for this move only, instead of the game's own.",
          },
          GAME,
        ],
        returnType: 'map',
        run(level, given) {
          const context = resolve(given);
          const game = context.game;
          const before = statusOf(game);
          if (before.status !== 'playing') {
            return { played: '', reason: `the game is over: ${before.reason}`, status: before.status, result: before.result, fen: toFen(game.position) };
          }
          const turn = colourName(game.position.side);
          if (context.player !== '' && turn === context.player) {
            return {
              played: '',
              reason: `it is ${turn}'s turn, and the person plays ${turn} - play their move with chess_move first`,
              turn,
              next: 'player',
              fen: toFen(game.position),
            };
          }
          const strength = levelOf(level, context.level);
          const started = Date.now();
          const side = game.position.side;
          const chosen = think(game.position, strength, undefined, budgetScale(this.settings), game.cost);
          const legal = legalMoves(game.position);
          const line = lineText(game.position, chosen.line);
          const san = sanOf(game.position, chosen.move, legal);
          game.play(chosen.move, san);
          return report(game, context, {
            played: san,
            uci: uciOf(chosen.move),
            by: colourName(side),
            evaluation: judged(chosen.score, side, context.player),
            line: line.text,
            depth: chosen.depth,
            nodes: chosen.nodes,
            millis: Date.now() - started,
          });
        },
      }),
      new OrknuxFunction({
        name: 'board',
        description:
          'Draws the position: as a picture kept in this conversation under contentKey - attach it to show the board ' +
          '- and always as text with coordinates, the last move in [brackets]. Seen from the person\'s side unless ' +
          'asked otherwise.',
        params: [
          {
            name: 'orientation',
            type: 'string',
            required: false,
            default: 'player',
            options: ['player', 'white', 'black'],
            description: "Whose side of the board is at the bottom; the person's by default.",
          },
          {
            name: 'style',
            type: 'string',
            required: false,
            default: 'unicode',
            options: ['unicode', 'letters'],
            description: 'The text board in chess figurines, or in letters - KQRBNP for white, kqrbnp for black.',
          },
          GAME,
        ],
        returnType: 'map',
        run: (orientation, style, given) => {
          const context = resolve(given);
          const game = context.game;
          const asked = text(orientation).toLowerCase() || 'player';
          if (!['player', 'white', 'black'].includes(asked)) {
            throw new Error(`orientation is player, white or black, not "${orientation}"`);
          }
          const drawn = text(style).toLowerCase() || 'unicode';
          if (!['unicode', 'letters'].includes(drawn)) {
            throw new Error(`style is unicode or letters, not "${style}"`);
          }
          const view = asked === 'white' ? WHITE : asked === 'black' ? BLACK : context.player === 'black' ? BLACK : WHITE;
          const last = lastOf(game);
          const status = statusOf(game);
          const answer = {
            board: textBoard(game.position, last, view, drawn),
            lastMove: lastText(game),
            turn: colourName(game.position.side),
            status: status.status,
            check: status.check,
            fen: toFen(game.position),
          };
          const svg = svgBoard(game.position, last, view, PICTURE_WIDTH);
          const png = orknux.render.pngFromSvg(svg, PICTURE_WIDTH);
          if (png === null || typeof png !== 'object' || typeof png.base64 !== 'string') {
            answer.pictureError = `no picture: ${png && png.error ? png.error : 'the server drew nothing'} - show the text board`;
            return answer;
          }
          const key = `chess.board.${game.moves.length}.png`;
          const put = orknux.session.store.put(key, png.base64, { contentType: 'image/png', binary: true });
          if (put !== null && typeof put === 'object' && put.error !== undefined) {
            answer.pictureError = `no picture: ${put.error} - show the text board`;
            return answer;
          }
          answer.contentKey = key;
          answer.contentType = 'image/png';
          answer.name = `board-${game.moves.length}.png`;
          answer.note =
            'The picture is kept in this conversation under contentKey. Pass that key to the tool that attaches a ' +
            'file to your answer to show it; it is not a link, so do not write it as one.';
          return answer;
        },
      }),
      new OrknuxFunction({
        name: 'legal_moves',
        description:
          'Lists the legal moves for the side to move, in SAN and in UCI - every one, or only those of the piece on one square.',
        params: [
          {
            name: 'square',
            type: 'string',
            required: false,
            default: '',
            description: 'Only the moves of the piece on this square, like e2.',
          },
          GAME,
        ],
        returnType: 'map',
        run: (square, given) => {
          const context = resolve(given);
          const position = context.game.position;
          const legal = legalMoves(position);
          const only = text(square).toLowerCase();
          let chosen = legal;
          const answer = { turn: colourName(position.side), check: inCheck(position) };
          if (only.length > 0) {
            const at = squareAt(only);
            if (at < 0) throw new Error(`"${square}" is not a square - write it like e2`);
            const piece = position.board[at];
            chosen = legal.filter((move) => moveFrom(move) === at);
            answer.square = only;
            answer.piece = piece === 0 ? 'nothing' : `${colourName(piece & COLOUR)} ${NAMES[piece & 7]}`;
          }
          answer.count = chosen.length;
          answer.moves = chosen.map((move) => sanOf(position, move, legal));
          answer.uci = chosen.map(uciOf);
          answer.fen = toFen(position);
          return answer;
        },
      }),
      new OrknuxFunction({
        name: 'analyse',
        description:
          "Says who stands better and why it thinks so: the engine's evaluation in pawns from white's side and from " +
          "each player's, a mate when it sees one, the best move and the line it expects. Plays nothing.",
        params: [
          {
            name: 'level',
            type: 'number',
            required: false,
            default: 10,
            description: 'How hard to look, 1 to 10.',
          },
          GAME,
        ],
        returnType: 'map',
        run(level, given) {
          const context = resolve(given);
          const game = context.game;
          const status = statusOf(game);
          const answer = { status: status.status, result: status.result, reason: status.reason, turn: colourName(game.position.side), fen: toFen(game.position) };
          if (status.status !== 'playing') return answer;
          const chosen = think(game.position, levelOf(level, 10), () => 0.5, budgetScale(this.settings), game.cost);
          const side = game.position.side;
          const legal = legalMoves(game.position);
          answer.evaluation = judged(chosen.best, side, context.player);
          answer.bestMove = sanOf(game.position, chosen.move, legal);
          answer.line = lineText(game.position, chosen.line).text;
          answer.depth = chosen.depth;
          answer.nodes = chosen.nodes;
          return answer;
        },
      }),
      new OrknuxFunction({
        name: 'undo',
        description:
          "Takes moves back - by default the person's last move and the engine's reply to it, so it is their turn again.",
        params: [
          {
            name: 'plies',
            type: 'number',
            required: false,
            default: 2,
            description: 'How many half-moves to take back: 2 is a move and its reply, 1 only the last move.',
          },
          GAME,
        ],
        returnType: 'map',
        run: (plies, given) => {
          const context = resolve(given);
          const game = context.game;
          const count = typeof plies === 'number' && Number.isFinite(plies) ? Math.floor(plies) : 2;
          if (count < 1) throw new Error('plies is how many half-moves to take back, at least 1');
          if (game.moves.length === 0) throw new Error('there is no move to take back');
          const taking = Math.min(count, game.moves.length);
          const undone = game.sans.slice(game.sans.length - taking);
          for (let i = 0; i < taking; i++) game.takeBack();
          delete game.tags.Result;
          delete game.tags.Termination;
          return report(game, context, { undone });
        },
      }),
      new OrknuxFunction({
        name: 'end_game',
        description:
          'Ends the game by a resignation or an agreed draw, recording the result in the PGN. A checkmate, ' +
          'stalemate or a draw by the rules ends the game by itself and needs nothing from here.',
        params: [
          {
            name: 'how',
            type: 'string',
            options: ['player-resigns', 'engine-resigns', 'draw-agreed'],
            description: 'Who resigned, or that both agreed a draw.',
          },
          GAME,
        ],
        returnType: 'map',
        run: (how, given) => {
          const context = resolve(given);
          const game = context.game;
          const status = statusOf(game);
          if (status.status !== 'playing') throw new Error(`the game is already over: ${status.reason}`);
          const asked = text(how).toLowerCase();
          if (asked === 'draw-agreed') {
            game.tags.Result = '1/2-1/2';
            game.tags.Termination = 'a draw agreed';
          } else if (asked === 'player-resigns' || asked === 'engine-resigns') {
            if (context.player === '') {
              throw new Error("which side the person plays is not known for this game, so a resignation cannot be recorded - start it with new_game or load_pgn");
            }
            const loser = asked === 'player-resigns' ? context.player : context.player === 'white' ? 'black' : 'white';
            game.tags.Result = loser === 'white' ? '0-1' : '1-0';
            game.tags.Termination = `${loser} resigned - ${loser === 'white' ? 'black' : 'white'} wins`;
          } else {
            throw new Error(`how is player-resigns, engine-resigns or draw-agreed, not "${how}"`);
          }
          return report(game, context, { ended: true });
        },
      }),
      new OrknuxFunction({
        name: 'load_pgn',
        description:
          "Reads a game written as PGN - or a position as a FEN - checks every move, and makes it this conversation's " +
          'game, to go on playing or to talk about. Comments, variations and annotations are skipped; only the main ' +
          'line is played.',
        params: [
          { name: 'pgn', type: 'string', description: 'The game, as PGN text; or a position, as a FEN.' },
          {
            name: 'side',
            type: 'string',
            required: false,
            default: 'to-move',
            options: ['to-move', 'white', 'black'],
            description: 'Which side the person takes from here on; the side to move by default.',
          },
          {
            name: 'level',
            type: 'number',
            required: false,
            default: DEFAULT_LEVEL,
            description: "The engine's strength from here on, 1 to 10.",
          },
        ],
        returnType: 'map',
        run: (pgn, side, level) => {
          const game = readGame(text(pgn));
          const chosen = text(side).toLowerCase() || 'to-move';
          if (!['to-move', 'white', 'black'].includes(chosen)) {
            throw new Error(`side is to-move, white or black, not "${side}"`);
          }
          const player = chosen === 'to-move' ? colourName(game.position.side) : chosen;
          const strength = levelOf(level, DEFAULT_LEVEL);
          const tags = {};
          for (const name of ['Event', 'Site', 'Date', 'Round', 'White', 'Black']) {
            if (typeof game.tags[name] === 'string') tags[name] = game.tags[name];
          }
          const extra = { loaded: true, moves: game.moves.length, tags };
          if (statusOf(game).status === 'ended' && game.moves.length > 0) {
            extra.reopen = `the PGN says this game ended ${game.tags.Result}; to play on from it, chess_undo with plies 1 takes back its last move and reopens it`;
          }
          return report(game, { player, level: strength }, extra);
        },
      }),
    ];
  }
}

/*
 * The rules and the engine, for the tests. The server reads only the default
 * export; this one is never offered to anybody.
 */
export const internals = {
  START,
  fromFen,
  toFen,
  perft,
  legalMoves,
  sanOf,
  uciOf,
  parseMove,
  readGame,
  toPgn,
  statusOf,
  think,
  make,
  unmake,
  inCheck,
  givesCheck,
  replayKept,
  describeScore,
  LEVELS,
  textBoard,
  svgBoard,
};
