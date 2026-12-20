/*
 * GitHub, as a plugin.
 *
 * There is no GitHub trigger. What this
 * installation already had was a webhook trigger that answers on a path, checks
 * an arriving body against a shape, and asks a function whether the caller may
 * start anything. The first half of this file is that function, and knows
 * GitHub's three payloads well enough to say what one of them is about. The
 * second half faces the other way: functions that ask GitHub's REST API
 * questions — and post answers back — fronted as tools so an agent can work a
 * repository the way a person at the site would.
 *
 * The whole integration is therefore a file somebody loads and a workspace
 * points a trigger at. Nothing about GitHub is in the server, which is the point
 * of it being here: a repository host that changes its signature scheme is a new
 * version of this file, not a release.
 *
 * ## Setting one up
 *
 * 1. Load this plugin (Plugins, Load a plugin) and accept TEXT_ENCODING.
 * 2. Put the webhook secret in one of the workspace's variables, and point the
 *    plugin's `webhookSecret` parameter at it. It is declared as a secret, so a
 *    typed-in value is refused — a variable is the only answer it takes.
 * 3. Make an object with `repository` and `sender` on it, which is what every
 *    payload below has in common and is what the trigger checks an arriving body
 *    against.
 * 4. Make a webhook trigger on that object, authenticating with the function
 *    `github_verify`.
 * 5. In the repository's settings, add a webhook pointing at the trigger's URL,
 *    content type `application/json`, with that same secret, sending pull
 *    requests, pull request review comments and pushes.
 *
 * The run is handed the body, and `webhook.headers` beside it — which is where
 * GitHub says which event this is. `github_describe` turns the pair into one
 * flat answer a condition or an action can read.
 *
 * ## The API surface
 *
 * The webhook half needs no credential of GitHub's; everything else here does.
 * Those functions ask GitHub's REST API — search, repositories, pull requests,
 * commits, builds, files, comments, and the Copilot agent tasks — and a plugin
 * has no network, deliberately and permanently. So each call is made by the
 * *server* on the plugin's behalf, under the NETWORK_REQUEST capability a
 * person accepted, against the GitHub connection the call names as its first
 * argument, `github` - for an agent, one of the connections it was granted:
 * a connection of the kind this plugin declares, holding the API root as its
 * address and a Bearer token as its credential - a fine-grained personal
 * access token (or a GitHub App user token) with read access to the
 * repositories it should see, and write access to pull requests where the
 * commenting and the agent tasks are wanted.
 *
 * `buildStatus` takes an optional second one, `githubClassic`, for one corner of the API. The commit
 * status endpoints refuse a fine-grained token in setups a classic token
 * still reads: a token minted without the commit statuses or checks
 * permission draws a 403, and one an organization has not approved draws a
 * 404, since GitHub will not admit the repository exists to it. So
 * `buildStatus` asks under the `github` connection first and, on either, asks
 * again under the classic one. Nothing else reaches for it, and a workspace
 * whose fine-grained token reads builds fine never sets it. A second
 * connection rather than a second field because a connection holds one
 * secret, and a header value is not one: it is shown on the connection's page.
 *
 * `organization` is the owner every function falls back to when a call does not
 * name one — so "search the backlog" does not need the org spelled into every
 * query — and search queries that do not say where to look are scoped to it.
 * It and `defaultModel` are fields of the GitHub connection since 3.0.0, not
 * plugin settings: each GitHub a workspace holds falls back to its own.
 * A GitHub Enterprise Server is a connection whose address is its API root,
 * `https://ghes.example.com/api/v3`, instead of api.github.com.
 *
 * ## Why a connection and not three settings
 *
 * The API root and both tokens used to be the plugin's own parameters - `apiUrl`,
 * `token`, `classicToken` - and 1.13.0 made them a `github` connection, still
 * chosen once on the plugin's page. 2.0.0 takes that away too: the connection is
 * an argument of each call, as the Prometheus and Kafka plugins take theirs, so
 * an agent uses the GitHub connection it was granted. 3.0.0 moved the last two
 * settings that were about GitHub, `organization` and `defaultModel`, onto the
 * connection too; what is left on the Plugins page is the webhook's secret,
 * which belongs to a repository's webhook rather than to any connection. A connection is where a workspace already keeps
 * hosts - encrypted, checked, one row per host - so github.com and an
 * Enterprise Server sit side by side and a call says which.
 *
 * The agent-task functions drive GitHub's Copilot cloud agent. That API is in
 * public preview and only answers a *user* token — a GitHub App installation
 * token is refused by GitHub, not by this file. Steering a task that is already
 * running is done the way GitHub does it: a comment on the task's pull request
 * mentioning @copilot, which is what `messageAgentTask` posts.
 *
 * ## How the plugin is laid out
 *
 * One library travels with this file, and `libraries()` declares it:
 * `lib/api.js`, the door every REST call goes through and the readers every
 * answer is picked apart with. What stays here is what the plugin *declares*,
 * which is the part somebody loading it reads.
 *
 * There used to be a second, `lib/hashing.js`, holding SHA-256 and HMAC
 * written out longhand because the sandbox had no crypto. `orknux.crypto`
 * replaced it. That is not only less code: hashing by hand cost roughly a
 * thousand statements per 64 bytes, so a payload in the hundreds of kilobytes
 * ran the sandbox out of budget and the caller was refused — a limit that is
 * simply gone now, along with the advice to narrow which events the webhook
 * sends. The constant-time comparison is better too: one written in
 * JavaScript stops being constant-time the moment a JIT has looked at it.
 *
 * Written as JavaScript rather than as TypeScript compiled to it: the server
 * runs JavaScript, and a plugin somebody may need to load in a hurry should not
 * need a build first.
 *
 * Licensed under the Apache License, Version 2.0.
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  at,
  call,
  changedFile,
  download,
  escapedPath,
  graphql,
  header,
  ownerOr,
  pageSize,
  read,
  readOrClassic,
  repoNamed,
  repoPath,
  scoped,
  statusError,
} from './lib/api.js';

/** Where Copilot lists the models a token's plan offers; see listAgentModels. */
const COPILOT_MODELS = 'https://api.githubcopilot.com/models';

/**
 * The model a task is asked to use: the one the call named, else the plugin's
 * default, else null - which leaves the field out and lets GitHub choose.
 */
function chosenModel(settings, asked) {
  for (const one of [asked, settings.defaultModel]) {
    if (typeof one === 'string' && one.trim().length > 0) {
      return one.trim();
    }
  }
  return null;
}

/**
 * A hex digest as the base64 of the same bytes.
 *
 * GitHub spells its signature in hex and `orknux.crypto` answers base64, so
 * one of them has to be converted before they can be compared as bytes. Null
 * for anything that is not an even run of hex digits, which is not a
 * signature this would have vouched for anyway.
 */
function hexToBase64(hex) {
  if (typeof hex !== 'string' || hex.length === 0 || hex.length % 2 !== 0 || /[^0-9a-fA-F]/.test(hex)) {
    return null;
  }
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const bytes = [];
  for (let at = 0; at < hex.length; at += 2) {
    bytes.push(parseInt(hex.slice(at, at + 2), 16));
  }
  let written = '';
  for (let at = 0; at < bytes.length; at += 3) {
    const one = bytes[at];
    const two = at + 1 < bytes.length ? bytes[at + 1] : 0;
    const three = at + 2 < bytes.length ? bytes[at + 2] : 0;
    written += alphabet[one >> 2] + alphabet[((one & 3) << 4) | (two >> 4)];
    written += at + 1 < bytes.length ? alphabet[((two & 15) << 2) | (three >> 6)] : '=';
    written += at + 2 < bytes.length ? alphabet[three & 63] : '=';
  }
  return written;
}

/** The connection form's setup page, as markdown. */
/**
 * Which GitHub a call asks: a connection the caller names, as the Prometheus and
 * Kafka plugins take theirs. Not a setting on the plugin's page - an agent uses
 * the GitHub connection it was granted, and a workflow names the one it wants,
 * so one workspace can reach github.com and an Enterprise Server side by side.
 */
const GITHUB = {
  name: 'github',
  type: 'connection',
  description: 'Which GitHub to ask: a GitHub connection, which carries the API root and a Bearer token.',
};

/** buildStatus's fallback: a GitHub connection holding a classic token, asked where the first was refused. */
const CLASSIC = {
  name: 'githubClassic',
  type: 'connection',
  required: false,
  description:
    'Optional: a second GitHub connection, holding a classic token with repo scope, asked again where ' +
    'the first is refused (403 or 404) reading statuses or check runs.',
};

/** The plugin's own settings, with the connections this call was handed. */
function through(settings, github, githubClassic) {
  // The owner and the model are the connection's since 3.0.0, so github.com and an
  // Enterprise Server each fall back to their own organization.
  const fields = github?.fields ?? {};
  return {
    webhookSecret: settings?.webhookSecret,
    github,
    githubClassic: githubClassic ?? null,
    organization: fields.organization ?? null,
    defaultModel: fields.defaultModel ?? null,
  };
}

const GUIDE = `Reaching GitHub's API takes a token, and this connection keeps it encrypted.

1. **URL**: \`https://api.github.com\`, or for a GitHub Enterprise Server its API root,
   \`https://ghes.example.com/api/v3\`.
2. **Authentication**: Bearer token.
3. **Token**: a fine-grained personal access token, from GitHub's *Settings → Developer
   settings → Personal access tokens*, with read access to the repositories the workspace
   should see - and Pull requests: write, where commenting and Copilot agent tasks are
   wanted, plus Contents: write where an agent is to deliver code (branches and
   commits). A GitHub App user token works too; the agent-task functions answer only a user
   token.

Where an organization has not approved fine-grained tokens, or one cannot read commit
statuses, add a second connection holding a classic token with \`repo\` scope; \`buildStatus\`
takes it as \`githubClassic\` and falls back to it. Nothing else does.

An agent uses the GitHub connections it was granted: grant this one in the agent's
Connections. Nothing is set on the Plugins page.

The check signs in and says whose token this is.`;

export default class Github extends OrknuxPlugin {

  id() {
    return 'github';
  }

  apiVersion() {
    return 1;
  }

  parameters() {
    return [
      new OrknuxParameter({
        name: 'webhookSecret',
        description: 'The secret set on the repository\'s webhook, which every delivery is signed with.',
        type: 'string',
        // Optional since the API surface arrived: a workspace that only asks
        // questions of GitHub never sets up a webhook. `verify` answers false
        // while it is unset, which is the safe reading of not knowing.
        required: false,
        // The webhook's own secret. Declared as a secret so it cannot be typed
        // into the plugins page: the only way to answer it is to point at one of
        // the workspace's variables, which is where this installation encrypts
        // what it keeps.
        secret: true,
      }),
    ];
  }

  /*
   * The kind of host this plugin talks to, so a workspace can hold github.com
   * and an Enterprise Server by name rather than one token on the plugin's page.
   */
  connectionTypes() {
    return [
      {
        name: 'github',
        label: 'GitHub',
        description:
          'GitHub or a GitHub Enterprise Server: the API root as the address and a Bearer token - ' +
          'a fine-grained personal access token or a GitHub App user token.',
        urlPlaceholder: 'https://api.github.com',
        defaultUrl: 'https://api.github.com',
        guide: GUIDE,
        // Per connection rather than per plugin, so each GitHub a workspace holds has its own.
        fields: [
          {
            name: 'organization',
            label: 'Organization',
            description:
              'The owner every function falls back to when a call does not name one, ' +
              'and the org unqualified searches are scoped to. Optional.',
            placeholder: 'acme',
          },
          {
            name: 'defaultModel',
            label: 'Default agent model',
            description:
              'The model a Copilot agent task is worked by when the call names none, as listAgentModels ' +
              'spells it. Optional: left empty, GitHub chooses.',
            placeholder: 'claude-sonnet-4.6',
          },
        ],
        check: (connection) => {
          const answered = call({ github: connection }, { path: '/user' });
          if (answered.status === 401) {
            return { ok: false, message: 'GitHub refused the token: it is wrong, expired or revoked' };
          }
          if (answered.status >= 400) {
            return { ok: false, message: statusError(answered, '/user').message };
          }
          const login = at(answered.json, 'login');
          if (typeof login !== 'string') {
            return { ok: false, message: `${connection.url} answered, but not as GitHub's API: no login on /user` };
          }
          return { ok: true, message: `Signed in as ${login}` };
        },
      },
    ];
  }

  permissions() {
    // TextEncoder, and nothing else. GitHub signs the bytes it sent, so the
    // body has to become bytes the same way it was written — UTF-8 — rather
    // than by whatever a hand-rolled loop happens to do with a character
    // outside the ASCII range. A pull request title with an accent in it is
    // not an edge case.
    return ['TEXT_ENCODING'];
  }

  capabilities() {
    // The widest capability there is, asked for because this plugin is about
    // exactly one outside service: every request the functions below make goes
    // to the API root above, which is GitHub's or the GHES the workspace named.
    return ['NETWORK_REQUEST'];
  }

  libraries() {
    // The file that travels with this one — the complete list, shown to
    // whoever loads the plugin. Every relative import above resolves here.
    return ['lib/api.js'];
  }

