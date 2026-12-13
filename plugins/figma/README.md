# Figma

Figma files, read from a workflow or by an agent working on a design: what is
in a file - its pages and their top-level frames - what one frame is made of,
layer by layer with sizes, colours, text and type, auto layout and the
components and styles it uses, what it looks like - frames exported as
pictures, kept where an agent can look at them - what the design system
offers - components, styles and variables - what changed (the version
history) and what people said about it (comments). And, where the connection
allows it, a comment back: posting one, replying in a thread, and deleting
one's own.

## What it cannot do

**Figma's REST API cannot edit a design.** No layer, frame, text, style or
variable value can be created or changed through it - that is Figma's Plugin
API, which runs inside the Figma editor, not over the network. So this plugin
reads designs and comments on them, and nothing in it claims otherwise; an
agent asked to change a design can say what should change and, where allowed,
leave that as a comment pinned to the layer.

## The connection

It brings a connection kind of its own, **Figma**, which calls Figma's REST
API with a **personal access token**, sent as `X-Figma-Token` to the
connection's URL and nowhere else.

Make the token in Figma: the account menu, **Settings**, **Security**,
**Personal access tokens**, **Generate new token**. Give it an expiry and the
scopes for what it will be used for:

| Scope | For |
|---|---|
| `file_content:read` | `getFile`, `getNodes`, `findNodes`, `exportImages` |
| `file_metadata:read`, `file_versions:read` | `listVersions` |
| `file_comments:read` | `listComments` |
| `file_comments:write` | `postComment`, `replyToComment`, `deleteComment` |
| `library_content:read` | `listComponents`, `listStyles` of a file |
| `team_library_content:read` | `listComponents`, `listStyles` of a team library |
| `projects:read` | `listProjects`, `listProjectFiles`, where Figma offers it to the token |
| `file_variables:read` | `getVariables` - Enterprise plans only |
| `current_user:read` | testing the connection |

A token reads only what its owner can open in Figma, and a comment is posted
as its owner.

| Connection form | Value |
|---|---|
| **URL** | `https://api.figma.com` - the default |
| **Authentication** | *API key* |
| **Secret** | the personal access token |
| **Default team** | the number after `/team/` in the link to a team's page, used wherever a call names no team. Optional |
| **Changes allowed** | `yes` to let the comment-writing calls through this connection. Empty, they are refused |

Testing the connection asks Figma whose token it is (`GET /v1/me`), and,
where a default team is set, lists its projects.

The installation's proxy rules must allow `api.figma.com`, and the address
Figma renders exported pictures to - `figma-alpha-api.s3.us-west-2.amazonaws.com`
- for `exportImages` to fetch them. Those addresses are pre-signed, so the
token is never sent there.

## The calls

Every call takes the connection first, `figma`. Wherever a file is wanted, its
key or **a Figma link** will do - `https://www.figma.com/design/<key>/<name>?node-id=1-2`,
and `/file/`, `/proto/`, `/board/` and branch links alike - and a link's
`node-id` (`1-2`, as a link writes it) is read as the layer `1:2`.

| Call | What it does | |
|---|---|---|
| `getFile` | A file's outline: pages and top-level frames with their sizes, counts of components and styles; to a depth when asked; at a past version | reads |
| `getNodes` | Layers by id or link, compactly to a depth: box, fills and strokes as hex, radius, effects, auto layout, text and font, component and styles - or Figma's own JSON | reads |
| `findNodes` | Layers by name, text or type, with the path of names down to each | reads |
| `exportImages` | Layers rendered as PNG, JPG, SVG or PDF, each kept in the session under a `contentKey` | reads |
| `listProjects` | A team's projects | reads |
| `listProjectFiles` | A project's files, most recently changed first | reads |
| `listVersions` | A file's version history | reads |
| `listComments` | A file's comment threads with their replies and the layer each is pinned to | reads |
| `listComponents` | Published components or component sets of a file or a team library | reads |
| `listStyles` | Published colour, text, effect and grid styles of a file or a team library | reads |
| `getVariables` | A file's variables by collection, with every mode's value | reads |
| `postComment` | A comment on a file, pinned to a layer or not | **changes** |
| `replyToComment` | A reply in a comment's thread | **changes** |
| `deleteComment` | Deletes one of the token owner's own comments | **changes** |

Answers are compact on purpose. A Figma file's whole layer tree is easily
megabytes, so `getFile` answers the outline unless a depth is asked for, and
any description stops at 600 layers and says so. `getNodes` with `detail` set
to `full` answers Figma's own JSON for the layers asked, and is refused - with
what to ask instead - where that is too large to hand a model.

### Pictures

`exportImages` asks Figma to render the layers, then fetches up to six of the
pictures and keeps each in the AI session under a `contentKey`: the key an
agent looks at a picture by, and the one any tool that attaches or uploads a
file takes. Figma's own address comes back as well, and expires after 30 days.
Called where there is no session to keep them in - a workflow step - the
pictures come back as base64 instead. `keep` set to false answers the
addresses only.

### Variables

Figma serves variables through its REST API only to full members of an
**Enterprise** organization. Anywhere else `getVariables` is refused, and says
that this is why; `listStyles` and `getNodes` still say which colours and type
a design uses.

### Styles and components of a file

`listComponents` and `listStyles` of a file list what that file has
**published** to a library. A file that publishes nothing lists nothing,
though it may hold components - `getFile` counts them and `findNodes` with
type `COMPONENT` finds them.

## What is off until granted

Commenting is held in two places, and both have to say yes:

- **The agent.** A plugin's tools reach an agent only where they have been
  granted to it one by one, so an agent given the reading calls cannot post
  anything; each comment-writing call is a grant of its own.
- **The connection.** A workflow calls a plugin function without any agent
  grant, so every comment-writing call is refused before anything is sent
  unless the connection's **Changes allowed** is `yes`.

Only the token owner's own comments can be deleted; anybody else's is refused
before Figma is asked.

## Throttling

Figma answers `429` with a `Retry-After` when a token asks too often - and
allows a token whose owner has a View or Collab seat far fewer requests than
a full seat. The sandbox a plugin runs in has no way to wait, so the call fails
saying how long Figma asked for, and the server - which reads the same header
on its way through - waits outside the sandbox and calls again where the wait
is short.

## Why the REST calls are written by hand

Orknux's own rule is to use a vendor's SDK rather than hand-roll its protocol.
A plugin cannot: it is JavaScript run in GraalJS with no host access and no
Node, and it reaches the network only through the `orknux.http` helper the
server hands it, under the installation's proxy rules. Figma publishes no
client for its REST API beyond type definitions, so the plugin calls it
directly.

It ships a skill, *Working from a Figma design*, with how to read a file
without drowning in it - outline, then one frame, then a picture to look at -
where the colours, type, components and variables are, and what commenting may
and may not do.
