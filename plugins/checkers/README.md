# Checkers

Checkers - draughts - played in a chat. A person says their move, the agent
plays it through this plugin, the engine answers, and the board is drawn into
the conversation after every move. The plugin knows the rules, so the agent
never has to: a move that is not legal is refused with the reason a person
would want - a capture is compulsory, the capture has to go on, that piece is
not yours - and the moves there are instead.

Everything is computed in the plugin. It reaches nothing outside the sandbox
and asks for no permission and no capability.

## Variants

| Variant | Board | Rules |
|---|---|---|
| `english` (the default) | 8x8, Black first | English draughts / American checkers: men forward only, kings one square, any capture may be chosen, a man crowned in a capture stops there |
| `international` | 10x10, White first | Flying kings, men capture backwards, the capture taking the most pieces is compulsory, a man is crowned only where its move ends |
| `brazilian` | 8x8, White first | The international rules on the small board |
| `russian` | 8x8, White first | Flying kings, men capture backwards, any capture may be chosen, a man crowned in a capture goes on capturing as a king |
| `canadian` | 12x12, White first | The international rules on the large board |

Each is one row of a table in the code - board size, who moves first, whether
men capture backwards, whether kings fly, whether the most pieces must be
taken, and what a man reaching the far row in the middle of a capture does - so
another variant made of those rules is a line, not a module. Moves are written
the way each variant writes them: numbers on the English, international and
Canadian boards (`11-15`, `15x24x31`), squares on the Russian and Brazilian
ones (`c3-d4`, `c3:e5`). Either is read on any board.

A game is over when the side to move has no move, on the third repetition of a
position, or after a run of king moves with nothing captured and no man moved -
40 moves each in English checkers, 25 in international, 15 in Russian. The
international rules' shorter counts for particular endings (three kings against
one and the like) are not kept; a person can agree a draw.

## Tools

| Tool | What it does |
|---|---|
| `checkers_new_game` | Starts a game: the variant, which side the person plays (`first`, `second`, `white`, `black`, or `both` for two people and no engine) and the engine's level, 1 to 5 |
| `checkers_move` | Plays the person's move, checked; with `reply` the engine answers in the same call |
| `checkers_engine_move` | The engine chooses and plays a move, and says what it thinks of the position and the line it expects |
| `checkers_legal_moves` | The legal moves, each with the squares it lands on and the pieces it takes - for the whole side or one piece |
| `checkers_board` | The board as it stands, from either side |
| `checkers_load_pdn` | A game from PDN or a position from a FEN, every move checked, ready to go on from |
| `checkers_undo` | Takes back the person's last move and the engine's answer, or any number of half-moves |
| `checkers_end_game` | Records a resignation or an agreed draw |

Each is also a workflow function of the same name, with the same arguments.

It brings one skill, **Playing checkers with somebody in a chat**, which tells
an agent how to run a game: the board after every move, the person's moves
passed through as they wrote them, compulsory captures said out loud, and what
to do about resigning, draws, hints and taking moves back.

## Where the game lives

In the conversation. Every answer carries the position as a PDN FEN -
`B:W19,21,22,23,K30:B1,2,3,K28` - and the whole game as PDN: tags, the moves, and the
result, White's score first (`2-0` and `1-1` on the boards that score two a
win). Every tool takes either back as `game`.

Inside an AI session the game is also kept in that session's own store, which
nothing outside the conversation can read and which ends with it, so an agent
leaves `game` empty and goes on with the game it is playing rather than
copying a position back on every move. A game passed as `game` always wins and
becomes the kept one. Where there is no session - a workflow, a function tried
from its page - nothing is kept, and the answer says to pass its `pdn` back.

The engine's side and level are PDN tags of their own, `[Engine "white"]` and
`[Level "3"]`, so a game loaded back plays on as it was.

## The board

Drawn by the plugin as a PNG - the sandbox has no canvas, so it is squares and
discs rasterised here and compressed with a small deflate of its own - and
answered as `picture`, which the agent loop puts in the conversation where the
person sees it. The person's side is at the bottom, the dark squares carry
their numbers (or the edges their files and ranks), and the last move's
squares are lit, with the squares it captured on in red. Every board carries
the same `pictureKey`, so a turn that plays the person's move and the
engine's shows the board once, as it ended.

The same board comes back as text, for the agent to read and for anywhere a
picture is not shown - here after `11-15 24-19 15x24 28x19`, White at the
bottom:

```
  .  b  .  b  .  b  .  b
  b  .  b  .  b  .  b  .
  .  b  .  b  . 11  .  b
 13  . 14  . 15  . 16  .
  . 17  . 18  .[w]  . 20
  w  .  w  .  w  . 24  .
  .  w  .  w  .  w  . 28
  w  .  w  .  w  .  w  .
```

`b` and `w` are men, `B` and `W` kings, an empty dark square shows its number,
and the piece that moved last is in brackets.

## The engine

Alpha-beta with iterative deepening, a transposition table, killer and history
move ordering, and a capture extension - captures are compulsory, so a position
with one pending is never scored as it stands. It values material (a king is
worth 1.5 men in English checkers and about three where kings fly), advancing,
the centre, and a man kept on its own back row; ahead, it trades down, and in
an ending against kings alone it closes in and keeps them out of the double
corners.

| Level | | |
|---|---|---|
| 1 | beginner | two half-moves deep, picks among the moves within about a man of the best |
| 2 | casual | four half-moves, picks among the moves within a third of a man |
| 3 | club | the default |
| 4 | strong | |
| 5 | strongest | |

A plugin call is held to the sandbox's statement limit - ten million by
default, an Admin Settings limit - and the levels are budgets of it, measured
in the server's own engine: loading the plugin, replaying the game and drawing
the board come to about a million, and the strongest level searches with six
and a half million more. English checkers is searched on bitboards at under
two hundred statements a position, so level 5 looks at about 32,000 positions -
seven to nine half-moves deep in the middlegame, far deeper in an ending; the
other variants go through the general move generator, which costs four to
eight times as much a position, so the same level looks at four to eight
thousand. It plays sound, tactical checkers, and a strong player will beat it.
An installation that lowers the plugin statement limit should keep it above
nine million or stay below level 5.

    https://raw.githubusercontent.com/michjak-szymanski/orknux-extension/main/plugins/checkers/checkers.js
