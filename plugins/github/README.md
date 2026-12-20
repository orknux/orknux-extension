# GitHub

GitHub needs no trigger of its own: what an
installation already has is a webhook trigger, and this plugin is the other
half — verify the delivery is really GitHub's, then ask back. Search issues
and code, read a file at a ref, check what a build came to and read the
Actions log that says why, leave a comment where the conversation is - and
deliver a change: a branch, a commit of several files, and a pull request.

The functions serve workflows; the tools front them for agents, so a model
can work a repository the way a person does — look first, then speak. Calls
go through the server under `NETWORK_REQUEST`, against a GitHub connection -
a connection of the kind this plugin declares, holding the API root and a token.

## Thirty-nine functions, thirty-seven of them tools

Everything except the webhook pair is fronted to agents. `verify` and
`describe` are a trigger's, not a model's: one is an HMAC check and the other
turns a payload into a row a condition can read.

Every function that names a repository takes `owner` and `repo` — and takes
them loosely, which the section after the tables explains.

### The webhook half

| Function | Answers |
|---|---|
| `verify(headers, rawBody)` | Whether a delivery really came from GitHub, by its HMAC signature. This is the function a webhook trigger authenticates with. Needs `webhookSecret`; needs no GitHub credential. |
| `describe(headers, body)` | What a delivery is about, flattened into one `Delivery` a condition can read: `event`, `kind`, `action`, `repository`, `actor`, `title`, `url`, `number`, `ref`, `commits`. The event name lives in the headers, which is why both are arguments. |

### Searching

All three take GitHub's own search syntax, and all three are scoped to
`organization` when the query does not say where to look.

| Function | Answers |
|---|---|
| `searchPulls(query, limit = 20)` | `total` and `matches` — `number`, `title`, `state`, `repository`, `author`, `updated`, `url`. Qualifiers: `repo:owner/name`, `author:login`, `is:open`, `review:required`, `"an exact phrase"`. |
| `searchCode(query, limit = 20)` | `total` and `matches` — `repository`, `path`, `url`, and the matching `fragments`. Qualifiers: `repo:owner/name`, `path:src`, `language:go`, `filename:Dockerfile`. |
| `searchCommits(query, limit = 20)` | `total` and `matches` — `repository`, `sha`, `message`, `author`, `date`, `url`. Qualifiers: `repo:owner/name`, `author:login`, `committer-date:>2026-01-01`. |

### Reading a repository