  /*
   * The shapes these answers actually have.
   *
   * `map` says a structure came back and nothing about what is in it, so every
   * caller reads this file — or guesses — to learn that `patch` can be null
   * and `checks` is a list. Declared here, each travels with the plugin and
   * arrives in a workspace under its key: `github_PullRequest`.
   *
   * One thing deliberately stays a map. `agentTask` passes GitHub's own answer
   * through because that API is in public preview and its shape still moves —
   * a shape declared here would be a promise this file cannot keep.
   */
  objects() {
    return [
      new OrknuxObject({
        name: 'Delivery',
        description: "What one webhook delivery is about, flattened so a condition can read it.",
        properties: [
          { name: 'event', kind: 'string', description: "GitHub's own event name, from the header." },
          { name: 'delivery', kind: 'string', description: 'The delivery id, for finding it in the log.' },
          {
            name: 'kind',
            kind: 'string',
            description: 'pull_request, review_comment, push, or other for anything else.',
          },
          { name: 'action', kind: 'string', description: 'opened, closed, synchronize… Null on a push.' },
          { name: 'repository', kind: 'string', description: 'owner/name.' },
          { name: 'actor', kind: 'string', description: 'The login that caused it.' },
          { name: 'title', kind: 'string', description: 'The PR title, the comment body, or the head commit message.' },
          { name: 'url', kind: 'string', description: 'Where to read whatever this is about.' },
          { name: 'number', kind: 'number', description: 'The PR number, where there is one.' },
          { name: 'ref', kind: 'string', description: 'The branch pushed to. Null unless this is a push.' },
          { name: 'commits', kind: 'number', description: 'How many a push carried. Null unless this is a push.' },
        ],
      }),

      new OrknuxObject({
        name: 'ChangedFile',
        description: 'One file a pull request or a commit touched.',
        properties: [
          { name: 'path', kind: 'string', description: 'Where it sits in the repository.' },
          { name: 'status', kind: 'string', description: 'added, modified, removed, renamed.' },
          { name: 'additions', kind: 'number', description: 'Lines added.' },
          { name: 'deletions', kind: 'number', description: 'Lines taken out.' },
          {
            name: 'patch',
            kind: 'string',
            description: 'The diff GitHub shows. Null for a binary file, or one too large to diff.',
          },
        ],
      }),

      new OrknuxObject({
        name: 'PullRequest',
        description: 'One pull request, whole, with the diff that makes it.',
        properties: [
          { name: 'number', kind: 'number', description: 'What it is called on the site.' },
          { name: 'title', kind: 'string', description: 'The one-line title.' },
          { name: 'body', kind: 'string', description: 'The description, as GitHub markdown.' },
          { name: 'state', kind: 'string', description: 'open or closed — merged is its own field.' },
          { name: 'draft', kind: 'boolean', description: 'Whether it is still marked draft.' },
          { name: 'merged', kind: 'boolean', description: 'Closed and merged, rather than closed and dropped.' },
          { name: 'author', kind: 'string', description: 'The login that opened it.' },
          { name: 'baseRef', kind: 'string', description: 'The branch it would merge into.' },
          { name: 'headRef', kind: 'string', description: 'The branch it is on.' },
          { name: 'headSha', kind: 'string', description: 'What buildStatus and reviewComment anchor to.' },
          { name: 'mergeable', kind: 'boolean', description: 'Null while GitHub is still working it out.' },
          { name: 'additions', kind: 'number', description: 'Lines added across every file.' },
          { name: 'deletions', kind: 'number', description: 'Lines taken out across every file.' },
          { name: 'url', kind: 'string', description: 'The link for a person to open.' },
          { name: 'files', kind: 'array', of: 'ChangedFile', description: 'Every file it touches, with patches.' },
        ],
      }),

      new OrknuxObject({
        name: 'Commit',
        description: 'One commit, whole, with the diff that makes it.',
        properties: [
          { name: 'sha', kind: 'string', description: 'The full forty-character sha.' },
          { name: 'message', kind: 'string', description: 'The whole message, subject and body.' },
          { name: 'author', kind: 'string', description: 'The name in the commit itself.' },
          { name: 'login', kind: 'string', description: 'The GitHub account, where one is matched.' },
          { name: 'date', kind: 'string', description: 'When it was authored, ISO 8601.' },
          { name: 'parents', kind: 'array', of: 'string', description: 'Parent shas — two for a merge.' },
          { name: 'additions', kind: 'number', description: 'Lines added.' },
          { name: 'deletions', kind: 'number', description: 'Lines taken out.' },
          { name: 'url', kind: 'string', description: 'The link for a person to open.' },
          { name: 'files', kind: 'array', of: 'ChangedFile', description: 'Every file it touches, with patches.' },
        ],
      }),

      new OrknuxObject({
        name: 'Comparison',
        description: 'What lies between two commits: which way head moved from base, the commits and the files.',
        properties: [
          {
            name: 'status',
            kind: 'string',
            description: 'ahead (head is base plus commits - a forward deploy), behind (head is older - a rollback), diverged, or identical.',
          },
          { name: 'aheadBy', kind: 'number', description: 'Commits head has that base has not.' },
          { name: 'behindBy', kind: 'number', description: 'Commits base has that head has not.' },
          { name: 'totalCommits', kind: 'number', description: 'Every commit between them, on every page.' },
          { name: 'page', kind: 'number', description: 'Which page of the commits this is, from 1.' },
          { name: 'pages', kind: 'number', description: 'How many pages the commits come to at this page size.' },
          { name: 'url', kind: 'string', description: 'The comparison, for a person to open.' },
          { name: 'commits', kind: 'array', of: 'CommitSummary', description: "This page's commits, oldest first." },
          { name: 'files', kind: 'array', of: 'ChangedFile', description: 'The files changed between them, with patches.' },
          {
            name: 'truncated',
            kind: 'boolean',
            description: 'More lies between them than this answer holds: a later page of commits, or past the 300 files GitHub lists.',
          },
        ],
      }),

      new OrknuxObject({
        name: 'CommitSummary',
        description: 'A commit as a list answers it, without the diff.',
        properties: [
          { name: 'sha', kind: 'string', description: 'The full sha; openCommit takes it.' },
          { name: 'message', kind: 'string', description: 'The whole message.' },
          { name: 'author', kind: 'string', description: 'The name in the commit itself.' },
          { name: 'date', kind: 'string', description: 'ISO 8601.' },
          { name: 'url', kind: 'string', description: 'The link for a person to open.' },
        ],
      }),

      new OrknuxObject({
        name: 'Reporter',
        description: 'One thing that reported on a commit — a status context, or a check run.',
        properties: [
          { name: 'name', kind: 'string', description: 'What the check calls itself.' },
          { name: 'state', kind: 'string', description: 'A commit status: success, failure, pending, error.' },
          { name: 'status', kind: 'string', description: 'A check run: queued, in_progress, completed.' },
          { name: 'conclusion', kind: 'string', description: 'A finished check: success, failure, cancelled…' },
          { name: 'description', kind: 'string', description: 'What it said, where it said anything.' },
          { name: 'url', kind: 'string', description: 'Where to read the run.' },
        ],
      }),

      new OrknuxObject({
        name: 'Review',
        description: 'One review somebody left on a pull request.',
        properties: [
          { name: 'user', kind: 'string', description: 'Who left it.' },
          {
            name: 'state',
            kind: 'string',
            description: 'APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED.',
          },
          { name: 'submitted', kind: 'string', description: 'When, as ISO 8601.' },
          { name: 'body', kind: 'string', description: 'What they wrote, where they wrote anything.' },
          { name: 'url', kind: 'string', description: 'The review, for a person to open.' },
        ],
      }),

      new OrknuxObject({
        name: 'Reviews',
        description: 'Where a pull request stands with its reviewers.',
        properties: [
          {
            name: 'approved',
            kind: 'boolean',
            description:
              'Somebody approved and nobody is standing on changes requested. This is the ' +
              'question "has it been approved" actually means, and it is not the same as ' +
              'mergeable, which is only about conflicts.',
          },
          {
            name: 'state',
            kind: 'string',
            description: 'changes requested, approved, commented, or none where nobody has reviewed.',
          },
          { name: 'approvals', kind: 'number', description: 'How many people currently stand at approved.' },
          {
            name: 'changesRequested',
            kind: 'number',
            description: 'How many currently stand at changes requested — any of them blocks.',
          },
          {
            name: 'approvers',
            kind: 'array',
            of: 'string',
            description: 'Who those approvals belong to, which is what a policy asking for two of them needs.',
          },
          {
            name: 'blockers',
            kind: 'array',
            of: 'string',
            description: 'Who is asking for changes, and therefore who has to look again.',
          },
          {
            name: 'requested',
            kind: 'array',
            of: 'string',
            description: 'Asked to review and has not yet — the people a nudge would go to.',
          },
          { name: 'requestedTeams', kind: 'array', of: 'string', description: 'The same, for teams.' },
          {
            name: 'reviews',
            kind: 'array',
            of: 'Review',
            description:
              'Every review left, oldest first — one person appears as often as they reviewed. ' +
              'The counts above already resolve that; this is the history behind them.',
          },
        ],
      }),

      new OrknuxObject({
        name: 'BuildStatus',
        description: 'What every build said about one commit, both reporting schemes together.',
        properties: [
          {
            name: 'overall',
            kind: 'string',
            description: 'failure, pending, success, or none where nothing has reported.',
          },
          { name: 'sha', kind: 'string', description: 'The commit this is about.' },
          { name: 'statuses', kind: 'array', of: 'Reporter', description: 'From the commit status API.' },
          { name: 'checks', kind: 'array', of: 'Reporter', description: 'From check runs — Actions, and apps.' },
        ],
      }),

      new OrknuxObject({
        name: 'WorkflowRun',
        description: 'One run of a GitHub Actions workflow.',
        properties: [
          { name: 'id', kind: 'number', description: 'What runJobs, runArtifacts and rerunFailedJobs take.' },
          { name: 'name', kind: 'string', description: 'The workflow it is a run of.' },
          { name: 'title', kind: 'string', description: 'What the site shows for the run: usually the head commit\'s subject.' },
          { name: 'workflowId', kind: 'number', description: 'The workflow, by id.' },
          { name: 'runNumber', kind: 'number', description: 'The #n the site shows.' },
          { name: 'runAttempt', kind: 'number', description: 'Which attempt this is: 1, then one more per re-run.' },
          { name: 'branch', kind: 'string', description: 'The head branch.' },
          { name: 'headSha', kind: 'string', description: 'The commit it built.' },
          { name: 'event', kind: 'string', description: 'What started it: push, pull_request, schedule, workflow_dispatch…' },
          { name: 'status', kind: 'string', description: 'queued, in_progress, waiting, completed…' },
          { name: 'conclusion', kind: 'string', description: 'Once completed: success, failure, cancelled, skipped, timed_out… Null before.' },
          { name: 'actor', kind: 'string', description: 'The login that started it.' },
          { name: 'created', kind: 'string', description: 'ISO 8601.' },
          { name: 'updated', kind: 'string', description: 'ISO 8601.' },
          { name: 'url', kind: 'string', description: 'The run, for a person to open.' },
        ],
      }),

      new OrknuxObject({
        name: 'WorkflowRuns',
        description: "A repository's Actions runs, newest first.",
        properties: [
          { name: 'total', kind: 'number', description: 'How many runs match, whether or not all are listed.' },
          { name: 'runs', kind: 'array', of: 'WorkflowRun', description: 'Capped by limit.' },
        ],
      }),

      new OrknuxObject({
        name: 'JobStep',
        description: 'One step of an Actions job.',
        properties: [
          { name: 'number', kind: 'number', description: 'Its place in the job, from 1.' },
          { name: 'name', kind: 'string', description: 'As the workflow names it, or Run <command> where it does not.' },
          { name: 'status', kind: 'string', description: 'queued, in_progress, completed.' },
          { name: 'conclusion', kind: 'string', description: 'success, failure, skipped, cancelled… Null until it finishes.' },
        ],
      }),

      new OrknuxObject({
        name: 'Job',
        description: 'One job of an Actions run, with its steps.',
        properties: [
          { name: 'id', kind: 'number', description: 'What jobLog takes.' },
          { name: 'name', kind: 'string', description: 'As the workflow names it, matrix values included.' },
          { name: 'status', kind: 'string', description: 'queued, in_progress, waiting, completed.' },
          { name: 'conclusion', kind: 'string', description: 'success, failure, cancelled, skipped, timed_out… Null until it finishes.' },
          { name: 'started', kind: 'string', description: 'ISO 8601.' },
          { name: 'completed', kind: 'string', description: 'ISO 8601; null while it runs.' },
          { name: 'runAttempt', kind: 'number', description: 'Which attempt of the run it belongs to.' },
          { name: 'failedStep', kind: 'string', description: 'The name of the first step that failed, or null.' },
          { name: 'url', kind: 'string', description: 'The job, for a person to open.' },
          { name: 'steps', kind: 'array', of: 'JobStep', description: 'In the order they run.' },
        ],
      }),

      new OrknuxObject({
        name: 'RunJobs',
        description: 'The jobs of one Actions run, and which of them failed.',
        properties: [
          { name: 'runId', kind: 'number', description: 'The run these belong to.' },
          { name: 'total', kind: 'number', description: 'How many jobs the run has, whether or not all are listed.' },
          { name: 'failed', kind: 'array', of: 'string', description: 'The names of the jobs that ended failure or timed_out.' },
          { name: 'jobs', kind: 'array', of: 'Job', description: 'Up to 100.' },
          { name: 'truncated', kind: 'boolean', description: 'True where the run has more jobs than are listed.' },
        ],
      }),

      new OrknuxObject({
        name: 'JobLog',
        description: "A stretch of one Actions job's log, each line under its number in the whole log.",
        properties: [
          { name: 'jobId', kind: 'number', description: 'The job it is the log of.' },
          { name: 'lines', kind: 'number', description: 'How many lines the whole log has.' },
          { name: 'step', kind: 'string', description: 'With failedStepOnly: the step the stretch is from. Null otherwise.' },
          { name: 'from', kind: 'number', description: 'The first line of the stretch read, 1-based.' },
          { name: 'to', kind: 'number', description: 'The last line of the stretch read, inclusive.' },
          { name: 'matched', kind: 'number', description: 'With grep: how many lines matched. Null otherwise.' },
          { name: 'text', kind: 'string', description: 'The lines, as `  12| text`, timestamps taken off.' },
          { name: 'truncated', kind: 'boolean', description: 'True where something asked for was left out to keep the answer small.' },
          { name: 'note', kind: 'string', description: 'What was left out and how to read more, or null where nothing was.' },
        ],
      }),

      new OrknuxObject({
        name: 'Artifact',
        description: 'One file an Actions run uploaded.',
        properties: [
          { name: 'id', kind: 'number', description: 'What downloadArtifact takes.' },
          { name: 'name', kind: 'string', description: 'As the workflow named it.' },
          { name: 'size', kind: 'number', description: 'In bytes, zipped.' },
          { name: 'expired', kind: 'boolean', description: 'Past its retention: listed, but no longer downloadable.' },
          { name: 'created', kind: 'string', description: 'ISO 8601.' },
          { name: 'expires', kind: 'string', description: 'ISO 8601.' },
        ],
      }),

      new OrknuxObject({
        name: 'ArtifactList',
        description: "An Actions run's artifacts.",
        properties: [
          { name: 'total', kind: 'number', description: 'How many the run has, whether or not all are listed.' },
          { name: 'artifacts', kind: 'array', of: 'Artifact', description: 'Capped by limit.' },
        ],
      }),

      new OrknuxObject({
        name: 'ArtifactDownload',
        description: 'An artifact fetched as its zip, kept in the session under a key.',
        properties: [
          { name: 'id', kind: 'number', description: 'Which artifact.' },
          { name: 'name', kind: 'string', description: 'As the workflow named it.' },
          { name: 'size', kind: 'number', description: 'Bytes fetched.' },
          { name: 'contentType', kind: 'string', description: 'application/zip.' },
          { name: 'contentKey', kind: 'string', description: 'Where the session keeps the zip: what a tool that uploads or saves a file takes. Empty where there is no session.' },
          { name: 'base64', kind: 'string', description: 'The zip itself, only where there was no session to keep it in. Null otherwise.' },
        ],
      }),

      new OrknuxObject({
        name: 'Rerun',
        description: 'A run asked to try its failed jobs again, as it stands afterwards.',
        properties: [
          { name: 'runId', kind: 'number', description: 'Which run.' },
          { name: 'runAttempt', kind: 'number', description: 'The attempt now running - one more than before.' },
          { name: 'status', kind: 'string', description: 'Usually queued, straight afterwards.' },
          { name: 'url', kind: 'string', description: 'The run, for a person to open.' },
        ],
      }),

      new OrknuxObject({
        name: 'Repo',
        description: 'One repository, as a list answers it.',
        properties: [
          { name: 'name', kind: 'string', description: 'Without the owner.' },
          { name: 'fullName', kind: 'string', description: 'owner/name, which every call here takes.' },
          { name: 'description', kind: 'string', description: 'Its one-line description, or null.' },
          { name: 'defaultBranch', kind: 'string', description: 'What an empty ref means.' },
          { name: 'private', kind: 'boolean', description: 'Whether the token is seeing it privately.' },
          { name: 'pushed', kind: 'string', description: 'When it last changed, ISO 8601.' },
          { name: 'url', kind: 'string', description: 'The link for a person to open.' },
        ],
      }),

      new OrknuxObject({
        name: 'PullMatch',
        description: 'A pull request as a search answers it.',
        properties: [
          { name: 'number', kind: 'number', description: 'openPull takes it.' },
          { name: 'title', kind: 'string', description: 'The one-line title.' },
          { name: 'state', kind: 'string', description: 'open or closed.' },
          { name: 'draft', kind: 'boolean', description: 'Whether it is still marked draft.' },
          { name: 'repository', kind: 'string', description: 'owner/name.' },
          { name: 'author', kind: 'string', description: 'The login that opened it.' },
          { name: 'updated', kind: 'string', description: 'ISO 8601.' },
          { name: 'url', kind: 'string', description: 'The link for a person to open.' },
        ],
      }),

      new OrknuxObject({
        name: 'CodeMatch',
        description: 'A file a code search matched, with the passages that matched.',
        properties: [
          { name: 'repository', kind: 'string', description: 'owner/name.' },
          { name: 'path', kind: 'string', description: 'From the repository root; openFile takes it.' },
          { name: 'url', kind: 'string', description: 'The link for a person to open.' },
          {
            name: 'fragments',
            kind: 'array',
            of: 'string',
            description: 'The matching passages — the half of a code search worth reading.',
          },
        ],
      }),

      new OrknuxObject({
        name: 'CommitMatch',
        description: 'A commit a message search matched.',
        properties: [
          { name: 'repository', kind: 'string', description: 'owner/name.' },
          { name: 'sha', kind: 'string', description: 'openCommit takes it.' },
          { name: 'message', kind: 'string', description: 'The whole message.' },
          { name: 'author', kind: 'string', description: 'The name in the commit itself.' },
          { name: 'date', kind: 'string', description: 'ISO 8601.' },
          { name: 'url', kind: 'string', description: 'The link for a person to open.' },
        ],
      }),

      new OrknuxObject({
        name: 'PullSearch',
        description: 'What a pull request search came to.',
        properties: [
          {
            name: 'total',
            kind: 'number',
            description: 'How many the whole search holds, not how many came back.',
          },
          { name: 'matches', kind: 'array', of: 'PullMatch', description: 'Capped by limit.' },
        ],
      }),

      new OrknuxObject({
        name: 'CodeSearch',
        description: 'What a code search came to.',
        properties: [
          { name: 'total', kind: 'number', description: 'How many the whole search holds.' },
          { name: 'matches', kind: 'array', of: 'CodeMatch', description: 'Capped by limit.' },
        ],
      }),

      new OrknuxObject({
        name: 'CommitSearch',
        description: 'What a commit search came to.',
        properties: [
          { name: 'total', kind: 'number', description: 'How many the whole search holds.' },
          { name: 'matches', kind: 'array', of: 'CommitMatch', description: 'Capped by limit.' },
        ],
      }),

      new OrknuxObject({
        name: 'RepoList',
        description: 'The repositories an owner has, most recently pushed first.',
        properties: [{ name: 'repos', kind: 'array', of: 'Repo', description: 'Capped by limit.' }],
      }),

      new OrknuxObject({
        name: 'FileList',
        description: 'Every file path in a repository at one ref, from its git tree.',
        properties: [
          {
            name: 'ref',
            kind: 'string',
            description: 'What was actually read — the default branch, where none was named.',
          },
          { name: 'files', kind: 'array', of: 'string', description: 'Paths from the repository root.' },
          { name: 'count', kind: 'number', description: 'How many paths came back.' },
          {
            name: 'truncated',
            kind: 'boolean',
            description: 'True where the tree was too large for GitHub to give whole, so files is incomplete.',
          },
        ],
      }),

      new OrknuxObject({
        name: 'FileHistory',
        description: 'The commits that touched one file, newest first.',
        properties: [{ name: 'commits', kind: 'array', of: 'CommitSummary', description: 'Capped by limit.' }],
      }),

      new OrknuxObject({
        name: 'LineMatch',
        description: 'One line of a file that matched, by its number.',
        properties: [
          { name: 'line', kind: 'number', description: '1-based; openFile\'s fromLine and toLine take it.' },
          { name: 'text', kind: 'string', description: 'The line itself.' },
          {
            name: 'before',
            kind: 'array',
            of: 'string',
            description: 'The lines just above it, in order. Null unless context was asked for.',
          },
          {
            name: 'after',
            kind: 'array',
            of: 'string',
            description: 'The lines just below it, in order. Null unless context was asked for.',
          },
        ],
      }),

      new OrknuxObject({
        name: 'FileMatches',
        description: 'Where a pattern occurs in one file, by line number.',
        properties: [
          { name: 'lines', kind: 'number', description: 'How many lines the file has in total.' },
          { name: 'matched', kind: 'number', description: 'How many lines matched, whether or not all are listed.' },
          { name: 'matches', kind: 'array', of: 'LineMatch', description: 'In file order, capped by limit.' },
        ],
      }),

      new OrknuxObject({
        name: 'AgentTask',
        description: 'A Copilot cloud agent task as it was started.',
        properties: [
          { name: 'id', kind: 'string', description: 'What agentTask takes to follow it.' },
          { name: 'state', kind: 'string', description: 'queued, in_progress, completed, failed…' },
          { name: 'url', kind: 'string', description: 'Where to watch it.' },
          { name: 'created', kind: 'string', description: 'ISO 8601.' },
        ],
      }),

      new OrknuxObject({
        name: 'AgentModel',
        description: 'A model Copilot offers this token.',
        properties: [
          { name: 'id', kind: 'string', description: 'What createAgentTask\'s model takes.' },
          { name: 'name', kind: 'string', description: 'What GitHub calls it on screen.' },
          { name: 'vendor', kind: 'string', description: 'Who makes it: Anthropic, OpenAI, Google…' },
          { name: 'preview', kind: 'boolean', description: 'Whether GitHub still calls it a preview.' },
        ],
      }),

      new OrknuxObject({
        name: 'AgentModels',
        description: 'The models Copilot offers this token, and the one tasks use when none is named.',
        properties: [
          { name: 'models', kind: 'array', of: 'AgentModel', description: 'Every chat model the plan enables.' },
          { name: 'defaultModel', kind: 'string', description: 'The plugin\'s default, or null where GitHub chooses.' },
        ],
      }),

      new OrknuxObject({
        name: 'Comment',
        description: 'A comment that was posted.',
        properties: [
          { name: 'id', kind: 'number', description: 'What replyToComment takes to thread onto it.' },
          { name: 'url', kind: 'string', description: 'The link for a person to open.' },
        ],
      }),

      new OrknuxObject({
        name: 'ThreadComment',
        description: 'One comment on a pull request - in a review thread or in the conversation.',
        properties: [
          { name: 'id', kind: 'number', description: 'What replyToComment takes, for a comment in a review thread.' },
          { name: 'author', kind: 'string', description: 'The login that wrote it.' },
          { name: 'body', kind: 'string', description: 'What it says, as GitHub markdown.' },
          { name: 'created', kind: 'string', description: 'When, as ISO 8601.' },
          { name: 'url', kind: 'string', description: 'The link for a person to open.' },
        ],
      }),

      new OrknuxObject({
        name: 'ReviewThread',
        description: 'One conversation anchored to a file in the diff, oldest comment first.',
        properties: [
          { name: 'path', kind: 'string', description: 'The file it is about.' },
          { name: 'line', kind: 'number', description: 'The line in the new version; null for a whole-file comment or an outdated one.' },
          { name: 'resolved', kind: 'boolean', description: 'Whether somebody marked it resolved.' },
          { name: 'outdated', kind: 'boolean', description: 'Whether the code it was about has since changed.' },
          { name: 'comments', kind: 'array', of: 'ThreadComment', description: 'The first is the one that opened it.' },
        ],
      }),

      new OrknuxObject({
        name: 'PullComments',
        description: 'Everything said on a pull request outside the review summaries.',
        properties: [
          { name: 'threads', kind: 'array', of: 'ReviewThread', description: 'Comments on the diff, by thread.' },
          { name: 'unresolved', kind: 'number', description: 'How many threads nobody has marked resolved.' },
          { name: 'conversation', kind: 'array', of: 'ThreadComment', description: 'Comments under the conversation, oldest first.' },
          { name: 'truncated', kind: 'boolean', description: 'True where there were more than 100 threads or 100 comments, and the rest are left out.' },
        ],
      }),

      new OrknuxObject({
        name: 'PullText',
        description: 'A pull request\'s title and description, as they stand after an edit.',
        properties: [
          { name: 'number', kind: 'number', description: 'Which pull request.' },
          { name: 'title', kind: 'string', description: 'The one-line title.' },
          { name: 'body', kind: 'string', description: 'The description, as GitHub markdown.' },
          { name: 'url', kind: 'string', description: 'The link for a person to open.' },
        ],
      }),

      new OrknuxObject({
        name: 'DraftState',
        description: 'A pull request after its draft state was set.',
        properties: [
          { name: 'number', kind: 'number', description: 'Which pull request.' },
          { name: 'draft', kind: 'boolean', description: 'Whether it is a draft now - false means it asks for review.' },
          { name: 'url', kind: 'string', description: 'The link for a person to open.' },
        ],
      }),

      new OrknuxObject({
        name: 'Branch',
        description: 'A branch that was made.',
        properties: [
          { name: 'name', kind: 'string', description: 'The branch name, without refs/heads/ - what writeFiles and createPullRequest take.' },
          { name: 'ref', kind: 'string', description: 'The full ref, refs/heads/<name>.' },
          { name: 'sha', kind: 'string', description: 'The commit the branch starts at.' },
          { name: 'from', kind: 'string', description: 'What it was made from: the branch, tag or sha asked for, or the default branch.' },
        ],
      }),

      new OrknuxObject({
        name: 'FilesWritten',
        description: 'The one commit writeFiles made.',
        properties: [
          { name: 'branch', kind: 'string', description: 'The branch the commit is now the head of.' },
          { name: 'sha', kind: 'string', description: 'The new commit.' },
          { name: 'url', kind: 'string', description: 'The link for a person to open the commit.' },
          { name: 'written', kind: 'number', description: 'How many files were added or changed.' },
          { name: 'deleted', kind: 'number', description: 'How many files were deleted.' },
        ],
      }),

      new OrknuxObject({
        name: 'NewPull',
        description: 'A pull request that was opened.',
        properties: [
          { name: 'number', kind: 'number', description: 'What every other pull request function takes.' },
          { name: 'url', kind: 'string', description: 'The link for a person to open.' },
          { name: 'draft', kind: 'boolean', description: 'Whether it was opened as a draft.' },
          { name: 'head', kind: 'string', description: 'The branch with the changes.' },
          { name: 'base', kind: 'string', description: 'The branch it asks to merge into.' },
        ],
      }),

      new OrknuxObject({
        name: 'PullState',
        description: 'A pull request after updatePullRequest changed it.',
        properties: [
          { name: 'number', kind: 'number', description: 'Which pull request.' },
          { name: 'title', kind: 'string', description: 'The one-line title.' },
          { name: 'body', kind: 'string', description: 'The description, as GitHub markdown.' },
          { name: 'state', kind: 'string', description: 'open or closed.' },
          { name: 'draft', kind: 'boolean', description: 'Whether it is a draft.' },
          { name: 'url', kind: 'string', description: 'The link for a person to open.' },
        ],
      }),

      new OrknuxObject({
        name: 'MergeResult',
        description: 'What merging a pull request came to.',
        properties: [
          { name: 'number', kind: 'number', description: 'Which pull request.' },
          { name: 'merged', kind: 'boolean', description: 'Whether it is merged now.' },
          { name: 'sha', kind: 'string', description: 'The commit the merge made on the base branch.' },
          { name: 'message', kind: 'string', description: 'GitHub\'s own words about it.' },
        ],
      }),
    ];
  }

