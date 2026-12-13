import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { validate } from '../dist/index.js';
import { inspect } from '../dist/tooling.js';

/**
 * The checkers plugin: rules, notation, PDN, the engine and the picture.
 *
 * Everything it does is computation, so everything is tested here as it runs
 * in the sandbox - the shipped file, called through its functions - with the
 * rules reached directly only where a count or a generator comparison needs
 * them. Square numbers in the positions below follow the board every numeric
 * notation uses: 1 to 4 along the top row, Black's side, 29 to 32 along the
 * bottom.
 */

const file = fileURLToPath(new URL('../../plugins/checkers/checkers.js', import.meta.url));
const { default: Checkers } = await import(new URL('../../plugins/checkers/checkers.js', import.meta.url).href);
const R = Checkers.rules;

/** The plugin's functions by name, as a workflow or a tool calls them. */
function plugin(store) {
  const held = globalThis.orknux.session;
  const functions = new Checkers().functions();
  return new Proxy(
    {},
    {
      get: (_, name) =>
        (...args) => {
          if (store !== undefined) globalThis.orknux.session = { store };
          try {
            return functions.find((one) => one.name === name).run(...args);
          } finally {
            globalThis.orknux.session = held;
          }
        },
    },
  );
}

/** A session store as the server keeps one: JSON in, a copy out. */
function sessionStore() {
  const kept = new Map();
  return {
    kept,
    put: (key, value) => {
      kept.set(key, JSON.stringify(value));
      return { ok: true };
    },
    get: (key) => (kept.has(key) ? JSON.parse(kept.get(key)) : null),
  };
}

const play = plugin();

/** A position loaded as a game nobody plays an engine in, so every move is a person's. */
const from = (fen, variant = '') => play.load_pdn(fen, variant, 'both', 0);

function perft(v, board, side, depth) {
  const g = R.geometry(v.size);
  const moves = R.generate(v, g, board, side);
  if (depth === 1) return moves.length;
  let count = 0;
  for (const move of moves) {
    const next = Int8Array.from(board);
    R.play(next, move);
    count += perft(v, next, -side, depth - 1);
  }
  return count;
}

test('the checkers plugin declares what the server would accept, and asks for nothing', async () => {
  const inspected = await inspect(file);
  assert.equal(inspected.id, 'checkers');
  assert.deepEqual(validate(inspected), []);
  assert.deepEqual(inspected.permissions, []);
  assert.deepEqual(inspected.capabilities, []);
  assert.deepEqual(inspected.parameters, []);
  const surface = ['new_game', 'move', 'engine_move', 'legal_moves', 'board', 'load_pdn', 'undo', 'end_game'];
  assert.deepEqual(inspected.functions.map((one) => one.name).sort(), [...surface].sort());
  assert.deepEqual(inspected.tools.map((one) => one.name), surface);
  assert.deepEqual(inspected.skills.map((one) => one.id), ['checkers-in-chat']);
  /* The skill names the tools as an agent calls them, with JSON arguments, and no sibling skill. */
  const [skill] = new Checkers().skills();
  for (const name of surface.filter((one) => one !== 'move')) {
    assert.match(skill.content, new RegExp(`checkers_${name}`), `the skill never mentions checkers_${name}`);
  }
  assert.match(skill.content, /`checkers_move` with `\{"move": "11-15", "reply": true\}`/);
  assert.doesNotMatch(skill.content, /'[^']*':/, 'an example with single-quoted names');
});

test('perft from the start: English checkers and international draughts match the published counts', () => {
  const english = R.VARIANTS.english;
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 7].map((depth) => perft(english, R.startBoard(english), english.first, depth)),
    [7, 49, 302, 1469, 7361, 36768, 179740],
  );
  const international = R.VARIANTS.international;
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6].map((depth) => perft(international, R.startBoard(international), international.first, depth)),
    [9, 81, 658, 4265, 27117, 167140],
  );
});

test('perft from the start on the other boards, held where they were counted', () => {
  /*
   * Counted here and held, so a change to the generator that moves them is
   * seen. Russian and Brazilian part at depth five, the first depth where a
   * capture can choose between taking more pieces and taking fewer.
   */
  const counts = (key, depth) => {
    const v = R.VARIANTS[key];
    return Array.from({ length: depth }, (_, i) => perft(v, R.startBoard(v), v.first, i + 1));
  };
  assert.deepEqual(counts('brazilian', 6), [7, 49, 302, 1469, 7473, 37628]);
  assert.deepEqual(counts('russian', 6), [7, 49, 302, 1469, 7482, 37986]);
  assert.deepEqual(counts('canadian', 3), [11, 121, 1222]);
});