| Function | Answers |
|---|---|
| `listRepos(owner, limit = 30)` | Repositories, most recently pushed first: `name`, `fullName`, `description`, `defaultBranch`, `private`, `pushed`, `url`. An empty `owner` uses `organization`; with neither, whatever the token itself can see. Works for a user as well as an org. |
| `listFiles(owner, repo, ref = "")` | Every path at one ref, from the git tree: the `ref` read, the `files`, a `count`, and `truncated` where the tree was too large for GitHub to hand over whole. |
| `openFile(owner, repo, path, ref = "", fromLine = 1, toLine = 0, numbered = false)` | One file as the text it is. `path` is from the repository root. `fromLine` and `toLine` (1-based, inclusive; `0` for the end) read only a stretch, and `numbered` prefixes every line with its number, as `  12| text`. Either one adds a first line saying which lines these are and how many the file has; with neither, the answer is the file and nothing else. |
| `findInFile(owner, repo, path, pattern, ref = "", regex = false, context = 0, limit = 50)` | The lines of one file that match, each by number: `lines` (the file's total), `matched`, and `matches` — `line`, `text`, and with `context` the `before` and `after` lines. `pattern` is plain text matched case-sensitively, or a JavaScript regular expression where `regex` is true. |
| `fileHistory(owner, repo, path, limit = 20)` | The commits that touched one file, newest first: `sha`, `message`, `author`, `date`, `url`. |
| `openPull(owner, repo, number)` | One pull request whole — `title`, `body`, `state`, `draft`, `merged`, `author`, `baseRef`, `headRef`, `headSha`, `mergeable`, `additions`, `deletions`, `url` — **and its changed files, each with the patch GitHub shows as the diff.** One call, not a walk. |
| `openCommit(owner, repo, sha)` | One commit whole, the same way: `message`, `author`, `date`, `parents`, counts, `url`, and the changed files with their patches. Takes a ref that names a commit as well as a sha. |
| `reviews(owner, repo, number)` | Where a pull request stands with its reviewers: `approved`, who approved, who is blocking, who was asked and has not answered, and every review in order. GitHub keeps each review as an event — this resolves them to where each person **stands**. |
| `buildStatus(owner, repo, ref)` | What the builds say about one commit, combining the two things GitHub keeps apart: the commit **status** and every **check run**, in one answer. `overall` is `failure`, `pending`, `success`, or `none` where nothing has reported; `statuses` and `checks` carry each reporter by name. Takes a sha, branch or tag. |

### GitHub Actions

`buildStatus` says a check is red; these say why. A run is found, its jobs say
which step failed, and the job's log is read cut down to that step - logs run
to thousands of lines, and a model handed a whole one reads the noise.

| Function | Answers |
|---|---|
| `workflowRuns(owner, repo, branch = "", status = "", event = "", workflow = "", headSha = "", limit = 20)` | The repository's runs, newest first, and `total` - each `id`, `name`, `title`, `branch`, `headSha`, `event`, `status`, `conclusion`, `runNumber`, `runAttempt`, `actor`, `created`, `updated`, `url`. Every filter is optional. `status` takes a status (`queued`, `in_progress`, `completed`) or a conclusion (`failure`, `success`, `cancelled`, `timed_out`…), as GitHub's own filter does. `workflow` is a file name (`ci.yml`), an id, or the workflow's name, which is looked up. `headSha` finds the run of one commit - a PR's `headSha` from `openPull`. |
| `runJobs(owner, repo, runId, attempt = 0)` | The run's jobs - `id`, `name`, `status`, `conclusion`, `started`, `completed`, `url`, `runAttempt` - each with its `steps` (`number`, `name`, `status`, `conclusion`) and `failedStep`, the first that failed, named on its own. `failed` lists the jobs that failed. `attempt` reads an earlier attempt of a re-run run; `0` is the latest. Up to 100 jobs; `truncated` says when there were more. |
| `jobLog(owner, repo, jobId, tail = 200, grep = "", context = 3, failedStepOnly = false)` | What one job printed, as `text`: every line under its number in the whole log, as `  12\| text`, GitHub's time stamps taken off. By default the last `tail` lines (`0` for all). `grep` is a JavaScript regular expression, matched case-insensitively: only the lines that match, `context` lines either side, `--` between stretches, and `matched` the count. `failedStepOnly` first cuts the log to the step that failed - from its `##[group]Run …` line, above the first `##[error]`, to the next step's - and names it as `step`; `grep` and `tail` then apply inside it. **Capped at 40,000 characters**: a tail keeps the end, where the failure is, and a grep the first matches; `truncated` and `note` say what was left out and which argument reads it. |
| `runArtifacts(owner, repo, runId, limit = 30)` | What the run uploaded - `id`, `name`, `size` in bytes, `expired`, `created`, `expires` - and `total`. |
| `downloadArtifact(owner, repo, artifactId)` | Fetches one as the zip GitHub serves and keeps it in the session: `contentKey` is the key a tool that uploads, attaches or saves a file takes, never the bytes. Where there is no session to keep it in - a workflow step, an MCP call - `contentKey` is empty and `base64` carries the zip. Up to 5 MB, the server's default ceiling on a plugin download; an expired or larger artifact is refused in words before anything is fetched. |
| `rerunFailedJobs(owner, repo, runId)` | **Writes.** Starts a new attempt of a finished run that re-runs only its failed jobs and those that depend on them - the site's *Re-run failed jobs*. Answers `runId`, the new `runAttempt`, its `status` and `url`. For a job that failed on something that was not the change - a runner lost, a registry timing out; a test failing on its own assertion fails again. |

**Two hosts, not one.** GitHub answers a log or an artifact with a redirect
to its own storage - `*.blob.core.windows.net` and
`*.actions.githubusercontent.com` on github.com - so the installation's proxy
rules must allow those as well as the API root, or `jobLog` and
`downloadArtifact` are refused while everything else works. The server
follows the redirect and leaves the token behind at the change of host; the
storage address is signed and needs none.

**A long log can be longer than the server reads.** A plugin's text answer is
capped by the server - 2 MB by default, *The largest text answer a plugin's
request may read* under Admin → Settings → Limits - and the whole log is read
before it is cut. A job that prints more than that is refused with a sentence
saying so; raise the limit, or open the job on the site.

### Copilot agent tasks

Starting a cloud agent, watching it, and steering it. See the caveat below
about which token these accept.

| Function | Answers |
|---|---|
| `createAgentTask(owner, repo, prompt, baseRef = "", model = "")` | Starts a task: the agent works the prompt on its own branch and opens a draft pull request. `model` picks who works it; empty uses the connection's Default agent model, or GitHub's own choice. Answers `id`, `state`, `url`, `created`. |
| `listAgentModels()` | The models Copilot offers the token's plan - `id`, `name`, `vendor`, `preview` - and the connection's Default agent model, as `defaultModel`. Read from `api.githubcopilot.com/models`, which the installation's proxy rules must allow. |
| `agentTask(owner, repo, taskId)` | The task as GitHub sees it now — `state` (`queued`, `in_progress`, `completed`, `failed`, `waiting_for_user`, …), its pull request, and its **sessions**, whose ids the next function takes. |
| `agentTaskLogs(sessionId)` | The log text of one session: the agent's own account of what it read, decided and changed. |
| `messageAgentTask(owner, repo, pullNumber, message)` | Steers a running or finished task — different approach, more work, a fix. Done the way GitHub does it: a comment mentioning `@copilot` on the task's pull request. |

### Writing back

| Function | Answers |
|---|---|
| `comment(owner, repo, number, text)` | The plain kind, under the conversation. Works on an issue as well as a pull request. `text` is GitHub markdown. Answers the comment's `id` and `url`. |
| `reviewComment(owner, repo, number, path, line, text)` | The review kind, anchored to a file in the diff. `path` is as `openPull` lists it; `line` is the line **in the new version**, or `0` to speak about the file as a whole. |
| `replyToComment(owner, repo, number, commentId, text)` | Replies in the thread under one review comment. `reviewComment` answers an id, and a `review_comment` webhook carries one. |
| `pullComments(owner, repo, number)` | What was said on a PR besides the review summaries: every comment on the diff grouped into threads, each with its file, line and whether it is resolved or outdated, and the comments under the conversation. `unresolved` counts the threads still open. Read through GraphQL, because only GraphQL knows a thread is resolved. Up to 100 threads and 100 comments; `truncated` says when there were more. |
| `approve(owner, repo, number, text?)` | Approves the PR as whoever the token belongs to, with an optional note. GitHub refuses an approval of a PR the token's own account opened. Answers the review as `reviews` lists it. |
| `editPull(owner, repo, number, title?, body?)` | Changes the title, the description, or both; leave either out to keep it. The description is replaced whole, so read it with `openPull` first to change part of it. Answers `number`, `title`, `body` and `url` as they stand afterwards. |
| `markReadyForReview(owner, repo, number)` | Takes a pull request out of draft — the site's *Ready for review* button. Answers `number`, `draft` and `url`; `draft: false` is the proof it moved. A PR already out of draft is answered as it is. |
| `convertToDraft(owner, repo, number)` | The reverse: back into draft while work goes on. |


### Delivering code

Five functions take a change from nothing to a pull request without leaving the
plugin - what an agent asked to "deliver as a pull request" needs, and what used
to take the built-in `http_request` against GitHub's REST API. The order is the
point: **branch, write, open** - never a commit on the default branch.

| Function | Answers |
|---|---|
| `createBranch(owner, repo, name, from = "")` | **Writes.** Makes a branch. `from` is a branch, a tag or a commit sha; empty starts from the repository's default branch. Answers `name`, `ref`, `sha` (where it starts) and `from`. A name that is taken is refused by GitHub, in its words. A leading `refs/heads/` is tolerated. |
| `writeFiles(owner, repo, branch, message, files = [], deletions = [])` | **Writes.** One commit on an existing branch, however many files it touches, through the Git Data API: a blob for each file, one tree on top of the branch's own, one commit, and the branch moved to it. `files` is a list of `{ "path", "content" }` - the file is replaced whole, or made if it is new - with `"encoding": "base64"` for binary content and `"executable": true` for mode 100755. `deletions` is a list of paths to remove. Answers `branch`, the commit's `sha` and `url`, and how many files were `written` and `deleted`. Everything is checked before the first request, so a bad path in the fifth file leaves nothing behind; the branch is moved **without force**, so a branch that moved meanwhile is refused rather than overwritten. It never creates the branch: a branch that is not there is a 404, which is `createBranch`'s to fix. |
| `createPullRequest(owner, repo, head, base, title, body = "", draft = false)` | **Writes.** Opens a pull request. `head` is the branch with the changes (`owner:branch` from a fork); an empty `base` is the default branch. Answers `number`, `url`, `draft`, `head` and `base`. |
| `updatePullRequest(owner, repo, number, title = "", body = "", state = "keep", draft = "keep")` | **Writes.** Changes only what is given: an empty `title` or `body` stays as it is (the description is replaced whole - read it with `openPull` first to change part of it), `state` is `open`, `closed` or `keep`, `draft` is `draft`, `ready` or `keep`. The draft move goes through GraphQL, the way `markReadyForReview` does. Answers `number`, `title`, `body`, `state`, `draft` and `url` as they stand afterwards. |
| `mergePullRequest(owner, repo, number, method = "merge", commitTitle = "", commitMessage = "")` | **Writes, and cannot be undone.** Merges with `merge`, `squash` or `rebase`. GitHub's refusal - a draft, a conflict, a required check or review missing - is passed on in its words. Answers `merged`, the `sha` of the commit on the base branch and GitHub's `message`. |

A whole delivery is three calls:

```
github_createBranch      {"github": "<connection>", "owner": "acme", "repo": "api", "name": "fix/login"}
github_writeFiles        {"github": "<connection>", "owner": "acme", "repo": "api", "branch": "fix/login",
                          "message": "Fix the login redirect", "files": [{"path": "src/login.ts", "content": "..."}]}
github_createPullRequest {"github": "<connection>", "owner": "acme", "repo": "api", "head": "fix/login",
                          "base": "", "title": "Fix the login redirect", "body": "Why, and how it was tested."}
```

and the `url` the last one answers is the one to give a person. The functions
that already exist read the result back: `openPull` for the diff, `buildStatus`
for the checks.

## What "approved" means, and what it does not

GitHub keeps every review as an event, so the same person shows up as often as
they reviewed. Counting those events answers the wrong question — somebody who
asked for changes in the morning and approved after lunch would read as
blocking. `reviews` resolves the history the way GitHub itself does:

- an approval or a change request **replaces** that person's previous one
- a dismissal **clears** it
- a review that only comments **leaves it exactly as it was**

`approved` is then the useful boolean: somebody approved and nobody is standing
on changes requested. One blocker outweighs any number of approvals.

**It is not `mergeable`.** That field answers whether the branches conflict, and
a pull request can be `mergeable: true` with zero approvals and a branch rule
refusing it — reading it as "ready to merge" is the mistake this call exists to
stop.

`approvers` and `blockers` name the people, which is what a policy asking for
two approvals actually needs; `requested` and `requestedTeams` are the ones who
were asked and have not answered, which is who a nudge goes to.

## Naming a repository three ways

Every repository function takes the same pair, and accepts all of these:

```
openPull(github, 'acme', 'web', 42)     // owner and repo
openPull(github, '', 'acme/web', 42)    // the whole thing in one, which is how people say it
openPull(github, '', 'web', 42)         // owner from the connection's Organization
```

That is deliberate. A model asked about "the web repo" writes `acme/web`
without being told to, and a workspace that lives in one organization should
not spell it into every call. An empty `owner` with no configured
`organization` is the one case that refuses, and says so.

The same fallback runs the searches: a query with no `repo:`, `org:`, `user:`
or `owner:` qualifier gets `org:<organization>` appended, so *"login bug"*
searches the org's work rather than all of GitHub.

## Parameters

| Name | |
|---|---|
| `webhookSecret` | The secret GitHub signs deliveries with. **Secret**, so a typed-in value is refused — a workspace variable is the only answer it takes. Only `verify` uses it, so a workspace that never points a webhook trigger at GitHub leaves it empty. |

That is the only one. **No connection, organization or model is set here**:
they are the GitHub connection's.

### The GitHub connection

Every function except the webhook pair takes a **GitHub connection** as its
first argument, `github`, the way the Prometheus and Kafka plugins take
theirs. An agent names one of the connections it was granted; a workflow node
names the one it wants. So one workspace can reach github.com and an
Enterprise Server side by side, and a call says which.

1. Add a connection of the kind **GitHub**. Its address is the API root:
   `https://api.github.com`, the default, or `https://ghes.example.com/api/v3`
   for a GitHub Enterprise Server.
2. Authenticate with a **Bearer token**: a fine-grained personal access token,
   or a GitHub App user token — see *Token access* below for what it needs.
   The connection's check signs in and says whose token it is.
   **A plain HTTP connection to `api.github.com` is not one.** A connection of
   the plain *HTTP* kind - production's "Orknux GitHub" is one - looks the
   same on the Integrations page, but only a connection of the kind **GitHub**
   hands the plugin its address and its token. Given a plain HTTP one, every
   function here - the delivery ones included - refuses with *"not a GitHub
   connection of this plugin's kind"*, rather than send a request to no
   address. Make a new connection of the kind GitHub with the same token; the
   agent then needs that one granted. (The built-in `http_request` can reach
   GitHub through a plain HTTP connection, which is how code was delivered
   before these functions.)
3. Optionally fill in its two fields: **Organization**, the owner to fall back
   to as above, and **Default agent model**, the model an agent task uses when
   the call names none, as `listAgentModels` spells it (empty lets GitHub
   choose). Each connection has its own, so github.com and an Enterprise
   Server fall back to different organizations.
4. Grant it to the agents that should use it, under their **Connections**.

**From 2.x:** 3.0.0 drops the `organization` and `defaultModel` parameters.
Type them into the GitHub connection's **Organization** and **Default agent
model** fields instead; a value left in the old parameters is no longer read.
This needs an Orknux server that draws a connection type's fields.

**From 1.x:** 2.0.0 drops the `github` and `githubClassic` parameters, and the
`token`, `classicToken` and `apiUrl` ones before them. Grant the GitHub
connection to the agents instead; a token kept in `token` becomes a GitHub
connection first.

### When `buildStatus` wants a classic token

The commit status endpoints refuse a fine-grained token in setups a classic
token still reads, and GitHub refuses it two ways. A token minted without the
*commit statuses* or *checks* permission draws a `403`. A token an
organization has not approved draws a `404`, because GitHub will not admit a
private repository exists to a token it will not show it to. Everything else
may keep working, and the one call that does not is the one a review most
needs.

So `buildStatus` takes an optional last argument, `githubClassic`: a second
GitHub connection holding a classic token with `repo` scope. It asks under
`github` first and, on a `403` or a `404`, asks again under `githubClassic`. Each of its two reads — the combined status and
the check runs — falls back on its own, because a token can be refused one and
not the other. Any other answer, and a refusal with no classic token
configured, is the error it always was. Nothing else in the plugin ever sends
the classic token.

## Setting up the webhook

1. Load the plugin (**Plugins → Load a plugin**) and accept `TEXT_ENCODING`
   and `NETWORK_REQUEST`.
2. Put the webhook secret in a workspace variable and point `webhookSecret`
   at it.
3. Make an object with `repository` and `sender` on it — what every payload
   has in common, and what the trigger checks an arriving body against.
4. Make a webhook trigger on that object, authenticating with the function
   `github_verify`.
5. In the repository's settings, add a webhook at the trigger's URL, content
   type `application/json`, with that same secret.

The run is handed the body, and `webhook.headers` beside it — which is where
GitHub says which event this is. `github_describe` turns the pair into one
flat answer a condition or an action can read.

## What it asks for, and why

The delivery functions ask for nothing new: they are more requests under the
same `NETWORK_REQUEST`, and the file contents they send travel as JSON text, so
`TEXT_ENCODING` is not asked for them either.


`TEXT_ENCODING`, for `TextEncoder` and nothing else. GitHub signs the bytes it
sent, so the body has to become bytes the same way it was written — UTF-8 —
rather than by whatever a hand-rolled loop does with a character outside
ASCII. A pull request title with an accent in it is not an edge case.

`NETWORK_REQUEST`, the widest capability there is, asked for because this
plugin is about exactly one outside service: every request goes to the API
root the GitHub connection holds, which is GitHub's or the GHES the workspace named. The plugin has
no network of its own — the server makes each call on its behalf.

### Token access

| For | Access |
|---|---|
| Everything that reads | Read on the repositories it should see |
| `comment`, `reviewComment`, `replyToComment`, `messageAgentTask`, `approve`, `editPull`, `markReadyForReview`, `convertToDraft` | Write on pull requests |
| `buildStatus` | Read on commit statuses and checks — or, failing that, a `githubClassic` connection with a classic `repo`-scope token |
| `workflowRuns`, `runJobs`, `jobLog`, `runArtifacts`, `downloadArtifact` | **Actions: read** on a fine-grained token; `repo` (or `public_repo` for public repositories) on a classic one |
| `createBranch`, `writeFiles` | **Contents: read and write** on a fine-grained token; `repo` on a classic one |
| `createPullRequest`, `updatePullRequest`, `mergePullRequest` | **Pull requests: read and write** - and *Contents: read and write* for `mergePullRequest`, which writes to the base branch. A branch protection rule or a required review still applies: the token does not get round it |
| `rerunFailedJobs` | **Actions: read and write** on a fine-grained token; `repo` on a classic one |
| The agent-task functions | A **user** token with Copilot access |

## Three caveats worth knowing before you debug them

**The Copilot agent API takes a user token only.** It is in public preview, and
a GitHub App installation token is refused by GitHub, not by this file. If
`createAgentTask` fails where everything else works, that is the reason.

**`listFiles` can answer `truncated: true`.** GitHub will not hand over a git
tree past a certain size, and a partial list presented as a whole one is worse
than a flag. Check it before concluding a path is absent.

**A `line` of `0` in `reviewComment` is a value, not a missing argument.** It
means *comment on the file rather than on a line*, which is a thing GitHub
supports and a thing reviewers do.

## The shapes it exports

Forty-six, so a workflow passes a pull request around rather than a bare map,
and a condition reads `.overall` instead of indexing into JSON.

| | |
|---|---|
| Webhook | `Delivery` |
| Pull requests and commits | `PullRequest`, `Commit`, `CommitSummary`, `ChangedFile` |
| Builds | `BuildStatus`, `Reporter` |
| Actions | `WorkflowRuns`, `WorkflowRun`, `RunJobs`, `Job`, `JobStep`, `JobLog`, `ArtifactList`, `Artifact`, `ArtifactDownload`, `Rerun` |
| Searches | `PullSearch`, `CodeSearch`, `CommitSearch`, and the `PullMatch`, `CodeMatch`, `CommitMatch` they hold |
| Listings | `RepoList`, `Repo`, `FileList`, `FileHistory` |
| Writing and agents | `Comment`, `PullComments`, `ReviewThread`, `ThreadComment`, `PullText`, `DraftState`, `AgentTask` |
| Delivering code | `Branch`, `FilesWritten`, `NewPull`, `PullState`, `MergeResult` |

`orkx plugin check` prints every field of every one of them.

## The skills it brings

**"Reviewing a pull request"** — how to read a PR properly before saying
anything about it.

**"Working with the Copilot coding agent"** — starting a task, following it,
and steering it without losing it. A fix to a pull request Copilot opened goes
to that pull request's session with `messageAgentTask`, never to a new PR or a
new task. Handing work over is said first - what was done and the session
link - and only then is the PR followed. Once Copilot has finished, the build is green and a review finds
nothing to object to, the agent takes the PR out of draft with
`markReadyForReview` - and leaves it a draft otherwise.

**"Getting a pull request build green"**, id `autofix-build` — waiting for a
PR's checks with `finish_answer`'s `wake_after_ms` rather than polling, reading
which check failed and what it said, and then either fixing it or handing it to
Copilot with `messageAgentTask` on that same pull request. Never
`createAgentTask` for a fix: that opens a second draft PR, and then the red one
is still red. On green, a Copilot draft that a review finds nothing wrong with
is taken out of draft. Where the red check is an Actions run, it reads the
failed step's log with `runJobs` and `jobLog` before deciding anything, and
re-runs only a failure that was not the change. It pins its id, because an agent node watching a PR
names it.

All three are granted like any other skill catalog; nothing is automatic.

## How it is laid out

One library travels with the file, and `libraries()` declares it: `lib/api.js`
— the door every REST call goes through, and the readers every answer is
picked apart with. What stays in `github.js` is what the plugin *declares*,
which is the part somebody loading it reads.

Written as JavaScript rather than TypeScript compiled to it: the server runs
JavaScript, and a plugin somebody may need to load in a hurry should not need
a build first.