  /*
   * Two pages, because there are two jobs here that go wrong in different
   * ways. Reviewing is a reading discipline; driving the Copilot agent is an
   * asynchronous protocol with a steering mechanism nobody guesses.
   */
  skills() {
    return [
      new OrknuxSkill({
        name: 'Reviewing a pull request',
        description: 'How to read a PR properly before saying anything about it.',
        content: `# Reviewing a pull request

## Read the whole thing first

\`github_openPull\` answers the description *and* every changed file with its
patch. Read all of it before forming a view. A review written from the title
and the first file is the kind that asks for a change the fourth file already
made.

Then \`github_buildStatus\` on the head sha. It reads both reporting schemes —
the commit status API and check runs — because CI uses both, and reading only
one says "green" about a commit the other knows is red. If it is failing, that
is the review: say which check and stop.

## Where a comment goes

Three doors, and picking wrong is most of what makes review comments
annoying:

- **\`github_reviewComment\`** — about a specific line. Pass the path and the
  line in the new version. This is where nearly everything belongs: a comment
  anchored to the code needs no explanation of where it is about.
- **\`github_comment\`** — about the change as a whole. The summary, the
  verdict, a question about the approach. One of these per review, not five.
- **\`github_replyToComment\`** — answering an existing thread. Use it rather
  than starting a parallel thread saying the same thing.

## What to say

Lead with whether it is correct. Style is worth mentioning once and never
twice. If something is wrong, say what input makes it wrong — a failure the
author can reproduce is a fix; "this looks fragile" is a conversation.

Look things up rather than assuming: \`github_openFile\` at the PR's head sha
shows what a function actually does now, and \`github_fileHistory\` shows
whether the line you are about to question was deliberate.

Find a line with \`github_findInFile\`, or \`github_openFile\` with \`numbered\`
and a \`fromLine\`/\`toLine\` range - never by counting lines yourself. To change
a file, clone the repository into a box with whatever box or shell tools you
have and edit it there with \`orkbox_edit\`, not by sending the whole file back.

## Searching first

\`github_searchCode\` before claiming something is unused, duplicated or
missing. "There is no test for this" is embarrassing when there is, in a file
you did not open.`,
      }),

      new OrknuxSkill({
        name: 'Working with the Copilot coding agent',
        description: 'Starting a GitHub agent task, following it, and steering it without losing it.',
        content: `# Working with the Copilot coding agent

\`github_createAgentTask\` hands a prompt to GitHub's Copilot cloud agent. It
works in its own branch and opens a draft pull request. This is asynchronous:
the call returns immediately and the work is not done.

## Choosing the model

Leave \`model\` empty unless somebody asked for one: the plugin's default is
used, or GitHub's own choice where there is none. When a person names a model -
"use Opus", "try GPT" - \`github_listAgentModels\` answers the ids this plan
offers; pass the one they meant, spelled as it spells it. The cloud agent takes
fewer models than chat does, and GitHub refuses one it does not take, naming
the problem - then pick another from the list or leave it empty.

## Write the prompt like a ticket

The agent cannot ask you a question. Everything it needs is in the prompt, so
say which files if you know them, what "done" looks like, and what must not
change. A vague prompt comes back as a vague diff an hour later.

## Say what you did first, then watch

Copilot takes many minutes, and whoever asked should not spend them wondering
whether anything happened. So the moment the work is handed over, tell them -
briefly, before you start following it:

- **what you did**: delegated the task to Copilot, or asked it to change
  something on its pull request;
- **where to watch it**: the \`url\` \`github_createAgentTask\` answers is the
  session link, and the comment \`github_messageAgentTask\` posts has a
  \`url\` of its own;
- **what happens next**: that you will follow it and come back when it is
  done or stuck.

Two or three lines, in the conversation they asked in - not a comment on the
pull request, which notifies everybody on it. For example: *"Delegated to
Copilot - session: <url>. I'll watch the PR and report back when it's ready or
needs you."*

Do this **before** the first wait. A wait ends your turn, and what you write
with it is a note to yourself rather than a reply - so feedback left for after
the wait reaches nobody until the whole job is over.

## Following it

\`github_agentTask\` answers the current state — \`queued\`, \`in_progress\`,
\`completed\`, \`failed\`, \`waiting_for_user\` — along with its pull request and
its sessions. **Do not poll it in a loop.** Check it when there is a reason
to, and where the reason is that the work is not finished yet, wait properly:
\`finish_answer\` takes \`wake_after_ms\`, which parks the step and comes back
to it rather than burning rounds.

\`github_agentTaskLogs\` takes a session id and answers the agent's own account
of what it read and decided. Read that before concluding the agent did
something stupid — it usually explains itself, and the explanation is often
that your prompt was ambiguous.

## Steering it

\`github_messageAgentTask\` is how you change course. It takes the **pull
request number**, not the task id, because the mechanism is GitHub's own: a
comment on the PR mentioning \`@copilot\`. The agent reads it and continues.

Use it for "use the existing helper in lib/ rather than writing a new one" or
"the tests fail, look at the timezone handling". One clear instruction at a
time; a comment containing five requests gets partially done.

## Fixing a pull request Copilot or you opened

When a pull request that Copilot opened - one you started with
\`github_createAgentTask\`, or one it opened for somebody else - needs a fix,
send the fix to that session: \`github_messageAgentTask\` on **that** pull
request's number. A review comment to address, a bug found in its diff, a
failing check, a change somebody asked for: all of them go there.

**Do not open a new pull request for it**, and do not start a new task with
\`github_createAgentTask\`. Either puts the fix on a branch of its own: the
original PR still has the problem, a second PR holds the answer, and somebody
has to work out which to merge and in what order. The session that wrote the
change has its context and its branch; the fix belongs inside it.

Check who opened it first: the pull request's author is Copilot's bot account,
or it is the PR \`github_agentTask\` names for a task you started. For a pull
request a person opened, say what needs fixing on the PR instead - it is theirs.

## When it is done: review it, then take it out of draft

Copilot opens its pull request as a **draft**, and a draft asks nobody for
review - so a finished change left in draft just sits there. Taking it out of
draft is your job, and it is the last step, once all of these hold:

1. **Copilot has finished.** \`github_agentTask\` says \`completed\` - not
   \`in_progress\`, and not \`waiting_for_user\`, which is it waiting on you.
2. **The build is green.** \`github_buildStatus\` on the head sha that
   \`github_openPull\` answers right now says \`success\`. Not the sha you
   saw earlier: if it moved, Copilot pushed again and that is the build to read.
3. **You reviewed it and have nothing to object to.** Read the whole diff
   \`github_openPull\` answers, not the title and the first file; look up what
   a changed function does now with \`github_openFile\` at the head sha before
   questioning it - \`github_findInFile\` or a \`numbered\` \`fromLine\`/\`toLine\`
   range finds the line, never counting; and check the change does what the
   task asked and nothing it was told to leave alone. Remember the agent had no more context than the
   prompt gave it. And \`github_pullComments\`: \`unresolved\` should be 0 -
   an open thread is somebody's objection that nobody has answered yet, and
   that is a complaint even when it is not yours.

Then:

    github_markReadyForReview {"owner": "acme", "repo": "api", "number": 412}

It answers \`draft\` - \`false\` is the proof it moved, so say it is ready
for review only after seeing that. If it refuses, say so; do not claim it
moved.

**If any of the three does not hold, leave it a draft.** Something to object
to goes back to Copilot with \`github_messageAgentTask\` on that same pull
request, as one clear instruction, and the three checks start again when it
has pushed. A pull request a person opened is theirs: say what you found on it,
and leave its draft state to them.

## One limit worth knowing

The agent-task API answers a **user** token only. A GitHub App installation
token is refused by GitHub itself, not by this plugin, and the refusal will
not obviously say so.`,
      }),

      new OrknuxSkill({
        /*
         * Pinned rather than derived, because this is the skill something
         * points at: an agent node watching a pull request names it, and so
         * does somebody typing the command marker into a channel. A derived
         * id would move the day the name did.
         */
        id: 'autofix-build',
        name: 'Getting a pull request build green',
        description:
          "How to wait for a PR's checks and get them passing - a wake-up rather than a poll, and " +
          'Copilot on the same pull request rather than a second one.',
        content: `# Getting a pull request build green

A build takes minutes and you take seconds, so most of this job is waiting
properly. There is a tool for that, and the rest is what to do when the wait
ends badly.

## Waiting is a call, not a loop

**\`finish_answer\` takes \`wake_after_ms\`.** Pass it and your turn ends
here, the step parks, and the run comes back to this same node when that many
milliseconds are up. Nothing is held while it runs down — no round open, no
model billed for the silence — which is why this is the only acceptable way to
wait for a build.

    finish_answer {"answer": "<the note, see below>", "wake_after_ms": 180000}

Two things the tool itself tells you, and they are worth reading rather than
guessing: **how many waits this step has left**, and **the longest one wait may
be**. Ask for longer and it is quietly shortened to that ceiling. Ask for zero
or less and the call is refused in words, your turn carries on, and you have
spent a round learning that. Where no waits are left the argument is not offered
at all — then finish, and say where things stand.

Do not hold the turn open instead, do not poll \`github_buildStatus\` over and
over inside one turn, and do not try to pass the time by thinking. Polling a
task in a tight loop is the same mistake and has the same answer.

## The note is your only memory

\`answer\` means two different things, and this is the trap:

- **with \`wake_after_ms\`** — it is a note to yourself. You are handed it
  back when the step wakes, under "you stopped here earlier to wait, and left
  yourself this note".
- **without it** — it is what the step answers with, for whatever node comes
  after. Leave it out where nothing follows.

A woken turn is handed the step's original input and that note, **and nothing
else**. No tool results, no reasoning, no record of what you already did. So
write the note as a handover to a stranger:

    PR 412 in acme/api, watching sha 9f2c1ab. Build was failing on
    "unit (3.12)": ImportError on services.billing.rates. Asked @copilot to
    fix it, attempt 2 of 3. If the sha has moved, it pushed.

Repo, PR number, the sha you are watching, which check was failing and what it
said, what you have already asked for, and which attempt this is. A note saying
"waiting for the build" is a note that makes you start again from the top.

## The loop, once

1. **\`github_openPull\`** for the PR — it answers \`number\`,
   \`headRef\`, \`headSha\` and \`url\`. Do this on every pass, waking
   included: a new commit moves the head sha, and the build you were watching
   belongs to a commit nobody is merging any more.
2. **\`github_buildStatus\`** on that head sha. It reads the commit status API
   *and* check runs, because CI uses both, and reading one of them says "green"
   about a commit the other knows is red. \`overall\` is \`failure\`,
   \`pending\`, \`success\` or \`none\`.
3. Then, by what it says:
   - \`pending\` — wait. Size the wait to the build rather than to your
     impatience: a suite that takes eight minutes deserves one wait of
     \`300000\`, not five of \`60000\`. You have a small number of them.
   - \`none\` — nothing has reported yet. One short wait; if it is still
     \`none\` after that, nothing is triggered by this branch and waiting
     longer will not change it. Say so and finish.
   - \`success\` — done. Say it once, in one place, and finish **without**
     \`wake_after_ms\`.
   - \`failure\` — the next two sections.

## When it is red: read it before touching it

\`statuses\` and \`checks\` name every reporter, with what it concluded, what
it said, and a \`url\` for the run. Find the one that failed and read what it
actually said. A build is red for a reason that is usually one line long, and
the whole job here turns on quoting that line rather than paraphrasing it.

Where it is an Actions check, read the run itself rather than the summary:
\`github_workflowRuns\` with the head sha as \`headSha\` finds the run,
\`github_runJobs\` says which job and which step failed, and
\`github_jobLog\` with \`failedStepOnly\` true answers what that step
printed - add \`grep\` for the error you are after rather than reading a
whole log. Where the log says the failure had nothing to do with the change -
a runner lost, a registry timing out - \`github_rerunFailedJobs\` tries the
failed jobs again; never re-run a test that failed on its own assertion.

\`github_openFile\` at the head sha shows what the failing code is now, and
\`github_fileHistory\` shows whether the line arrived in this PR or was
already there. That is worth a call before blaming anybody: a check that was
failing on the base branch too is not this PR's fault, and saying so is more
useful than a fix.

Find the failing line with \`github_findInFile\`, or \`github_openFile\` with
\`numbered\` and a \`fromLine\`/\`toLine\` range - never by counting lines
yourself. To change a file, clone the repository into a box with whatever box
or shell tools you have and edit it there with \`orkbox_edit\`, not by sending
the whole file back.

## Fix it, or hand it back — never open a second pull request

**Fixing it yourself** means using whatever tool you have that can change the
branch. Nothing in this plugin can: it reads code and writes words. So that is
your job only where a repository tool of your own is on the table, and it is the
right one for something small and certain — a missing import, a renamed symbol,
a formatting check.

**Otherwise hand it to Copilot, on the pull request that is failing:**

    github_messageAgentTask {"owner": "acme", "repo": "api", "pullNumber": 412,
                             "message": "the unit (3.12) check fails with
                             ImportError: cannot import name rates from
                             services.billing. Fix the import and leave the
                             public API alone."}

That posts a comment mentioning \`@copilot\` on **that** PR, so the fix lands
on **that** branch, inside the change it belongs to.

**Do not call \`github_createAgentTask\` for a fix.** It starts a task in a
branch of its own and opens a second draft pull request — so the failing PR is
still failing, a different PR holds the fix, and somebody has to merge the two
in the right order. One red build has become two open PRs and a merge question.
\`createAgentTask\` is for new work; \`messageAgentTask\` is for this.

Write the message as one instruction: the check's name, the error as it was
printed, and what must not change. Five requests in one comment get partly done.

## After you have asked

Tell whoever is waiting what you did before you wait: which check failed, that
you handed it to Copilot on this pull request, and the \`url\` of the comment
\`github_messageAgentTask\` answered. Two lines, where they asked - a wait
ends your turn, and its note reaches only you.

Wait longer than you would for CI alone — Copilot reads, edits and pushes, and
only then does CI run again. On waking, \`github_openPull\` first: a moved head
sha means it pushed, and you are watching a new build.
\`github_agentTask\` says whether it is \`in_progress\`, and
\`waiting_for_user\` means it is waiting on **you** to answer something.
\`github_agentTaskLogs\` on a session id is its own account of what it did,
which is usually the explanation for a fix that missed.

## When to stop

Stopping well is most of what makes this safe to leave running:

- **Green** — finish. One comment at most, and only where somebody is waiting
  to hear it. If the pull request is a Copilot draft, its task is \`completed\`,
  and you have read the whole diff and have nothing to object to, take it out
  of draft first: \`github_markReadyForReview\` with the owner, repo and number,
  and see \`draft\` come back \`false\` before saying so. Anything you would
  object to goes back to Copilot on the same pull request, and it stays a
  draft.
- **The same check failing after the same instruction twice** — stop asking.
  Say on the PR what fails, what was tried and what you think it needs
  (\`github_comment\`), and finish. A third identical comment to an agent that
  has already tried twice is noise in somebody's timeline.
- **The sha has not moved and the task is not working** — the instruction never
  landed. Say that, rather than waiting again.
- **Waits running out** — the tool says how many are left. Spend the last one on
  something that could plausibly change, and where nothing could, finish with
  the truth: what is red, what was asked, and what has not happened yet.

And comment *sparingly*. One comment when you take this on, one when it is over.
A comment on every pass turns a quiet wait into a notification every three
minutes for everybody on the PR.`,
      }),
    ];
  }