test('the bitboard generator the engine searches English checkers with finds exactly the general one\'s moves', () => {
  const v = R.VARIANTS.english;
  const g = R.geometry(8);
  let seed = 7;
  const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const key = (move) =>
    `${move.from}>${move.to}:${move.captured ? move.captured.reduce((mask, s) => mask | (1 << s), 0) : move.mask}${move.promote ? '+' : ''}`;
  let positions = 0;
  for (let game = 0; game < 60; game++) {
    const board = R.startBoard(v);
    let side = v.first;
    for (let ply = 0; ply < 150; ply++) {
      const legal = R.generate(v, g, board, side);
      const E = R.searcher(v, g, Int8Array.from(board), side, [], R.LEVELS[3]);
      const fast = E.moves(E);
      assert.deepEqual(fast.map(key).sort(), legal.map(key).sort(), R.fenOf(v, g, board, side));
      assert.equal(E.captures(E), legal.length > 0 && legal[0].captured.length > 0);
      /* Making and taking back every move leaves the hashes and the running score as they were. */
      const before = [E.a, E.b, E.placed, E.cwm, E.cwk, E.cbm, E.cbk, E.wm, E.wk, E.bm, E.bk];
      for (const move of fast) {
        const undo = E.make(E, move);
        const after = Int8Array.from(board);
        R.play(after, legal.find((one) => key(one) === key(move)));
        const fresh = R.searcher(v, g, after, -side, [], R.LEVELS[3]);
        assert.deepEqual([E.a, E.b, E.placed, E.cwm, E.cwk, E.cbm, E.cbk], [fresh.a, fresh.b, fresh.placed, fresh.cwm, fresh.cwk, fresh.cbm, fresh.cbk]);
        E.unmake(E, move, undo);
      }
      assert.deepEqual([E.a, E.b, E.placed, E.cwm, E.cwk, E.cbm, E.cbk, E.wm, E.wk, E.bm, E.bk], before);
      positions++;
      if (legal.length === 0) break;
      R.play(board, legal[Math.floor(random() * legal.length)]);
      side = -side;
    }
  }
  assert.ok(positions > 3000, `only ${positions} positions were compared`);
});

test('the general searcher keeps its hashes and its running score straight through make and unmake', () => {
  for (const key of ['international', 'russian']) {
    const v = R.VARIANTS[key];
    const g = R.geometry(v.size);
    let seed = 11;
    const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const board = R.startBoard(v);
    let side = v.first;
    for (let ply = 0; ply < 120; ply++) {
      const legal = R.generate(v, g, board, side);
      if (legal.length === 0) break;
      const E = R.searcher(v, g, Int8Array.from(board), side, [], R.LEVELS[3]);
      for (const move of E.moves(E)) {
        const undo = E.make(E, move);
        const after = Int8Array.from(board);
        R.play(after, move);
        const fresh = R.searcher(v, g, after, -side, [], R.LEVELS[3]);
        assert.deepEqual([E.a, E.b, E.placed, E.cwm, E.cwk, E.cbm, E.cbk], [fresh.a, fresh.b, fresh.placed, fresh.cwm, fresh.cwk, fresh.cbm, fresh.cbk]);
        E.unmake(E, move, undo);
        assert.deepEqual(Array.from(E.board), Array.from(board));
      }
      R.play(board, legal[Math.floor(random() * legal.length)]);
      side = -side;
    }
  }
});

