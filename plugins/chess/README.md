# Chess

A game of chess with an agent, in a chat. The person says their move in any
notation; the agent checks it, replies with a move of its own, and shows the
board - and the game ends when the rules say it does.

A language model is good company and a poor referee: it loses track of where
the pieces are within a dozen moves. So the model does the talking, and this
plugin keeps the board, applies the rules and plays the moves.

**Nothing to set up and nothing to grant but a picture.** The rules and the
engine are pure computation inside the plugin's sandbox - no network, no
connection, no key. The one capability it asks for, `RENDER_PNG`, is for
drawing the board as a picture; without it the board is shown as text.

## The tools

| tool | what it does |
|------|--------------|
| `chess_new_game` | starts a game - the person's colour (white, black or random), the engine's level from 1 to 10, and a FEN to start from if not the usual position |
| `chess_move` | plays the person's move after checking it: SAN (`e4`, `Nf3`, `exd5`, `O-O`, `e8=Q`), long algebraic (`Ng1-f3`) or UCI (`g1f3`). An illegal move answers `legal: false`, why in a sentence, and the legal moves |
| `chess_engine_move` | the engine chooses and plays the reply, with its evaluation and the line it expects |
| `chess_board` | the position as a picture kept in the conversation, and as text with coordinates |
| `chess_legal_moves` | every legal move, or those of the piece on one square |
| `chess_analyse` | who stands better, in pawns from each side's view or as a mate in N, the best move and the line - plays nothing |
| `chess_undo` | takes moves back - by default the person's last move and the reply to it |
| `chess_end_game` | records a resignation or an agreed draw |
| `chess_load_pgn` | reads a game written as PGN, or a position as a FEN, checking every move, to go on playing or to talk about |

Every answer says where the game stands: `status` is `playing`, `checkmate`,
`stalemate`, `draw` (by threefold repetition, the fifty-move rule or too
little material to mate) or `ended` (a resignation or an agreed draw), with
the `result` and the `reason` in words, whether the side to move is in
`check`, whose `turn` it is and who moves `next` - the player or the engine.

It brings one skill, **Playing chess with somebody in a chat**:
check every move with the tools rather than by eye, reply in the same turn,
show the board after each exchange, announce check and mate, and how to handle
a resignation, a draw offer and a request to take a move back.

## Setting up an agent to play

Give an agent the nine `chess_*` tools and the **chess_plugin** skill
catalog - that is where the server files a plugin's skills - and talk to it in
a chat. Telling it in its instructions to load the chess skill before the first
move is worth the sentence. Any model that calls tools will do: the rules and
the moves are the plugin's, so a small model plays as well as a large one and
only talks worse.

## Where the game lives

**In the conversation.** Every answer carries the game as `pgn` - the start
position when it is not the usual one, and every move since - and the
position it reached as `fen`. A PGN rather than only a FEN because a FEN
forgets: it cannot say that a position has stood twice before, and the third
time is a draw.

**And in the session's own store beside it.** Inside an AI session the game
is also kept under `chess.game` in the session store, so a tool called with
no `game` goes on with the conversation's game. That spares a model copying a
forty-move PGN into every call, which is where a model would drop a move.
The store is the session's: no other conversation sees it, and it goes when
the session does. Any tool takes `game` - a PGN, or a FEN for a position -
and a game passed that way wins and becomes the kept one, so a game can be
carried in from anywhere. Where there is no session (a workflow, the function
editor), every answer says `"kept": false` and the PGN has to travel in the
calls.

The PGN marks the engine's side by its name: `Orknux (level 5)`.

## The board

`chess_board` draws the position as an SVG - the pieces are this plugin's own
drawings, coordinates around the edge, the last move's two squares tinted
and a red glow under a king in check - and has the server turn it into a PNG,
which it keeps in the session's store under a `contentKey` such as
`chess.board.12.png`. The agent shows it by passing that key to the tool that
attaches a file to its answer - in a chat, `chat_attach_file`.

Every answer also carries `board`, the same position as text, for anywhere a
picture cannot go:

```
    a  b  c  d  e  f  g  h
8   ♜  ♞  ♝  ♛  ♚  ♝ [·] ♜   8
7   ♟︎  ♟︎  ♟︎  ♟︎  ·  ♟︎  ♟︎  ♟︎   7
6   ·  ·  ·  ·  · [♞] ·  ·   6
5   ·  ·  ·  ·  ♟︎  ·  ·  ·   5
4   ·  ·  ·  ·  ♙  ·  ·  ·   4
3   ·  ·  ·  ·  ·  ♘  ·  ·   3
2   ♙  ♙  ♙  ♙  ·  ♙  ♙  ♙   2
1   ♖  ♘  ♗  ♕  ♔  ♗  ·  ♖   1
    a  b  c  d  e  f  g  h
```

The last move's squares are in brackets. `{"style": "letters"}` draws
`KQRBNP` for white and `kqrbnp` for black instead, for a font or a dark theme
where the figurines are hard to tell apart. The board is seen from the
person's side unless `orientation` says otherwise.

## The engine

Written for this plugin: a 0x88 board with piece lists, a negamax
alpha-beta search with iterative deepening, principal-variation search, a
transposition table, null-move pruning, late-move reductions, futility
pruning, killer and history move ordering, and a quiescence search over
captures that looks at every evasion when in check, so a mate delivered by a
capture is seen. The evaluation is material and piece-square tables blended
from middlegame to ending, the bishop pair, and - with only a bare king left
against a rook or a queen - driving that king to the edge, so the ending is
actually won rather than wandered.

| level | plays like |
|-------|-----------|
| 1-2 | a beginner: a shallow look, and a wide random spread that lets plausible mistakes through |
| 3-4 | a casual player |
| 5 (default) | a club player |
| 6-7 | a strong club player, still with a little variety |
| 8-10 | the engine at full stretch - about 4 to 7 plies in a middlegame, more in an ending, with captures and checks followed to the end beyond that |

A weak level is weak by a random spread added to each move's score, never by
throwing pieces away at random; and no level ever misses a mate it has seen.

**What bounds it is the sandbox, not the clock.** A plugin's call is stopped
after a fixed number of statements - ten million unless an administrator
changed it - and the engine is sized to that: the search keeps an estimate of
the statements it has spent (fitted to where the server actually stopped it),
and level 10 spends about six million, about 75% of what the most expensive
middlegame positions were measured to allow. A move takes about half a
second. An installation that raised `ORKNUX_TUNING_PLUGIN_STATEMENT_LIMIT`
can say so in the plugin's one setting, **statementLimit**, and the engine
looks further in proportion; nothing in a plugin can read the limit itself.

## Licence

Apache License 2.0. The rules, the engine and the piece drawings are this
plugin's own; nothing is vendored.