  /*
   * The agents' surface: every API function, fronted. Proxies rather than
   * copies, so the params, return types and implementations stay the
   * functions' own. `verify` and `describe` are deliberately not here — they
   * are the webhook trigger's machinery, and a model has no delivery to check.
   */
  tools() {
    return [
      new OrknuxFunctionTool({ function: 'searchPulls' }),
      new OrknuxFunctionTool({ function: 'listRepos' }),
      new OrknuxFunctionTool({ function: 'listFiles' }),
      new OrknuxFunctionTool({ function: 'openPull' }),
      new OrknuxFunctionTool({ function: 'searchCode' }),
      new OrknuxFunctionTool({ function: 'searchCommits' }),
      new OrknuxFunctionTool({ function: 'openCommit' }),
      new OrknuxFunctionTool({ function: 'compare' }),
      new OrknuxFunctionTool({ function: 'reviews' }),
      new OrknuxFunctionTool({ function: 'buildStatus' }),
      new OrknuxFunctionTool({ function: 'workflowRuns' }),
      new OrknuxFunctionTool({ function: 'runJobs' }),
      new OrknuxFunctionTool({ function: 'jobLog' }),
      new OrknuxFunctionTool({ function: 'runArtifacts' }),
      new OrknuxFunctionTool({ function: 'downloadArtifact' }),
      new OrknuxFunctionTool({ function: 'rerunFailedJobs' }),
      new OrknuxFunctionTool({ function: 'openFile' }),
      new OrknuxFunctionTool({ function: 'findInFile' }),
      new OrknuxFunctionTool({ function: 'fileHistory' }),
      new OrknuxFunctionTool({ function: 'createAgentTask' }),
      new OrknuxFunctionTool({ function: 'listAgentModels' }),
      new OrknuxFunctionTool({ function: 'agentTask' }),
      new OrknuxFunctionTool({ function: 'agentTaskLogs' }),
      new OrknuxFunctionTool({ function: 'messageAgentTask' }),
      new OrknuxFunctionTool({ function: 'comment' }),
      new OrknuxFunctionTool({ function: 'reviewComment' }),
      new OrknuxFunctionTool({ function: 'replyToComment' }),
      new OrknuxFunctionTool({ function: 'pullComments' }),
      new OrknuxFunctionTool({ function: 'approve' }),
      new OrknuxFunctionTool({ function: 'editPull' }),
      new OrknuxFunctionTool({ function: 'markReadyForReview' }),
      new OrknuxFunctionTool({ function: 'convertToDraft' }),
      new OrknuxFunctionTool({ function: 'createBranch' }),
      new OrknuxFunctionTool({ function: 'writeFiles' }),
      new OrknuxFunctionTool({ function: 'createPullRequest' }),
      new OrknuxFunctionTool({ function: 'updatePullRequest' }),
      new OrknuxFunctionTool({ function: 'mergePullRequest' }),
    ];
  }