test('a new game says whose turn it is, what is legal and what to do next, and draws the board', () => {
  const game = play.new_game('english', 'black', 3);
  assert.equal(game.variant, 'english');
  assert.equal(game.status, 'playing');
  assert.equal(game.turn, 'black');
  assert.equal(game.person, 'black');
  assert.equal(game.engine, 'white');
  assert.equal(game.level, 3);
  assert.equal(game.fen, 'B:W21,22,23,24,25,26,27,28,29,30,31,32:B1,2,3,4,5,6,7,8,9,10,11,12');
  assert.deepEqual(game.legalMoves, ['9-13', '9-14', '10-14', '10-15', '11-15', '11-16', '12-16']);
  assert.equal(game.mustCapture, false);
  assert.match(game.next, /person's turn \(Black\)/);
  assert.match(game.pdn, /\[GameType "21"\]/);
  assert.match(game.pdn, /\[Engine "white"\]/);
  assert.match(game.pdn, /\[Black "Person"\]/);
  assert.doesNotMatch(game.pdn, /\[FEN/, 'the standard start is written without a FEN');
  /* The person plays Black, so Black is at the bottom of the board they see. */
  const rows = game.board.split('\n');
  assert.match(rows[0], /w/);
  assert.match(rows[7], /b/);
  assert.equal(game.pictureType, 'image/png');
  assert.equal(game.pictureKey, 'checkers-board');

  /* The person going second: the engine moves first, and the answer says so. */
  const second = play.new_game('international', 'second', 2);
  assert.equal(second.turn, 'white');
  assert.equal(second.engine, 'white');
  assert.match(second.next, /engine's turn \(White\): call checkers_engine_move/);
  assert.equal(second.legalMoves.length, 9);

  assert.throws(() => play.new_game('chess', '', 3), /not a variant this plays/);
  assert.throws(() => play.new_game('english', 'green', 3), /not a side/);
});

test('a capture is compulsory, and a quiet move is refused saying so', () => {
  /* Black on 14 can take White on 18, landing on 23. */
  const game = from('B:W18,30:B14,1');
  assert.equal(game.mustCapture, true);
  assert.deepEqual(game.legalMoves, ['14x23']);
  const refused = play.move('1-5', game.pdn, false);
  assert.equal(refused.accepted, false);
  assert.match(refused.reason, /a capture is compulsory: 14x23/);
  assert.deepEqual(refused.legalMoves, ['14x23']);
  /* The game is unchanged by a refusal. */
  assert.equal(refused.fen, game.fen);
  const taken = play.move('14x23', game.pdn, false);
  assert.equal(taken.accepted, true);
  assert.deepEqual(taken.lastMove.captured, ['18']);
});

test('a multiple capture is one move: written whole or by its ends, and refused where it stops early', () => {
  /*
   * Black's man on 1 jumps 6 to 10, then either 15 to 19 and 23 to 26, or 14
   * to 17. English checkers lets either be chosen, but each has to be finished.
   */
  const fen = 'B:W6,14,15,23:B1';
  const game = from(fen);
  assert.deepEqual(game.legalMoves.sort(), ['1x17', '1x26']);
  const legal = play.legal_moves(game.pdn, '');
  assert.deepEqual(
    legal.moves.map((one) => [one.move, one.path.join('-'), one.captures.join(',')]).sort(),
    [
      ['1x17', '1-10-17', '6,14'],
      ['1x26', '1-10-19-26', '6,15,23'],
    ],
  );
  for (const written of ['1x26', '1x10x19x26', '1 x 10 x 19 x 26', '1-26', '1x19x26']) {
    const played = play.move(written, game.pdn, false);
    assert.equal(played.accepted, true, written);
    assert.equal(played.played, '1x26');
    assert.deepEqual(played.lastMove.captured, ['6', '15', '23']);
  }
  const early = play.move('1x10', game.pdn, false);
  assert.equal(early.accepted, false);
  assert.match(early.reason, /does not stop on 10 - it has to go on: 1x17, 1x26|does not stop on 10 - it has to go on: 1x26, 1x17/);
  const wrongWay = play.move('1x10x17x26', game.pdn, false);
  assert.equal(wrongWay.accepted, false);

  /* The same position under the majority rule: only the capture taking three is legal. */
  const brazilian = from(fen, 'brazilian');
  assert.equal(brazilian.legalMoves.length, 1);
  const most = play.legal_moves(brazilian.pdn, '');
  assert.equal(most.moves[0].captures.length, 3);
  const fewer = play.move(most.moves[0].path[0] + 'x' + 'a3', brazilian.pdn, false);
  assert.equal(fewer.accepted, false);
});

test('a man reaching the far row in the middle of a capture: stops, goes on as a king, or goes on as a man', () => {
  /*
   * Black's man on 22 jumps 26 and lands on 31, Black's crowning row. A White
   * man on 27 could then be taken from 31 - backwards, up the board - towards 24.
   */
  const fen = 'B:W26,27:B22';

  /* English: crowned, and the move ends there. */
  const english = play.legal_moves(from(fen, 'english').pdn, '');
  assert.deepEqual(english.moves.map((one) => [one.move, one.crowns]), [['22x31', true]]);

  /* Russian: crowned at once, and goes on capturing as a flying king - to 24, or on to 20 beyond it. */
  const russian = play.legal_moves(from(fen, 'russian').pdn, '');
  assert.deepEqual(
    russian.moves.map((one) => [one.path.join(':'), one.captures.length, one.crowns]).sort(),
    [
      ['c3:e1:g3', 2, true],
      ['c3:e1:h4', 2, true],
    ],
  );

  /* International rules: goes on capturing as a man, ends on 24, and is not crowned. */
  const brazilian = play.legal_moves(from(fen, 'brazilian').pdn, '');
  assert.deepEqual(brazilian.moves.map((one) => [one.path.join('x'), one.crowns]), [['c3xe1xg3', false]]);
  const played = play.move('c3xg3', from(fen, 'brazilian').pdn, false);
  assert.equal(played.accepted, true);
  assert.equal(played.lastMove.crowned, false);
  assert.match(played.fen, /:Bg3$/);

  /* A man that ends its move on the far row is crowned everywhere. */
  const ends = play.move('22x31', from(fen, 'english').pdn, false);
  assert.equal(ends.lastMove.crowned, true);
  assert.match(ends.fen, /:BK31$/);
});

test('a flying king must land where its capture can go on, and the most pieces win', () => {
  /*
   * International: the White king on 46 runs up the long diagonal over the
   * Black man on 32 and could land on 28, 23, 19, 14, 10 or 5 - but only from
   * 23 can it go on, over 18, so 23 is where it lands, and the move ends on 12,
   * 7 or 1.
   */
  const game = from('W:WK46:B32,18', 'international');
  assert.deepEqual(game.legalMoves.sort(), ['46x1', '46x12', '46x7']);
  const short = play.move('46x28', game.pdn, false);
  assert.equal(short.accepted, false);
  assert.match(short.reason, /most pieces \(2\)/);

  /*
   * Two captures for the White man on 33: over 28 and then 17, ending on 11,
   * or over 29 alone, ending on 24. Without the majority rule both are legal;
   * with it only the one taking two.
   */
  const choice = from('W:W33:B17,28,29', 'international');
  assert.deepEqual(choice.legalMoves, ['33x11']);
  const v = R.VARIANTS.international;
  const loose = R.generate({ ...v, majority: false }, R.geometry(10), R.readFen(v, choice.fen).board, 1);
  assert.deepEqual(loose.map((move) => move.captured.length).sort(), [1, 2]);
});

/**
 * A game of king moves only, each one to a position not seen before and
 * leaving nothing to capture, so the only rule that can end it is the one
 * about quiet moves.
 */
function quietMoves(variant, fen, plies) {
  const v = R.VARIANTS[variant];
  const g = R.geometry(v.size);
  let { board, side } = R.readFen(v, fen);
  const seen = new Set([R.fenOf(v, g, board, side)]);
  const tokens = [];
  for (let ply = 0; ply < plies; ply++) {
    const legal = R.generate(v, g, board, side);
    const move = legal.find((one) => {
      const next = Int8Array.from(board);
      R.play(next, one);
      const replies = R.generate(v, g, next, -side);
      return !seen.has(R.fenOf(v, g, next, -side)) && replies.length > 0 && replies[0].captured.length === 0 && one.captured.length === 0;
    });
    assert.ok(move !== undefined, `no quiet move found at ply ${ply}`);
    tokens.push(R.notate(v, g, move, legal));
    R.play(board, move);
    side = -side;
    seen.add(R.fenOf(v, g, board, side));
  }
  return tokens;
}

test('the game ends when a side has no move, on a third repetition, and after too many quiet king moves', () => {
  /* Black takes the last White piece. */
  const won = play.move('14x23', from('B:W18:B14').pdn, false);
  assert.equal(won.status, 'over');
  assert.equal(won.winner, 'black');
  assert.equal(won.result, '0-1');
  assert.match(won.reason, /White has no move left/);
  assert.match(won.pdn, /0-1$/);
  assert.equal(play.move('23-27', won.pdn, false).accepted, false);

  /* Kings walking back and forth: the third time the position stands, it is drawn. */
  const walked = from('[FEN "W:WK1:BK32"]\n1. 1-6 32-27 2. 6-1 27-32 3. 1-6 32-27 4. 6-1 27-32');
  assert.equal(walked.status, 'over');
  assert.equal(walked.winner, 'draw');
  assert.equal(walked.result, '1/2-1/2');
  assert.match(walked.reason, /third time/);

  /* Russian draws after fifteen king moves each with nothing taken; twenty-nine are not yet enough. */
  const fen = 'W:WKa1,Kc1:BKh8,Kf8';
  const tokens = quietMoves('russian', fen, 30);
  const before = from(`[GameType "25"][FEN "${fen}"] ${tokens.slice(0, 29).join(' ')}`);
  assert.equal(before.status, 'playing');
  const quiet = from(`[GameType "25"][FEN "${fen}"] ${tokens.join(' ')}`);
  assert.equal(quiet.status, 'over');
  assert.equal(quiet.winner, 'draw');
  assert.match(quiet.reason, /15 moves each went by with only kings moving/);
});

test('PDN goes out and comes back: tags, numbering, comments and variations, a FEN start, and the same position', () => {
  let game = play.new_game('english', 'both', 3);
  for (const move of ['11-15', '24-19', '15x24', '28x19', '8-11', '22-18']) {
    game = play.move(move, game.pdn, false);
    assert.equal(game.accepted, true, move);
  }
  assert.match(game.pdn, /1\. 11-15 24-19 2\. 15x24 28x19 3\. 8-11 22-18 \*$/);
  const back = play.load_pdn(game.pdn, '', '', 0);
  assert.equal(back.fen, game.fen);
  assert.equal(back.moveCount, 6);

  /* What other programs write: comments, variations, NAGs, move numbers stuck to moves, and a result. */
  const exported = `[Event "Club night"]
[White "Ann"]
[Black "Bo"]
[GameType "21"]

1. 11-15 {an opening} 24-19 $1 2. 15x24 (2. 9-14 22-17) 28x19! 3.8-11 22-18 *`;
  const loaded = play.load_pdn(exported, '', 'white', 4);
  assert.equal(loaded.fen, game.fen);
  assert.equal(loaded.person, 'white');
  assert.equal(loaded.engine, 'black');
  assert.equal(loaded.level, 4);
  assert.match(loaded.pdn, /\[Event "Club night"\]/);

  /* A position with no moves behind it is a FEN tag, and the move numbering starts with the side to move. */
  const fromFen = play.move('23-19', play.load_pdn('W:W21-32:B1-12', '', 'both', 0).pdn, false);
  assert.match(fromFen.pdn, /\[FEN "W:W21,22,23,24,25,26,27,28,29,30,31,32:B1,2,3,4,5,6,7,8,9,10,11,12"\]/);
  assert.match(fromFen.pdn, /1\.\.\. 23-19 \*$/);

  /* International writes 2-0, and an illegal move in a PDN is named with its number. */
  assert.throws(() => play.load_pdn('1. 11-15 23-19 2. 8-12', '', '', 0), /move 3 of the game, 8-12, cannot be played/);
  assert.throws(() => play.load_pdn('W:W21-40:B1-12', 'english', '', 0), /not a square of the 8x8 board/);
});

test('illegal moves are refused with the reason a person would want', () => {
  const game = play.new_game('english', 'black', 3);
  const cases = [
    ['11-17', /11-17 is not a legal move - the piece on 11 can play 11-15, 11-16/],
    ['13-17', /there is no piece on 13/],
    ['22-18', /the piece on 22 is White's, and it is Black to move/],
    ['1-5', /the piece on 1 cannot move/],
    ['hello', /is not a move this board can read/],
    ['11-99', /is not a move this board can read/],
  ];
  for (const [move, reason] of cases) {
    const refused = play.move(move, game.pdn, false);
    assert.equal(refused.accepted, false, move);
    assert.match(refused.reason, reason, move);
  }
  /* Algebraic and numeric are both read, whichever the variant writes. */
  assert.equal(play.move('c3-d4', play.new_game('russian', 'white', 3).pdn, false).played, 'c3-d4');
  assert.equal(play.move('22-18', play.new_game('russian', 'white', 3).pdn, false).played, 'c3-d4');
  assert.equal(play.move('f6-e5', game.pdn, false).played, '11-15');
});

test('the engine replies in the same call, and takes the larger capture where it has the choice', () => {
  const game = play.new_game('english', 'black', 3);
  const replied = play.move('11-15', game.pdn, true);
  assert.equal(replied.accepted, true);
  assert.equal(replied.played, '11-15');
  assert.equal(replied.engineSide, 'white');
  assert.ok(replied.engineMove.length > 0);
  assert.equal(replied.turn, 'black');
  assert.equal(replied.moveCount, 2);
  assert.ok(replied.depth >= 4, `level 3 searched only ${replied.depth} deep`);
  assert.ok(Array.isArray(replied.expects) && replied.expects[0] === replied.engineMove);

  /* Black's man on 1 may take two pieces or three; nothing is lost either way, so three it is. */
  const free = play.engine_move(3, from('B:W6,14,15,23:B1').pdn);
  assert.equal(free.engineMove, '1x26');
});

test('the engine does not hand over a piece when it does not have to', () => {
  /*
   * White to move: 22-17 and 22-18 both walk into the Black man on 14; the
   * other moves keep everything. The engine at every level from club up keeps
   * its pieces.
   */
  const position = 'W:W22,24,30:B3,14';
  for (const level of [3, 4, 5]) {
    const answer = play.engine_move(level, from(position).pdn);
    const after = play.legal_moves(answer.pdn, '');
    assert.ok(!after.mustCapture, `level ${level} played ${answer.engineMove}, which gives a piece away`);
  }
});

test('the engine wins an easy won ending', () => {
  /* Three White kings against one Black king: the engine has to round it up, not walk around it. */
  let game = play.load_pdn('W:WK14,K18,K23:BK1', 'english', 'both', 5);
  for (let ply = 0; ply < 80 && game.status === 'playing'; ply++) {
    game = play.engine_move(5, game.pdn);
  }
  assert.equal(game.status, 'over');
  assert.equal(game.winner, 'white', game.reason);

  /* A king and a man against a man about to be stopped: still a win, in international draughts too. */
  let ten = play.load_pdn('W:WK46,40:B5', 'international', 'both', 5);
  for (let ply = 0; ply < 80 && ten.status === 'playing'; ply++) {
    ten = play.engine_move(5, ten.pdn);
  }
  assert.equal(ten.winner, 'white', ten.reason);
});

test('the levels stay inside the budget the sandbox allows', () => {
  for (const key of ['english', 'international', 'russian', 'canadian']) {
    const v = R.VARIANTS[key];
    const g = R.geometry(v.size);
    for (let level = 1; level <= 5; level++) {
      const thought = R.think(v, g, R.startBoard(v), v.first, [], level, () => 0);
      const E = R.searcher(v, g, R.startBoard(v), v.first, [], R.LEVELS[level]);
      assert.ok(thought.nodes <= E.budget + 1, `${key} level ${level} looked at ${thought.nodes} of ${E.budget}`);
      assert.ok(E.budget * (key === 'english' ? 200 : 20 * g.count + 250) <= 6_500_000);
    }
  }
  /* The beginner strays: over many tries it plays more than one move from the start. */
  const v = R.VARIANTS.english;
  const seen = new Set();
  let n = 0;
  for (let i = 0; i < 20; i++) {
    seen.add(R.think(v, R.geometry(8), R.startBoard(v), v.first, [], 1, () => (n = (n + 0.37) % 1)).move.from);
  }
  assert.ok(seen.size > 1);
});

test('the board is a real PNG: the size it says, a palette, and pixels that inflate', () => {
  for (const [variant, size] of [['english', 383], ['international', 395], ['russian', 415], ['canadian', 399]]) {
    const game = play.new_game(variant, 'first', 3);
    const bytes = Buffer.from(game.picture, 'base64');
    assert.deepEqual([...bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    let at = 8;
    const chunks = {};
    const idat = [];
    while (at < bytes.length) {
      const length = bytes.readUInt32BE(at);
      const type = bytes.toString('ascii', at + 4, at + 8);
      const body = bytes.subarray(at + 8, at + 8 + length);
      chunks[type] = body;
      if (type === 'IDAT') idat.push(body);
      at += 12 + length;
    }
    assert.ok(chunks.IHDR && chunks.PLTE && chunks.IEND);
    const width = chunks.IHDR.readUInt32BE(0);
    const height = chunks.IHDR.readUInt32BE(4);
    assert.equal(width, size, variant);
    assert.equal(height, size, variant);
    assert.equal(chunks.IHDR[9], 3, 'a palette image');
    assert.ok(chunks.PLTE.length % 3 === 0 && chunks.PLTE.length <= 768);
    /* inflateSync checks the Adler-32 the compressor wrote. */
    const pixels = inflateSync(Buffer.concat(idat));
    assert.equal(pixels.length, (width + 1) * height);
    for (let y = 0; y < height; y++) assert.equal(pixels[y * (width + 1)], 0, 'every row unfiltered');
    assert.ok(bytes.length < 40000, `${variant} drew ${bytes.length} bytes`);
  }
});

test('the board picture marks the last move, and the text board marks it too', () => {
  const game = play.move('11-15', play.new_game('english', 'both', 3).pdn, false);
  const rows = game.board.split('\n');
  /* White at the bottom, nobody's engine: 15 is on the fourth row, with Black's man that moved there bracketed. */
  assert.match(rows[3], /\[b\]/);
  assert.match(rows[2], / 11 /);
  const pixels = (answer) => {
    const bytes = Buffer.from(answer.picture, 'base64');
    let at = 8;
    const idat = [];
    let palette;
    while (at < bytes.length) {
      const length = bytes.readUInt32BE(at);
      const type = bytes.toString('ascii', at + 4, at + 8);
      if (type === 'IDAT') idat.push(bytes.subarray(at + 8, at + 8 + length));
      if (type === 'PLTE') palette = bytes.subarray(at + 8, at + 8 + length);
      at += 12 + length;
    }
    return { pixels: inflateSync(Buffer.concat(idat)), palette };
  };
  const { pixels: drawn, palette } = pixels(game);
  /* The middle of square 11's top-left corner area, which the move left: lit in the move colour. */
  const width = 383;
  const colourAt = (x, y) => {
    const index = drawn[y * (width + 1) + 1 + x];
    return [palette[index * 3], palette[index * 3 + 1], palette[index * 3 + 2]];
  };
  /* Square 11 is row 2, column 5: its corner, away from its number, is the lit colour. */
  assert.deepEqual(colourAt(6 + 5 * 46 + 40, 6 + 2 * 46 + 40), [0xc8, 0x9a, 0x32]);
  /* Square 13 is row 3, column 0, and untouched: the plain dark colour. */
  assert.deepEqual(colourAt(6 + 0 * 46 + 40, 6 + 3 * 46 + 40), [0xa0, 0x6c, 0x3e]);
});

test('a game is kept in the session: an empty game goes on with it, and a given one takes its place', () => {
  const store = sessionStore();
  const kept = plugin(store);
  const started = kept.new_game('english', 'black', 2);
  assert.match(started.kept, /kept in this conversation/);
  assert.ok(store.kept.has('checkers.game'));
  const moved = kept.move('11-15', '', true);
  assert.equal(moved.accepted, true);
  assert.equal(moved.moveCount, 2);
  const shown = kept.board('', '');
  assert.equal(shown.fen, moved.fen);
  /* Taken back: the person's move and the engine's answer, so it is the person's turn again. */
  const back = kept.undo(0, '');
  assert.deepEqual(back.tookBack.length, 2);
  assert.equal(back.moveCount, 0);
  assert.equal(back.turn, 'black');
  assert.equal(kept.board('', '').fen, started.fen);
  /* A game passed in replaces the kept one. */
  kept.load_pdn('W:WK1:BK32', '', 'both', 0);
  assert.equal(kept.legal_moves('', '').fen, 'W:WK1:BK32');
  /* Without a session nothing is kept, and an empty game is a sentence saying how to start one. */
  assert.throws(() => play.board('', ''), /there is no game here yet - start one with checkers_new_game/);
  assert.match(play.new_game('english', '', 3).kept, /pass pdn back as game/);
});

test('resigning and agreed draws are recorded, and a finished game takes no more moves', () => {
  const game = play.move('11-15', play.new_game('english', 'black', 3).pdn, true);
  const resigned = play.end_game('white', 'Black resigned', game.pdn);
  assert.equal(resigned.status, 'over');
  assert.equal(resigned.winner, 'white');
  assert.equal(resigned.result, '1-0');
  assert.match(resigned.pdn, /\[Termination "Black resigned"\]/);
  assert.match(resigned.pdn, /1-0$/);
  assert.equal(play.move('9-13', resigned.pdn, false).accepted, false);
  assert.equal(play.end_game('draw', '', resigned.pdn).accepted, false);
  /* Loaded back, it is still over. */
  assert.equal(play.load_pdn(resigned.pdn, '', '', 0).status, 'over');
  const drawn = play.end_game('draw', '', play.new_game('international', 'white', 3).pdn);
  assert.equal(drawn.result, '1-1');
  assert.match(drawn.reason, /draw agreed/);
  assert.throws(() => play.end_game('nobody', '', game.pdn), /not a result/);
  /* Undoing a finished game's last move opens it again. */
  const reopened = play.undo(1, play.move('14x23', from('B:W18:B14').pdn, false).pdn);
  assert.equal(reopened.status, 'playing');
});

test('a FEN handed back as the game is a position of the kept game: its variant, its players, its engine', () => {
  for (const [variant, person, move] of [
    ['russian', 'white', 'c3-d4'],
    ['brazilian', 'white', 'c3-d4'],
    ['international', 'white', '32-28'],
  ]) {
    const store = sessionStore();
    const kept = plugin(store);
    const started = kept.new_game(variant, person, 2);
    const moved = kept.move(move, started.fen, false);
    assert.equal(moved.accepted, true, variant);
    assert.equal(moved.variant, variant);
    assert.equal(moved.engine, 'black', variant);
    assert.equal(moved.level, 2, variant);
    assert.equal(moved.variantGuessed, undefined, variant);
    assert.match(store.get('checkers.game').pdn, /\[Engine "black"\]/, variant);
  }
  /* An international ending whose squares are all 32 or under is still international. */
  const store = sessionStore();
  const kept = plugin(store);
  kept.load_pdn('W:WK5:B28,32', 'international', 'white', 2);
  assert.equal(kept.board('W:WK5:B28,31', '').variant, 'international');
  /* With no game kept, the variant read off the squares is said to be a guess. */
  const guessed = play.legal_moves('W:W28:B19,23', '');
  assert.equal(guessed.fen, 'W:W28:B19,23');
  assert.match(play.board('W:W28:B19,23', '').variantGuessed, /read as English draughts .* checkers_load_pdn and the variant/);
  assert.equal(play.load_pdn('W:W28:B19,23', 'english', 'both', 0).variantGuessed, undefined);
});

test('a FEN read with no variant takes K46 as a king and B45 as a list, not as algebraic squares', () => {
  assert.equal(from('W:WK46:B32,18').variant, 'international');
  assert.equal(from('B:W18,24:B45,3').variant, 'international');
  assert.equal(from('W:WK5:B24,28').variant, 'english');
});

test('a FEN with two pieces on a square, or a man on the row it is crowned on, is refused', () => {
  assert.throws(() => from('W:W5:B5'), /second piece on 5/);
  assert.throws(() => from('W:W5,5:B12'), /second piece on 5/);
  assert.throws(() => from('W:W1,30:B12'), /white man on 1, the row it is crowned on/);
  assert.throws(() => from('W:W22:B12,30'), /black man on 30, the row it is crowned on/);
  assert.equal(from('W:WK1,30:BK29,12').fen, 'W:WK1,30:B12,K29');
});

test('the engine plays only its own side, and the person only theirs, where there is an engine', () => {
  const store = sessionStore();
  const kept = plugin(store);
  kept.new_game('english', 'black', 1);
  const early = kept.engine_move(0, '');
  assert.equal(early.accepted, false);
  assert.match(early.reason, /it is Black's turn, and the person plays Black - play their move with checkers_move first/);
  assert.equal(kept.board('', '').moveCount, 0);
  assert.equal(kept.move('11-15', '', false).accepted, true);
  const forEngine = kept.move('22-18', '', false);
  assert.equal(forEngine.accepted, false);
  assert.match(forEngine.reason, /it is White's turn, and the engine plays White - call checkers_engine_move/);
  assert.equal(kept.board('', '').moveCount, 1);
  assert.equal(kept.engine_move(0, '').engineSide, 'white');
  /* Two people and no engine: either side, either call. */
  const both = play.new_game('english', 'both', 2);
  const engineFirst = play.engine_move(1, both.pdn);
  assert.equal(engineFirst.engineSide, 'black');
  assert.equal(play.move('22-18', engineFirst.pdn, false).accepted, true);
});

test('a capture written whole is that capture, even where it is part of a longer one, and every move notated reads back', () => {
  const fen = 'B:Wg5,b4,a3,g3,b2,d2,h2:Bd8,f8,g7,a5';
  const game = from(fen, 'russian');
  assert.ok(game.legalMoves.includes('a5:c3:a1'), game.legalMoves.join(' '));
  assert.ok(game.legalMoves.includes('a5:c3:e1:h4:f6:a1'), game.legalMoves.join(' '));
  for (const written of game.legalMoves) {
    const played = play.move(written, game.pdn, false);
    assert.equal(played.accepted, true, `${written}: ${played.reason}`);
    assert.equal(played.played, written);
    /* And the record it writes is read back. */
    assert.equal(play.load_pdn(played.pdn, '', 'both', 0).fen, played.fen, written);
  }
  /* Every notated move of random games, on every board, is the one move it was written for. */
  let seed = 777;
  const random = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed / 0x7fffffff);
  for (const key of Object.keys(R.VARIANTS)) {
    const v = R.VARIANTS[key];
    const g = R.geometry(v.size);
    for (let n = 0; n < (key === 'canadian' ? 10 : 60); n++) {
      const board = R.startBoard(v);
      if (n % 2) {
        for (let s = 0; s < g.count; s++) if (board[s] && random() < 0.6) board[s] = 0;
        for (let s = 0; s < g.count; s++) if (board[s] && random() < 0.3 && !(g.row[s] === 0 || g.row[s] === g.size - 1)) board[s] *= 2;
      }
      const start = { board: Int8Array.from(board), side: v.first };
      const tokens = [];
      let side = v.first;
      for (let ply = 0; ply < 80; ply++) {
        const legal = R.generate(v, g, board, side);
        if (legal.length === 0) break;
        const move = legal[Math.floor(random() * legal.length)];
        tokens.push(R.notate(v, g, move, legal));
        R.play(board, move);
        side = -side;
      }
      const replayed = R.replay({ v, tags: {}, start, tokens, result: '*' });
      assert.equal(R.fenOf(v, g, replayed.board, replayed.side), R.fenOf(v, g, board, side), key);
    }
  }
});

test('a move is read with a space between its squares, or none, in either case', () => {
  const russian = play.new_game('russian', 'both', 2);
  for (const written of ['c3-d4', 'C3-D4', 'c3 d4', 'C3D4', 'c3d4', 'c3:d4', '22-18', '22 18']) {
    const played = play.move(written, russian.pdn, false);
    assert.equal(played.accepted, true, `${written}: ${played.reason}`);
    assert.equal(played.played, 'c3-d4', written);
  }
  assert.equal(play.move('11 15', play.new_game('english', 'both', 2).pdn, false).played, '11-15');
});

test('red is the dark side, and a position loaded with nobody named leaves the move with the person', () => {
  const red = play.new_game('english', 'red', 2);
  assert.equal(red.person, 'black');
  assert.equal(red.turn, 'black');
  const loaded = play.load_pdn('B:W18,30:B14,1', '', '', 0);
  assert.equal(loaded.turn, 'black');
  assert.equal(loaded.person, 'black');
  assert.equal(loaded.engine, 'white');
  assert.match(loaded.next, /person's turn/);
});

test('a position where one side has no pieces is a game already won', () => {
  const bare = play.load_pdn('W:W30:B', '', '', 0);
  assert.equal(bare.status, 'over');
  assert.match(JSON.stringify(bare), /no pieces left/);
});
