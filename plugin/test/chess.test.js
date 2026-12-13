import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { validate } from '../dist/index.js';
import { inspect } from '../dist/tooling.js';

/**
 * The chess plugin, held to the rules of chess.
 *
 * Its own file rather than a section of plugins.test.js because most of it is
 * not about the plugin contract at all: it is perft counts, notation and the
 * engine, which is what proves the plugin is a referee a person can trust. The
 * contract half - what it declares, what an answer looks like - is here too,
 * so the whole plugin is read in one place.
 */

const file = fileURLToPath(new URL('../../plugins/chess/chess.js', import.meta.url));
const url = new URL('../../plugins/chess/chess.js', import.meta.url);
const { default: Chess, internals: chess } = await import(url.href);

const START = chess.START;
const KIWIPETE = 'r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1';

/* ------------------------------------------------------------------------ */
/* What it declares                                                          */
/* ------------------------------------------------------------------------ */

test('the chess plugin declares what the server would accept', async () => {
  const inspected = await inspect(file);
  assert.equal(inspected.id, 'chess');
  assert.deepEqual(validate(inspected), []);

  /* Pure computation: nothing to reach, and the one capability is the picture. */
  assert.deepEqual(inspected.permissions, []);
  assert.deepEqual(inspected.capabilities, ['RENDER_PNG']);
  assert.deepEqual(inspected.connectionTypes, []);
  assert.deepEqual(inspected.parameters.map((one) => one.name), ['statementLimit']);
  assert.equal(inspected.parameters[0].required, false);

  const surface = ['new_game', 'move', 'engine_move', 'board', 'legal_moves', 'analyse', 'undo', 'end_game', 'load_pgn'];
  assert.deepEqual(inspected.functions.map((one) => one.name), surface);
  assert.deepEqual([...inspected.tools.map((one) => one.name)].sort(), [...surface].sort());

  /* Every call that works on a game takes it last and optionally, so the kept one is the default. */
  for (const declared of inspected.functions) {
    if (declared.name === 'new_game' || declared.name === 'load_pgn') continue;
    const last = declared.params[declared.params.length - 1];
    assert.deepEqual([last.name, last.type, last.required, last.default], ['game', 'string', false, ''], declared.name);
  }

  assert.deepEqual(inspected.skills.map((one) => one.id), ['chess-in-chat']);
});