  functions() {
    return [
      new OrknuxFunction({
        name: 'verify',
        description: 'Whether a delivery really came from GitHub, by its HMAC signature.',
        params: [
          { name: 'headers', type: 'map' },
          { name: 'rawBody', type: 'string' },
        ],
        returnType: 'boolean',

        /*
         * The bytes GitHub signed, not the JSON they parse to.
         *
         * `rawBody` is the request exactly as it arrived, which is what the
         * signature is over. Re-serialising the parsed body would reorder keys
         * and drop whitespace, and the digest of that is a digest of something
         * GitHub never sent.
         */
        run: (headers, rawBody) => {
          const secret = this.settings.webhookSecret;
          if (typeof secret !== 'string' || secret.length === 0) {
            // Unset — a workspace that only uses the API surface never answers
            // it. Answering no is the safe reading of not knowing.
            return false;
          }
          if (typeof rawBody !== 'string') {
            return false;
          }

          const sent = header(headers, 'x-hub-signature-256');
          if (sent === null || sent.indexOf('sha256=') !== 0) {
            // Unsigned, or signed with the SHA-1 scheme GitHub still sends in
            // `X-Hub-Signature` for compatibility. Neither is a delivery this
            // will vouch for: accepting the old header would let a caller
            // choose the weaker of the two.
            return false;
          }

          /*
           * `text` rather than bytes of our own: the server encodes it as
           * UTF-8, which is what GitHub signed. A pull request title with an
           * accent in it is not an edge case, and this is where getting the
           * encoding wrong would show up as a delivery quietly refused.
           */
          const mine = orknux.crypto.hmac('sha256', { text: secret }, { text: rawBody });
          if (mine.error !== undefined) {
            // A refusal is data here, and the honest reading of "could not
            // compute the signature" is that this delivery is not vouched for.
            return false;
          }

          /*
           * GitHub sends the digest as hex and crypto answers base64, so the
           * two are compared as the bytes they both stand for. Constant-time,
           * because a comparison that returns early tells whoever is guessing
           * how much of their guess was right, one byte at a time.
           */
          const theirs = hexToBase64(sent.slice('sha256='.length));
          if (theirs === null) {
            return false;
          }
          const same = orknux.crypto.timingSafeEqual({ base64: mine.base64 }, { base64: theirs });
          return same.equal === true;
        },
      }),

      new OrknuxFunction({
        name: 'describe',
        description: 'What a delivery is about: its event, who did it, where, and to what.',
        params: [
          { name: 'headers', type: 'map' },
          { name: 'body', type: 'map' },
        ],
        returnType: 'Delivery',

        /*
         * One answer for the three events the webhook is set up to send, so a
         * condition can ask `kind === 'push'` rather than working out which of
         * GitHub's shapes arrived from which fields happen to be present.
         *
         * `event` is a header rather than a body field, which is why the run is
         * handed `webhook.headers` at all. Anything else GitHub might send is
         * described as far as it has anything in common with these — `other`,
         * with the repository and the actor — rather than refused, because a
         * repository whose webhook was set to send everything should not make
         * this throw.
         */
        run: (headers, body) => {
          const event = header(headers, 'x-github-event');
          const repository = at(body, 'repository');
          const pull = at(body, 'pull_request');
          const comment = at(body, 'comment');

          const described = {
            event: event,
            delivery: header(headers, 'x-github-delivery'),
            kind: 'other',
            action: at(body, 'action'),
            repository: at(repository, 'full_name'),
            actor: at(at(body, 'sender'), 'login'),
            title: null,
            url: null,
            number: null,
            ref: null,
            commits: null,
          };

          if (event === 'pull_request') {
            described.kind = 'pull_request';
            described.number = at(body, 'number');
            described.title = at(pull, 'title');
            described.url = at(pull, 'html_url');
          } else if (event === 'pull_request_review_comment') {
            described.kind = 'review_comment';
            described.number = at(pull, 'number');
            described.title = at(comment, 'body');
            described.url = at(comment, 'html_url');
          } else if (event === 'push') {
            described.kind = 'push';
            described.ref = at(body, 'ref');
            const pushed = at(body, 'commits');
            described.commits = Array.isArray(pushed) ? pushed.length : 0;
            described.title = at(at(body, 'head_commit'), 'message');
            described.url = at(body, 'compare');
          }

          return described;
        },
      }),

      new OrknuxFunction({
        name: 'searchPulls',
        description:
          'Searches pull requests the way the site\'s search box does. GitHub\'s search syntax works: ' +
          'repo:owner/name, author:login, is:open, review:required, "an exact phrase". A query that does ' +
          'not say where to look is scoped to the configured organization. Answers the total and the ' +
          'matches - number, title, state, repository, author, updated and a url each. limit caps the ' +
          'matches.',
        params: [
          GITHUB,
          { name: 'query', type: 'string' },
          { name: 'limit', type: 'number', required: false, default: 20 },
        ],
        returnType: 'PullSearch',
        run: (github, query, limit) => {
          const settings = through(this.settings, github);
          const asked = `${scoped(settings, query)} is:pr`;
          const found = read(settings, {
            path: `/search/issues?q=${encodeURIComponent(asked)}&per_page=${pageSize(limit)}`,
          }).json;
          return {
            total: at(found, 'total_count'),
            matches: (at(found, 'items') ?? []).map((one) => ({
              number: at(one, 'number'),
              title: at(one, 'title'),
              state: at(one, 'state'),
              draft: at(one, 'draft'),
              repository: repoNamed(at(one, 'repository_url')),
              author: at(at(one, 'user'), 'login'),
              updated: at(one, 'updated_at'),
              url: at(one, 'html_url'),
            })),
          };
        },
      }),

      new OrknuxFunction({
        name: 'listRepos',
        description:
          'Lists repositories, most recently pushed first. Pass an organization or user as owner, or an ' +
          'empty owner for the configured organization - and with neither, the repositories the token ' +
          'itself can see. Answers name, fullName, description, defaultBranch, private, pushed and a url ' +
          'each. limit caps the list.',
        params: [
          GITHUB,
          { name: 'owner', type: 'string' },
          { name: 'limit', type: 'number', required: false, default: 30 },
        ],
        returnType: 'RepoList',
        run: (github, owner, limit) => {
          const settings = through(this.settings, github);
          const query = `per_page=${pageSize(limit)}&sort=pushed`;
          const fallback = settings.organization;
          const unnamed =
            (typeof owner !== 'string' || owner.length === 0) &&
            (typeof fallback !== 'string' || fallback.length === 0);

          let answered;
          if (unnamed) {
            answered = read(settings, { path: `/user/repos?${query}` });
          } else {
            /*
             * An owner is an organization or a user, and the caller should not
             * have to know which: ask as an org first, and read the one 404
             * that means "not an org" as an instruction to ask again.
             */
            const who = encodeURIComponent(ownerOr(settings, owner));
            answered = call(settings, { path: `/orgs/${who}/repos?${query}` });
            if (answered.status === 404) {
              answered = read(settings, { path: `/users/${who}/repos?${query}` });
            } else if (answered.status >= 400) {
              throw statusError(answered, `/orgs/${who}/repos`);
            }
          }

          const held = Array.isArray(answered.json) ? answered.json : [];
          return {
            repos: held.map((one) => ({
              name: at(one, 'name'),
              fullName: at(one, 'full_name'),
              description: at(one, 'description'),
              defaultBranch: at(one, 'default_branch'),
              private: at(one, 'private'),
              pushed: at(one, 'pushed_at'),
              url: at(one, 'html_url'),
            })),
          };
        },
      }),

      new OrknuxFunction({
        name: 'listFiles',
        description:
          'Lists every file path in a repository at one ref, from its git tree. Pass owner and repo (or ' +
          'the repo as owner/name, or an empty owner for the configured organization) and a branch, tag ' +
          'or commit sha - or an empty ref for the default branch. Answers the ref read, the paths, and ' +
          'truncated=true where the tree was too large for GitHub to give whole.',
        params: [
          GITHUB,
          { name: 'owner', type: 'string' },
          { name: 'repo', type: 'string' },
          { name: 'ref', type: 'string', required: false, default: '' },
        ],
        returnType: 'FileList',
        run: (github, owner, repo, ref) => {
          const settings = through(this.settings, github);
          const base = repoPath(settings, owner, repo);
          let marked = ref;
          if (typeof marked !== 'string' || marked.length === 0) {
            marked = at(read(settings, { path: base }).json, 'default_branch');
          }
          const tree = read(settings, {
            path: `${base}/git/trees/${encodeURIComponent(marked)}?recursive=1`,
          }).json;
          const files = (at(tree, 'tree') ?? [])
            .filter((one) => at(one, 'type') === 'blob')
            .map((one) => at(one, 'path'));
          return { ref: marked, files: files, count: files.length, truncated: at(tree, 'truncated') === true };
        },
      }),

      new OrknuxFunction({
        name: 'openPull',
        description:
          'Opens one pull request whole: title, body, state, draft, merged, author, baseRef, headRef, ' +
          'headSha, mergeable, additions, deletions, url - and its changed files, each with the patch ' +
          'GitHub shows as the diff. Pass owner and repo (or the repo as owner/name, or an empty owner ' +
          'for the configured organization) and the PR number.',
        params: [
          GITHUB,
          { name: 'owner', type: 'string' },
          { name: 'repo', type: 'string' },
          { name: 'number', type: 'number' },
        ],
        returnType: 'PullRequest',
        run: (github, owner, repo, number) => {
          const settings = through(this.settings, github);
          const base = repoPath(settings, owner, repo);
          const pull = read(settings, { path: `${base}/pulls/${number}` }).json;
          const files = read(settings, { path: `${base}/pulls/${number}/files?per_page=100` }).json;
          return {
            number: at(pull, 'number'),
            title: at(pull, 'title'),
            body: at(pull, 'body'),
            state: at(pull, 'state'),
            draft: at(pull, 'draft'),
            merged: at(pull, 'merged'),
            author: at(at(pull, 'user'), 'login'),
            baseRef: at(at(pull, 'base'), 'ref'),
            headRef: at(at(pull, 'head'), 'ref'),
            headSha: at(at(pull, 'head'), 'sha'),
            mergeable: at(pull, 'mergeable'),
            additions: at(pull, 'additions'),
            deletions: at(pull, 'deletions'),
            url: at(pull, 'html_url'),
            files: (Array.isArray(files) ? files : []).map(changedFile),
          };
        },
      }),

      new OrknuxFunction({
        name: 'searchCode',
        description:
          'Searches code the way the site\'s search box does. GitHub\'s qualifiers work: repo:owner/name, ' +
          'path:src, language:go, filename:Dockerfile. A query that does not say where to look is scoped ' +
          'to the configured organization. Answers the total and the matches - repository, path, url and ' +
          'the matching fragments each. limit caps the matches.',
        params: [
          GITHUB,
          { name: 'query', type: 'string' },
          { name: 'limit', type: 'number', required: false, default: 20 },
        ],
        returnType: 'CodeSearch',
        run: (github, query, limit) => {
          const settings = through(this.settings, github);
          const found = read(settings, {
            path: `/search/code?q=${encodeURIComponent(scoped(settings, query))}&per_page=${pageSize(limit)}`,
            // The variant that carries the matching fragments, which are the
            // half of a code search worth reading.
            accept: 'application/vnd.github.text-match+json',
          }).json;
          return {
            total: at(found, 'total_count'),
            matches: (at(found, 'items') ?? []).map((one) => ({
              repository: at(at(one, 'repository'), 'full_name'),
              path: at(one, 'path'),
              url: at(one, 'html_url'),
              fragments: (at(one, 'text_matches') ?? []).map((match) => at(match, 'fragment')),
            })),
          };
        },
      }),

      new OrknuxFunction({
        name: 'searchCommits',
        description:
          'Searches commit messages. GitHub\'s qualifiers work: repo:owner/name, author:login, ' +
          'committer-date:>2026-01-01. A query that does not say where to look is scoped to the ' +
          'configured organization. Answers the total and the matches - repository, sha, message, ' +
          'author, date and a url each. limit caps the matches.',
        params: [
          GITHUB,
          { name: 'query', type: 'string' },
          { name: 'limit', type: 'number', required: false, default: 20 },
        ],
        returnType: 'CommitSearch',
        run: (github, query, limit) => {
          const settings = through(this.settings, github);
          const found = read(settings, {
            path: `/search/commits?q=${encodeURIComponent(scoped(settings, query))}&per_page=${pageSize(limit)}`,
          }).json;
          return {
            total: at(found, 'total_count'),
            matches: (at(found, 'items') ?? []).map((one) => ({
              repository: at(at(one, 'repository'), 'full_name'),
              sha: at(one, 'sha'),
              message: at(at(one, 'commit'), 'message'),
              author: at(at(at(one, 'commit'), 'author'), 'name'),
              date: at(at(at(one, 'commit'), 'author'), 'date'),
              url: at(one, 'html_url'),
            })),
          };
        },
      }),

      new OrknuxFunction({
        name: 'openCommit',
        description:
          'Opens one commit whole: message, author, date, parents, additions, deletions, url - and its ' +
          'changed files, each with the patch GitHub shows as the diff. Pass owner and repo (or the repo ' +
          'as owner/name, or an empty owner for the configured organization) and the sha, or a ref that ' +
          'names one.',
        params: [
          GITHUB,
          { name: 'owner', type: 'string' },
          { name: 'repo', type: 'string' },
          { name: 'sha', type: 'string' },
        ],
        returnType: 'Commit',
        run: (github, owner, repo, sha) => {
          const settings = through(this.settings, github);
          const base = repoPath(settings, owner, repo);
          const commit = read(settings, {
            path: `${base}/commits/${encodeURIComponent(sha)}`,
          }).json;
          return {
            sha: at(commit, 'sha'),
            message: at(at(commit, 'commit'), 'message'),
            author: at(at(at(commit, 'commit'), 'author'), 'name'),
            login: at(at(commit, 'author'), 'login'),
            date: at(at(at(commit, 'commit'), 'author'), 'date'),
            parents: (at(commit, 'parents') ?? []).map((one) => at(one, 'sha')),
            additions: at(at(commit, 'stats'), 'additions'),
            deletions: at(at(commit, 'stats'), 'deletions'),
            url: at(commit, 'html_url'),
            files: (at(commit, 'files') ?? []).map(changedFile),
          };
        },
      }),

      new OrknuxFunction({
        name: 'compare',
        description:
          'What changed between two commits, branches or tags: whether head is ahead of base (a ' +
          'forward deploy), behind it (a rollback) or diverged, by how many commits, the commits ' +
          'oldest first, and the changed files with their patches. Pass owner and repo (or the repo ' +
          'as owner/name, or an empty owner for the configured organization), base and head as shas ' +
          'or refs, limit for the commits on a page (100 at most, and if not given) and page, from 1. ' +
          'The answer says how many pages there are: the newest commits are on the last one. A ' +
          'deploy is compared as base = what was running, head = what replaced it.',
        params: [
          GITHUB,
          { name: 'owner', type: 'string' },
          { name: 'repo', type: 'string' },
          { name: 'base', type: 'string' },
          { name: 'head', type: 'string' },
          { name: 'limit', type: 'number', required: false, default: 100 },
          { name: 'page', type: 'number', required: false, default: 1 },
        ],
        returnType: 'Comparison',
        run: (github, owner, repo, base, head, limit, page) => {
          const settings = through(this.settings, github);
          const from = String(base ?? '').trim();
          const to = String(head ?? '').trim();
          if (from === '' || to === '') throw new Error('compare needs both base and head - a sha, a branch or a tag each');
          const size = pageSize(Math.trunc(Number(limit) || 100));
          const which = Math.max(1, Math.trunc(Number(page) || 1));
          const path = repoPath(settings, owner, repo);
          const compared = read(settings, {
            path: `${path}/compare/${encodeURIComponent(from)}...${encodeURIComponent(to)}?per_page=${size}&page=${which}`,
          }).json;
          const listed = at(compared, 'commits') ?? [];
          const files = at(compared, 'files') ?? [];
          const total = at(compared, 'total_commits') ?? listed.length;
          const pages = Math.max(1, Math.ceil(total / size));
          return {
            status: at(compared, 'status'),
            aheadBy: at(compared, 'ahead_by'),
            behindBy: at(compared, 'behind_by'),
            totalCommits: total,
            page: which,
            pages,
            url: at(compared, 'html_url'),
            commits: listed.map((one) => ({
              sha: at(one, 'sha'),
              message: at(at(one, 'commit'), 'message'),
              author: at(at(at(one, 'commit'), 'author'), 'name'),
              date: at(at(at(one, 'commit'), 'author'), 'date'),
              url: at(one, 'html_url'),
            })),
            files: files.map(changedFile),
            truncated: which < pages || files.length >= 300,
          };
        },
      }),

      new OrknuxFunction({
        name: 'reviews',
        description:
          'Where a pull request stands with its reviewers: whether it is approved, who approved ' +
          'it, who is asking for changes, who was asked and has not answered, and every review ' +
          'in order. Pass owner and repo (or the repo as owner/name, or an empty owner for the ' +
          'configured organization) and the pull request number. approved means somebody approved ' +
          'and nobody is standing on changes requested - which is what "has it been approved" ' +
          'asks, and is not what mergeable answers, that being about conflicts alone. GitHub ' +
          'keeps every review event, so one person can appear several times and only their latest ' +
          'approval or change request counts; a comment-only review never changes where they ' +
          'stand. The counts here already resolve that.',
        params: [
          GITHUB,
          { name: 'owner', type: 'string' },
          { name: 'repo', type: 'string' },
          { name: 'number', type: 'number' },
        ],
        returnType: 'Reviews',
        run: (github, owner, repo, number) => {
          const settings = through(this.settings, github);
          const base = repoPath(settings, owner, repo);
          const at_ = `${base}/pulls/${encodeURIComponent(number)}`;

          /* Oldest first, which is what makes "the latest one wins" a single pass. */
          const listed = read(settings, { path: `${at_}/reviews?per_page=100` }).json ?? [];
          const waiting = read(settings, { path: `${at_}/requested_reviewers` }).json;

          /*
           * Where each person stands, which is not the same as what they last
           * did. GitHub's own rule: an approval or a change request replaces
           * that person's previous one, a dismissal clears it, and a review
           * that only comments leaves it exactly as it was. Counting the
           * events instead would call a pull request blocked because somebody
           * asked for changes in the morning and approved it after lunch.
           */
          const standing = new Map();
          const reviews = [];
          for (const one of listed) {
            const user = at(at(one, 'user'), 'login');
            const state = at(one, 'state');
            reviews.push({
              user: user,
              state: state,
              submitted: at(one, 'submitted_at'),
              body: at(one, 'body'),
              url: at(one, 'html_url'),
            });
            if (state === 'APPROVED' || state === 'CHANGES_REQUESTED' || state === 'DISMISSED') {
              standing.set(user, state);
            }
          }

          const approvers = [];
          const blockers = [];
          for (const [user, state] of standing) {
            if (state === 'APPROVED') {
              approvers.push(user);
            } else if (state === 'CHANGES_REQUESTED') {
              blockers.push(user);
            }
          }

          return {
            /* One blocker outweighs any number of approvals, which is how GitHub reads it too. */
            approved: approvers.length > 0 && blockers.length === 0,
            state:
              blockers.length > 0
                ? 'changes requested'
                : approvers.length > 0
                  ? 'approved'
                  : reviews.length > 0
                    ? 'commented'
                    : 'none',
            approvals: approvers.length,
            changesRequested: blockers.length,
            approvers: approvers,
            blockers: blockers,
            requested: (at(waiting, 'users') ?? []).map((one) => at(one, 'login')),
            requestedTeams: (at(waiting, 'teams') ?? []).map((one) => at(one, 'slug')),
            reviews: reviews,
          };
        },
      }),

      new OrknuxFunction({
        name: 'buildStatus',
        description:
          'What the builds say about one commit: the combined commit status and every check run, in one ' +
          'answer. Pass owner and repo (or the repo as owner/name, or an empty owner for the configured ' +
          'organization) and a sha, branch or tag. overall is failure, pending, success, or none where ' +
          'nothing has reported; statuses and checks carry each reporter by name.',
        params: [
          GITHUB,
          { name: 'owner', type: 'string' },
          { name: 'repo', type: 'string' },
          { name: 'ref', type: 'string' },
          CLASSIC,
        ],
        returnType: 'BuildStatus',
        run: (github, owner, repo, ref, githubClassic) => {
          const settings = through(this.settings, github, githubClassic);
          const base = repoPath(settings, owner, repo);
          const marked = encodeURIComponent(ref);

          /*
           * Both reporting schemes, because CI uses both: the status API is
           * what older integrations set, and check runs are what GitHub
           * Actions and the newer apps write. Reading only one says "success"
           * about a commit the other knows is red.
           *
           * Both through `readOrClassic`: these are the two endpoints a
           * fine-grained token is refused on — 403 or 404 — where a classic
           * one still reads, so each is asked again under the classic
           * credential when there is one. Each on its own, because a token can be
           * refused one and not the other.
           */
          const combined = readOrClassic(settings, { path: `${base}/commits/${marked}/status` }).json;
          const runs =
            at(
              readOrClassic(settings, { path: `${base}/commits/${marked}/check-runs?per_page=100` }).json,
              'check_runs',
            ) ?? [];

          const statuses = (at(combined, 'statuses') ?? []).map((one) => ({
            context: at(one, 'context'),
            state: at(one, 'state'),
            description: at(one, 'description'),
            url: at(one, 'target_url'),
          }));
          const checks = runs.map((one) => ({
            name: at(one, 'name'),
            status: at(one, 'status'),
            conclusion: at(one, 'conclusion'),
            url: at(one, 'html_url'),
          }));

          const red = ['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure'];
          const state = at(combined, 'state');
          const failing =
            state === 'failure' || state === 'error' || checks.some((one) => red.includes(one.conclusion));
          const running =
            checks.some((one) => one.status !== 'completed') || (statuses.length > 0 && state === 'pending');

          return {
            overall: failing ? 'failure' : running ? 'pending' : statuses.length + checks.length > 0 ? 'success' : 'none',
            sha: at(combined, 'sha'),
            statuses: statuses,
            checks: checks,
          };
        },
      }),

      new OrknuxFunction({
        name: 'workflowRuns',
        description:
          "A repository's GitHub Actions runs, newest first: id, name, branch, headSha, event, status, " +
          'conclusion, runAttempt, created, updated and url each. Pass owner and repo (or the repo as ' +
          'owner/name, or an empty owner for the configured organization). Every filter is optional: ' +
          'branch; status, which takes a status (queued, in_progress, completed) or a conclusion ' +
          '(failure, success, cancelled, timed_out…); event (push, pull_request, schedule…); workflow, ' +
          'as its file name (ci.yml), its id or its name; and headSha, the commit built. limit caps ' +
          'the list (100 at most). runJobs takes a run id and says which step failed.',
        params: [
          GITHUB,
          { name: 'owner', type: 'string' },
          { name: 'repo', type: 'string' },
          { name: 'branch', type: 'string', required: false, default: '' },
          { name: 'status', type: 'string', required: false, default: '' },
          { name: 'event', type: 'string', required: false, default: '' },
          { name: 'workflow', type: 'string', required: false, default: '' },
          { name: 'headSha', type: 'string', required: false, default: '' },
          { name: 'limit', type: 'number', required: false, default: 20 },
        ],
        returnType: 'WorkflowRuns',
        run: (github, owner, repo, branch, status, event, workflow, headSha, limit) => {
          const settings = through(this.settings, github);
          const base = repoPath(settings, owner, repo);
          const which = workflowOf(settings, base, workflow);
          const query = [
            ['branch', branch],
            ['status', status],
            ['event', event],
            ['head_sha', headSha],
          ]
            .filter(([, value]) => typeof value === 'string' && value.trim().length > 0)
            .map(([name, value]) => `${name}=${encodeURIComponent(value.trim())}`);
          query.push(`per_page=${pageSize(Math.trunc(Number(limit) || 20))}`);
          // A run's pull requests are a list per run that nothing here reads, and the bulk of the answer.
          query.push('exclude_pull_requests=true');
          const root = which === null ? `${base}/actions/runs` : `${base}/actions/workflows/${encodeURIComponent(which)}/runs`;
          const listed = read(settings, { path: `${root}?${query.join('&')}` }).json;
          return {
            total: at(listed, 'total_count') ?? 0,
            runs: (at(listed, 'workflow_runs') ?? []).map(workflowRun),
          };
        },
      }),

      new OrknuxFunction({
        name: 'runJobs',
        description:
          'The jobs of one GitHub Actions run, each with its steps - so which step failed is read, not ' +
          'guessed. Pass owner and repo (or the repo as owner/name, or an empty owner for the configured ' +
          'organization) and the run id from workflowRuns (or the number in a run url, ' +
          '.../actions/runs/<id>). attempt reads an earlier attempt of a re-run run; left out, the latest. ' +
          'Each job answers id, name, status, conclusion, started, completed, url, failedStep and its ' +
          'steps (number, name, status, conclusion); failed names the jobs that failed. jobLog takes a ' +
          "job id and reads what it printed.",
        params: [
          GITHUB,
          { name: 'owner', type: 'string' },
          { name: 'repo', type: 'string' },
          { name: 'runId', type: 'number' },
          { name: 'attempt', type: 'number', required: false, default: 0 },
        ],
        returnType: 'RunJobs',
        run: (github, owner, repo, runId, attempt) => {
          const settings = through(this.settings, github);
          const base = repoPath(settings, owner, repo);
          const run = idOf(runId, 'runId');
          const tried = Math.trunc(Number(attempt) || 0);
          const path =
            tried > 0
              ? `${base}/actions/runs/${run}/attempts/${tried}/jobs?per_page=100`
              : `${base}/actions/runs/${run}/jobs?filter=latest&per_page=100`;
          const listed = read(settings, { path }).json;
          const jobs = (at(listed, 'jobs') ?? []).map(actionsJob);
          const total = at(listed, 'total_count') ?? jobs.length;
          return {
            runId: run,
            total,
            failed: jobs.filter((one) => FAILED.includes(one.conclusion)).map((one) => one.name),
            jobs,
            truncated: total > jobs.length,
          };
        },
      }),

      new OrknuxFunction({
        name: 'jobLog',
        description:
          "What one GitHub Actions job printed, cut to what is worth reading. Pass owner and repo (or the " +
          'repo as owner/name, or an empty owner for the configured organization) and the job id from ' +
          'runJobs. A log runs to thousands of lines, so by default this answers its last tail lines ' +
          `(200; 0 for all of it). grep, a JavaScript regular expression matched case-insensitively, answers ` +
          'only the lines that match, each with context lines around it (3 by default). failedStepOnly ' +
          'first cuts the log to the step that failed - the usual first call on a red build, with ' +
          'grep or tail narrowing it further. Every line comes under its number in the whole log, ' +
          `timestamps taken off, and the text is capped at ${LOG_CHARACTERS} characters: truncated and ` +
          'note say when something was left out and how to read more.',
        params: [
          GITHUB,
          { name: 'owner', type: 'string' },
          { name: 'repo', type: 'string' },
          { name: 'jobId', type: 'number' },
          { name: 'tail', type: 'number', required: false, default: 200 },
          { name: 'grep', type: 'string', required: false, default: '' },
          { name: 'context', type: 'number', required: false, default: 3 },
          { name: 'failedStepOnly', type: 'boolean', required: false, default: false },
        ],
        returnType: 'JobLog',
        run: (github, owner, repo, jobId, tail, grep, context, failedStepOnly) => {
          const settings = through(this.settings, github);
          const base = repoPath(settings, owner, repo);
          const job = idOf(jobId, 'jobId');

          let matcher = null;
          if (typeof grep === 'string' && grep.length > 0) {
            try {
              matcher = new RegExp(grep, 'i');
            } catch (problem) {
              throw new Error(`grep is not a regular expression JavaScript accepts: ${problem.message}`);
            }
          }

          let answered;
          try {
            answered = read(settings, { path: `${base}/actions/jobs/${job}/logs` });
          } catch (problem) {
            throw new Error(logRefusal(problem.message, job));
          }
          const lines = logLines(answered.body);

          let from = 0;
          let to = lines.length;
          let step = null;
          const notes = [];
          if (failedStepOnly === true) {
            const steps = at(read(settings, { path: `${base}/actions/jobs/${job}` }).json, 'steps') ?? [];
            const failing = steps.find((one) => FAILED.includes(at(one, 'conclusion')));
            const section = failedSection(lines);
            step = failing !== undefined ? at(failing, 'name') : null;
            if (section !== null) {
              from = section.from;
              to = section.to;
              if (step === null) step = section.header;
            } else {
              notes.push(
                step === null
                  ? 'No step failed and the log holds no ##[error] line, so this is the whole log.'
                  : `${step} failed, but the log holds no ##[error] line to find it by, so this is the whole log.`,
              );
            }
          }

          return logAnswer(job, lines, from, to, step, matcher, Math.trunc(Number(tail) || 0), context, notes);
        },
      }),

      new OrknuxFunction({
        name: 'runArtifacts',
        description:
          'The artifacts one GitHub Actions run uploaded: id, name, size in bytes, expired, created and ' +
          'expires each. Pass owner and repo (or the repo as owner/name, or an empty owner for the ' +
          'configured organization) and the run id from workflowRuns. limit caps the list (100 at most). ' +
          'downloadArtifact fetches one that has not expired.',
        params: [
          GITHUB,
          { name: 'owner', type: 'string' },
          { name: 'repo', type: 'string' },
          { name: 'runId', type: 'number' },
          { name: 'limit', type: 'number', required: false, default: 30 },
        ],
        returnType: 'ArtifactList',
        run: (github, owner, repo, runId, limit) => {
          const settings = through(this.settings, github);
          const base = repoPath(settings, owner, repo);
          const listed = read(settings, {
            path: `${base}/actions/runs/${idOf(runId, 'runId')}/artifacts?per_page=${pageSize(Math.trunc(Number(limit) || 30))}`,
          }).json;
          return {
            total: at(listed, 'total_count') ?? 0,
            artifacts: (at(listed, 'artifacts') ?? []).map(artifactOf),
          };
        },
      }),

      new OrknuxFunction({
        name: 'downloadArtifact',
        description:
          'Fetches one GitHub Actions artifact as the zip GitHub serves, and keeps it in this session: ' +
          'contentKey is what a tool that uploads, attaches or saves a file takes. Pass owner and repo ' +
          '(or the repo as owner/name, or an empty owner for the configured organization) and the ' +
          `artifact id from runArtifacts. Up to ${ARTIFACT_MB} MB; an expired artifact is refused, ` +
          'because GitHub no longer has it.',
        params: [
          GITHUB,
          { name: 'owner', type: 'string' },
          { name: 'repo', type: 'string' },
          { name: 'artifactId', type: 'number' },
        ],
        returnType: 'ArtifactDownload',
        run: (github, owner, repo, artifactId) => {
          const settings = through(this.settings, github);
          const base = repoPath(settings, owner, repo);
          const id = idOf(artifactId, 'artifactId');
          const artifact = artifactOf(read(settings, { path: `${base}/actions/artifacts/${id}` }).json);
          if (artifact.expired === true) {
            throw new Error(`artifact ${id} (${artifact.name}) has expired, so GitHub no longer has it to give`);
          }
          if (typeof artifact.size === 'number' && artifact.size > ARTIFACT_MB * 1024 * 1024) {
            throw new Error(
              `artifact ${id} (${artifact.name}) is ${Math.ceil(artifact.size / 1048576)} MB, more than the ` +
                `${ARTIFACT_MB} MB a download may be - open it from the run's page instead`,
            );
          }
          const path = `${base}/actions/artifacts/${id}/zip`;
          const fetched = download(settings, path);
          if (fetched.status >= 400) {
            throw new Error(`GitHub answered ${fetched.status} for ${path}`);
          }
          const key = `github.artifact.${id}`;
          const kept = orknux.session.store.put(key, fetched.base64, { contentType: 'application/zip', binary: true });
          if (kept.error !== undefined && !/no session store here/.test(String(kept.error))) {
            throw new Error(
              `fetched ${artifact.name}, but could not keep it in this session: ${kept.error}. ` +
                'An administrator can raise Session Value Size under Admin -> Settings.',
            );
          }
          return {
            id,
            name: artifact.name,
            size: fetched.size,
            contentType: 'application/zip',
            contentKey: kept.error === undefined ? key : '',
            // Only where there was nowhere to keep it - a workflow step or an MCP call has no session.
            base64: kept.error === undefined ? null : fetched.base64,
          };
        },
      }),

      new OrknuxFunction({
        name: 'rerunFailedJobs',
        description:
          'Writes: starts a new attempt of one GitHub Actions run that re-runs only its failed jobs, and ' +
          'the jobs that depend on them. Pass owner and repo (or the repo as owner/name, or an empty ' +
          'owner for the configured organization) and the run id from workflowRuns. Only a finished run ' +
          'can be re-run. Answers runAttempt, the attempt now running, its status and url. Read why it ' +
          'failed first (runJobs, jobLog): a re-run fixes a flaky job, not a broken one.',
        params: [
          GITHUB,
          { name: 'owner', type: 'string' },
          { name: 'repo', type: 'string' },
          { name: 'runId', type: 'number' },
        ],
        returnType: 'Rerun',
        run: (github, owner, repo, runId) => {
          const settings = through(this.settings, github);
          const base = repoPath(settings, owner, repo);
          const run = idOf(runId, 'runId');
          read(settings, { method: 'POST', path: `${base}/actions/runs/${run}/rerun-failed-jobs` });
          const now = read(settings, { path: `${base}/actions/runs/${run}` }).json;
          return {
            runId: run,
            runAttempt: at(now, 'run_attempt'),
            status: at(now, 'status'),
            url: at(now, 'html_url'),
          };
        },
      }),

      new OrknuxFunction({
        name: 'openFile',
        description:
          'Reads one file out of a repository, as the text it is. Pass owner and repo (or the repo as ' +
          'owner/name, or an empty owner for the configured organization), the path from the repository ' +
          'root, and a branch, tag or sha - or no ref for the default branch. To find a line, never count ' +
          'lines yourself: pass numbered true and every line comes prefixed with its number, and fromLine ' +
          'and toLine (1-based, inclusive) read only that stretch - toLine 0 reads to the end. Either one ' +
          'puts a first line saying which lines these are and how many the file has. findInFile finds ' +
          'the line numbers of a pattern without reading the whole file.',
        params: [
          GITHUB,
          { name: 'owner', type: 'string' },
          { name: 'repo', type: 'string' },
          { name: 'path', type: 'string' },
          { name: 'ref', type: 'string', required: false, default: '' },
          { name: 'fromLine', type: 'number', required: false, default: 1 },
          { name: 'toLine', type: 'number', required: false, default: 0 },
          { name: 'numbered', type: 'boolean', required: false, default: false },
        ],
        returnType: 'string',
        run: (github, owner, repo, path, ref, fromLine, toLine, numbered) => {
          const settings = through(this.settings, github);
          const text = rawFile(settings, owner, repo, path, ref);
          const from = Math.max(Math.floor(Number(fromLine) || 1), 1);
          const to = Math.floor(Number(toLine) || 0);
          /*
           * Untouched unless something was asked for, so a workflow that has
           * always taken the file as it is still gets exactly that.
           */
          if (from === 1 && to <= 0 && numbered !== true) {
            return text;
          }
          return fileExcerpt(path, text, from, to, numbered === true);
        },
      }),

      new OrknuxFunction({
        name: 'findInFile',
        description:
          'Finds the lines of one file that match a pattern, and answers each with its line number - the ' +
          'way to know where something is before reading or changing it, instead of counting. Pass owner ' +
          'and repo (or the repo as owner/name, or an empty owner for the configured organization), the ' +
          'path from the repository root, the pattern, and a branch, tag or sha - or no ref for the ' +
          'default branch. The pattern is plain text matched case-sensitively, or a JavaScript regular ' +
          'expression where regex is true. context adds that many lines above and below each match. ' +
          'limit caps the matches listed; matched says how many there were. Then openFile with ' +
          'fromLine and toLine reads around one.',
        params: [
          GITHUB,
          { name: 'owner', type: 'string' },
          { name: 'repo', type: 'string' },
          { name: 'path', type: 'string' },
          { name: 'pattern', type: 'string' },
          { name: 'ref', type: 'string', required: false, default: '' },
          { name: 'regex', type: 'boolean', required: false, default: false },
          { name: 'context', type: 'number', required: false, default: 0 },
          { name: 'limit', type: 'number', required: false, default: 50 },
        ],
        returnType: 'FileMatches',
        run: (github, owner, repo, path, pattern, ref, regex, context, limit) => {
          const settings = through(this.settings, github);
          if (typeof pattern !== 'string' || pattern.length === 0) {
            throw new Error('findInFile needs a pattern to look for');
          }
          let matcher;
          if (regex === true) {
            let expression;
            try {
              expression = new RegExp(pattern);
            } catch (problem) {
              throw new Error(`the pattern is not a regular expression JavaScript accepts: ${problem.message}`);
            }
            matcher = (line) => expression.test(line);
          } else {
            matcher = (line) => line.indexOf(pattern) !== -1;
          }

          const lines = linesOf(rawFile(settings, owner, repo, path, ref));
          const around = Math.min(Math.max(Math.floor(Number(context) || 0), 0), 20);
          const cap = Math.min(Math.max(Math.floor(Number(limit) || 0), 1), 500);
          const matches = [];
          let matched = 0;
          for (let index = 0; index < lines.length; index++) {
            if (!matcher(lines[index])) {
              continue;
            }
            matched++;
            if (matches.length < cap) {
              matches.push({
                line: index + 1,
                text: clipped(lines[index]),
                before: around > 0 ? lines.slice(Math.max(index - around, 0), index).map(clipped) : null,
                after: around > 0 ? lines.slice(index + 1, index + 1 + around).map(clipped) : null,
              });
            }
          }
          return { lines: lines.length, matched: matched, matches: matches };
        },
      }),

      new OrknuxFunction({
        name: 'fileHistory',
        description:
          'The commits that touched one file, newest first: sha, message, author, date and a url each. ' +
          'Pass owner and repo (or the repo as owner/name, or an empty owner for the configured ' +
          'organization) and the path from the repository root. limit caps the list.',
        params: [
          GITHUB,
          { name: 'owner', type: 'string' },
          { name: 'repo', type: 'string' },
          { name: 'path', type: 'string' },
          { name: 'limit', type: 'number', required: false, default: 20 },
        ],
        returnType: 'FileHistory',
        run: (github, owner, repo, path, limit) => {
          const settings = through(this.settings, github);
          const base = repoPath(settings, owner, repo);
          const commits = read(settings, {
            path: `${base}/commits?path=${encodeURIComponent(path)}&per_page=${pageSize(limit)}`,
          }).json;
          return {
            commits: (Array.isArray(commits) ? commits : []).map((one) => ({
              sha: at(one, 'sha'),
              message: at(at(one, 'commit'), 'message'),
              author: at(at(at(one, 'commit'), 'author'), 'name'),
              date: at(at(at(one, 'commit'), 'author'), 'date'),
              url: at(one, 'html_url'),
            })),
          };
        },
      }),

      new OrknuxFunction({
        name: 'createAgentTask',
        description:
          'Starts a GitHub Copilot cloud agent task: the agent works the prompt in its own branch and ' +
          'opens a draft pull request. Pass owner and repo (or the repo as owner/name, or an empty owner ' +
          'for the configured organization), the prompt saying what to do, and a base branch - or an ' +
          'empty baseRef for the default branch. model is which model works it, as listAgentModels ' +
          'spells it - empty for the plugin\'s default, or GitHub\'s own choice where none is set. ' +
          'Answers the task\'s id, state and url; follow it with agentTask. Needs a user token with ' +
          'Copilot access.',
        params: [
          GITHUB,
          { name: 'owner', type: 'string' },
          { name: 'repo', type: 'string' },
          { name: 'prompt', type: 'string' },
          { name: 'baseRef', type: 'string', required: false, default: '' },
          { name: 'model', type: 'string', required: false, default: '' },
        ],
        returnType: 'AgentTask',
        run: (github, owner, repo, prompt, baseRef, model) => {
          const settings = through(this.settings, github);
          if (typeof prompt !== 'string' || prompt.trim().length === 0) {
            throw new Error('an agent task needs a prompt saying what to do');
          }
          const base = repoPath(settings, owner, repo);
          /*
           * create_pull_request said out loud. GitHub's reference gives it a
           * default of false, and a task that opens no pull request leaves
           * every step this plugin teaches after it - wait for the draft, read
           * its build, send it for review - with nothing to stand on.
           */
          const body = { prompt: prompt, create_pull_request: true };
          if (typeof baseRef === 'string' && baseRef.length > 0) {
            body.base_ref = baseRef;
          }
          const chosen = chosenModel(settings, model);
          if (chosen !== null) {
            body.model = chosen;
          }
          const made = read(settings, { method: 'POST', path: `/agents${base}/tasks`, body: body }).json;
          return {
            id: at(made, 'id'),
            state: at(made, 'state'),
            url: at(made, 'html_url') ?? at(made, 'url'),
            created: at(made, 'created_at'),
          };
        },
      }),

      new OrknuxFunction({
        name: 'listAgentModels',
        description:
          'The models GitHub Copilot offers this token\'s plan, for createAgentTask\'s model: id, name, ' +
          'vendor and whether it is a preview, plus the plugin\'s default. The cloud agent takes fewer ' +
          'than chat does, and refuses one it does not take. Needs a user token with Copilot access.',
        params: [GITHUB],
        returnType: 'AgentModels',
        /*
         * Copilot's own list, from its own API: the agent-tasks reference names
         * the models it takes but has no endpoint that lists them, and a list
         * written into this file would be wrong by the next release of either.
         * The integration id is the one GitHub's CLI sends, which that API
         * accepts with a personal token.
         */
        run: (github) => {
          const settings = through(this.settings, github);
          const answered = call(settings, {
            url: COPILOT_MODELS,
            path: '/models',
            headers: { 'copilot-integration-id': 'copilot-developer-cli' },
          });
          if (answered.status >= 400) {
            const refused = statusError(answered, '/models');
            throw new Error(
              `${refused.message} - Copilot would not list its models for this token; leave model empty ` +
                'and GitHub chooses',
            );
          }
          const listed = at(answered.json, 'data');
          const models = (Array.isArray(listed) ? listed : [])
            .filter((one) => at(at(one, 'capabilities'), 'type') === 'chat')
            .filter((one) => at(at(one, 'policy'), 'state') !== 'disabled')
            .map((one) => ({
              id: at(one, 'id'),
              name: at(one, 'name'),
              vendor: at(one, 'vendor'),
              preview: at(one, 'preview') === true,
            }))
            .filter((one) => typeof one.id === 'string');
          return { models: models, defaultModel: chosenModel(settings, '') };
        },
      }),

      new OrknuxFunction({
        name: 'agentTask',
        description:
          'One Copilot agent task as GitHub sees it now: its state (queued, in_progress, completed, ' +
          'failed, waiting_for_user, ...), its pull request, and its sessions - whose ids agentTaskLogs ' +
          'takes. Pass owner and repo (or the repo as owner/name, or an empty owner for the configured ' +
          'organization) and the task id createAgentTask answered.',
        params: [
          GITHUB,
          { name: 'owner', type: 'string' },
          { name: 'repo', type: 'string' },
          { name: 'taskId', type: 'string' },
        ],
        returnType: 'map',
        /*
         * Passed through rather than curated: the agent-tasks API is in public
         * preview and its shape still moves, and here a moved shape should be
         * new data in the answer rather than data this file quietly drops.
         */
        run: (github, owner, repo, taskId) => {
          const settings = through(this.settings, github);
          const base = repoPath(settings, owner, repo);
          return read(settings, {
            path: `/agents${base}/tasks/${encodeURIComponent(String(taskId))}`,
          }).json;
        },
      }),

      new OrknuxFunction({
        name: 'agentTaskLogs',
        description:
          'The logs of one Copilot agent session: the agent\'s own account of what it read, decided and ' +
          'changed. Pass a session id from agentTask\'s sessions. The answer is the log text itself.',
        params: [GITHUB, { name: 'sessionId', type: 'string' }],
        returnType: 'string',
        run: (github, sessionId) => {
          const settings = through(this.settings, github);
          const answered = read(settings, {
            path: `/agents/sessions/${encodeURIComponent(String(sessionId))}/logs`,
          });
          return answered.body;
        },
      }),

      new OrknuxFunction({
        name: 'messageAgentTask',
        description:
          'Tells a running or finished Copilot agent task to change course - different approach, more ' +
          'work, a fix. Pass owner and repo (or the repo as owner/name, or an empty owner for the ' +
          'configured organization), the number of the task\'s pull request (agentTask answers it), and ' +
          'what to say. Answers the comment\'s id and url.',
        params: [
          GITHUB,
          { name: 'owner', type: 'string' },
          { name: 'repo', type: 'string' },
          { name: 'pullNumber', type: 'number' },
          { name: 'message', type: 'string' },
        ],
        returnType: 'Comment',
        run: (github, owner, repo, pullNumber, message) => {
          const settings = through(this.settings, github);
          const base = repoPath(settings, owner, repo);
          /*
           * Steering is a PR comment that mentions @copilot — that is GitHub's
           * own mechanism, not a workaround — so the mention is guaranteed here
           * rather than hoped for in the message.
           */
          const said = /(^|\s)@copilot\b/i.test(message) ? message : `@copilot ${message}`;
          const made = read(settings, {
            method: 'POST',
            path: `${base}/issues/${pullNumber}/comments`,
            body: { body: said },
          }).json;
          return { id: at(made, 'id'), url: at(made, 'html_url') };
        },
      }),

      new OrknuxFunction({
        name: 'comment',
        description:
          'Comments on a pull request or issue - the plain kind, under the conversation. Pass owner and ' +
          'repo (or the repo as owner/name, or an empty owner for the configured organization), the PR ' +
          'or issue number, and the comment as GitHub markdown. Answers the comment\'s id and url. For a ' +
          'comment on a line of the diff, use reviewComment instead.',
        params: [
          GITHUB,
          { name: 'owner', type: 'string' },
          { name: 'repo', type: 'string' },
          { name: 'number', type: 'number' },
          { name: 'text', type: 'string' },
        ],
        returnType: 'Comment',
        run: (github, owner, repo, number, text) => {
          const settings = through(this.settings, github);
          const base = repoPath(settings, owner, repo);
          const made = read(settings, {
            method: 'POST',
            path: `${base}/issues/${number}/comments`,
            body: { body: text },
          }).json;
          return { id: at(made, 'id'), url: at(made, 'html_url') };
        },
      }),

      new OrknuxFunction({
        name: 'reviewComment',
        description:
          'Comments on a pull request\'s diff - the review kind, anchored to a file. Pass owner and repo ' +
          '(or the repo as owner/name, or an empty owner for the configured organization), the PR ' +
          'number, the file\'s path as openPull lists it, the line in the new version the comment is ' +
          'about - or 0 to speak about the file as a whole - and the comment as GitHub markdown. ' +
          'Answers the comment\'s id and url; replyToComment threads onto it.',
        params: [
          GITHUB,
          { name: 'owner', type: 'string' },
          { name: 'repo', type: 'string' },
          { name: 'number', type: 'number' },
          { name: 'path', type: 'string' },
          { name: 'line', type: 'number' },
          { name: 'text', type: 'string' },
        ],
        returnType: 'Comment',
        run: (github, owner, repo, number, path, line, text) => {
          const settings = through(this.settings, github);
          const base = repoPath(settings, owner, repo);
          /*
           * A review comment is anchored to a commit, and the anchor a reader
           * expects is the head of the pull request as it stands — so it is
           * read here rather than asked of the caller.
           */
          const pull = read(settings, { path: `${base}/pulls/${number}` }).json;
          const body = { body: text, commit_id: at(at(pull, 'head'), 'sha'), path: path };
          if (typeof line === 'number' && line > 0) {
            body.line = line;
            body.side = 'RIGHT';
          } else {
            body.subject_type = 'file';
          }
          const made = read(settings, {
            method: 'POST',
            path: `${base}/pulls/${number}/comments`,
            body: body,
          }).json;
          return { id: at(made, 'id'), url: at(made, 'html_url') };
        },
      }),

      new OrknuxFunction({
        name: 'replyToComment',
        description:
          'Replies in the thread under one review comment. Pass owner and repo (or the repo as ' +
          'owner/name, or an empty owner for the configured organization), the PR number, the id of the ' +
          'review comment being answered - reviewComment answers one, and a review_comment webhook ' +
          'carries one - and the reply as GitHub markdown. Answers the reply\'s id and url.',
        params: [
          GITHUB,
          { name: 'owner', type: 'string' },
          { name: 'repo', type: 'string' },
          { name: 'number', type: 'number' },
          { name: 'commentId', type: 'number' },
          { name: 'text', type: 'string' },
        ],
        returnType: 'Comment',
        run: (github, owner, repo, number, commentId, text) => {
          const settings = through(this.settings, github);
          const base = repoPath(settings, owner, repo);
          const made = read(settings, {
            method: 'POST',
            path: `${base}/pulls/${number}/comments/${commentId}/replies`,
            body: { body: text },
          }).json;
          return { id: at(made, 'id'), url: at(made, 'html_url') };
        },
      }),

      new OrknuxFunction({
        name: 'pullComments',
        description:
          'Reads what was said on a pull request besides the review summaries: every comment on the ' +
          'diff, grouped into threads with the file, the line, and whether each thread is resolved or ' +
          'outdated - and the comments under the conversation. Pass owner and repo (or the repo as ' +
          'owner/name, or an empty owner for the configured organization) and the PR number. ' +
          'unresolved counts the threads still open. A comment\'s id in a thread is what ' +
          'replyToComment takes. Who approved is reviews\' answer, not this.',
        params: [
          GITHUB,
          { name: 'owner', type: 'string' },
          { name: 'repo', type: 'string' },
          { name: 'number', type: 'number' },
        ],
        returnType: 'PullComments',
        run: (github, owner, repo, number) => {
          const settings = through(this.settings, github);
          const [who, name] = repoParts(settings, owner, repo);
          /*
           * GraphQL rather than REST, because only GraphQL knows a thread is
           * resolved: REST hands back loose comments with a reply pointer,
           * and "is anything still open" is the question this is asked.
           */
          const data = graphql(
            settings,
            `query($owner: String!, $name: String!, $number: Int!) {
              repository(owner: $owner, name: $name) {
                pullRequest(number: $number) {
                  reviewThreads(first: 100) {
                    pageInfo { hasNextPage }
                    nodes {
                      path line isResolved isOutdated
                      comments(first: 100) {
                        pageInfo { hasNextPage }
                        nodes { databaseId author { login } body createdAt url }
                      }
                    }
                  }
                  comments(first: 100) {
                    pageInfo { hasNextPage }
                    nodes { databaseId author { login } body createdAt url }
                  }
                }
              }
            }`,
            { owner: who, name: name, number: number },
          );
          const pull = at(at(data, 'repository'), 'pullRequest');
          if (pull === null) {
            throw new Error(`there is no pull request ${number} in ${who}/${name}`);
          }
          const comment = (one) => ({
            id: at(one, 'databaseId'),
            author: at(at(one, 'author'), 'login'),
            body: at(one, 'body'),
            created: at(one, 'createdAt'),
            url: at(one, 'url'),
          });
          const held = at(pull, 'reviewThreads');
          const said = at(pull, 'comments');
          let truncated =
            at(at(held, 'pageInfo'), 'hasNextPage') === true || at(at(said, 'pageInfo'), 'hasNextPage') === true;
          const threads = (at(held, 'nodes') ?? []).map((one) => {
            const inside = at(one, 'comments');
            truncated = truncated || at(at(inside, 'pageInfo'), 'hasNextPage') === true;
            return {
              path: at(one, 'path'),
              line: at(one, 'line'),
              resolved: at(one, 'isResolved') === true,
              outdated: at(one, 'isOutdated') === true,
              comments: (at(inside, 'nodes') ?? []).map(comment),
            };
          });
          return {
            threads: threads,
            unresolved: threads.filter((one) => !one.resolved).length,
            conversation: (at(said, 'nodes') ?? []).map(comment),
            truncated: truncated,
          };
        },
      }),

      new OrknuxFunction({
        name: 'approve',
        description:
          'Approves a pull request: a review with the verdict "approve", as whoever the token belongs ' +
          'to. Pass owner and repo (or the repo as owner/name, or an empty owner for the configured ' +
          'organization), the PR number, and optionally a note to go with it as GitHub markdown. ' +
          'Approve only what you have read whole and would merge. GitHub refuses an approval of a ' +
          'pull request the token\'s own account opened. Answers the review as reviews lists it.',
        params: [
          GITHUB,
          { name: 'owner', type: 'string' },
          { name: 'repo', type: 'string' },
          { name: 'number', type: 'number' },
          { name: 'text', type: 'string', required: false, default: '' },
        ],
        returnType: 'Review',
        run: (github, owner, repo, number, text) => {
          const settings = through(this.settings, github);
          const base = repoPath(settings, owner, repo);
          const body = { event: 'APPROVE' };
          if (typeof text === 'string' && text.length > 0) {
            body.body = text;
          }
          const made = read(settings, {
            method: 'POST',
            path: `${base}/pulls/${number}/reviews`,
            body: body,
          }).json;
          return {
            user: at(at(made, 'user'), 'login'),
            state: at(made, 'state'),
            submitted: at(made, 'submitted_at'),
            body: at(made, 'body'),
            url: at(made, 'html_url'),
          };
        },
      }),

      new OrknuxFunction({
        name: 'editPull',
        description:
          'Changes a pull request\'s title, its description, or both. Pass owner and repo (or the repo as ' +
          'owner/name, or an empty owner for the configured organization), the PR number, and the new ' +
          'title and description as GitHub markdown - leave either out to keep it as it is. The ' +
          'description is replaced whole, not appended to: read it with openPull first to change part ' +
          'of it. Answers the number, title, description and url as they stand afterwards.',
        params: [
          GITHUB,
          { name: 'owner', type: 'string' },
          { name: 'repo', type: 'string' },
          { name: 'number', type: 'number' },
          { name: 'title', type: 'string', required: false, default: '' },
          { name: 'body', type: 'string', required: false, default: '' },
        ],
        returnType: 'PullText',
        run: (github, owner, repo, number, title, body) => {
          const settings = through(this.settings, github);
          /*
           * Empty means unchanged rather than blank: a pull request cannot
           * have an empty title, and wiping a description is something nobody
           * asks for by leaving an argument out.
           */
          const changes = {};
          if (typeof title === 'string' && title.trim().length > 0) {
            changes.title = title;
          }
          if (typeof body === 'string' && body.length > 0) {
            changes.body = body;
          }
          if (Object.keys(changes).length === 0) {
            throw new Error('there is nothing to change: pass a new title, a new description, or both');
          }
          const base = repoPath(settings, owner, repo);
          const edited = read(settings, {
            method: 'PATCH',
            path: `${base}/pulls/${number}`,
            body: changes,
          }).json;
          return {
            number: at(edited, 'number'),
            title: at(edited, 'title'),
            body: at(edited, 'body'),
            url: at(edited, 'html_url'),
          };
        },
      }),

      new OrknuxFunction({
        name: 'markReadyForReview',
        description:
          'Takes a pull request out of draft, so it asks for review: what the site\'s "Ready for review" ' +
          'button does. Pass owner and repo (or the repo as owner/name, or an empty owner for the ' +
          'configured organization) and the PR number. Answers the number, whether it is still a draft ' +
          'and its url - draft false is the proof it moved. A PR already out of draft is left as it is.',
        params: [
          GITHUB,
          { name: 'owner', type: 'string' },
          { name: 'repo', type: 'string' },
          { name: 'number', type: 'number' },
        ],
        returnType: 'DraftState',
        run: (github, owner, repo, number) => drafted(through(this.settings, github), owner, repo, number, false),
      }),

      new OrknuxFunction({
        name: 'convertToDraft',
        description:
          'Puts a pull request back into draft, so it stops asking for review while work goes on. Pass ' +
          'owner and repo (or the repo as owner/name, or an empty owner for the configured ' +
          'organization) and the PR number. Answers the number, whether it is now a draft and its url. ' +
          'A PR already in draft is left as it is.',
        params: [
          GITHUB,
          { name: 'owner', type: 'string' },
          { name: 'repo', type: 'string' },
          { name: 'number', type: 'number' },
        ],
        returnType: 'DraftState',
        run: (github, owner, repo, number) => drafted(through(this.settings, github), owner, repo, number, true),
      }),

      new OrknuxFunction({
        name: 'createBranch',
        description:
          'Writes: makes a new branch in a repository. Pass owner and repo (or the repo as owner/name, or ' +
          'an empty owner for the configured organization), the new branch\'s name, and what to start it ' +
          'from - a branch, a tag or a commit sha - or nothing to start from the default branch. Answers ' +
          'the name, the full ref and the sha it starts at. GitHub refuses a name that is taken. Then ' +
          'writeFiles puts a commit on it and createPullRequest opens the pull request.',
        params: [
          GITHUB,
          { name: 'owner', type: 'string' },
          { name: 'repo', type: 'string' },
          { name: 'name', type: 'string' },
          { name: 'from', type: 'string', required: false, default: '' },
        ],
        returnType: 'Branch',
        run: (github, owner, repo, name, from) => {
          const settings = through(this.settings, github);
          const base = repoPath(settings, owner, repo);
          const branch = branchName(name, 'name');
          const source = typeof from === 'string' && from.trim().length > 0 ? from.trim() : defaultBranchOf(settings, base);
          const sha = shaOf(settings, base, source);
          const made = read(settings, {
            method: 'POST',
            path: `${base}/git/refs`,
            body: { ref: `refs/heads/${branch}`, sha: sha },
          }).json;
          return { name: branch, ref: at(made, 'ref') ?? `refs/heads/${branch}`, sha: sha, from: source };
        },
      }),

      new OrknuxFunction({
        name: 'writeFiles',
        description:
          'Writes: makes ONE commit on an existing branch that adds, changes and deletes several files at ' +
          'once, and moves the branch to it - never a force push, so a branch that moved meanwhile is ' +
          'refused rather than overwritten. Pass owner and repo (or the repo as owner/name, or an empty ' +
          'owner for the configured organization), the branch (createBranch makes one - this never writes ' +
          'to a branch that is not there), the commit message, and files: a list of objects, each ' +
          '{"path": "src/a.txt", "content": "the whole new text"} - the file is replaced whole, or made if ' +
          'it is new. Add "encoding": "base64" where content is base64 of binary bytes, and "executable": ' +
          'true for an executable file. deletions is a list of paths to remove. At least one file or ' +
          'deletion is needed; a path appears once. Paths are from the repository root. Answers the ' +
          'commit\'s sha and url and how many files were written and deleted. Never commit to the ' +
          'default branch to deliver a change: branch, write, then createPullRequest.',
        params: [
          GITHUB,
          { name: 'owner', type: 'string' },
          { name: 'repo', type: 'string' },
          { name: 'branch', type: 'string' },
          { name: 'message', type: 'string' },
          { name: 'files', type: 'array', required: false, default: [] },
          { name: 'deletions', type: 'array', required: false, default: [] },
        ],
        returnType: 'FilesWritten',
        run: (github, owner, repo, branch, message, files, deletions) => {
          const settings = through(this.settings, github);
          const base = repoPath(settings, owner, repo);
          const name = branchName(branch, 'branch');
          if (typeof message !== 'string' || message.trim().length === 0) {
            throw new Error('a commit needs a message');
          }
          const written = Array.isArray(files) ? files : [];
          const removed = Array.isArray(deletions) ? deletions : [];
          if (written.length === 0 && removed.length === 0) {
            throw new Error('there is nothing to commit: pass files to write, paths to delete, or both');
          }

          /* Everything is checked before the first request, so a mistake in the fifth file leaves no blobs behind. */
          const seen = new Set();
          const claim = (path) => {
            const clean = repoFilePath(path);
            if (seen.has(clean)) {
              throw new Error(`the path ${clean} is given twice - one commit holds one version of a file`);
            }
            seen.add(clean);
            return clean;
          };
          const planned = written.map((one, index) => {
            if (one === null || typeof one !== 'object' || typeof one.content !== 'string') {
              throw new Error(`files[${index}] has to be an object with a path and a content string`);
            }
            const encoding = one.encoding === undefined || one.encoding === null || one.encoding === '' ? 'utf-8' : one.encoding;
            if (encoding !== 'utf-8' && encoding !== 'base64') {
              throw new Error(`files[${index}] has the encoding ${JSON.stringify(encoding)}, which is utf-8 or base64`);
            }
            return { path: claim(one.path), content: one.content, encoding: encoding, executable: one.executable === true };
          });
          const gone = removed.map((path) => claim(path));

          const head = at(read(settings, { path: `${base}/git/ref/heads/${escapedPath(name)}` }).json, 'object');
          const parent = at(head, 'sha');
          if (typeof parent !== 'string') {
            throw new Error(`the branch ${name} has no commit to build on`);
          }
          const tree = at(at(read(settings, { path: `${base}/git/commits/${parent}` }).json, 'tree'), 'sha');

          const entries = planned.map((one) => {
            const blob = read(settings, {
              method: 'POST',
              path: `${base}/git/blobs`,
              body: { content: one.content, encoding: one.encoding },
            }).json;
            return { path: one.path, mode: one.executable ? '100755' : '100644', type: 'blob', sha: at(blob, 'sha') };
          });
          for (const path of gone) {
            entries.push({ path: path, mode: '100644', type: 'blob', sha: null });
          }
          const grown = at(
            read(settings, { method: 'POST', path: `${base}/git/trees`, body: { base_tree: tree, tree: entries } }).json,
            'sha',
          );
          const commit = read(settings, {
            method: 'POST',
            path: `${base}/git/commits`,
            body: { message: message, tree: grown, parents: [parent] },
          }).json;
          const sha = at(commit, 'sha');
          read(settings, {
            method: 'PATCH',
            path: `${base}/git/refs/heads/${escapedPath(name)}`,
            body: { sha: sha, force: false },
          });
          return {
            branch: name,
            sha: sha,
            url: at(commit, 'html_url'),
            written: planned.length,
            deleted: gone.length,
          };
        },
      }),

      new OrknuxFunction({
        name: 'createPullRequest',
        description:
          'Writes: opens a pull request. Pass owner and repo (or the repo as owner/name, or an empty owner ' +
          'for the configured organization), head - the branch with the changes (owner:branch for a fork) - ' +
          'base - the branch to merge into, or an empty string for the default branch - a title, and ' +
          'optionally the description as GitHub markdown and draft true to open it as a draft. Answers the ' +
          'number, the url, whether it is a draft, and the head and base. GitHub refuses where head has no ' +
          'commit base lacks, or a pull request for the pair is already open.',
        params: [
          GITHUB,
          { name: 'owner', type: 'string' },
          { name: 'repo', type: 'string' },
          { name: 'head', type: 'string' },
          { name: 'base', type: 'string' },
          { name: 'title', type: 'string' },
          { name: 'body', type: 'string', required: false, default: '' },
          { name: 'draft', type: 'boolean', required: false, default: false },
        ],
        returnType: 'NewPull',
        run: (github, owner, repo, head, base, title, body, draft) => {
          const settings = through(this.settings, github);
          const root = repoPath(settings, owner, repo);
          if (typeof head !== 'string' || head.trim().length === 0) {
            throw new Error('a pull request needs a head: the branch with the changes');
          }
          if (typeof title !== 'string' || title.trim().length === 0) {
            throw new Error('a pull request needs a title');
          }
          const into = typeof base === 'string' && base.trim().length > 0 ? base.trim() : defaultBranchOf(settings, root);
          const made = read(settings, {
            method: 'POST',
            path: `${root}/pulls`,
            body: { title: title, head: head.trim(), base: into, body: typeof body === 'string' ? body : '', draft: draft === true },
          }).json;
          return {
            number: at(made, 'number'),
            url: at(made, 'html_url'),
            draft: at(made, 'draft') === true,
            head: at(at(made, 'head'), 'ref') ?? head.trim(),
            base: at(at(made, 'base'), 'ref') ?? into,
          };
        },
      }),

      new OrknuxFunction({
        name: 'updatePullRequest',
        description:
          'Writes: changes a pull request - its title, description, whether it is open or closed, and whether ' +
          'it is a draft. Pass owner and repo (or the repo as owner/name, or an empty owner for the ' +
          'configured organization), the PR number, and only what should change: an empty title or body is ' +
          'left as it is (the description is replaced whole, so read it with openPull first to change part ' +
          'of it); state is open, closed or keep; draft is draft, ready or keep. Closing does not delete the ' +
          'branch. Answers the number, title, body, state, draft and url as they stand afterwards.',
        params: [
          GITHUB,
          { name: 'owner', type: 'string' },
          { name: 'repo', type: 'string' },
          { name: 'number', type: 'number' },
          { name: 'title', type: 'string', required: false, default: '' },
          { name: 'body', type: 'string', required: false, default: '' },
          { name: 'state', type: 'string', required: false, default: 'keep', options: ['keep', 'open', 'closed'] },
          { name: 'draft', type: 'string', required: false, default: 'keep', options: ['keep', 'draft', 'ready'] },
        ],
        returnType: 'PullState',
        run: (github, owner, repo, number, title, body, state, draft) => {
          const settings = through(this.settings, github);
          const base = repoPath(settings, owner, repo);
          const pull = idOf(number, 'number');
          const wantedState = state === undefined || state === null || state === '' ? 'keep' : state;
          const wantedDraft = draft === undefined || draft === null || draft === '' ? 'keep' : draft;
          if (!['keep', 'open', 'closed'].includes(wantedState)) {
            throw new Error(`state is open, closed or keep, not ${JSON.stringify(state)}`);
          }
          if (!['keep', 'draft', 'ready'].includes(wantedDraft)) {
            throw new Error(`draft is draft, ready or keep, not ${JSON.stringify(draft)}`);
          }
          const changes = {};
          if (typeof title === 'string' && title.trim().length > 0) {
            changes.title = title;
          }
          if (typeof body === 'string' && body.length > 0) {
            changes.body = body;
          }
          if (wantedState !== 'keep') {
            changes.state = wantedState;
          }
          if (Object.keys(changes).length === 0 && wantedDraft === 'keep') {
            throw new Error('there is nothing to change: pass a title, a body, a state or a draft setting');
          }
          /* A draft cannot be moved once the PR is closed, so it moves first unless this call is what reopens it. */
          const moveDraft = () => {
            if (wantedDraft !== 'keep') {
              drafted(settings, owner, repo, pull, wantedDraft === 'draft');
            }
          };
          if (wantedState === 'open') {
            read(settings, { method: 'PATCH', path: `${base}/pulls/${pull}`, body: changes });
            moveDraft();
          } else {
            moveDraft();
            if (Object.keys(changes).length > 0) {
              read(settings, { method: 'PATCH', path: `${base}/pulls/${pull}`, body: changes });
            }
          }
          const now = read(settings, { path: `${base}/pulls/${pull}` }).json;
          return {
            number: at(now, 'number'),
            title: at(now, 'title'),
            body: at(now, 'body'),
            state: at(now, 'state'),
            draft: at(now, 'draft') === true,
            url: at(now, 'html_url'),
          };
        },
      }),

      new OrknuxFunction({
        name: 'mergePullRequest',
        description:
          'Writes, and cannot be undone: merges a pull request. Pass owner and repo (or the repo as owner/name, ' +
          'or an empty owner for the configured organization), the PR number, and method - merge, squash or ' +
          'rebase - and optionally the merge commit\'s title and message. Merge only what a person asked ' +
          'you to merge, once the checks are green. GitHub refuses a draft, a PR with conflicts, a failing ' +
          'required check or a missing review, and its words are passed on. Answers whether it merged, the ' +
          'sha of the commit on the base branch, and GitHub\'s message.',
        params: [
          GITHUB,
          { name: 'owner', type: 'string' },
          { name: 'repo', type: 'string' },
          { name: 'number', type: 'number' },
          { name: 'method', type: 'string', required: false, default: 'merge', options: ['merge', 'squash', 'rebase'] },
          { name: 'commitTitle', type: 'string', required: false, default: '' },
          { name: 'commitMessage', type: 'string', required: false, default: '' },
        ],
        returnType: 'MergeResult',
        run: (github, owner, repo, number, method, commitTitle, commitMessage) => {
          const settings = through(this.settings, github);
          const base = repoPath(settings, owner, repo);
          const pull = idOf(number, 'number');
          const how = method === undefined || method === null || method === '' ? 'merge' : method;
          if (!['merge', 'squash', 'rebase'].includes(how)) {
            throw new Error(`method is merge, squash or rebase, not ${JSON.stringify(method)}`);
          }
          const asked = { merge_method: how };
          if (typeof commitTitle === 'string' && commitTitle.length > 0) {
            asked.commit_title = commitTitle;
          }
          if (typeof commitMessage === 'string' && commitMessage.length > 0) {
            asked.commit_message = commitMessage;
          }
          const done = read(settings, { method: 'PUT', path: `${base}/pulls/${pull}/merge`, body: asked }).json;
          return {
            number: pull,
            merged: at(done, 'merged') === true,
            sha: at(done, 'sha'),
            message: at(done, 'message'),
          };
        },
      }),
    ];
  }
}

