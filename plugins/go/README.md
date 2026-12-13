# Go

Play Go - weiqi, baduk - against an agent, in a chat. The person names their
moves the way a Go book writes them (D4, Q16, pass, resign); the agent checks
each one against the rules, answers with the engine's move and shows the board
as a picture after every turn. At the end it counts the game and writes the
whole record out as SGF, which any Go program opens.

Everything is computed inside the plugin: the rules, the engine, the count and
the picture. It asks for **no permission and no capability**, reaches nothing
outside the sandbox and needs no connection.

## Tools

| tool | what it does |
|------|--------------|
| `go_new_game` | A new game: 9x9 (the default), 13x13 or 19x19; the person's colour; Chinese (area) or Japanese (territory) rules; 2 to 9 handicap stones on the star points; komi 7.5 under Chinese rules, 6.5 under Japanese and 0.5 with a handicap unless given. |
| `go_play` | The person's move for the side to move. Refuses, with the reason, a point that is occupied, suicide, an immediate ko recapture, or (under Chinese rules) a move repeating an earlier whole-board position. `pass` and `resign` too. |
| `go_engine_move` | The engine's reply: a point, a pass when nothing is left worth playing, or a resignation when it cannot win. Levels 1 to 5. Answers the board as a picture. |
| `go_board` | The current position as a picture, coordinates on all four sides and the last move marked. |
| `go_score` | The count. After two passes it is final and becomes the record's result; before that, an estimate. Dead stones are guessed by playing the position out, or named by the players (`"C3 G7"`, `"none"`). The picture marks territory and fades the dead stones. |
| `go_undo` | Takes back the person's last move and the reply to it - or exactly as many moves as asked. |
| `go_load_sgf` | Loads a game from an SGF record (the main line), checking every move, and carries on from it. |

The same seven are workflow functions, `go_new_game` and so on, for anybody
building something else around a game.

It brings one skill, **Playing Go with somebody in a chat** (`go-in-chat`), in
the `go_plugin` skill catalog: grant the tools and that catalog to an agent,
and it knows how to run a game - default settings, every turn's two calls,
what to say, undo, passes, and agreeing on dead stones at the end.

## Where the game lives

The game is its SGF record, and every answer carries the whole of it. Whose
turn it is, the captures, the ko and whether the game is over are worked out by
replaying the record each time, so nothing beside it can disagree with the
moves.

Inside a chat the record is also kept in the session's own store under
`go.game` - a store every plugin has without asking, private to that one
session - so a model does not have to copy a long record back on every call,
which is exactly where a model makes mistakes. Each tool takes `game`; left
empty it uses the session's copy, and a record passed explicitly always wins
and becomes the kept one. Outside a session (a workflow) there is no store and
`game` has to be given. Each picture is kept there too, under
`go.board.<move>.png`, which is the key any tool that sends a file takes.

## The picture

A PNG the plugin draws and encodes itself - the server's renderer is a
capability to grant, and a board of lines and circles does not need one. It is
answered the way the server's own drawing tools answer, so the chat shows it to
the person and a model that can see reads it as well; every answer also carries
the position as a text board for one that cannot:

```
   A B C D E F G H J
 9 . . . . . . . . . 9
 7 . . + . + . + . . 7
 5 . . + . X .(O). . 5
   ...
```

`X` is Black, `O` White, `+` a star point, and the last move is in
parentheses. After a count, dead stones are `x` and `o` and territory `b` and
`w`. The picture's frame is dark unless the plugin's **Board theme** setting
says light.

## The engine, honestly

Monte-Carlo tree search with RAVE, after Petr Baudis' michi: light random
playouts that capture a stone left in atari, rescue one of their own, never
fill their own eye and avoid putting a big group in atari, with priors in the
tree for captures, escapes, self-atari, nearness to the last move and the third
and fourth lines.

Its budget is the sandbox's. A plugin call is stopped after the installation's
**plugin statement limit** - 10,000,000 statements by default - and a playout
move costs about 200 of them, so on a default installation the strongest level
looks at roughly 300-500 playouts on 9x9, 150-250 on 13x13 and 50-100 on
19x19, in about a second. That makes it:

- on **9x9**, a fair opponent for a beginner and an easy one for anybody who
  has played a few dozen games;
- on **19x19**, weak: it knows nothing of joseki or the opening, and plays the
  middle game by feel. It will lose to any club player.

Raising the limit is what makes it stronger, nearly in proportion. An
administrator can raise **Plugin statement limit** under Admin Settings -
Limits, and then set this plugin's **Statement limit** setting to the same
number, so the engine sizes its search to fit (it cannot read the limit
itself). At 100,000,000 the top level thinks for several seconds and looks
roughly ten times as far; the plugin also keeps under 18 seconds of thinking
whatever the limit, inside the default 30-second plugin timeout.

Level 1 spends a twelfth of the budget and picks loosely among the moves it
liked; level 3, the default, about half; level 5 all of it. The same position at the same level always
gets the same answer.

## Rules, and what is simplified

- Suicide is never allowed. Simple ko is always enforced; under Chinese rules
  positional superko is enforced too, under Japanese it is not.
- Area counting (Chinese, AGA, New Zealand) counts stones plus surrounded
  points; territory counting (Japanese, Korean) counts surrounded points plus
  prisoners. Empty points touching both colours belong to nobody. Seki is not
  recognised specially: under territory rules an eye inside a seki is counted
  as territory, which Japanese rules would not.
- A handicap game gets komi 0.5 and no extra compensation under area rules.
- Dead stones are a guess from random playouts and are shown to the players to
  agree on; naming them settles it.
- Rectangular boards, setup stones in the middle of a game and variations are
  not played: a record's main line is what is read.
