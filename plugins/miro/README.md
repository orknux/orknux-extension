# Miro

The Miro whiteboards one access token can see, read from a workflow or by an
agent: which boards there are, what is on one - sticky notes, shapes, text,
cards, frames, images, app cards and the connectors between them - as short
rows with their words and where they sit, and the tags and people on it. And,
where the connection allows it, what a facilitator does: add a sticky note, a
shape, some text, a card, a frame or a connector, lay a whole brainstorm out as
a grid that does not overlap, reword, recolour, move, tag or delete an item, and
make or copy a board.

## The connection

It brings a connection kind of its own, **Miro**, which calls Miro's REST API
v2 with an access token as a bearer token.

Make the token from a Miro app:

1. In Miro, open **Settings → Your apps** (or https://developers.miro.com,
   *Your apps*) and **Create new app**.
2. Under **Permissions**, tick **boards:read**, and **boards:write** if the
   changing calls should work. A connection that only reads needs only
   boards:read.
3. Turn **Expire user authorization token** off. Left on, the token is an
   OAuth token that lasts an hour, and this connection has nowhere to refresh
   it.
4. **Install app and get OAuth token**, pick the team, and copy the token Miro
   shows. It is shown once.

The token acts as the user who installed the app, in the team it was installed
in: it sees the boards that user can see there, and changes only the boards that
user may edit.

| Connection form | Value |
|---|---|
| **URL** | `https://api.miro.com` - the default |
| **Authentication** | *API key* |
| **Secret** | the access token |
| **Default board** | a board id or link, used wherever a call names no board. Optional |
| **Team** | a team id: where `createBoard` makes boards, and what `listBoards` is narrowed to. Optional |
| **Changes allowed** | `yes` to let the changing calls through this connection. Empty, they are refused |

The token is sent to the connection's own host and nowhere else - a `next` link
naming another host is refused rather than followed with it.

Testing the connection reads the token's own description (its user, team and
scopes), counts the boards it can see, opens the default board if one is set,
and says whether changes are allowed - and warns where they are allowed but the
token has no boards:write scope.

The installation's proxy rules must allow **`api.miro.com`**, since calls run
through the server under `NETWORK_REQUEST`.

## Boards and items by link

Anywhere a board is wanted, its link works as well as its id -
`https://miro.com/app/board/uXjVO1234abc=/` - so an agent handed a link by a
person can use it as it is. Anywhere an item is wanted, a link to it works too
(`https://miro.com/app/board/uXjVO1234abc=/?moveToWidget=3458764512345678901`),
and names its board, so the board can be left out. Every call that makes an
item answers its link.

## The calls

Every call takes the connection first, `miro`. Most take a `board` - an id or a
link - and fall back to the connection's default board.

| Call | What it does | |
|---|---|---|
| `listBoards` | The boards the token sees, most recently changed first; searched by `query` | reads |
| `getBoard` | One board: owner, team, who changed it, your role, how it is shared | reads |
| `listItems` | What is on a board, a row per item: type, text without HTML, centre, size, colour, tags, frame. By `types` and `frame` | reads |
| `getItem` | One item or connector in full, with its link | reads |
| `listFrameItems` | What one frame holds, with the frame's title and size | reads |
| `listConnectors` | The lines between items, each end named by its text | reads |
| `listTags` | The board's tags | reads |
| `listBoardMembers` | Who is on the board, and their role | reads |
| `createStickyNote` | One sticky note, in a colour, at a position or a free spot, in a frame | **changes** |
| `createStickyNotes` | Many sticky notes as a grid none overlap - in a new frame sized to fit, an existing frame (grown to fit) or beside everything on the board | **changes** |
| `createText` | A text item | **changes** |
| `createShape` | A shape with text in it: rectangle, circle, rhombus, ... | **changes** |
| `createCard` | A card with a title, description, due date and colour | **changes** |
| `createFrame` | A frame | **changes** |
| `createConnector` | A line from one item to another, with a caption and an arrow | **changes** |
| `updateItem` | Rewords, recolours, moves, resizes or restyles an item or connector, or moves it into a frame | **changes** |
| `deleteItem` | Deletes an item or connector, for good | **changes** |
| `tagItem` | Tags a sticky note or card, making the tag where the board has none of that title | **changes** |
| `untagItem` | Takes a tag off | **changes** |
| `createBoard` | Makes a new board | **changes** |
| `copyBoard` | Copies a board, everything on it, into a new one | **changes** |

Lists are capped - `listItems` at 200 rows unless `limit` says otherwise, 2000
at most, following Miro's cursor page by page - and say when they were cut and
how to narrow them. Text comes back without the HTML Miro keeps it in; text
sent is taken as plain text, its lines kept, unless it is written in Miro's
inline HTML (`<strong>`, `<ul><li>`, ...) - and then only those tags are kept,
a link only with an http, https or mailto address, and anything else is shown
as the text it is.

### Where things go

Miro places an item by its centre, measured from the board's centre - or, for
an item in a frame, from the frame's top-left corner. Every create takes a
`position`; left empty, a free spot is found so nothing is covered: inside a
frame, below what it holds already (the frame is grown to fit, its top-left
kept where it was so nothing in it moves); on the board, to the right of
everything there.

`createStickyNotes` works the grid out itself: each cell is a note's own size
(a square note is taller than it is wide) plus the gap, the columns make a
near-square grid unless `layout` says how many, and the block goes where the
rule above finds room. It sends the notes twenty at a time, which is Miro's
bulk limit; if Miro refuses a later batch - the rate limit, most likely - the
notes already made stay, and the answer lists which were not made.

## What is off until granted

Changing a board is held in two places, and both have to say yes:

- **The agent.** A plugin's tools reach an agent only where they have been
  granted to it one by one, so an agent given the reading calls cannot draw or
  delete anything; each changing call is a grant of its own.
- **The connection.** A workflow calls a plugin function without any agent
  grant, so every changing call is refused before anything is sent unless the
  connection's **Changes allowed** is `yes`. Leave it empty on a connection
  that should only read, and give its token only boards:read.

## Rate limits

Miro meters a token in credits per minute - a read costs less than a write, and
a bulk create more - and reports what is left on every response
(`X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`). An answer
carries a `rateLimit` note when less than a fifth of the minute's credits are
left, so an agent can slow down before it is refused. A `429` fails the call
saying when the budget resets; the sandbox a plugin runs in has no way to wait,
and the server - which reads the same headers on their way through - waits
outside it and calls again where the wait is short.

## Why the REST calls are written by hand

Orknux's own rule is to use a vendor's SDK rather than hand-roll its protocol.
A plugin cannot: it is JavaScript run in GraalJS with no host access and no
Node, and it reaches the network only through the `orknux.http` helper the
server hands it, under the installation's proxy rules. Miro's
`@mirohq/miro-api` client is built on Node's HTTP stack, so the plugin speaks
Miro's REST API v2 directly - a bearer token, JSON in and out, cursor and offset
paging.

It ships a skill, *Working on a Miro board*, with how to read a board without
spending its rate limit, how to draw on one so nothing overlaps, and what to
check before deleting.