/** One file's text at a ref, or at the default branch where the ref is empty. */
function rawFile(settings, owner, repo, path, ref) {
  const base = repoPath(settings, owner, repo);
  const marked = typeof ref === 'string' && ref.length > 0 ? `?ref=${encodeURIComponent(ref)}` : '';
  /*
   * The raw variant, asked for in the accept header, so what comes back is the
   * file — not JSON holding the file as base64, which the sandbox has no atob
   * to open.
   */
  const answered = read(settings, {
    path: `${base}/contents/${escapedPath(path)}${marked}`,
    accept: 'application/vnd.github.raw+json',
  });
  return typeof answered.body === 'string' ? answered.body : '';
}

/**
 * A file's lines, as an editor numbers them: a final newline ends the last
 * line rather than starting an empty one, and a CRLF file's carriage returns
 * are not part of any line.
 */
function linesOf(text) {
  if (text.length === 0) {
    return [];
  }
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines.map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
}

/**
 * A line cut short where it is too long to be worth answering whole — one line
 * of a minified bundle is the whole bundle, and a match in it should not cost
 * a model the file it was trying not to read.
 */
function clipped(line) {
  return line.length > 400 ? `${line.slice(0, 400)}…` : line;
}

/**
 * A stretch of a file, optionally numbered, under a line that says which
 * stretch and how many lines there are — the number a model was otherwise
 * counting its way to.
 */