test("the chess skill writes every example as a model has to send it, and names no other skill", async () => {
  const [skill] = new Chess().skills();
  const examples = skill.content.match(/`chess_[a-z_]+` with `[^`]*`/g);
  assert.ok(examples.length >= 10, `only ${examples.length} examples`);
  for (const example of examples) {
    const json = /with `([^`]*)`/.exec(example)[1];
    assert.doesNotThrow(() => JSON.parse(json), example);
    assert.doesNotMatch(json, /'/, example);
  }
  /* Every tool it names is one the plugin offers. */
  const offered = new Set(new Chess().functions().map((one) => `chess_${one.name}`));
  for (const named of skill.content.match(/chess_[a-z_]+/g)) {
    assert.ok(offered.has(named), `the skill names ${named}, which is not a tool`);
  }
  assert.doesNotMatch(skill.content, /skill_load|load the skill/i);
  assert.ok(skill.content.length < 64 * 1024);
});

/* ------------------------------------------------------------------------ */
/* Move generation                                                           */
/* ------------------------------------------------------------------------ */

/*
 * Perft: the number of positions a given number of moves deep, counted by
 * playing every legal move. The figures are the standard ones every engine is
 * checked against - castling through check, en passant with a discovered
 * check, promotions, pins - and a move generator that gets any rule wrong is
 * wrong in one of these.
 */
const PERFT = [
  ['the start', START, [20, 400, 8902, 197281]],
  ['Kiwipete', KIWIPETE, [48, 2039, 97862]],
  ['position 3: en passant and pins', '8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1', [14, 191, 2812, 43238]],
  ['position 4: promotions and castling', 'r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1', [6, 264, 9467]],
  ['position 4, mirrored', 'r2q1rk1/pP1p2pp/Q4n2/bbp1p3/Np6/1B3NBn/pPPP1PPP/R3K2R b KQ - 0 1', [6, 264, 9467]],
  ['position 5', 'rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8', [44, 1486, 62379]],
  ['position 6', 'r4rk1/1pp1qppp/p1np1n2/2b1p1B1/2B1P1b1/P1NP1N2/1PP1QPPP/R4RK1 w - - 0 10', [46, 2079, 89890]],
];

for (const [name, fen, counts] of PERFT) {
  test(`perft from ${name}`, () => {
    counts.forEach((expected, index) => {
      assert.equal(chess.perft(chess.fromFen(fen), index + 1), expected, `depth ${index + 1}`);
    });
  });
}

test('the cheap check test agrees with the full one after every move', () => {
  /* The search trusts givesCheck instead of asking whether the king is attacked; a disagreement would be a missed check. */
  let looked = 0;
  const walk = (position, depth) => {
    if (depth === 0) return;
    for (const move of chess.legalMoves(position)) {
      chess.make(position, move);
      looked++;
      assert.equal(chess.givesCheck(position, move), chess.inCheck(position), `${chess.toFen(position)} after ${chess.uciOf(move)}`);
      walk(position, depth - 1);
      chess.unmake(position);
    }
  };
  for (const [, fen] of PERFT) walk(chess.fromFen(fen), 2);
  assert.ok(looked > 5000, `only ${looked} moves looked at`);
});

test('making and unmaking a move leaves the position exactly as it was', () => {
  const position = chess.fromFen(KIWIPETE);
  const before = chess.toFen(position);
  const hash = [position.lo, position.hi, position.mg, position.eg, position.phase];
  for (const move of chess.legalMoves(position)) {
    chess.make(position, move);
    chess.unmake(position);
    assert.equal(chess.toFen(position), before);
    assert.deepEqual([position.lo, position.hi, position.mg, position.eg, position.phase], hash);
  }
});

/* ------------------------------------------------------------------------ */
/* FEN                                                                       */
/* ------------------------------------------------------------------------ */

test('a FEN is read, written back the same, and refused when no game could reach it', () => {
  for (const [, fen] of PERFT) assert.equal(chess.toFen(chess.fromFen(fen)), fen);
  /* The fields people leave out are put back. */
  assert.equal(chess.toFen(chess.fromFen('8/8/8/4k3/8/8/8/4K3')), '8/8/8/4k3/8/8/8/4K3 w - - 0 1');
  /* Castling rights the pieces cannot have are dropped, not refused. */
  assert.equal(chess.toFen(chess.fromFen('4k3/8/8/8/8/8/8/4K3 w KQkq - 0 1')), '4k3/8/8/8/8/8/8/4K3 w - - 0 1');
  /* An en-passant square nobody can take on is not one. */
  assert.equal(chess.toFen(chess.fromFen('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1')).split(' ')[3], '-');
  assert.equal(chess.toFen(chess.fromFen('rnbqkbnr/ppp1pppp/8/8/3pP3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 3')).split(' ')[3], 'e3');

  assert.throws(() => chess.fromFen('8/8/8/8/8/8/8/4K3 w - - 0 1'), /needs one each/);
  assert.throws(() => chess.fromFen('4k3/8/8/8/8/8/8/P3K3 w - - 0 1'), /pawn on the first or the last rank/);
  assert.throws(() => chess.fromFen('4k3/8/8/8/8/8/8/4K2r b - - 0 1'), /white is in check with black to move/);
  assert.throws(() => chess.fromFen('4k3/8/8/8/8/8/8/4K3 x - - 0 1'), /whose move it is/);
  assert.throws(() => chess.fromFen('4k3/8/8/8/8/8/4K3 w - - 0 1'), /7 ranks/);
  assert.throws(() => chess.fromFen('4k3/ppppppppp/8/8/8/8/8/4K3 w - - 0 1'), /rank 7 has more than 8 squares/);
  assert.throws(() => chess.fromFen('4k3/8/8/8/8/8/8/4KX2 w - - 0 1'), /"X" is not a piece/);
});

/* ------------------------------------------------------------------------ */
/* Notation                                                                  */
/* ------------------------------------------------------------------------ */

function sans(fen) {
  const position = chess.fromFen(fen);
  const legal = chess.legalMoves(position);
  return legal.map((move) => chess.sanOf(position, move, legal));
}

test('SAN says only as much as it has to, and marks check and mate', () => {
  /* Two knights can reach d2: by file. Two rooks on one file: by rank. Three queens: by square. */
  const knights = sans('4k3/8/8/8/8/8/8/1N2KN2 w - - 0 1');
  assert.ok(knights.includes('Nbd2') && knights.includes('Nfd2') && !knights.includes('Nd2'));
  assert.ok(knights.includes('Nc3') && knights.includes('Ng3'));
  const rooks = sans('4k3/8/R7/8/8/8/R7/4K3 w - - 0 1');
  assert.ok(rooks.includes('R6a4') && rooks.includes('R2a4'));
  const queens = sans('7k/8/8/8/Q1Q5/8/Q7/K7 w - - 0 1');
  assert.ok(queens.includes('Qa4b3') && queens.includes('Qcb3') && queens.includes('Q2b3'), queens.join(' '));

  assert.ok(sans('r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1').includes('O-O-O'));
  assert.ok(sans('8/4P3/8/8/8/8/k7/4K3 w - - 0 1').includes('e8=Q'));
  assert.ok(sans('6k1/5ppp/8/8/8/8/8/R5K1 w - - 0 1').includes('Ra8#'));
  assert.ok(sans('4k3/8/8/8/8/8/8/R3K3 w - - 0 1').includes('Ra8+'));
  assert.ok(sans('rnbqkbnr/ppp1p1pp/8/3pPp2/8/8/PPPP1PPP/RNBQKBNR w KQkq f6 0 3').includes('exf6'));
});

function parsed(fen, written) {
  const position = chess.fromFen(fen);
  const legal = chess.legalMoves(position);
  const found = chess.parseMove(position, written, legal);
  return found.move === undefined ? found : chess.uciOf(found.move);
}

test('a move is understood however a person writes it', () => {
  const ways = {
    'e4': 'e2e4', 'e2e4': 'e2e4', 'e2-e4': 'e2e4', 'Nf3': 'g1f3', 'nf3': 'g1f3', 'Ng1f3': 'g1f3',
    'Ng1-f3': 'g1f3', 'g1f3': 'g1f3', '♘f3': 'g1f3', 'Nf3!?': 'g1f3', 'Nf3+': 'g1f3',
  };
  for (const [written, uci] of Object.entries(ways)) assert.equal(parsed(START, written), uci, written);

  const castling = 'r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1';
  for (const written of ['O-O', '0-0', 'o-o', 'OO', 'e1g1', 'e1h1']) assert.equal(parsed(castling, written), 'e1g1', written);
  for (const written of ['O-O-O', '0-0-0', 'e1c1', 'e1a1']) assert.equal(parsed(castling, written), 'e1c1', written);

  const promotion = '8/4P3/8/8/8/8/k7/4K3 w - - 0 1';
  assert.equal(parsed(promotion, 'e8=Q'), 'e7e8q');
  assert.equal(parsed(promotion, 'e8N'), 'e7e8n');
  assert.equal(parsed(promotion, 'e7e8r'), 'e7e8r');
  assert.match(parsed(promotion, 'e8').problem, /promotes: say to what/);
  assert.match(parsed(promotion, 'e7e8').problem, /promotes: say to what/);

  /* exd5 is a pawn; Bxc3 is a bishop, even where b is also a file. */
  assert.equal(parsed('rnbqkbnr/ppp1pppp/8/3p4/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2', 'exd5'), 'e4d5');
  assert.equal(parsed('rnbqk1nr/pppp1ppp/8/4p3/1b1P4/2N5/PPP1PPPP/R1BQKBNR b KQkq - 2 3', 'Bxc3+'), 'b4c3');
});

test('a move that cannot be played says why, in words', () => {
  assert.match(parsed(START, 'e5').problem, /not legal here/);
  assert.match(parsed(START, 'Nf6').problem, /no white knight can reach f6/);
  assert.match(parsed(START, 'Bb5').problem, /no white bishop can reach b5/);
  assert.match(parsed('4k3/8/8/8/8/8/8/4K3 w - - 0 1', 'Qd4').problem, /white has no queen that could play Qd4/);
  assert.match(parsed(START, 'Ke2').problem, /e2 holds white's own pawn/);
  assert.match(parsed(START, 'e7e5').problem, /is black's, and it is white to move/);
  assert.match(parsed(START, 'e3e4').problem, /there is no piece on e3/);
  assert.match(parsed(START, 'hello').problem, /not a move I can read/);
  assert.match(parsed(START, 'O-O').problem, /castling short is not allowed here: there are pieces between/);
  /* Pinned: the knight on d2 shields the king from the bishop. */
  assert.match(parsed('4k3/8/8/b7/8/8/3N4/4K3 w - - 0 1', 'Nf3').problem, /would leave white's king in check/);
  /* In check, a move elsewhere does not help. */
  assert.match(parsed('4k3/8/8/8/8/8/3P4/r3K3 w - - 0 1', 'd4').problem, /white is in check/);
  /* Two knights can reach d2 and the person did not say which. */
  assert.match(parsed('4k3/8/8/8/8/8/8/1N2KN2 w - - 0 1', 'Nd2').problem, /could be more than one move - Nbd2 or Nfd2/);
  /* The rights are gone once the king has moved. */
  assert.match(parsed('r3k2r/8/8/8/8/8/8/R3K2R w kq - 0 1', 'O-O').problem, /lost the right/);
  assert.match(parsed('4k3/8/8/8/8/8/5r2/4K2R w K - 0 1', 'O-O').problem, /attacked square/);
});

/* ------------------------------------------------------------------------ */
/* How a game ends                                                           */
/* ------------------------------------------------------------------------ */

test('checkmate, stalemate and too little material end the game by themselves', () => {
  const fools = chess.readGame('1. f3 e5 2. g4 Qh4#');
  assert.deepEqual(
    [chess.statusOf(fools).status, chess.statusOf(fools).result, chess.statusOf(fools).check],
    ['checkmate', '0-1', true],
  );
  assert.match(chess.statusOf(fools).reason, /white is checkmated - black wins/);

  const stalemate = chess.readGame('7k/5Q2/6K1/8/8/8/8/8 b - - 0 1');
  assert.equal(chess.statusOf(stalemate).status, 'stalemate');
  assert.equal(chess.statusOf(stalemate).result, '1/2-1/2');

  const drawn = [
    '8/8/4k3/8/8/4K3/8/8 w - - 0 1',
    '8/8/4k3/8/8/4K3/8/5N2 w - - 0 1',
    '8/8/4k3/8/8/4K3/8/5B2 w - - 0 1',
    /* Bishops all on light squares, whoever owns them. */
    '8/8/4k3/8/2b5/4K3/8/5B2 w - - 0 1',
  ];
  for (const fen of drawn) assert.equal(chess.statusOf(chess.readGame(fen)).status, 'draw', fen);
  const playable = [
    '8/8/4k3/8/8/4K3/8/4NN2 w - - 0 1',
    '8/8/4k3/8/1b6/4K3/8/5B2 w - - 0 1',
    '8/8/4k3/8/8/4K3/4P3/8 w - - 0 1',
  ];
  for (const fen of playable) assert.equal(chess.statusOf(chess.readGame(fen)).status, 'playing', fen);
});

test('the third repetition and the fiftieth move are draws', () => {
  const shuffle = '1. Nf3 Nf6 2. Ng1 Ng8 3. Nf3 Nf6 4. Ng1 Ng8';
  const repeated = chess.readGame(shuffle);
  assert.equal(chess.statusOf(repeated).status, 'draw');
  assert.match(chess.statusOf(repeated).reason, /three times/);
  /* Twice is not yet. */
  assert.equal(chess.statusOf(chess.readGame('1. Nf3 Nf6 2. Ng1 Ng8 3. Nf3 Nf6 4. Ng1')).status, 'playing');

  const fifty = chess.readGame('[FEN "4k3/8/8/8/8/8/R7/4K3 w - - 99 80"]\n\n80. Ra3');
  assert.equal(chess.statusOf(fifty).status, 'draw');
  assert.match(chess.statusOf(fifty).reason, /fifty-move rule/);
  /* A pawn move starts the count again. */
  const reset = chess.readGame('[FEN "4k3/8/8/8/8/8/P7/4K3 w - - 99 80"]\n\n80. a3');
  assert.equal(chess.statusOf(reset).status, 'playing');
});

/* ------------------------------------------------------------------------ */
/* PGN                                                                       */
/* ------------------------------------------------------------------------ */

test('a PGN is read past comments, variations and annotations, and written back clean', () => {
  const written = `[Event "Club night"]
[White "Ann"]
[Black "Bob"]
[Result "*"]

1. e4 {the usual} e5 2. Nf3 (2. f4 exf4 3. Nf3 (3. Bc4)) 2... Nc6 $1 3. Bb5 a6!? ; the Morphy
4. Ba4 *`;
  const game = chess.readGame(written);
  assert.deepEqual(game.sans, ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6', 'Ba4']);
  const out = chess.toPgn(game);
  assert.match(out, /\[Event "Club night"\]/);
  assert.match(out, /\[White "Ann"\]/);
  assert.match(out, /1\. e4 e5 2\. Nf3 Nc6 3\. Bb5 a6 4\. Ba4 \*$/);
  /* And what it writes, it reads. */
  assert.deepEqual(chess.readGame(out).sans, game.sans);
});

test('a game from a set-up position keeps its FEN, and black moving first is numbered as such', () => {
  const game = chess.readGame('[SetUp "1"]\n[FEN "4k3/8/8/8/8/8/4P3/4K3 b - - 0 30"]\n\n30... Kd7 31. e4');
  const out = chess.toPgn(game);
  assert.match(out, /\[FEN "4k3\/8\/8\/8\/8\/8\/4P3\/4K3 b - - 0 30"\]/);
  assert.match(out, /30\.\.\. Kd7 31\. e4 \*/);
  assert.deepEqual(chess.readGame(out).sans, ['Kd7', 'e4']);
});

test('a PGN with a move that cannot be played says which and why', () => {
  assert.throws(() => chess.readGame('1. e4 e5 2. Nf3 Nf6 3. Ke3'), /move 3\. Ke3 in the PGN cannot be played: Ke3 is not legal here/);
  assert.throws(() => chess.readGame('1. e4 e5 2. Qxf7'), /move 2\. Qxf7/);
  assert.throws(() => chess.readGame('   '), /empty/);
});

test('a result the board did not decide survives the PGN', () => {
  const resigned = chess.readGame('[Result "1-0"]\n\n1. e4 e5 1-0');
  assert.equal(chess.statusOf(resigned).status, 'ended');
  assert.equal(chess.statusOf(resigned).result, '1-0');
  assert.match(chess.toPgn(resigned), /\[Result "1-0"\]/);
});

/* ------------------------------------------------------------------------ */
/* The engine                                                                */
/* ------------------------------------------------------------------------ */

function best(fen, level, roll) {
  const position = chess.fromFen(fen);
  const answer = chess.think(position, level, roll ?? (() => 0.5));
  const legal = chess.legalMoves(position);
  return { san: chess.sanOf(position, answer.move, legal), ...answer };
}

const MATES_IN_ONE = [
  ['6k1/5ppp/8/8/8/8/8/R5K1 w - - 0 1', 'Ra8#'],
  ['r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4', 'Qxf7#'],
  ['rnbqkbnr/pppp1ppp/8/4p3/6P1/5P2/PPPPP2P/RNBQKBNR b KQkq - 0 2', 'Qh4#'],
  ['k7/8/1K6/8/8/8/8/7R w - - 0 1', 'Rh8#'],
  /* Mate by promotion, and by a knight under a queen's guard. */
  ['k7/2P5/1K6/8/8/8/8/8 w - - 0 1', 'c8=Q#'],
  ['6rk/6pp/7N/8/8/8/8/6K1 w - - 0 1', 'Nf7#'],
];

test('the engine finds a mate in one at every level', () => {
  for (const [fen, mate] of MATES_IN_ONE) {
    for (const level of [1, 3, 5, 10]) {
      /* A weak level's spread runs both ways, and never past a mate. */
      for (const roll of [() => 0, () => 0.99]) {
        assert.equal(best(fen, level, roll).san, mate, `${fen} at level ${level}`);
      }
    }
  }
});

test('the engine finds a mate in two, and says so', () => {
  const mates = [
    ['r2qkb1r/pp2nppp/3p4/2pNN1B1/2BnP3/3P4/PPP2PPP/R2bK2R w KQkq - 1 1', 'Nf6+'],
    ['6k1/pp4p1/2p5/2bp4/8/P5Pb/1P3rrP/2BRRN1K b - - 0 1', 'Rg1+'],
    ['kbK5/pp6/1P6/8/8/8/8/R7 w - - 0 1', 'Ra6'],
  ];
  for (const [fen, first] of mates) {
    const found = best(fen, 10);
    assert.equal(found.san, first, fen);
    assert.equal(found.score, 31000 - 3, `${fen} scores mate in 2`);
  }
  const position = chess.fromFen(mates[0][0]);
  const answer = chess.think(position, 10);
  assert.equal(chess.describeScore(answer.score, 8).mateIn, 2);
});

test('the engine takes a piece left hanging, and does not leave its own', () => {
  assert.equal(best('rnb1kbnr/pppp1ppp/8/4p3/7q/5N2/PPPPPPPP/RNBQKB1R w KQkq - 0 3', 10).san, 'Nxh4');
  assert.equal(best('4k3/8/8/3q4/8/8/8/3RK3 w - - 0 1', 10).san, 'Rxd5');
  /* A pawn attacks the knight on c3: it moves, rather than being traded for the pawn. */
  const knight = best('rnbqkbnr/ppp1pppp/8/8/3p4/2N5/PPPPPPPP/R1BQKBNR w KQkq - 0 3', 10);
  assert.match(knight.san, /^N/);
  assert.ok(knight.score > -100, `it thinks it is losing: ${knight.score}`);
});

test('the engine mates a bare king with a queen, and with a rook', () => {
  for (const [fen, within] of [['8/8/8/4k3/8/8/8/4KQ2 w - - 0 1', 30], ['8/8/8/4k3/8/8/8/4KR2 w - - 0 1', 60]]) {
    const game = chess.readGame(fen);
    while (chess.statusOf(game).status === 'playing' && game.moves.length < within * 2) {
      const answer = chess.think(game.position, 10);
      const legal = chess.legalMoves(game.position);
      game.play(answer.move, chess.sanOf(game.position, answer.move, legal));
    }
    assert.equal(chess.statusOf(game).status, 'checkmate', `${fen}: ${chess.toPgn(game)}`);
  }
});

test('the strongest level beats the weakest', () => {
  let points = 0;
  for (let round = 0; round < 2; round++) {
    const game = chess.readGame(START);
    const strong = round === 0 ? 8 : 16;
    while (chess.statusOf(game).status === 'playing' && game.moves.length < 300) {
      const level = game.position.side === strong ? 10 : 1;
      const answer = chess.think(game.position, level);
      const legal = chess.legalMoves(game.position);
      game.play(answer.move, chess.sanOf(game.position, answer.move, legal));
    }
    const result = chess.statusOf(game).result;
    if ((strong === 8 && result === '1-0') || (strong === 16 && result === '0-1')) points++;
  }
  assert.equal(points, 2);
});

test('every level stays inside its share of the sandbox', () => {
  /*
   * The server stops a plugin call at ten million statements, and the search
   * was measured there stopping at about 8.1 million of its own estimate in the
   * most expensive positions. The budgets have to stay well below that, and
   * the search has to stop where its budget says.
   */
  for (let level = 1; level <= 10; level++) {
    assert.ok(chess.LEVELS[level].work <= 6000000, `level ${level}`);
    if (level > 1) assert.ok(chess.LEVELS[level].work > chess.LEVELS[level - 1].work, `level ${level} looks further than ${level - 1}`);
  }
  for (const fen of [START, KIWIPETE, PERFT[6][1]]) {
    const answer = chess.think(chess.fromFen(fen), 10);
    assert.ok(answer.work <= 6000000 + 20000, `${fen} spent ${answer.work}`);
  }
});

/* ------------------------------------------------------------------------ */
/* The tools, in a conversation                                              */
/* ------------------------------------------------------------------------ */

/**
 * A session's store, and a server that draws: each call made as the sandbox
 * would make it, with `this` the plugin and its settings.
 */
function conversation({ store = true, draws = true } = {}) {
  const kept = new Map();
  const drawn = [];
  const saved = { session: globalThis.orknux.session, render: globalThis.orknux.render };
  globalThis.orknux.session = {
    store: {
      get: (key) => (kept.has(key) ? JSON.parse(kept.get(key).json) : null),
      put: (key, value, kind) => {
        if (!store) return { error: 'there is no session store here: only a call made inside an AI session carries one' };
        kept.set(key, { json: JSON.stringify(value), kind });
        return { ok: true };
      },
      kind: (key) => (kept.has(key) ? kept.get(key).kind : null),
    },
  };
  globalThis.orknux.render = {
    ...saved.render,
    pngFromSvg: (svg, width) => {
      drawn.push({ svg, width });
      return draws ? { base64: 'iVBORw0KGgo=', bytes: 8, width, height: width } : { error: 'this plugin was not granted RENDER_PNG' };
    },
  };
  const plugin = Object.create(Chess.prototype);
  Object.defineProperty(plugin, 'settings', { value: Object.freeze({}) });
  const functions = plugin.functions();
  const call = (name, ...args) => functions.find((one) => one.name === name).run.call(plugin, ...args);
  const restore = () => Object.assign(globalThis.orknux, saved);
  return { call, kept, drawn, restore };
}

test('a game is played through the tools, kept in the conversation between calls', () => {
  const { call, kept, restore } = conversation();
  try {
    const started = call('new_game', 'white', 3, '');
    assert.equal(started.next, 'player');
    assert.equal(started.player, 'white');
    assert.equal(started.kept, true);
    assert.match(started.pgn, /\[Black "Orknux \(level 3\)"\]/);
    assert.equal(kept.get('chess.game').kind.contentType, 'application/json');

    const mine = call('move', 'e4', '');
    assert.equal(mine.legal, true);
    assert.equal(mine.played, 'e4');
    assert.equal(mine.next, 'engine');
    assert.equal(mine.lastMove, '1. e4');

    const reply = call('engine_move', 0, '');
    assert.equal(reply.by, 'black');
    assert.equal(reply.next, 'player');
    assert.equal(reply.level, 3);
    assert.match(reply.lastMove, /^1\.\.\. /);
    assert.equal(typeof reply.evaluation.pawns, 'number');
    assert.equal(reply.evaluation.forPlayer, reply.evaluation.pawns);
    assert.equal(reply.evaluation.forEngine, -reply.evaluation.pawns);
    assert.ok(reply.depth >= 1);
    assert.match(reply.pgn, /1\. e4 \S+ \*$/);

    /* An illegal move changes nothing and says why. */
    const wrong = call('move', 'Ke3', '');
    assert.equal(wrong.legal, false);
    assert.match(wrong.problem, /cannot reach e3/);
    assert.ok(wrong.legalMoves.includes('Nf3'));
    assert.equal(call('legal_moves', '', '').count, wrong.legalMoves.length);

    const knight = call('legal_moves', 'g1', '');
    assert.deepEqual(knight.moves.sort(), ['Ne2', 'Nf3', 'Nh3']);
    assert.equal(knight.piece, 'white knight');

    /* Take back the move and its reply. */
    const undone = call('undo', 2, '');
    assert.equal(undone.undone[0], 'e4');
    assert.equal(undone.fen, START);

    call('move', 'd4', '');
    const ended = call('end_game', 'player-resigns', '');
    assert.equal(ended.status, 'ended');
    assert.equal(ended.result, '0-1');
    assert.match(ended.pgn, /\[Termination "white resigned - black wins"\]/);
    const after = call('move', 'e4', '');
    assert.equal(after.legal, false);
    assert.match(after.problem, /the game is over/);
  } finally {
    restore();
  }
});

test('the kept game is played back from its own moves, and a long one leaves the engine less to spend', () => {
  const { call, kept, restore } = conversation();
  try {
    /* Two people's game, so one call plays both sides. */
    call('move', 'e4', '[White "Ann"]\n[Black "Bob"]\n\n*');
    for (const move of ['e5', 'Nf3', 'Nc6', 'Bb5', 'a6', 'Ba4', 'Nf6', 'O-O', 'Be7']) call('move', move, '');
    const record = JSON.parse(kept.get('chess.game').json);
    assert.equal(record.uci, 'e2e4 e7e5 g1f3 b8c6 f1b5 a7a6 b5a4 g8f6 e1g1 f8e7');
    assert.equal(record.sans[8], 'O-O');
    const replayed = chess.replayKept(record);
    const read = chess.readGame(record.pgn);
    assert.equal(chess.toFen(replayed.position), chess.toFen(read.position));
    assert.deepEqual([replayed.position.lo, replayed.position.hi], [read.position.lo, read.position.hi]);
    assert.ok(replayed.cost < read.cost / 5);

    /* A record that does not agree with itself is read from its PGN instead. */
    kept.set('chess.game', { json: JSON.stringify({ ...record, uci: 'e2e4' }) });
    assert.equal(call('legal_moves', '', '').fen, chess.toFen(read.position));
  } finally {
    restore();
  }

  /* What reading a game cost comes off the search: the same position, read from a long PGN, gets less. */
  const position = chess.fromFen(KIWIPETE);
  const fresh = chess.think(position, 10, undefined, 1, 0);
  const afterLongRead = chess.think(position, 10, undefined, 1, 4000000);
  assert.ok(afterLongRead.work < fresh.work - 2000000, `${afterLongRead.work} against ${fresh.work}`);
});

test('the person taking black has the engine move first, and sees the board from their side', () => {
  const { call, restore } = conversation();
  try {
    const started = call('new_game', 'black', 5, '');
    assert.equal(started.next, 'engine');
    assert.match(started.board.split('\n')[0], /h {2}g {2}f/);
    const first = call('engine_move', 0, '');
    assert.equal(first.by, 'white');
    assert.equal(first.next, 'player');
  } finally {
    restore();
  }
});

test('the board is drawn as a picture kept under a key, and as text in any case', () => {
  const { call, kept, drawn, restore } = conversation();
  try {
    call('new_game', 'white', 5, '');
    call('move', 'e4', '');
    const board = call('board', 'player', 'unicode', '');
    assert.equal(board.contentKey, 'chess.board.1.png');
    assert.deepEqual(kept.get('chess.board.1.png').kind, { contentType: 'image/png', binary: true });
    assert.equal(JSON.parse(kept.get('chess.board.1.png').json), 'iVBORw0KGgo=');
    assert.match(board.board, /\[♙\]/);

    /* The markup states its own size, on a viewBox of the same shape, and paints nothing transparent. */
    const [{ svg, width }] = drawn;
    const root = svg.slice(0, svg.indexOf('>'));
    assert.match(root, new RegExp(`width="${width}" height="${width}" viewBox="0 0 528 528"`));
    assert.doesNotMatch(svg, /="transparent"/);
    assert.match(svg, /xlink:href="#wP"/);

    const letters = call('board', 'black', 'letters', '');
    assert.match(letters.board, /^ {4}h {2}g/);
    assert.match(letters.board, /\[P\]/);
  } finally {
    restore();
  }
});

test('without the picture capability, or a store, the board is text and the answer says why', () => {
  const ungranted = conversation({ draws: false });
  try {
    ungranted.call('new_game', 'white', 5, '');
    const board = ungranted.call('board', 'player', 'unicode', '');
    assert.equal(board.contentKey, undefined);
    assert.match(board.pictureError, /not granted RENDER_PNG/);
    assert.match(board.board, /a {2}b {2}c/);
  } finally {
    ungranted.restore();
  }

  /* No session: nothing is kept, so the game has to travel in the calls. */
  const storeless = conversation({ store: false });
  try {
    const started = storeless.call('new_game', 'white', 5, '');
    assert.equal(started.kept, false);
    assert.throws(() => storeless.call('move', 'e4', ''), /there is no game in this conversation yet/);
    const moved = storeless.call('move', 'e4', started.pgn);
    assert.equal(moved.legal, true);
    assert.equal(moved.player, 'white');
    const replied = storeless.call('engine_move', 0, moved.pgn);
    assert.equal(replied.next, 'player');
    assert.match(replied.pgn, /^1\. e4 /m);
    const board = storeless.call('board', 'player', 'unicode', replied.pgn);
    assert.match(board.pictureError, /no session store here/);
  } finally {
    storeless.restore();
  }
});

test('a game handed over as PGN or FEN is checked, kept, and played on from', () => {
  const { call, restore } = conversation();
  try {
    const loaded = call('load_pgn', '[White "Ann"]\n[Black "Bob"]\n\n1. e4 e5 2. Nf3', 'to-move', 4);
    assert.equal(loaded.moves, 3);
    assert.equal(loaded.player, 'black');
    assert.equal(loaded.next, 'player');
    assert.deepEqual(loaded.tags, { White: 'Ann', Black: 'Bob' });
    assert.equal(call('move', 'Nc6', '').legal, true);
    assert.equal(call('engine_move', 0, '').by, 'white');

    const position = call('load_pgn', '6k1/5ppp/8/8/8/8/8/R5K1 w - - 0 1', 'black', 5);
    assert.equal(position.next, 'engine');
    const mate = call('engine_move', 0, '');
    assert.equal(mate.played, 'Ra8#');
    assert.equal(mate.status, 'checkmate');
    assert.equal(mate.result, '1-0');
    assert.equal(mate.next, 'nobody');
    assert.equal(call('engine_move', 0, '').played, '');

    assert.throws(() => call('load_pgn', '1. e4 e5 2. Ke3', 'to-move', 5), /move 2\. Ke3/);
    assert.throws(() => call('new_game', 'purple', 5, ''), /white, black or random/);
    assert.throws(() => call('new_game', 'white', 11, ''), /from 1 \(a beginner\) to 10/);
  } finally {
    restore();
  }
});

test('analysis judges the position from both sides and plays nothing', () => {
  const { call, restore } = conversation();
  try {
    call('new_game', 'white', 5, 'rnb1kbnr/pppp1ppp/8/4p3/4P2q/8/PPPPQPPP/RNB1KBNR w KQkq - 0 3');
    const before = call('board', 'player', 'unicode', '').fen;
    const seen = call('analyse', 6, '');
    assert.equal(seen.turn, 'white');
    assert.equal(typeof seen.bestMove, 'string');
    assert.equal(seen.evaluation.forPlayer, seen.evaluation.pawns);
    assert.equal(seen.evaluation.forEngine, -seen.evaluation.pawns);
    assert.equal(call('board', 'player', 'unicode', '').fen, before);

    const mated = call('analyse', 10, '[FEN "kbK5/pp6/1P6/8/8/8/8/R7 w - - 0 1"]');
    assert.equal(mated.evaluation.mateIn, 2);
    assert.match(mated.evaluation.text, /^white mates in 2 - the player wins$/);

    /* Which side is ahead is said in words, not left to the sign. */
    call('new_game', 'black', 5, '4k3/8/8/8/8/8/8/QQ2K3 w - - 0 1');
    const lost = call('analyse', 3, '');
    assert.ok(lost.evaluation.forPlayer < -5);
    assert.ok(lost.evaluation.forEngine > 5);
  } finally {
    restore();
  }
});

test('a raised statement limit lets the engine look further, and a default one changes nothing', () => {
  const plugin = Object.create(Chess.prototype);
  const run = (settings) => {
    Object.defineProperty(plugin, 'settings', { value: Object.freeze(settings), configurable: true });
    const analyse = plugin.functions().find((one) => one.name === 'analyse');
    return analyse.run.call(plugin, 10, KIWIPETE);
  };
  const plain = run({});
  assert.equal(run({ statementLimit: 10000000 }).nodes, plain.nodes);
  assert.ok(run({ statementLimit: 30000000 }).nodes > plain.nodes * 2);
});

test('a FEN with a move number past what a short holds is read, and a move made and unmade keeps it', () => {
  for (const [fen, want] of [
    ['4k3/8/8/8/8/8/8/4K2R b K - 40000 40000', '4k3/8/8/8/8/8/8/4K2R b K - 40000 40000'],
    ['4k3/8/8/8/8/8/8/4K2R w K - 99999999999 99999999999', '4k3/8/8/8/8/8/8/4K2R w K - 1000000 1000000'],
  ]) {
    const position = chess.fromFen(fen);
    assert.equal(chess.toFen(position), want);
    const [first] = chess.legalMoves(position);
    chess.make(position, first);
    chess.unmake(position);
    assert.equal(chess.toFen(position), want);
  }
});

test('a move is read with capital squares, a named pawn, a move number or a promotion in brackets', () => {
  const ways = { 'E2E4': 'e2e4', 'E2-E4': 'e2e4', 'Pe4': 'e2e4', '1. e4': 'e2e4', '1.e4': 'e2e4', 'e4.': 'e2e4', 'Ng1F3': 'g1f3' };
  for (const [written, uci] of Object.entries(ways)) assert.equal(parsed(START, written), uci, written);
  assert.equal(parsed('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1', '1... e5'), 'e7e5');
  const capture = 'rnbqkbnr/ppp1pppp/8/3p4/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2';
  assert.equal(parsed(capture, 'Pxd5'), 'e4d5');
  const promotion = '8/4P3/8/8/8/8/k7/4K3 w - - 0 1';
  assert.equal(parsed(promotion, 'e8(Q)'), 'e7e8q');
  assert.equal(parsed(promotion, 'e8/Q'), 'e7e8q');
  assert.equal(parsed(promotion, 'e8/n'), 'e7e8n');
  assert.equal(parsed(promotion, 'E7E8Q'), 'e7e8q');
});

test('where the engine plays one side, a move is only the person\'s and the engine moves only for itself', () => {
  const { call, restore } = conversation();
  try {
    call('new_game', 'white', 2, '');
    const early = call('engine_move', 0, '');
    assert.equal(early.played, '');
    assert.match(early.reason, /it is white's turn, and the person plays white - play their move with chess_move first/);
    assert.equal(call('board', 'player', 'unicode', '').fen, START);
    assert.equal(call('move', 'e4', '').legal, true);
    const forEngine = call('move', 'e5', '');
    assert.equal(forEngine.legal, false);
    assert.match(forEngine.problem, /it is black's turn, and the engine plays black - call chess_engine_move/);
    assert.equal(call('engine_move', 0, '').by, 'black');
  } finally {
    restore();
  }
  /* A game nobody named an engine in is two people's: either call, either side. */
  const free = conversation({ store: false });
  try {
    const moved = free.call('move', 'e4', '[White "Ann"]\n[Black "Bob"]\n\n*');
    assert.equal(moved.legal, true);
    assert.equal(free.call('move', 'e5', moved.pgn).legal, true);
    assert.equal(free.call('engine_move', 1, moved.pgn).by, 'black');
  } finally {
    free.restore();
  }
});

test('a PGN that says it was decided loads as over, and says how to play on from it', () => {
  const { call, restore } = conversation();
  try {
    const loaded = call('load_pgn', '[Result "1-0"]\n\n1. e4 e5 2. Nf3 1-0', 'to-move', 3);
    assert.equal(loaded.status, 'ended');
    assert.match(loaded.reopen, /chess_undo with plies 1 takes back its last move and reopens it/);
    const reopened = call('undo', 1, '');
    assert.equal(reopened.status, 'playing');
    assert.equal(call('load_pgn', '1. e4 e5 *', 'to-move', 3).reopen, undefined);
  } finally {
    restore();
  }
  const [skill] = new Chess().skills();
  assert.match(skill.content, /loads as over\. To play on from it, `chess_undo` with\n`\{"plies": 1\}`/);
});