function fileExcerpt(path, text, from, to, numbered) {
  const lines = linesOf(text);
  const total = lines.length;
  const last = to <= 0 || to > total ? total : to;
  if (from > total) {
    return `${path} has ${total} lines; line ${from} is past the end.`;
  }
  if (last < from) {
    return `${path} has ${total} lines; toLine ${to} is before fromLine ${from}, so there is nothing to show.`;
  }
  const width = Math.max(String(last).length, 4);
  const shown = lines
    .slice(from - 1, last)
    .map((line, index) => (numbered ? `${String(from + index).padStart(width, ' ')}| ${line}` : line));
  return `${path}: lines ${from}-${last} of ${total}\n${shown.join('\n')}`;
}

/** The owner and name a repository call means, unencoded - what GraphQL takes. */
function repoParts(settings, owner, repo) {
  const parts = repoPath(settings, owner, repo).split('/');
  return [decodeURIComponent(parts[2]), decodeURIComponent(parts[3])];
}

/**
 * A pull request moved into or out of draft, and what it is afterwards.
 *
 * REST can read `draft` and cannot change it - a PATCH with `draft` is
 * silently ignored - so the move is GraphQL's two mutations, addressed by the
 * node id the REST read already carries. A PR already where it was asked to be
 * is answered as it is rather than sent a mutation GitHub would refuse.
 */
function drafted(settings, owner, repo, number, draft) {
  const base = repoPath(settings, owner, repo);
  const pull = read(settings, { path: `${base}/pulls/${number}` }).json;
  const state = { number: at(pull, 'number'), draft: at(pull, 'draft') === true, url: at(pull, 'html_url') };
  if (state.draft === draft) {
    return state;
  }
  if (at(pull, 'state') !== 'open') {
    throw new Error(`pull request ${number} is ${at(pull, 'merged') === true ? 'merged' : 'closed'}, so its draft state cannot change`);
  }
  const mutation = draft ? 'convertPullRequestToDraft' : 'markPullRequestReadyForReview';
  const data = graphql(
    settings,
    `mutation($id: ID!) { ${mutation}(input: { pullRequestId: $id }) { pullRequest { isDraft url } } }`,
    { id: at(pull, 'node_id') },
  );
  const moved = at(at(data, mutation), 'pullRequest');
  return { number: state.number, draft: at(moved, 'isDraft') === true, url: at(moved, 'url') ?? state.url };
}

/*
 * GitHub Actions.
 *
 * The runs, jobs and logs a build is made of, read so an agent can say which
 * step failed and quote what it printed - buildStatus answers that a check is
 * red, these answer why.
 */

/** How much of a job's log one answer carries, in characters - a few thousand lines at most. */
const LOG_CHARACTERS = 40000;

/** The largest artifact downloadArtifact asks for: the server's own default ceiling on a plugin download. */
const ARTIFACT_MB = 5;

/** The conclusions that make a job or a step the one to read. */
const FAILED = ['failure', 'timed_out'];

/** The time stamp GitHub writes at the start of every log line - thirty characters a line nobody reads. */
const STAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/;

/**
 * Where a step's output starts. GitHub opens every step - a `run` and a `uses`
 * alike - with a group titled `Run …`; a group a script opens itself almost
 * never is.
 */
const STEP_START = /^##\[group\]Run /;

/** Where the steps end and the runner tidies up after them. */
const STEPS_OVER = /^(?:Post job cleanup\.|##\[group\]Post |Cleaning up orphan processes)/;

/** An id a model may hand over as a number or as the digits of one. */
function idOf(value, name) {
  const id = Math.trunc(Number(value));
  if (!Number.isFinite(id) || id <= 0) {
    throw new Error(`${name} has to be the id GitHub gave it, a positive number, not ${JSON.stringify(value)}`);
  }
  return id;
}

/**
 * The workflow a filter means, as the path segment GitHub takes: an id or a
 * file name as given, and a name looked up - because a model asked about "the
 * CI workflow" says `CI`, and the API only knows `ci.yml`. Null where none was
 * named.
 */
function workflowOf(settings, base, workflow) {
  const named = typeof workflow === 'string' ? workflow.trim() : '';
  if (named.length === 0) return null;
  if (/^\d+$/.test(named) || /\.ya?ml$/i.test(named)) return named.replace(/^\.github\/workflows\//, '');
  const listed = at(read(settings, { path: `${base}/actions/workflows?per_page=100` }).json, 'workflows') ?? [];
  const found = listed.find((one) => String(at(one, 'name') ?? '').toLowerCase() === named.toLowerCase());
  if (found === undefined) {
    const there = listed.map((one) => `${at(one, 'name')} (${String(at(one, 'path') ?? '').split('/').pop()})`);
    throw new Error(
      `no workflow is called ${named}: ` + (there.length > 0 ? `there are ${there.join(', ')}` : 'the repository has none'),
    );
  }
  return String(at(found, 'id'));
}

/** One run, as workflowRuns lists it. */
function workflowRun(one) {
  return {
    id: at(one, 'id'),
    name: at(one, 'name'),
    title: at(one, 'display_title'),
    workflowId: at(one, 'workflow_id'),
    runNumber: at(one, 'run_number'),
    runAttempt: at(one, 'run_attempt'),
    branch: at(one, 'head_branch'),
    headSha: at(one, 'head_sha'),
    event: at(one, 'event'),
    status: at(one, 'status'),
    conclusion: at(one, 'conclusion'),
    actor: at(at(one, 'actor'), 'login'),
    created: at(one, 'created_at'),
    updated: at(one, 'updated_at'),
    url: at(one, 'html_url'),
  };
}

/** One job with its steps, and the first of them that failed named on its own. */
function actionsJob(one) {
  const steps = (at(one, 'steps') ?? []).map((step) => ({
    number: at(step, 'number'),
    name: at(step, 'name'),
    status: at(step, 'status'),
    conclusion: at(step, 'conclusion'),
  }));
  const failing = steps.find((step) => FAILED.includes(step.conclusion));
  return {
    id: at(one, 'id'),
    name: at(one, 'name'),
    status: at(one, 'status'),
    conclusion: at(one, 'conclusion'),
    started: at(one, 'started_at'),
    completed: at(one, 'completed_at'),
    runAttempt: at(one, 'run_attempt'),
    failedStep: failing === undefined ? null : failing.name,
    url: at(one, 'html_url'),
    steps,
  };
}

/** One artifact, as runArtifacts lists it. */
function artifactOf(one) {
  return {
    id: at(one, 'id'),
    name: at(one, 'name'),
    size: at(one, 'size_in_bytes'),
    expired: at(one, 'expired') === true,
    created: at(one, 'created_at'),
    expires: at(one, 'expires_at'),
  };
}

/**
 * A log refused, said so that whoever reads it knows what to change. The two
 * that are not GitHub's: a log larger than the server reads as text, and the
 * storage GitHub redirects to being somewhere the proxy rules do not allow.
 */
function logRefusal(said, job) {
  if (/larger than/.test(said)) {
    return (
      `job ${job}'s log is longer than this server reads through a plugin (${said.replace(/^could not reach GitHub: /, '')}). ` +
      'An administrator can raise the largest text answer a plugin may read under Admin -> Settings -> Limits; ' +
      'until then, open the job on the site'
    );
  }
  if (/may not be reached/.test(said)) {
    return (
      `${said} - GitHub hands a job's log out from its own storage, by a redirect, and the installation's ` +
      'proxy rules have to allow that host as well as the API'
    );
  }
  if (/ 410\b/.test(said)) {
    return `${said} - GitHub keeps a job's log only as long as the repository's retention says, and this one is gone`;
  }
  return said;
}

/** A log's lines, time stamps off, a byte-order mark and the closing newline gone. */
function logLines(body) {
  const text = String(body ?? '').replace(/^\uFEFF/, '');
  if (text.length === 0) return [];
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines.map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line).replace(STAMP, ''));
}

/**
 * The stretch of a log belonging to the step that failed, as `[from, to)`
 * line indexes: from the `Run …` group above the first `##[error]` to the next
 * step's group, or to where the runner starts tidying up. Null where the log
 * holds no error to find it by.
 */
function failedSection(lines) {
  const error = lines.findIndex((line) => line.startsWith('##[error]'));
  if (error === -1) return null;
  let from = error;
  while (from > 0 && !STEP_START.test(lines[from])) from--;
  let to = error + 1;
  while (to < lines.length && !STEP_START.test(lines[to]) && !STEPS_OVER.test(lines[to])) to++;
  const header = STEP_START.test(lines[from]) ? lines[from].slice('##[group]'.length) : null;
  return { from, to, header };
}

/** One line as jobLog answers it: under its number in the whole log, cut where it runs on. */
function numberedLine(lines, index, width) {
  return `${String(index + 1).padStart(width, ' ')}| ${clipped(lines[index])}`;
}

/**
 * What jobLog answers: the stretch `[from, to)` of the log, narrowed to the
 * lines grep matched with their context or else to its last `tail`, and then
 * held under LOG_CHARACTERS - keeping the end of a tail, where a failure is,
 * and the first of the matches, where it started.
 */
function logAnswer(job, lines, from, to, step, matcher, tail, context, notes) {
  const width = Math.max(String(lines.length).length, 4);
  let shown = [];
  let matched = null;
  let truncated = false;

  if (matcher !== null) {
    const around = Math.min(Math.max(Math.trunc(Number(context) || 0), 0), 20);
    const wanted = [];
    matched = 0;
    let reach = -1;
    for (let index = from; index < to; index++) {
      if (!matcher.test(lines[index])) continue;
      matched++;
      const start = Math.max(index - around, from, reach + 1);
      if (wanted.length > 0 && start > reach + 1) wanted.push(-1);
      const end = Math.min(index + around, to - 1);
      for (let at = start; at <= end; at++) wanted.push(at);
      reach = Math.max(reach, end);
    }
    let size = 0;
    for (const index of wanted) {
      const line = index === -1 ? '--' : numberedLine(lines, index, width);
      if (size + line.length + 1 > LOG_CHARACTERS) {
        truncated = true;
        break;
      }
      shown.push(line);
      size += line.length + 1;
    }
    if (matched === 0) notes.push('Nothing matched grep; leave it out to read the end of the log instead.');
    if (truncated) {
      notes.push(
        `${matched} lines matched and only the first ones fit in ${LOG_CHARACTERS} characters - make grep narrower, or context smaller.`,
      );
    }
  } else {
    const first = tail > 0 ? Math.max(to - tail, from) : from;
    let size = 0;
    let start = to;
    while (start > first) {
      const line = numberedLine(lines, start - 1, width);
      if (size + line.length + 1 > LOG_CHARACTERS) break;
      size += line.length + 1;
      start--;
    }
    for (let index = start; index < to; index++) shown.push(numberedLine(lines, index, width));
    if (start > first) {
      truncated = true;
      notes.push(
        `Only the last ${to - start} lines fit in ${LOG_CHARACTERS} characters; lines ${first + 1}-${start} were left out - ` +
          'grep for what you are after to read the earlier ones.',
      );
    } else if (first > from) {
      truncated = true;
      notes.push(
        `These are the last ${to - first} lines of ${to - from}; pass a larger tail, or grep, to read lines ${from + 1}-${first}.`,
      );
    }
    from = start;
  }

  return {
    jobId: job,
    lines: lines.length,
    step,
    from: Math.min(from + 1, Math.max(to, 1)),
    to,
    matched,
    text: shown.join('\n'),
    truncated,
    note: notes.length > 0 ? notes.join(' ') : null,
  };
}

/*
 * Writing code back: branches, commits and pull requests.
 *
 * What the helpers below share is care about names. A branch or a path is a
 * string a model typed, and the Git Data API's answer to a bad one is a 422
 * after some blobs already exist - so each is checked before the first request.
 */

/** A branch name as GitHub's ref API wants it: without `refs/heads/`, and not empty. */
function branchName(value, name) {
  const named = typeof value === 'string' ? value.trim().replace(/^refs\/heads\//, '') : '';
  if (named.length === 0) {
    throw new Error(`${name} has to be a branch name`);
  }
  return named;
}

/** A path inside a repository, from its root: no leading slash, no `.` or `..` segment. */
function repoFilePath(value) {
  const named = typeof value === 'string' ? value.trim() : '';
  if (named.length === 0 || named.startsWith('/') || named.endsWith('/')) {
    throw new Error(`${JSON.stringify(value)} is not a file path from the repository root, like src/a.txt`);
  }
  if (named.split('/').some((part) => part === '' || part === '.' || part === '..' || part === '.git')) {
    throw new Error(`${JSON.stringify(value)} is not a file path GitHub would take`);
  }
  return named;
}

/** The repository's default branch, which is what a branch or a pull request is made against when none is named. */
function defaultBranchOf(settings, base) {
  const name = at(read(settings, { path: base }).json, 'default_branch');
  if (typeof name !== 'string' || name.length === 0) {
    throw new Error('GitHub did not say which branch is the default');
  }
  return name;
}

/**
 * The commit a branch, a tag or a sha names. A branch is looked up as a ref;
 * anything else - a tag, an abbreviated sha - goes to the commits endpoint,
 * which resolves them all, so a tag that points at an annotated tag still
 * gives the commit.
 */
function shaOf(settings, base, source) {
  if (/^[0-9a-f]{40}$/i.test(source)) {
    return source.toLowerCase();
  }
  const branch = call(settings, { path: `${base}/git/ref/heads/${escapedPath(source)}` });
  if (branch.status < 400) {
    const sha = at(at(branch.json, 'object'), 'sha');
    if (typeof sha === 'string') {
      return sha;
    }
  } else if (branch.status !== 404) {
    throw statusError(branch, `${base}/git/ref/heads`);
  }
  const commit = call(settings, { path: `${base}/commits/${escapedPath(source)}` });
  if (commit.status === 404 || commit.status === 422) {
    throw new Error(`${source} is not a branch, a tag or a commit in this repository`);
  }
  if (commit.status >= 400) {
    throw statusError(commit, `${base}/commits`);
  }
  return at(commit.json, 'sha');
}
