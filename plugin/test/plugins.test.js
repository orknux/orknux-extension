import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { validate } from '../dist/index.js';
import { inspect } from '../dist/tooling.js';

/**
 * The production plugins in this repository, held to the contract this package
 * mirrors. Each is a single file already in the shape the server takes, so
 * there is nothing to bundle: it is loaded as it stands and asked what it is,
 * exactly the way an upload would ask — which is what keeps "the library
 * accepts what the server accepts" true of the plugins people actually
 * load, not only of fixtures written to pass.
 */

const shipped = (name) =>
  fileURLToPath(new URL(`../../plugins/${name}/${name}.js`, import.meta.url));

/*
 * Every plugin in the directory, read rather than remembered.
 *
 * The sweeps below used to name their plugins in a list, which worked until
 * somebody added one: nomnoml and http were both written, tested and shipped
 * while two whole-repository invariants quietly skipped them. A list of what
 * is here is a thing that stops being true; the directory does not.
 */
const everyPlugin = readdirSync(fileURLToPath(new URL('../../plugins/', import.meta.url)))
  .filter((name) => existsSync(shipped(name)))
  .sort();


/**
 * What a drawing has to say for itself before a rasteriser will scale it.
 *
 * This is the assertion that was missing twice. Batik - which is what draws
 * these - reads the document's own width and height and fits the viewBox into
 * them; a root carrying only a viewBox has no size, so Batik falls back to its
 * default document of 400 by 400, and a width of 1200 then produces 1200 by
 * 400 with the drawing letterboxed in the middle of it. A plugin once stripped
 * the intrinsic size deliberately, believing the opposite, and these tests
 * could not tell: they only ever looked at the number it asked for, never at
 * the markup it handed over.
 */
function handedOver(markup, asked) {
  const root = markup.slice(0, markup.indexOf('>'));

  const box = /viewBox="\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)/.exec(root);
  assert.ok(box, 'the markup handed over has no viewBox');

  const wide = /\bwidth="([\d.]+)"/.exec(root);
  const tall = /\bheight="([\d.]+)"/.exec(root);
  assert.ok(wide, 'the markup handed over declares no width, so it will be letterboxed');
  assert.ok(tall, 'the markup handed over declares no height, so it will be letterboxed');

  const width = Number(wide[1]);
  const height = Number(tall[1]);
  assert.equal(width, asked, 'the markup says a different width than was asked for');

  /* And the same shape as the viewBox, so there is nothing to letterbox against. */
  const drawn = Number(box[1]) / Number(box[2]);
  assert.ok(
    Math.abs(width / height - drawn) < 0.02,
    `the markup is ${(width / height).toFixed(3)} where its viewBox is ${drawn.toFixed(3)}`,
  );

  /*
   * `transparent` is a CSS colour and SVG 1.1 has none, so a strict renderer
   * falls back to the initial value - black for `fill`. nomnoml marks its
   * background rect that way, and what came back was a solid black slab behind
   * the diagram: invisible on a dark chat theme, obvious anywhere else.
   */
  assert.ok(
    !/(?:fill|stroke|stop-color|flood-color)="transparent"/.test(markup),
    'a paint is left as transparent, which a strict renderer draws black',
  );

  /*
   * And no paint left as a CSS variable, for the same reason and with the same
   * result. Batik implements SVG 1.1 and CSS 2: `var()` and `color-mix()` are
   * not values it has, so an attribute using one is invalid and falls back to
   * the initial value - black. A four-node flowchart carried forty-eight of
   * them, and came back as black boxes and black letters on white.
   */
  const unresolved = [...markup.matchAll(/(?:fill|stroke|stop-color|flood-color)="([^"]*)"/g)]
    .map((found) => found[1])
    .filter((value) => value.includes('var(') || value.includes('color-mix('));
  assert.deepEqual(unresolved, [], 'a paint is still a CSS variable, which draws black');

  return { width, height };
}

test('the github plugin declares what the server would accept', async () => {
  const inspected = await inspect(shipped('github'));

  assert.equal(inspected.id, 'github');
  assert.equal(inspected.apiVersion, 1);
  assert.deepEqual(validate(inspected), []);

  /*
   * GitHub is reached through connections of the plugin's own kind, handed to
   * each call rather than set on the plugin's page (see the test below), so
   * what the page asks for is only what is not a connection. None is required, because the plugin has two halves — a
   * webhook-only workspace never sets a connection, an API-only one never
   * sets the secret.
   */
  assert.deepEqual(
    inspected.connectionTypes.map((kind) => [kind.name, kind.label, kind.defaultUrl, kind.checks]),
    [['github', 'GitHub', 'https://api.github.com', true]],
  );
  assert.deepEqual(
    inspected.parameters.map((parameter) => [parameter.name, parameter.type, parameter.connectionType ?? null]),
    [
      ['webhookSecret', 'string', null],
    ],
  );
  assert.deepEqual(
    inspected.parameters.map((parameter) => parameter.secret),
    [true],
  );
  /* The owner and the model are the connection's own, since 3.0.0. */
  assert.deepEqual(
    inspected.connectionTypes[0].fields.map((field) => field.name),
    ['organization', 'defaultModel'],
  );
  assert.deepEqual(
    inspected.parameters.map((parameter) => parameter.required),
    [false],
  );

  assert.deepEqual(inspected.permissions, ['TEXT_ENCODING']);
  assert.deepEqual(inspected.capabilities, ['NETWORK_REQUEST']);

  const surface = [
    'searchPulls',
    'listRepos',
    'listFiles',
    'openPull',
    'searchCode',
    'searchCommits',
    'openCommit',
    'compare',
    'reviews',
    'buildStatus',
    'workflowRuns',
    'runJobs',
    'jobLog',
    'runArtifacts',
    'downloadArtifact',
    'rerunFailedJobs',
    'openFile',
    'findInFile',
    'fileHistory',
    'createAgentTask',
    'listAgentModels',
    'agentTask',
    'agentTaskLogs',
    'messageAgentTask',
    'comment',
    'reviewComment',
    'replyToComment',
    'pullComments',
    'approve',
    'editPull',
    'markReadyForReview',
    'convertToDraft',
    'createBranch',
    'writeFiles',
    'createPullRequest',
    'updatePullRequest',
    'mergePullRequest',
  ];
  assert.deepEqual(
    inspected.functions.map((declared) => declared.name),
    ['verify', 'describe', ...surface],
  );

  /*
   * The agents' surface is the API half, each an OrknuxFunctionTool the
   * inspection resolved — and never the webhook machinery, which a model has
   * no delivery to call with.
   */
  assert.deepEqual(
    inspected.tools.map((declared) => declared.name),
    surface,
  );
  for (const declared of inspected.tools) {
    assert.equal(declared.proxyOf, declared.name);
    const fronted = inspected.functions.find((one) => one.name === declared.proxyOf);
    assert.deepEqual(declared.params, fronted.params);
    assert.equal(declared.returnType, fronted.returnType);
    assert.equal(declared.description, fronted.description);
  }
});

test('github pullComments groups the diff comments into threads and counts the open ones', async () => {
  const url = new URL(`../../plugins/github/github.js`, import.meta.url);
  const { default: Github } = await import(url.href);
  const plugin = Object.create(Github.prototype);
  Object.defineProperty(plugin, 'settings', { value: Object.freeze({ github: githubConnection('https://api.github.com', 'ghp_x'), organization: 'acme' }) });
  const run = (name, ...args) => viaConnection(plugin).find((one) => one.name === name).run(...args);

  const said = (id, login, body) => ({
    databaseId: id,
    author: { login },
    body,
    createdAt: '2026-10-03T09:00:00Z',
    url: `https://github.com/acme/api/pull/7#discussion_r${id}`,
  });
  const asked = [];
  const door = globalThis.orknux.http.request;
  let read;
  let approved;
  try {
    globalThis.orknux.http.request = (what) => {
      asked.push(what);
      if (what.url.endsWith('/graphql')) {
        return {
          status: 200,
          headers: {},
          body: '{}',
          json: {
            data: {
              repository: {
                pullRequest: {
                  reviewThreads: {
                    pageInfo: { hasNextPage: false },
                    nodes: [
                      {
                        path: 'src/rates.py',
                        line: 12,
                        isResolved: false,
                        isOutdated: false,
                        comments: { pageInfo: { hasNextPage: false }, nodes: [said(1, 'ada', 'why?'), said(2, 'copilot', 'because')] },
                      },
                      {
                        path: 'README.md',
                        line: null,
                        isResolved: true,
                        isOutdated: true,
                        comments: { pageInfo: { hasNextPage: false }, nodes: [said(3, 'bob', 'typo')] },
                      },
                    ],
                  },
                  comments: { pageInfo: { hasNextPage: true }, nodes: [said(4, 'cora', 'lgtm')] },
                },
              },
            },
          },
        };
      }
      return {
        status: 200,
        headers: {},
        body: '{}',
        json: { user: { login: 'oko' }, state: 'APPROVED', submitted_at: '2026-10-03T10:00:00Z', body: 'ok', html_url: 'https://github.com/acme/api/pull/7#pullrequestreview-9' },
      };
    };
    read = run('pullComments', '', 'acme/api', 7);
    approved = run('approve', '', 'api', 7, 'ok');
  } finally {
    globalThis.orknux.http.request = door;
  }

  /* The repository travels as GraphQL variables, unencoded, not as a path. */
  assert.deepEqual(asked[0].body.variables, { owner: 'acme', name: 'api', number: 7 });
  assert.equal(read.unresolved, 1);
  assert.equal(read.truncated, true);
  assert.deepEqual(read.threads[0].comments.map((one) => [one.id, one.author]), [[1, 'ada'], [2, 'copilot']]);
  assert.deepEqual(
    [read.threads[1].path, read.threads[1].line, read.threads[1].resolved, read.threads[1].outdated],
    ['README.md', null, true, true],
  );
  assert.equal(read.conversation[0].body, 'lgtm');

  /* Approving is a review with the verdict, sent where reviews go. */
  assert.equal(asked[1].method, 'POST');
  assert.equal(asked[1].url, 'https://api.github.com/repos/acme/api/pulls/7/reviews');
  assert.deepEqual(asked[1].body, { event: 'APPROVE', body: 'ok' });
  assert.equal(approved.state, 'APPROVED');
});

test('github compare says which way head moved from base, a page of commits at a time, with the files', async () => {
  const url = new URL(`../../plugins/github/github.js`, import.meta.url);
  const { default: Github } = await import(url.href);
  const plugin = Object.create(Github.prototype);
  Object.defineProperty(plugin, 'settings', { value: Object.freeze({ github: githubConnection('https://api.github.com', 'ghp_x'), organization: 'acme' }) });
  const compare = viaConnection(plugin).find((one) => one.name === 'compare');

  const commit = (n) => ({
    sha: `sha${n}`,
    html_url: `https://github.com/acme/api/commit/sha${n}`,
    commit: { message: `change ${n}`, author: { name: 'Ada', date: `2026-10-0${n}T10:00:00Z` } },
  });
  const asked = [];
  const door = globalThis.orknux.http.request;
  let compared;
  try {
    globalThis.orknux.http.request = (what) => {
      asked.push(what);
      return {
        status: 200,
        headers: {},
        body: '{}',
        json: {
          status: 'ahead', ahead_by: 5, behind_by: 0, total_commits: 5,
          html_url: 'https://github.com/acme/api/compare/v1.0...v1.1',
          commits: [commit(3), commit(4)],
          files: [{ filename: 'src/app.ts', status: 'modified', additions: 4, deletions: 1, patch: '@@ -1 +1 @@' }],
        },
      };
    };
    compared = compare.run('', 'api', 'v1.0', 'release/v1.1', 2, 2);
    compare.run('', 'api', 'v1.0', 'v1.1', 500);
    assert.throws(() => compare.run('', 'api', ' ', 'v1.1', 10), /needs both base and head/);
  } finally {
    globalThis.orknux.http.request = door;
  }

  assert.equal(asked.length, 2);
  assert.equal(asked[0].url, 'https://api.github.com/repos/acme/api/compare/v1.0...release%2Fv1.1?per_page=2&page=2');
  /* Nothing asked for is the first page, and no page holds more than GitHub's hundred. */
  assert.equal(asked[1].url, 'https://api.github.com/repos/acme/api/compare/v1.0...v1.1?per_page=100&page=1');
  assert.equal(compared.status, 'ahead');
  assert.equal(compared.aheadBy, 5);
  assert.equal(compared.totalCommits, 5);
  /* Five at two a page is three pages; the second is not the last, so there is more. */
  assert.equal(compared.page, 2);
  assert.equal(compared.pages, 3);
  assert.deepEqual(compared.commits.map((one) => one.sha), ['sha3', 'sha4']);
  assert.equal(compared.truncated, true);
  assert.deepEqual(compared.files, [{ path: 'src/app.ts', status: 'modified', additions: 4, deletions: 1, patch: '@@ -1 +1 @@' }]);
});

/*
 * The Actions half: a run, its jobs, a job's log, its artifacts - stubbed at
 * the plugin's one door, so what is asserted is the addresses asked and what
 * the answers were made into.
 */
async function actionsPlugin() {
  const url = new URL(`../../plugins/github/github.js`, import.meta.url);
  const { default: Github } = await import(url.href);
  const plugin = Object.create(Github.prototype);
  Object.defineProperty(plugin, 'settings', { value: Object.freeze({ github: githubConnection('https://api.github.com', 'ghp_x'), organization: 'acme' }) });
  return (name) => viaConnection(plugin).find((one) => one.name === name);
}

/** Runs [body] with GitHub answered by [answer], and answers what was asked. */
function againstGithub(answer, body) {
  const asked = [];
  const door = globalThis.orknux.http.request;
  globalThis.orknux.http.request = (what) => {
    asked.push(what);
    return answer(what);
  };
  try {
    return { result: body(), asked };
  } finally {
    globalThis.orknux.http.request = door;
  }
}

test('github workflowRuns filters by what was given, looks a workflow up by name, and lists runs newest first', async () => {
  const fn = await actionsPlugin();
  const run = (id, conclusion) => ({
    id, name: 'CI', display_title: 'Fix it', workflow_id: 77, run_number: id, run_attempt: 1,
    head_branch: 'main', head_sha: `sha${id}`, event: 'push', status: 'completed', conclusion,
    actor: { login: 'ada' }, created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-01T10:05:00Z',
    html_url: `https://github.com/acme/api/actions/runs/${id}`, pull_requests: [],
  });
  const { result, asked } = againstGithub(
    (what) => what.url.includes('/actions/workflows?')
      ? { status: 200, headers: {}, body: '{}', json: { workflows: [{ id: 77, name: 'CI', path: '.github/workflows/ci.yml' }] } }
      : { status: 200, headers: {}, body: '{}', json: { total_count: 9, workflow_runs: [run(12, 'failure'), run(11, 'success')] } },
    () => fn('workflowRuns').run('', 'api', 'main', 'failure', 'push', 'ci', '', 2),
  );
  assert.equal(asked[0].url, 'https://api.github.com/repos/acme/api/actions/workflows?per_page=100');
  assert.equal(asked[1].url, 'https://api.github.com/repos/acme/api/actions/workflows/77/runs?branch=main&status=failure&event=push&per_page=2&exclude_pull_requests=true');
  assert.equal(asked[1].headers.authorization, 'Bearer ghp_x');
  assert.equal(result.total, 9);
  assert.deepEqual(result.runs.map((one) => [one.id, one.conclusion]), [[12, 'failure'], [11, 'success']]);
  assert.deepEqual(result.runs[0], {
    id: 12, name: 'CI', title: 'Fix it', workflowId: 77, runNumber: 12, runAttempt: 1, branch: 'main',
    headSha: 'sha12', event: 'push', status: 'completed', conclusion: 'failure', actor: 'ada',
    created: '2026-12-01T10:00:00Z', updated: '2026-12-01T10:05:00Z', url: 'https://github.com/acme/api/actions/runs/12',
  });

  /* A file name is used as it is - no lookup - and nothing given asks for no filter at all. */
  const plain = againstGithub(
    () => ({ status: 200, headers: {}, body: '{}', json: { total_count: 0, workflow_runs: [] } }),
    () => {
      fn('workflowRuns').run('', 'acme/api', '', '', '', 'ci.yml', 'abc123');
      fn('workflowRuns').run('', 'api');
    },
  );
  assert.deepEqual(plain.asked.map((one) => one.url), [
    'https://api.github.com/repos/acme/api/actions/workflows/ci.yml/runs?head_sha=abc123&per_page=20&exclude_pull_requests=true',
    'https://api.github.com/repos/acme/api/actions/runs?per_page=20&exclude_pull_requests=true',
  ]);

  /* A name that is no workflow says which ones there are. */
  assert.throws(
    () => againstGithub(
      () => ({ status: 200, headers: {}, body: '{}', json: { workflows: [{ id: 77, name: 'CI', path: '.github/workflows/ci.yml' }] } }),
      () => fn('workflowRuns').run('', 'api', '', '', '', 'Deploy'),
    ),
    /no workflow is called Deploy: there are CI \(ci\.yml\)/,
  );
});

test('github runJobs names the step that failed, and reads an earlier attempt where asked', async () => {
  const fn = await actionsPlugin();
  const job = (id, name, conclusion, steps) => ({
    id, name, status: 'completed', conclusion, started_at: '2026-12-01T10:00:00Z', completed_at: '2026-12-01T10:04:00Z',
    run_attempt: 2, html_url: `https://github.com/acme/api/actions/runs/12/job/${id}`,
    steps: steps.map(([number, stepName, stepConclusion]) => ({ number, name: stepName, status: 'completed', conclusion: stepConclusion })),
  });
  const { result, asked } = againstGithub(
    () => ({
      status: 200, headers: {}, body: '{}',
      json: {
        total_count: 2,
        jobs: [
          job(501, 'lint', 'success', [[1, 'Set up job', 'success'], [2, 'Run npm run lint', 'success']]),
          job(502, 'test (20)', 'failure', [[1, 'Set up job', 'success'], [2, 'Run npm test', 'failure'], [3, 'Upload coverage', 'skipped']]),
        ],
      },
    }),
    () => [fn('runJobs').run('', 'api', 12), fn('runJobs').run('', 'api', '12', 1)],
  );
  assert.equal(asked[0].url, 'https://api.github.com/repos/acme/api/actions/runs/12/jobs?filter=latest&per_page=100');
  assert.equal(asked[1].url, 'https://api.github.com/repos/acme/api/actions/runs/12/attempts/1/jobs?per_page=100');
  const [latest] = result;
  assert.deepEqual(latest.failed, ['test (20)']);
  assert.equal(latest.truncated, false);
  assert.equal(latest.jobs[1].failedStep, 'Run npm test');
  assert.equal(latest.jobs[0].failedStep, null);
  assert.deepEqual(latest.jobs[1].steps[1], { number: 2, name: 'Run npm test', status: 'completed', conclusion: 'failure' });
  assert.equal(latest.jobs[1].url, 'https://github.com/acme/api/actions/runs/12/job/502');
  assert.throws(() => fn('runJobs').run('', 'api', 'latest'), /runId has to be the id GitHub gave it/);
});

/* A job's log as GitHub serves it: a byte-order mark, a time stamp on every line, a group per step. */
function jobLogText(testLines) {
  const at = (n) => `2026-12-01T10:00:${String(n % 60).padStart(2, '0')}.1234567Z `;
  const lines = [
    'Current runner version: 2.321.0',
    '##[group]Run actions/checkout@v4',
    'Syncing repository: acme/api',
    '##[endgroup]',
    '##[group]Run npm test',
    'npm test',
    '##[endgroup]',
    ...testLines,
    '##[error]Process completed with exit code 1.',
    'Post job cleanup.',
    'Cleaning up orphan processes',
  ];
  return '﻿' + lines.map((line, n) => at(n) + line).join('\r\n') + '\r\n';
}

test('github jobLog answers the tail by default, numbered and without time stamps, and says what it left out', async () => {
  const fn = await actionsPlugin();
  const body = jobLogText(['ok 1 - adds', 'not ok 2 - subtracts', '  expected 1, got 2']);
  const { result, asked } = againstGithub(
    () => ({ status: 200, headers: {}, body }),
    () => [fn('jobLog').run('', 'api', 502, 3), fn('jobLog').run('', 'api', 502)],
  );
  assert.equal(asked[0].url, 'https://api.github.com/repos/acme/api/actions/jobs/502/logs');
  const [tailed, whole] = result;
  assert.equal(tailed.lines, 13);
  assert.equal(tailed.from, 11);
  assert.equal(tailed.to, 13);
  assert.equal(tailed.text, '  11| ##[error]Process completed with exit code 1.\n  12| Post job cleanup.\n  13| Cleaning up orphan processes');
  assert.equal(tailed.truncated, true);
  assert.match(tailed.note, /last 3 lines of 13; pass a larger tail, or grep, to read lines 1-10/);
  assert.equal(tailed.matched, null);
  assert.equal(tailed.step, null);
  /* The default tail is longer than this log, so all of it - and nothing to say. */
  assert.equal(whole.from, 1);
  assert.match(whole.text, /^ {3}1\| Current runner version: 2\.321\.0\n/);
  assert.equal(whole.truncated, false);
  assert.equal(whole.note, null);
});

test('github jobLog greps with context, and cuts to the failed step', async () => {
  const fn = await actionsPlugin();
  const body = jobLogText(['ok 1 - adds', 'not ok 2 - subtracts', '  expected 1, got 2', 'ok 3 - divides']);
  const { result, asked } = againstGithub(
    (what) => what.url.endsWith('/logs')
      ? { status: 200, headers: {}, body }
      : { status: 200, headers: {}, body: '{}', json: { steps: [{ number: 1, name: 'Set up job', conclusion: 'success' }, { number: 3, name: 'Test', conclusion: 'failure' }] } },
    () => [
      fn('jobLog').run('', 'api', 502, 200, 'NOT OK', 1),
      fn('jobLog').run('', 'api', 502, 200, '', 3, true),
      fn('jobLog').run('', 'api', 502, 200, 'checkout', 0, true),
    ],
  );
  const [grepped, failed, nothing] = result;
  /* Case-insensitive, one line either side. */
  assert.equal(grepped.matched, 1);
  assert.equal(grepped.text, '   8| ok 1 - adds\n   9| not ok 2 - subtracts\n  10|   expected 1, got 2');
  assert.equal(grepped.note, null);

  /* From the step's own group to the runner's tidying up; the step named as the job says it. */
  assert.equal(asked[2].url, 'https://api.github.com/repos/acme/api/actions/jobs/502');
  assert.equal(failed.step, 'Test');
  assert.equal(failed.from, 5);
  assert.equal(failed.to, 12);
  assert.match(failed.text, /^ {3}5\| ##\[group\]Run npm test\n/);
  assert.match(failed.text, /12\| ##\[error\]Process completed with exit code 1\.$/);
  assert.doesNotMatch(failed.text, /checkout|Post job cleanup/);

  /* grep inside the failed step only: checkout belongs to another step. */
  assert.equal(nothing.matched, 0);
  assert.equal(nothing.text, '');
  assert.match(nothing.note, /Nothing matched grep/);

  assert.throws(() => fn('jobLog').run('', 'api', 502, 200, '(unclosed'), /grep is not a regular expression/);
});

test('github jobLog holds a long log under its cap, keeping the end, and says a refused log in words', async () => {
  const fn = await actionsPlugin();
  const many = Array.from({ length: 5000 }, (_, n) => `line ${n} ${'x'.repeat(40)}`);
  const { result } = againstGithub(
    () => ({ status: 200, headers: {}, body: jobLogText(many) }),
    () => fn('jobLog').run('', 'api', 502, 0),
  );
  assert.ok(result.text.length <= 40000, `${result.text.length} characters`);
  assert.equal(result.truncated, true);
  assert.equal(result.to, result.lines);
  assert.match(result.text, /Cleaning up orphan processes$/);
  assert.match(result.note, /Only the last \d+ lines fit in 40000 characters; lines 1-\d+ were left out/);

  assert.throws(
    () => againstGithub(() => ({ error: 'the answer was larger than 2 MB' }), () => fn('jobLog').run('', 'api', 502)),
    /log is longer than this server reads through a plugin .*Admin -> Settings -> Limits/,
  );
  assert.throws(
    () => againstGithub(
      () => ({ error: 'that address may not be reached: productionresultssa1.blob.core.windows.net: not allowed' }),
      () => fn('jobLog').run('', 'api', 502),
    ),
    /proxy rules have to allow that host/,
  );
});

test('github runArtifacts lists them, downloadArtifact keeps a zip under a key, and rerunFailedJobs posts and answers the new attempt', async () => {
  const fn = await actionsPlugin();
  const artifact = { id: 9, name: 'coverage', size_in_bytes: 2048, expired: false, created_at: '2026-12-01T10:05:00Z', expires_at: '2027-03-01T10:05:00Z' };
  const listed = againstGithub(
    () => ({ status: 200, headers: {}, body: '{}', json: { total_count: 1, artifacts: [artifact] } }),
    () => fn('runArtifacts').run('', 'api', 12, 5),
  );
  assert.equal(listed.asked[0].url, 'https://api.github.com/repos/acme/api/actions/runs/12/artifacts?per_page=5');
  assert.deepEqual(listed.result, {
    total: 1,
    artifacts: [{ id: 9, name: 'coverage', size: 2048, expired: false, created: '2026-12-01T10:05:00Z', expires: '2027-03-01T10:05:00Z' }],
  });

  const downloaded = [];
  const kept = [];
  const download_ = globalThis.orknux.http.download;
  const store = globalThis.orknux.session.store;
  globalThis.orknux.http.download = (address, headers) => {
    downloaded.push({ address, headers });
    return { status: 200, headers: {}, base64: 'UEsDBA==', size: 4, contentType: 'application/zip' };
  };
  globalThis.orknux.session.store = { put: (key, value, kind) => { kept.push({ key, value, kind }); return { ok: true }; }, get: () => null, kind: () => null };
  let fetched;
  try {
    fetched = againstGithub(
      () => ({ status: 200, headers: {}, body: '{}', json: artifact }),
      () => fn('downloadArtifact').run('', 'api', 9),
    ).result;
    assert.throws(
      () => againstGithub(() => ({ status: 200, headers: {}, body: '{}', json: { ...artifact, expired: true } }), () => fn('downloadArtifact').run('', 'api', 9)),
      /artifact 9 \(coverage\) has expired/,
    );
    assert.throws(
      () => againstGithub(() => ({ status: 200, headers: {}, body: '{}', json: { ...artifact, size_in_bytes: 50 * 1048576 } }), () => fn('downloadArtifact').run('', 'api', 9)),
      /is 50 MB, more than the 5 MB a download may be/,
    );
  } finally {
    globalThis.orknux.http.download = download_;
    globalThis.orknux.session.store = store;
  }
  assert.equal(downloaded.length, 1);
  assert.equal(downloaded[0].address, 'https://api.github.com/repos/acme/api/actions/artifacts/9/zip');
  assert.equal(downloaded[0].headers.authorization, 'Bearer ghp_x');
  assert.deepEqual(kept, [{ key: 'github.artifact.9', value: 'UEsDBA==', kind: { contentType: 'application/zip', binary: true } }]);
  /* What makes bytes answers a key, never the bytes, where there is a session to keep them in. */
  assert.deepEqual(fetched, { id: 9, name: 'coverage', size: 4, contentType: 'application/zip', contentKey: 'github.artifact.9', base64: null });

  const rerun = againstGithub(
    (what) => what.method === 'POST'
      ? { status: 201, headers: {}, body: '' }
      : { status: 200, headers: {}, body: '{}', json: { id: 12, run_attempt: 2, status: 'queued', html_url: 'https://github.com/acme/api/actions/runs/12' } },
    () => fn('rerunFailedJobs').run('', 'api', 12),
  );
  assert.deepEqual(rerun.asked.map((one) => [one.method, one.url]), [
    ['POST', 'https://api.github.com/repos/acme/api/actions/runs/12/rerun-failed-jobs'],
    ['GET', 'https://api.github.com/repos/acme/api/actions/runs/12'],
  ]);
  assert.deepEqual(rerun.result, { runId: 12, runAttempt: 2, status: 'queued', url: 'https://github.com/acme/api/actions/runs/12' });

  /* A run still going is GitHub's to refuse, and its words come through. */
  assert.throws(
    () => againstGithub(
      () => ({ status: 403, headers: {}, body: '{}', json: { message: 'This workflow is already running' } }),
      () => fn('rerunFailedJobs').run('', 'api', 12),
    ),
    /GitHub answered 403: This workflow is already running for \/repos\/acme\/api\/actions\/runs\/12\/rerun-failed-jobs/,
  );
});

test('github editPull sends only what was given, and refuses to send nothing', async () => {
  const url = new URL(`../../plugins/github/github.js`, import.meta.url);
  const { default: Github } = await import(url.href);
  const plugin = Object.create(Github.prototype);
  Object.defineProperty(plugin, 'settings', { value: Object.freeze({ github: githubConnection('https://api.github.com', 'ghp_x'), organization: 'acme' }) });
  const editPull = viaConnection(plugin).find((one) => one.name === 'editPull');

  const asked = [];
  const door = globalThis.orknux.http.request;
  let edited;
  try {
    globalThis.orknux.http.request = (what) => {
      asked.push(what);
      return {
        status: 200,
        headers: {},
        body: '{}',
        json: { number: 7, title: 'Bump order-model', body: 'kept', html_url: 'https://github.com/acme/api/pull/7' },
      };
    };
    /* A title alone: the description is not sent, so it is not wiped. */
    edited = editPull.run('', 'api', 7, 'Bump order-model', '');
    assert.throws(() => editPull.run('', 'api', 7, '  ', ''), /there is nothing to change/);
  } finally {
    globalThis.orknux.http.request = door;
  }

  assert.equal(asked.length, 1);
  assert.equal(asked[0].method, 'PATCH');
  assert.equal(asked[0].url, 'https://api.github.com/repos/acme/api/pulls/7');
  assert.deepEqual(asked[0].body, { title: 'Bump order-model' });
  assert.deepEqual(edited, {
    number: 7,
    title: 'Bump order-model',
    body: 'kept',
    url: 'https://github.com/acme/api/pull/7',
  });
});

test('github openFile reads a numbered range and says how long the file is, and is unchanged when asked for nothing', async () => {
  const url = new URL(`../../plugins/github/github.js`, import.meta.url);
  const { default: Github } = await import(url.href);
  const plugin = Object.create(Github.prototype);
  Object.defineProperty(plugin, 'settings', { value: Object.freeze({ github: githubConnection('https://api.github.com', 'ghp_x'), organization: 'acme' }) });
  const openFile = viaConnection(plugin).find((one) => one.name === 'openFile');

  const file = Array.from({ length: 15 }, (_, index) => `line ${index + 1}`).join('\n') + '\n';
  const asked = [];
  const door = globalThis.orknux.http.request;
  let whole, ranged, numbered, both, past;
  try {
    globalThis.orknux.http.request = (what) => {
      asked.push(what);
      return { status: 200, headers: {}, body: file, json: null };
    };
    /* The defaults the server would put in: ref '', fromLine 1, toLine 0, numbered false. */
    whole = openFile.run('', 'api', 'src/a.ts', '', 1, 0, false);
    ranged = openFile.run('', 'api', 'src/a.ts', 'main', 3, 5, false);
    numbered = openFile.run('', 'api', 'src/a.ts', '', 1, 0, true);
    both = openFile.run('', 'api', 'src/a.ts', '', 11, 12, true);
    past = openFile.run('', 'api', 'src/a.ts', '', 40, 0, false);
  } finally {
    globalThis.orknux.http.request = door;
  }

  assert.equal(whole, file);
  assert.equal(asked[0].url, 'https://api.github.com/repos/acme/api/contents/src/a.ts');
  assert.equal(asked[1].url, 'https://api.github.com/repos/acme/api/contents/src/a.ts?ref=main');

  assert.equal(ranged, 'src/a.ts: lines 3-5 of 15\nline 3\nline 4\nline 5');
  assert.equal(numbered.split('\n')[0], 'src/a.ts: lines 1-15 of 15');
  assert.equal(numbered.split('\n')[1], '   1| line 1');
  assert.equal(numbered.split('\n').length, 16);
  assert.equal(both, 'src/a.ts: lines 11-12 of 15\n  11| line 11\n  12| line 12');
  assert.match(past, /has 15 lines; line 40 is past the end/);
});

test('github findInFile answers line numbers, by text or by regex, with context and a cap', async () => {
  const url = new URL(`../../plugins/github/github.js`, import.meta.url);
  const { default: Github } = await import(url.href);
  const plugin = Object.create(Github.prototype);
  Object.defineProperty(plugin, 'settings', { value: Object.freeze({ github: githubConnection('https://api.github.com', 'ghp_x'), organization: 'acme' }) });
  const findInFile = viaConnection(plugin).find((one) => one.name === 'findInFile');

  const file = ['import x', 'function rate() {', '  return 1;', '}', '', 'function rates() {', '  return 2;', '}'].join('\r\n');
  const door = globalThis.orknux.http.request;
  let plain, regex, capped;
  try {
    globalThis.orknux.http.request = () => ({ status: 200, headers: {}, body: file, json: null });
    plain = findInFile.run('', 'api', 'src/b.ts', 'return', '', false, 0, 50);
    regex = findInFile.run('', 'api', 'src/b.ts', '^function rates?\\(', '', true, 1, 50);
    capped = findInFile.run('', 'api', 'src/b.ts', 'function', '', false, 0, 1);
    assert.throws(() => findInFile.run('', 'api', 'src/b.ts', '(', '', true, 0, 50), /not a regular expression/);
  } finally {
    globalThis.orknux.http.request = door;
  }

  assert.deepEqual(plain, {
    lines: 8,
    matched: 2,
    matches: [
      { line: 3, text: '  return 1;', before: null, after: null },
      { line: 7, text: '  return 2;', before: null, after: null },
    ],
  });
  assert.deepEqual(regex, {
    lines: 8,
    matched: 2,
    matches: [
      { line: 2, text: 'function rate() {', before: ['import x'], after: ['  return 1;'] },
      { line: 6, text: 'function rates() {', before: [''], after: ['  return 2;'] },
    ],
  });
  assert.equal(capped.matched, 2);
  assert.deepEqual(capped.matches.map((one) => one.line), [2]);
});

test('github takes a draft to review through GraphQL, and leaves one already there alone', async () => {
  const url = new URL(`../../plugins/github/github.js`, import.meta.url);
  const { default: Github } = await import(url.href);
  const withSettings = (settings) => {
    const plugin = Object.create(Github.prototype);
    Object.defineProperty(plugin, 'settings', { value: Object.freeze(settings) });
    return (name) => viaConnection(plugin).find((one) => one.name === name);
  };

  const asked = [];
  let draft = true;
  const door = globalThis.orknux.http.request;
  let moved;
  let unmoved;
  let enterprise;
  let refused;
  try {
    globalThis.orknux.http.request = (what) => {
      asked.push(what);
      if (what.url.endsWith('/graphql')) {
        return {
          status: 200,
          headers: {},
          body: '{}',
          json: { data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false, url: 'https://github.com/acme/api/pull/7' } } } },
        };
      }
      return {
        status: 200,
        headers: {},
        body: '{}',
        json: { number: 7, draft: draft, state: 'open', node_id: 'PR_kw7', html_url: 'https://github.com/acme/api/pull/7' },
      };
    };
    moved = withSettings({ github: githubConnection('https://api.github.com', 'ghp_x'), organization: 'acme' })('markReadyForReview').run('', 'api', 7);

    /* Already out of draft: answered as it is, and no mutation sent. */
    draft = false;
    const before = asked.length;
    unmoved = withSettings({ github: githubConnection('https://api.github.com', 'ghp_x'), organization: 'acme' })('markReadyForReview').run('', 'api', 7);
    assert.equal(asked.length, before + 1);

    /* An Enterprise Server answers GraphQL beside /api, not under /api/v3. */
    draft = true;
    withSettings({ github: githubConnection('https://ghes.example.com/api/v3', 'ghp_x'), organization: 'acme' })(
      'markReadyForReview',
    ).run('', 'api', 7);
    enterprise = asked.at(-1).url;

    /* A refusal comes back as a 200 with errors, and is still a refusal. */
    globalThis.orknux.http.request = (what) =>
      what.url.endsWith('/graphql')
        ? { status: 200, headers: {}, body: '{}', json: { errors: [{ message: 'Resource not accessible by integration' }] } }
        : { status: 200, headers: {}, body: '{}', json: { number: 7, draft: true, state: 'open', node_id: 'PR_kw7' } };
    try {
      withSettings({ github: githubConnection('https://api.github.com', 'ghp_x'), organization: 'acme' })('markReadyForReview').run('', 'api', 7);
    } catch (thrown) {
      refused = thrown;
    }
  } finally {
    globalThis.orknux.http.request = door;
  }

  assert.deepEqual(moved, { number: 7, draft: false, url: 'https://github.com/acme/api/pull/7' });
  assert.equal(asked[1].url, 'https://api.github.com/graphql');
  assert.equal(asked[1].method, 'POST');
  assert.match(asked[1].body.query, /markPullRequestReadyForReview/);
  assert.deepEqual(asked[1].body.variables, { id: 'PR_kw7' });
  assert.deepEqual(unmoved, { number: 7, draft: false, url: 'https://github.com/acme/api/pull/7' });
  assert.equal(enterprise, 'https://ghes.example.com/api/graphql');
  assert.match(refused.message, /Resource not accessible by integration/);
});

test('github reviews answer where each person stands, not what they last did', async () => {
  const url = new URL(`../../plugins/github/github.js`, import.meta.url);
  const { default: Github } = await import(url.href);

  const plugin = Object.create(Github.prototype);
  Object.defineProperty(plugin, 'settings', {
    value: Object.freeze({ github: githubConnection('https://api.github.com', 'ghp_x'), organization: 'acme' }),
  });
  const call = (name) => viaConnection(plugin).find((one) => one.name === name);

  /*
   * The history GitHub actually keeps, which is every event rather than a
   * tally. Ada asked for changes and approved after lunch; Bob commented
   * twice and never took a position; Cora approved and had it dismissed when
   * the branch moved.
   */
  const events = [
    { user: { login: 'ada' }, state: 'CHANGES_REQUESTED', submitted_at: '2026-09-01T09:00:00Z', body: 'no' },
    { user: { login: 'bob' }, state: 'COMMENTED', submitted_at: '2026-09-01T10:00:00Z', body: 'a thought' },
    { user: { login: 'cora' }, state: 'APPROVED', submitted_at: '2026-09-01T11:00:00Z', body: '' },
    { user: { login: 'ada' }, state: 'APPROVED', submitted_at: '2026-09-01T13:00:00Z', body: 'better' },
    { user: { login: 'cora' }, state: 'DISMISSED', submitted_at: '2026-09-01T14:00:00Z', body: '' },
    { user: { login: 'bob' }, state: 'COMMENTED', submitted_at: '2026-09-01T15:00:00Z', body: 'another' },
  ];

  const asked = [];
  const door = globalThis.orknux.http.request;
  let stood;
  let blocked;
  try {
    globalThis.orknux.http.request = (what) => {
      asked.push(what.url);
      if (what.url.endsWith('/requested_reviewers')) {
        return {
          status: 200,
          headers: {},
          body: '{}',
          json: { users: [{ login: 'dee' }], teams: [{ slug: 'platform' }] },
        };
      }
      return { status: 200, headers: {}, body: '{}', json: events };
    };
    stood = call('reviews').run('', 'api', 7);

    /* And the same pull request with somebody still standing on changes. */
    globalThis.orknux.http.request = (what) => {
      if (what.url.endsWith('/requested_reviewers')) {
        return { status: 200, headers: {}, body: '{}', json: { users: [], teams: [] } };
      }
      return {
        status: 200,
        headers: {},
        body: '{}',
        json: [...events, { user: { login: 'eve' }, state: 'CHANGES_REQUESTED', submitted_at: '2026-09-01T16:00:00Z' }],
      };
    };
    /* And the repo as owner/name in one, which is how people say it. */
    blocked = call('reviews').run('', 'acme/api', 7);
  } finally {
    globalThis.orknux.http.request = door;
  }

  /* The configured organization fills in the owner nobody passed. */
  assert.equal(asked[0], 'https://api.github.com/repos/acme/api/pulls/7/reviews?per_page=100');
  assert.equal(asked[1], 'https://api.github.com/repos/acme/api/pulls/7/requested_reviewers');

  /*
   * Ada approved after asking for changes, so she counts once and as an
   * approval. Counting events would have called this blocked.
   */
  assert.deepEqual(stood.approvers, ['ada']);
  assert.deepEqual(stood.blockers, []);
  assert.equal(stood.approvals, 1);
  assert.equal(stood.approved, true);
  assert.equal(stood.state, 'approved');

  /* A dismissal clears an approval rather than leaving it standing. */
  assert.ok(!stood.approvers.includes('cora'));

  /* And commenting is not a position: Bob is in neither list. */
  assert.ok(!stood.approvers.includes('bob') && !stood.blockers.includes('bob'));

  /* The history is all of it, in order, one entry per event. */
  assert.equal(stood.reviews.length, 6);
  assert.equal(stood.reviews[0].state, 'CHANGES_REQUESTED');
  assert.equal(stood.reviews[0].user, 'ada');

  /* Who has been asked and has not answered — people and teams apart. */
  assert.deepEqual(stood.requested, ['dee']);
  assert.deepEqual(stood.requestedTeams, ['platform']);

  /* One blocker outweighs any number of approvals. */
  assert.equal(blocked.approved, false);
  assert.equal(blocked.state, 'changes requested');
  assert.deepEqual(blocked.blockers, ['eve']);
  assert.equal(blocked.approvals, 1, 'ada still approved; she is just outvoted by a block');
});

test('github buildStatus asks again with the classic token where the fine-grained one drew a 403', async () => {
  const url = new URL(`../../plugins/github/github.js`, import.meta.url);
  const { default: Github } = await import(url.href);

  const withSettings = (settings) => {
    const plugin = Object.create(Github.prototype);
    Object.defineProperty(plugin, 'settings', { value: Object.freeze(settings) });
    return viaConnection(plugin).find((one) => one.name === 'buildStatus');
  };

  const green = { status: 200, headers: {}, body: '{}', json: { state: 'success', sha: 'abc', statuses: [{ context: 'ci', state: 'success' }] } };
  const runs = { status: 200, headers: {}, body: '{}', json: { check_runs: [] } };
  const refused = { status: 403, headers: {}, body: '{}', json: { message: 'Resource not accessible by personal access token' } };

  /* Which token each request carried, in the order they were made. */
  const carried = () => asked.map((one) => `${one.headers.authorization} ${one.url.split('/').slice(-1)[0]}`);
  let asked = [];
  const door = globalThis.orknux.http.request;
  try {
    /*
     * The status endpoint refuses the fine-grained token and the check runs
     * do not: only the refused read is asked again, and under the classic
     * token.
     */
    globalThis.orknux.http.request = (what) => {
      asked.push(what);
      if (what.url.endsWith('/status')) {
        return what.headers.authorization === 'Bearer ghp_classic' ? green : refused;
      }
      return runs;
    };
    const built = withSettings({ github: githubConnection('https://api.github.com', 'github_pat_fine'), githubClassic: githubConnection('https://api.github.com', 'ghp_classic'), organization: 'acme' }).run(
      '',
      'api',
      'abc',
    );
    assert.equal(built.overall, 'success');
    assert.equal(built.sha, 'abc');
    assert.deepEqual(carried(), [
      'Bearer github_pat_fine status',
      'Bearer ghp_classic status',
      'Bearer github_pat_fine check-runs?per_page=100',
    ]);

    /* Without a classic token, the 403 is the error it always was — and no second request. */
    asked = [];
    assert.throws(
      () => withSettings({ github: githubConnection('https://api.github.com', 'github_pat_fine'), organization: 'acme' }).run('', 'api', 'abc'),
      /GitHub answered 403: Resource not accessible by personal access token for \/repos\/acme\/api\/commits\/abc\/status/,
    );
    assert.deepEqual(carried(), ['Bearer github_pat_fine status']);

    /* A classic token refused too is a 403 reported once, from the second try. */
    asked = [];
    globalThis.orknux.http.request = (what) => {
      asked.push(what);
      return what.url.endsWith('/status') ? refused : runs;
    };
    assert.throws(
      () => withSettings({ github: githubConnection('https://api.github.com', 'github_pat_fine'), githubClassic: githubConnection('https://api.github.com', 'ghp_classic'), organization: 'acme' }).run('', 'api', 'abc'),
      /GitHub answered 403/,
    );
    assert.deepEqual(carried(), ['Bearer github_pat_fine status', 'Bearer ghp_classic status']);

    /*
     * A 404 falls back too: GitHub answers it, not a 403, to a fine-grained
     * token an organization has not approved, which is the setup the classic
     * token exists for. Here the classic token reads the status, and the
     * check runs were never refused.
     */
    asked = [];
    globalThis.orknux.http.request = (what) => {
      asked.push(what);
      if (what.url.endsWith('/status')) {
        return what.headers.authorization === 'Bearer ghp_classic'
          ? green
          : { status: 404, headers: {}, body: '{}', json: { message: 'Not Found' } };
      }
      return runs;
    };
    const unseen = withSettings({ github: githubConnection('https://api.github.com', 'github_pat_fine'), githubClassic: githubConnection('https://api.github.com', 'ghp_classic'), organization: 'acme' }).run('', 'api', 'abc');
    assert.equal(unseen.overall, 'success');
    assert.deepEqual(carried(), [
      'Bearer github_pat_fine status',
      'Bearer ghp_classic status',
      'Bearer github_pat_fine check-runs?per_page=100',
    ]);

    /* A repository that is really not there is a 404 from both, reported once. */
    asked = [];
    globalThis.orknux.http.request = (what) => {
      asked.push(what);
      return { status: 404, headers: {}, body: '{}', json: { message: 'Not Found' } };
    };
    assert.throws(
      () => withSettings({ github: githubConnection('https://api.github.com', 'github_pat_fine'), githubClassic: githubConnection('https://api.github.com', 'ghp_classic'), organization: 'acme' }).run('', 'api', 'abc'),
      /GitHub answered 404: Not Found for \/repos\/acme\/api\/commits\/abc\/status/,
    );
    assert.deepEqual(carried(), ['Bearer github_pat_fine status', 'Bearer ghp_classic status']);

    /* And a fine-grained token that reads builds fine never sends the classic one at all. */
    asked = [];
    globalThis.orknux.http.request = (what) => {
      asked.push(what);
      return what.url.endsWith('/status') ? green : runs;
    };
    withSettings({ github: githubConnection('https://api.github.com', 'github_pat_fine'), githubClassic: githubConnection('https://api.github.com', 'ghp_classic'), organization: 'acme' }).run('', 'api', 'abc');
    assert.ok(asked.every((one) => one.headers.authorization === 'Bearer github_pat_fine'));

    /* The same fallback through the two connections that replaced the tokens. */
    asked = [];
    globalThis.orknux.http.request = (what) => {
      asked.push(what);
      if (what.url.endsWith('/status')) {
        return what.headers.authorization === 'Bearer ghp_classic' ? green : refused;
      }
      return runs;
    };
    const connected = withSettings({
      github: githubConnection('https://api.github.com', 'github_pat_fine'),
      githubClassic: githubConnection('https://api.github.com', 'ghp_classic'),
      organization: 'acme',
    }).run('', 'api', 'abc');
    assert.equal(connected.overall, 'success');
    assert.deepEqual(carried(), [
      'Bearer github_pat_fine status',
      'Bearer ghp_classic status',
      'Bearer github_pat_fine check-runs?per_page=100',
    ]);
  } finally {
    globalThis.orknux.http.request = door;
  }
});

test('a github api call without a connection is a thrown sentence, not a request', async () => {
  /*
   * The connection is optional at load so the webhook half can stand alone —
   * which makes "unset but called" a case every API function has to answer
   * well: with the parameter's name, before anything reaches for the network.
   */
  const url = new URL(`../../plugins/github/github.js`, import.meta.url);
  const { default: Github } = await import(url.href);
  const declared = new Github().functions().find((one) => one.name === 'searchPulls');

  assert.throws(() => declared.run(undefined, 'anything', 0), /no GitHub connection was given - name one as github/);
});

test('every github api function takes its connection as an argument, and the plugin page asks for none', async () => {
  /*
   * As Prometheus and Kafka take theirs: an agent names one of the connections
   * it was granted, so nothing is set on the Plugins page. Only the webhook
   * half, which never calls GitHub, takes none; only buildStatus takes the
   * classic fallback, last and optional.
   */
  const inspected = await inspect(shipped('github'));
  assert.ok(!inspected.parameters.some((parameter) => parameter.type === 'connection'));
  for (const declared of inspected.functions) {
    const names = declared.params.map((param) => param.name);
    if (declared.name === 'verify' || declared.name === 'describe') {
      assert.ok(!names.includes('github'), declared.name);
      continue;
    }
    assert.equal(names[0], 'github', declared.name);
    assert.equal(declared.params[0].type, 'connection', declared.name);
    assert.equal(names.includes('githubClassic'), declared.name === 'buildStatus', declared.name);
  }
  assert.equal(inspected.functions.find((one) => one.name === 'buildStatus').params.at(-1).required, false);
});

/*
 * A plugin's functions as the tests call them: the connections the settings
 * name handed over as the call's own arguments, which is where the server puts
 * them since 2.0.0 - `github` first, and buildStatus's `githubClassic` last.
 */
function viaConnection(plugin) {
  /*
   * A test names `organization` and `defaultModel` beside the connection for
   * brevity; since 3.0.0 they are the connection's fields, so they are moved
   * onto it here, exactly where the server would hand them over.
   */
  const given = plugin.settings ?? {};
  const fields = Object.fromEntries(
    [['organization', given.organization], ['defaultModel', given.defaultModel]].filter(([, value]) => value !== undefined),
  );
  const onto = (connection) =>
    connection && Object.keys(fields).length > 0 ? Object.freeze({ ...connection, fields: Object.freeze({ ...(connection.fields ?? {}), ...fields }) }) : connection;
  const held = { ...given, github: onto(given.github) };
  return plugin.functions().map((declared) => {
    const names = (declared.params ?? []).map((param) => param.name);
    if (names[0] !== 'github') return declared;
    const classic = names.at(-1) === 'githubClassic';
    const middle = names.length - 1 - (classic ? 1 : 0);
    return {
      ...declared,
      name: declared.name,
      params: declared.params,
      run: (...args) =>
        classic
          ? declared.run(held.github, ...args.slice(0, middle), ...Array(Math.max(0, middle - args.length)).fill(undefined), held.githubClassic)
          : declared.run(held.github, ...args),
    };
  });
}

/*
 * A GitHub connection as the server hands one to the plugin that declared its
 * kind: the handle, plus the address and the headers to send.
 */
const githubConnection = (url, token) =>
  Object.freeze({
    id: 3,
    type: 'HTTP',
    pluginType: 'github/github',
    url,
    authType: 'BEARER_TOKEN',
    secret: token,
    headers: Object.freeze({ Authorization: 'Bearer ' + token }),
  });

test('github reads its owner from the connection, not from a plugin setting', async () => {
  const url = new URL(`../../plugins/github/github.js`, import.meta.url);
  const { default: Github } = await import(url.href);
  const plugin = Object.create(Github.prototype);
  /* A 2.x installation's leftover setting, beside a connection that names its own organization. */
  Object.defineProperty(plugin, 'settings', { value: Object.freeze({ organization: 'stale' }) });
  const listRepos = plugin.functions().find((one) => one.name === 'listRepos');
  const asked = [];
  const door = globalThis.orknux.http.request;
  try {
    globalThis.orknux.http.request = (what) => {
      asked.push(what.url);
      return { status: 200, headers: {}, body: '[]', json: [] };
    };
    listRepos.run(Object.freeze({ ...githubConnection('https://api.github.com', 'ghp_x'), fields: Object.freeze({ organization: 'acme' }) }), '', 5);
    listRepos.run(githubConnection('https://api.github.com', 'ghp_x'), '', 5);
  } finally {
    globalThis.orknux.http.request = door;
  }
  assert.match(asked[0], /\/orgs\/acme\/repos|\/users\/acme\/repos/);
  /* Without the field there is no owner at all: the setting is not read. */
  assert.ok(asked.slice(1).every((one) => !one.includes('stale')), JSON.stringify(asked));
});

test('github asks the connection it is pointed at, and nothing else', async () => {
  const url = new URL(`../../plugins/github/github.js`, import.meta.url);
  const { default: Github } = await import(url.href);
  const withSettings = (settings, name) => {
    const plugin = Object.create(Github.prototype);
    Object.defineProperty(plugin, 'settings', { value: Object.freeze(settings) });
    return viaConnection(plugin).find((one) => one.name === name);
  };

  const asked = [];
  const door = globalThis.orknux.http.request;
  try {
    globalThis.orknux.http.request = (what) => {
      asked.push(what);
      if (what.url.endsWith('/graphql')) {
        return { status: 200, headers: {}, body: '{}', json: { data: {} } };
      }
      return { status: 200, headers: {}, body: '{}', json: { total_count: 0, items: [] } };
    };

    /* An Enterprise Server connection: its address is the API root, its header the credential - sent once. */
    const ghes = githubConnection('https://ghes.example.com/api/v3/', 'ghp_conn');
    withSettings({ github: ghes }, 'searchPulls').run('bug', 5);
    assert.ok(asked[0].url.startsWith('https://ghes.example.com/api/v3/search/issues?'), asked[0].url);
    assert.equal(asked[0].headers.authorization, 'Bearer ghp_conn');
    assert.ok(!('Authorization' in asked[0].headers), 'the connection header is not sent twice under two spellings');

    /* The settings the connection replaced are gone: a token there is not read, and the call says what to set. */
    asked.length = 0;
    assert.throws(
      () => withSettings({ token: 'ghp_old', apiUrl: 'https://old.example.com/api/v3' }, 'searchPulls').run('bug', 5),
      /no GitHub connection was given/,
    );
    assert.equal(asked.length, 0);
  } finally {
    globalThis.orknux.http.request = door;
  }

  /* A connection that is not of the plugin's kind arrives as a bare handle, and is refused in words. */
  assert.throws(
    () => withSettings({ github: { id: 9, type: 'HTTP' } }, 'searchPulls').run('bug', 5),
    /not a GitHub connection of this plugin's kind/,
  );
  /* And one with no credential would ask as nobody, so it is refused too. */
  assert.throws(
    () =>
      withSettings({ github: { ...githubConnection('https://api.github.com', 'x'), headers: {} } }, 'searchPulls').run(
        'bug',
        5,
      ),
    /sends no credential/,
  );
});

test('the github connection check says whose token it is, and what GitHub refused', async () => {
  const inspected = await inspect(shipped('github'));
  assert.equal(inspected.connectionTypes[0].checks, true);

  const url = new URL(`../../plugins/github/github.js`, import.meta.url);
  const { default: Github } = await import(url.href);
  const check = new Github().connectionTypes()[0].check;
  const connection = githubConnection('https://api.github.com', 'ghp_x');

  const door = globalThis.orknux.http.request;
  try {
    globalThis.orknux.http.request = (what) => {
      assert.equal(what.url, 'https://api.github.com/user');
      assert.equal(what.headers.authorization, 'Bearer ghp_x');
      return { status: 200, headers: {}, body: '{}', json: { login: 'octocat' } };
    };
    assert.deepEqual(check(connection), { ok: true, message: 'Signed in as octocat' });

    globalThis.orknux.http.request = () => ({ status: 401, headers: {}, body: '{}', json: { message: 'Bad credentials' } });
    assert.equal(check(connection).ok, false);
    assert.match(check(connection).message, /refused the token/);
  } finally {
    globalThis.orknux.http.request = door;
  }
});

test('the slack plugin declares what the server would accept', async () => {
  const inspected = await inspect(shipped('slack'));

  assert.equal(inspected.id, 'slack');
  assert.deepEqual(validate(inspected), []);

  /*
   * A connection parameter, answered by pointing at a row, never typed in -
   * and the only one. The tokens are the connection's: the plugin's own
   * botToken and userToken went in 1.35.0, and with them the last permission.
   */
  assert.deepEqual(
    inspected.parameters.map((parameter) => parameter.name),
    ['slack'],
  );
  assert.equal(inspected.parameters[0].type, 'connection');
  assert.equal(inspected.parameters[0].connectionType, 'SLACK');
  assert.equal(inspected.parameters[0].required, false);

  assert.deepEqual(inspected.permissions, []);
  assert.deepEqual(inspected.capabilities, [
    'SLACK_READ_THREAD',
    'SLACK_READ_MESSAGE',
    'SLACK_READ_USER',
    'SLACK_MENTION',
    'SLACK_POST_MESSAGE',
    'SLACK_ADD_REACTION',
    'SLACK_SEARCH',
    'SLACK_SUGGEST',
    'SLACK_UPLOAD_FILE',
    'SLACK_WEB_API_READ',
    'NETWORK_REQUEST',
    'PLUGIN_STORE',
  ]);
  assert.deepEqual(
    inspected.functions.map((declared) => declared.name),
    [
      'isFirstReply',
      'readMessage',
      'whoIs',
      'findChannels',
      'listThreads',
      'findUsers',
      'channelMembers',
      'readThread',
      'post',
      'threadLinks',
      'toSlack',
      'react',
      'permissions',
      'search',
      'findRecent',
      'mention',
      'upload',
      'uploadBinary',
      'uploadFromUrl',
      'remoteFile',
      'listAttachments',
      'readAttachment',
    ],
  );

  /*
   * The agents' surface: every call the plugin wraps, each an
   * OrknuxFunctionTool the inspection resolved — so every tool carries its
   * function's own params, return type and description, and `isFirstReply`
   * stays a workflow's gate.
   */
  assert.deepEqual(
    inspected.tools.map((declared) => declared.name),
    [
      'readMessage',
      'whoIs',
      'findUsers',
      'channelMembers',
      'findChannels',
      'listThreads',
      'mention',
      'readThread',
      'post',
      'toSlack',
      'threadLinks',
      'react',
      'permissions',
      'search',
      'findRecent',
      'upload',
      'uploadBinary',
      'uploadFromUrl',
      'remoteFile',
      'listAttachments',
      'readAttachment',
    ],
  );
  for (const declared of inspected.tools) {
    /*
     * Every one is its function, with a single deliberate exception: the
     * agents' uploadBinary is a tool of its own so that it can have no base64
     * argument at all. A model has a key every time — everything that makes
     * bytes answers one — and an argument it should never fill is an argument
     * that should not be in front of it. A workflow node has no session and so
     * never had a key, which is why the function this does not proxy keeps
     * taking bytes.
     */
    if (declared.name === 'uploadBinary') {
      assert.equal(declared.proxyOf, null, 'the agents\' uploadBinary is its own tool');
      assert.deepEqual(
        declared.params.map((param) => param.name),
        ['channel', 'filename', 'contentKey', 'comment', 'threadTs'],
      );
      continue;
    }
    /*
     * And the second: readAttachment answers a model the key for a file's
     * bytes rather than the base64 itself, for the same reason - what crosses
     * to a model should be what a model can use. Its arguments are the
     * function's; only the answer differs, which is why it cannot be a proxy.
     */
    /*
     * And the third: `post` takes an attachment as a map, and one of those
     * could carry base64 - the last way bytes could be typed into a call by a
     * model. Its tool refuses that and names contentKey instead; the function
     * still takes bytes, for the workflow node with no session to have kept
     * them in.
     */
    if (declared.name === 'post') {
      assert.equal(declared.proxyOf, null, "the agents' post is its own tool");
      const behind = inspected.functions.find((one) => one.name === 'post');
      assert.deepEqual(declared.params, behind.params, 'taking the same arguments');
      continue;
    }
    /*
     * And upload: the agents' takes a contentKey and nothing else, and the
     * server says whether that key holds text or bytes. The function keeps
     * content, for the workflow node with no session to keep a key in.
     */
    if (declared.name === 'upload') {
      assert.equal(declared.proxyOf, null, "the agents' upload is its own tool");
      assert.deepEqual(
        declared.params.map((one) => one.name),
        ['channel', 'filename', 'contentKey', 'comment', 'threadTs'],
        'taking a key and no content',
      );
      const behind = inspected.functions.find((one) => one.name === 'upload');
      assert.ok(behind.params.some((one) => one.name === 'content'), 'while the function keeps content');
      continue;
    }
    /*
     * Those that read through a Slack take it as a connection, last and
     * optional, so the server can show a model which Slacks it holds; the
     * function behind keeps its text connection first for workflows.
     */
    if (['readMessage', 'whoIs', 'mention', 'readThread', 'react', 'permissions', 'search', 'threadLinks'].includes(declared.name)) {
      assert.equal(declared.proxyOf, null, `the agents' ${declared.name} is its own tool`);
      const behind = inspected.functions.find((one) => one.name === declared.name);
      const last = declared.params.at(-1);
      assert.equal(last.name, 'connection');
      assert.equal(last.type, 'connection');
      assert.equal(last.required, false, 'and may be left out');
      assert.deepEqual(
        declared.params.slice(0, -1),
        behind.params.filter((one) => one.name !== 'connection'),
        'after the arguments the function takes',
      );
      assert.equal(behind.params[0].name, 'connection', 'while the function keeps it first');
      assert.ok(!/empty string/.test(declared.description), `${declared.name} no longer talks of an empty string`);
      continue;
    }
    if (declared.name === 'readAttachment') {
      assert.equal(declared.proxyOf, null, "the agents' readAttachment is its own tool");
      const behind = inspected.functions.find((one) => one.name === 'readAttachment');
      assert.deepEqual(declared.params, behind.params, 'taking the same argument');
      assert.equal(declared.returnType, behind.returnType, 'and answering the same shape');
      continue;
    }
    /*
     * No agent's tool takes a connection as text. Handed "the connection the
     * event came in on" with no event in front of it, a model wrote "id1",
     * which the server cannot check and Slack refused without saying what to
     * pass - search and react did that until 1.35.2.
     */
    assert.ok(
      !declared.params.some((one) => one.name === 'connection' && one.type !== 'connection'),
      `${declared.name} takes its connection as text`,
    );
    assert.equal(declared.proxyOf, declared.name);
    const fronted = inspected.functions.find((one) => one.name === declared.proxyOf);
    assert.deepEqual(declared.params, fronted.params);
    assert.equal(declared.returnType, fronted.returnType);
    assert.equal(declared.description, fronted.description);
  }

  /* And the function it does not proxy still takes bytes, for the caller that has them. */
  const bytes = inspected.functions.find((one) => one.name === 'uploadBinary');
  assert.ok(
    bytes.params.some((param) => param.name === 'base64'),
    'the workflow surface keeps its base64',
  );
});

test('post writes mrkdwn, and leaves alone what already was', async () => {
  const url = new URL(`../../plugins/slack/slack.js`, import.meta.url);
  const { default: Slack } = await import(url.href);
  const post = new Slack().functions().find((one) => one.name === 'post').run;

  /* The one call this plugin makes, stood in for, so the text can be read. */
  const slack = globalThis.orknux.slack;
  let sent = null;
  globalThis.orknux.slack = {
    post: (connection, channel, text) => {
      sent = text;
      return { channel: channel, ts: '1' };
    },
  };

  try {
    const say = (text) => {
      post('c', 'C1', text, '', []);
      return sent;
    };

    /*
     * The five shapes that are never valid mrkdwn. Slack shows each of these
     * as the punctuation it is, and whatever wrote the message cannot see it
     * afterwards - which is why this happens on the way out rather than being
     * somebody's job to remember.
     */
    assert.equal(say('**bold**'), '*bold*');
    assert.equal(say('~~gone~~'), '~gone~');
    assert.equal(say('[text](https://x.com)'), '<https://x.com|text>');
    assert.equal(say('# Heading'), '*Heading*');
    assert.equal(say('*  item'), '•  item');
    assert.equal(say('- item'), '•  item');
    assert.equal(say('***very***'), '*_very_*');

    /*
     * And the property the whole design rests on: a single asterisk is bold in
     * mrkdwn and a single underscore is italic, so text that was already right
     * has to come through untouched. Converting those would break the messages
     * that needed no fixing, which is worse than the fault being fixed.
     */
    for (const already of [
      '*bold* and _italic_ and ~struck~',
      '<https://x.com|a link>',
      'a * b * c',
      '2 * 3 = 6',
    ]) {
      assert.equal(say(already), already, `left alone: ${already}`);
    }

    /* Code says what it says: a message about **bold** still reads **bold**. */
    assert.equal(say('Write `**bold**` for bold.'), 'Write `**bold**` for bold.');
    assert.equal(say('```\n**kept**\n```'), '```\n**kept**\n```');

    /* The whole of the message from the channel that prompted this. */
    assert.equal(
      say('I found:\n*  **orknux-extension**: Plugins and SDK\n*  **orknux-ui**'),
      'I found:\n•  *orknux-extension*: Plugins and SDK\n•  *orknux-ui*',
    );

    /*
     * What came with the markdown plugin's converter when it moved in here:
     * the shapes mrkdwn has no spelling for, and the parking that keeps a URL
     * and a code span out of the emphasis pass.
     */
    assert.equal(say('![a chart](https://x.example/c.png)'), '<https://x.example/c.png|a chart>');
    assert.equal(say('1. one\n2. two'), '1.  one\n2.  two');
    assert.equal(say('| a | b |\n|---|---|\n| 1 | 2 |'), 'a  b\n1  2');
    assert.equal(say('---'), '──────────');
    assert.equal(say('**bold with `code` inside**'), '*bold with `code` inside*');
    assert.equal(say('# A **bold** heading'), '*A *bold* heading*');
    assert.equal(say('```js\nconst a = 1;\n```'), '```\nconst a = 1;\n```');

    /*
     * And what could not come with it. That converter escaped every `<` and
     * `>` it found, because nothing reaching it was ever Slack's own. Here a
     * mention is a person `mention` just answered, a channel reference is a
     * channel, and `>` at the start of a line is the blockquote the posting
     * skill tells a model to use - so Slack's own markup is parked before the
     * escaping, and `>` is not escaped at all.
     */
    assert.equal(say('ask <@U0123ABCD> in <#C0123|general>'), 'ask <@U0123ABCD> in <#C0123|general>');
    assert.equal(say('<!here> the build is red'), '<!here> the build is red');
    assert.equal(say('> why did it fail?\n\nA timeout.'), '> why did it fail?\n\nA timeout.');
    /* Text still cannot become markup: an unmatched `<` is escaped. */
    assert.equal(say('a < b & c'), 'a &lt; b &amp; c');
    assert.equal(say('already &lt;escaped&gt;'), 'already &lt;escaped&gt;');

    /*
     * The fault this was moved here to fix: a message whose line breaks
     * arrived as the two characters `\` and `n`, which lands on one line with
     * the quote and the bold showing as punctuation.
     */
    assert.equal(
      say('*Using my friend*\\n\\n> why did you not use your friend?\\n\\nI managed it alone.'),
      '*Using my friend*\n\n> why did you not use your friend?\n\nI managed it alone.',
    );
    /* One line and one escape is the same fault, so it is repaired too. */
    assert.equal(say('first\\nsecond'), 'first\nsecond');
    /* But a sentence about the escape, written in code, is left as it is. */
    assert.equal(
      say('Use `\\n` for a line break.\nThat is what it is for.'),
      'Use `\\n` for a line break.\nThat is what it is for.',
    );
  } finally {
    globalThis.orknux.slack = slack;
  }
});

test('the agents post refuses an attachment carrying bytes', async () => {
  const url = new URL(`../../plugins/slack/slack.js`, import.meta.url);
  const { default: Slack } = await import(url.href);
  const made = new Slack();
  const tool = made.tools().find((one) => one.name === 'post' && one.run !== undefined);
  const behind = made.functions().find((one) => one.name === 'post');

  /*
   * The refusal names the fix, because a model reads it at the moment it
   * matters - which a description, read once at the top, does not manage.
   */
  assert.throws(
    () => tool.run('', 'C1', 'hi', '', [{ filename: 'a.png', base64: 'UE5H' }]),
    /cannot carry base64 here: pass contentKey/,
  );

  /*
   * A key gets past it and reaches the token check, which is as far as
   * anything gets here without a Slack to talk to. The function takes the
   * bytes it refuses, and reaches the same place.
   */
  assert.throws(
    () => tool.run('', 'C1', 'hi', '', [{ filename: 'a.png', contentKey: 'k' }]),
    /nothing is kept under k in this session/,
    'a key goes down the key path, and says so when it names nothing',
  );

  /*
   * And the function takes the bytes its tool refuses, getting past them to
   * the post itself - which comes first since 1.43.0, the files after it.
   */
  assert.throws(
    () => behind.run('', 'C1', 'hi', '', [{ filename: 'a.png', base64: 'UE5H' }]),
    /could not post the message/,
    'the workflow surface still carries bytes',
  );
});

test('a post attachment named by key is sent as what the key holds: text as text, bytes as bytes', async () => {
  const url = new URL(`../../plugins/slack/slack.js`, import.meta.url);
  const { default: Slack } = await import(url.href);
  const plugin = Object.create(Slack.prototype);
  Object.defineProperty(plugin, 'settings', { value: Object.freeze({ slack: { id: 7, type: 'SLACK' } }) });
  const post = plugin.functions().find((one) => one.name === 'post');

  /*
   * A markdown file kept as text, a picture kept as bytes, and a key from a
   * server that recorded no kind. The first is the case that failed: every
   * key went to the bytes door, and text that is not base64 was refused there
   * ("the body was said to be base64 and is not") - while the same key went
   * through the agents' upload tool fine, because that one asked the kind.
   */
  const held = new Map([
    ['notes.md', { value: '# Notes\n\nplain markdown, not base64', kind: { binary: false, contentType: 'text/markdown' } }],
    ['picture.1', { value: 'iVBORw0KGgo=', kind: { binary: true, contentType: 'image/png' } }],
    ['old.key', { value: 'words from a server that kept no kind' }],
  ]);
  const store = globalThis.orknux.session.store;
  const hadUpload = Object.hasOwn(globalThis.orknux.slack, 'upload');
  const hadPost = Object.hasOwn(globalThis.orknux.slack, 'post');
  const upload_ = globalThis.orknux.slack.upload;
  const post_ = globalThis.orknux.slack.post;
  const asked = [];
  globalThis.orknux.session.store = {
    put: () => ({ ok: true }),
    get: (key) => held.get(key)?.value ?? null,
    kind: (key) => held.get(key)?.kind ?? null,
  };
  globalThis.orknux.slack.upload = (_connection, file) => {
    asked.push(JSON.parse(JSON.stringify(file)));
    return { id: 'F1', permalink: 'https://acme.slack.com/files/U1/F1/x' };
  };
  globalThis.orknux.slack.post = (_connection, channel) => ({ channel, ts: '1.2' });
  try {
    post.run('', 'C1', 'see', '', [
      { filename: 'notes.md', contentKey: 'notes.md' },
      { filename: 'pic.png', contentKey: 'picture.1' },
      { filename: 'old.txt', contentKey: 'old.key' },
    ]);
  } finally {
    globalThis.orknux.session.store = store;
    if (hadUpload) globalThis.orknux.slack.upload = upload_; else delete globalThis.orknux.slack.upload;
    if (hadPost) globalThis.orknux.slack.post = post_; else delete globalThis.orknux.slack.post;
  }

  assert.equal(asked.length, 3);
  /* Each into the conversation the message went to (1.43.0): a file shared to no channel is seen by nobody. */
  assert.deepEqual(asked[0], { filename: 'notes.md', content: '# Notes\n\nplain markdown, not base64', channel: 'C1' }, 'text goes as content');
  assert.deepEqual(asked[1], { filename: 'pic.png', base64: 'iVBORw0KGgo=', channel: 'C1' }, 'bytes go as base64');
  assert.deepEqual(asked[2], { filename: 'old.txt', content: 'words from a server that kept no kind', channel: 'C1' }, 'no kind and not base64 is text');
});

test('the agents uploadBinary takes a key and has nowhere to put bytes', async () => {
  const url = new URL(`../../plugins/slack/slack.js`, import.meta.url);
  const { default: Slack } = await import(url.href);
  const made = new Slack();
  const tool = made.tools().find((one) => one.name === 'uploadBinary' && one.run !== undefined);

  /* Nothing named, nothing to upload — and the sentence says what to do instead. */
  assert.throws(
    () => tool.run('C1', 'report.pdf', '', 'here', ''),
    /takes a contentKey, not bytes/,
  );

  /* A key naming nothing is a session that has moved on, not a missing argument. */
  assert.throws(
    () => tool.run('C1', 'report.pdf', 'pdf.nothing', 'here', ''),
    /nothing is kept under pdf.nothing/,
  );

  /*
   * And with something kept under it, the key resolves and the upload is
   * attempted — reaching the token check, which is as far as anything gets
   * without a Slack to talk to.
   */
  const held = new Map([['pdf.abc', 'UE5H']]);
  const store = globalThis.orknux.session.store;
  globalThis.orknux.session.store = {
    put: () => ({ ok: true }),
    get: (key) => (held.has(key) ? held.get(key) : null),
  };
  try {
    assert.throws(
      () => tool.run('C1', 'report.pdf', 'pdf.abc', 'here', ''),
      /no Slack to upload through/,
      'the key resolved and the upload was attempted',
    );
  } finally {
    globalThis.orknux.session.store = store;
  }
});

test('readAttachment answers a key beside what it read', async () => {
  const inspected = await inspect(shipped('slack'));
  const shape = inspected.objects.find((one) => one.name === 'AttachmentContent');

  /*
   * Both halves of the answer can be handed straight on - text to `upload` as
   * its contentKey, bytes to `uploadBinary` as the only thing that one takes -
   * so reading a PDF out of one thread and putting it in another channel costs
   * nobody a retyped kilobyte.
   */
  assert.deepEqual(
    shape.properties.map((property) => property.name),
    ['name', 'mimetype', 'size', 'content', 'base64', 'truncated', 'characters', 'key'],
  );

  /*
   * Two things here are not reachable from a test, for one reason: every path
   * past the token check needs `this.settings`, and the contract's own
   * fallback freezes those empty and non-configurable on purpose. So neither
   * how the branches fill this answer, nor how the agents' tool strips the
   * base64 out of it, can be driven from here - the tool closes over its own
   * declaration, so there is nothing to stand in for either. What a test can
   * hold is the shape above, the declaration in the loop further up, and the
   * refusal below.
   */
  const url = new URL(`../../plugins/slack/slack.js`, import.meta.url);
  const { default: Slack } = await import(url.href);
  const read = new Slack().functions().find((one) => one.name === 'readAttachment').run;
  assert.throws(() => read('F1'), /no Slack to read through/);
});

test("slack's readAttachment tool hands a long text file over as its beginning and the key", async () => {
  const url = new URL(`../../plugins/slack/slack.js`, import.meta.url);
  const { default: Slack } = await import(url.href);
  const plugin = Object.create(Slack.prototype);
  Object.defineProperty(plugin, 'settings', { value: Object.freeze({ slack: { id: 7, type: 'SLACK' } }) });
  const tool = plugin.tools().find((one) => one.name === 'readAttachment');

  /* Session 386: a 176 MB CSV, kept whole and answered whole, past the answer's own cap. */
  const row = 'a@example.com,Hello,2026-12-01\n';
  const csv = 'to,subject,sent\n' + row.repeat(20000);
  const short = 'to,subject\nx@y.z,hi\n';
  const put = new Map();
  const store = globalThis.orknux.session.store;
  const download = globalThis.orknux.slack.download;
  globalThis.orknux.session.store = { put: (key, value, kind) => { put.set(key, { value, kind }); return { ok: true }; }, get: () => null, kind: () => null };
  globalThis.orknux.slack.download = (_, file) => {
    const text = file === 'FBIG' ? csv : short;
    return { file: { id: file, name: `${file}.csv`, mimetype: 'text/csv' }, contentType: 'text/csv', size: text.length, text };
  };
  try {
    const big = tool.run('FBIG');
    assert.equal(big.truncated, true);
    assert.equal(big.characters, csv.length);
    assert.ok(big.content.length <= 200000 && big.content.length > 100000, `a beginning, not the file: ${big.content.length}`);
    assert.ok(big.content.startsWith('to,subject,sent\n') && big.content.endsWith('\n'), 'cut at a line');
    assert.match(big.note, /orkbox_import/);
    assert.ok(big.key.length > 0 && big.note.includes(big.key));
    assert.equal(put.get(big.key).value, csv, 'the whole file is what is kept');

    const small = tool.run('FSMALL');
    assert.equal(small.content, short);
    assert.equal(small.truncated, undefined);
  } finally {
    globalThis.orknux.session.store = store;
    globalThis.orknux.slack.download = download;
  }
});

test('the teams plugin declares what the server would accept', async () => {
  const inspected = await inspect(shipped('teams'));

  assert.equal(inspected.id, 'teams');
  assert.deepEqual(validate(inspected), []);

  assert.deepEqual(
    inspected.parameters.map((parameter) => parameter.name),
    ['webhookSecret', 'webhookName'],
  );
  assert.equal(inspected.parameters[0].secret, true);
  /* It asks for nothing at all — the hashing is written out so that holds. */
  assert.deepEqual(inspected.permissions, []);
  assert.deepEqual(inspected.capabilities, []);
  assert.deepEqual(inspected.tools, []);
  assert.deepEqual(
    inspected.functions.map((declared) => declared.name),
    ['verify', 'text', 'sender', 'message', 'channelUrl', 'replyUrl'],
  );
});

/**
 * The connection's read door, `orknux.slack.api`, answering from a script of
 * Slack - which is the only way the slack plugin reaches Slack's Web API.
 *
 * The script is handed what was asked: the `method`, the `args` that crossed
 * (JSON, so nothing undefined), and `body`, those args form-encoded the way
 * Slack takes them, so a test can match an argument as Slack would see it. It
 * answers Slack's own JSON, and what comes back is what the server's door
 * answers: the JSON where Slack said ok, and Slack's word beside it where not.
 */
function slackApiFrom(script) {
  return (_connection, method, args) => {
    const sent = JSON.parse(JSON.stringify(args ?? {}));
    const json = script({ method, args: sent, body: new URLSearchParams(sent).toString() });
    return json !== null && typeof json === 'object' && json.ok === true
      ? { json }
      : { error: json?.error ?? 'not_ok', json };
  };
}

test('slack finds channels, and lists the threads inside one', async () => {
  const url = new URL(`../../plugins/slack/slack.js`, import.meta.url);
  const { default: Slack } = await import(url.href);

  const plugin = Object.create(Slack.prototype);
  Object.defineProperty(plugin, 'settings', { value: Object.freeze({ slack: { id: 7, type: 'SLACK' } }) });
  const call = (name) => plugin.functions().find((one) => one.name === name);

  const channels = [
    {
      id: 'C1',
      name: 'deploys',
      is_private: false,
      is_member: true,
      num_members: 40,
      topic: { value: 'releases and rollbacks' },
      purpose: { value: '' },
    },
    { id: 'C2', name: 'random', is_private: false, is_member: false, num_members: 120, purpose: { value: 'nonsense' } },
    {
      id: 'C3',
      name: 'platform-private',
      is_private: true,
      is_member: false,
      num_members: 8,
      purpose: { value: 'deploy policy' },
    },
  ];

  /* A channel's history: two threads, one plain message, one bot noise. */
  const history = {
    ok: true,
    has_more: false,
    messages: [
      {
        ts: '1700000100.000100',
        user: 'U1',
        text: 'rollback failed on prod',
        reply_count: 4,
        reply_users_count: 3,
        latest_reply: '1700009000.000100',
      },
      { ts: '1700000200.000100', user: 'U2', text: 'anybody around?' },
      {
        ts: '1700000300.000100',
        user: 'U2',
        text: 'release notes?',
        reply_count: 1,
        reply_users_count: 1,
        latest_reply: '1700000400.000100',
      },
      { ts: '1700000050.000100', user: 'U3', text: 'has joined the channel', subtype: 'channel_join' },
    ],
  };

  const asked = [];
  const door = globalThis.orknux.slack.api;
  const user_ = globalThis.orknux.slack.user;
  let found;
  let listing;
  let threads;
  let exact;
  let before;
  let refused;
  try {
    globalThis.orknux.slack.user = (_connection, id) =>
      ({ U1: { displayName: 'Ada' }, U2: { displayName: 'Bob' } })[id] ?? { error: 'user_not_found' };
    globalThis.orknux.slack.api = slackApiFrom((what) => {
      asked.push(what);
      const method = what.method;
      if (method === 'auth.test') {
        return { ok: true, url: 'https://acme.slack.com/' };
      }
      if (method === 'conversations.list') {
        return { ok: true, channels: channels };
      }
      if (method === 'users.conversations') {
        /* The bot's own channels, which Slack answers as whole conversations. */
        return { ok: true, channels: [channels[0]] };
      }
      return history;
    });

    found = call('findChannels').run('deploy', 20, false);
    listing = call('findChannels').run('', 20, false);
    before = asked.length;
    exact = call('findChannels').run('#deploys', 20, false);
    threads = call('listThreads').run('#deploys', 7, 20, true);
    try {
      call('listThreads').run('random', 7, 20, true);
    } catch (thrown) {
      refused = thrown.message;
    }
  } finally {
    globalThis.orknux.slack.api = door;
    globalThis.orknux.slack.user = user_;
  }

  /*
   * Matched on name, topic and purpose alike - "deploys" by its name, the
   * private one by what it says it is for. Archived channels are left out
   * unless asked for.
   */
  assert.deepEqual(
    found.channels.map((one) => one.name),
    ['deploys', 'platform-private'],
  );
  /*
   * The bot's own channels are read first and the workspace's after, because
   * a channel somebody added the bot to is always in the first list and that
   * list is short - a workspace with nine thousand channels answers the
   * directory thirty-seven at a time.
   */
  assert.equal(asked[1].method, 'users.conversations');
  assert.equal(asked[2].method, 'conversations.list');
  assert.match(asked[2].body, /exclude_archived=true/);
  assert.match(asked[2].body, /limit=1000/);

  /*
   * `member` is the field that decides what else can be done with a channel:
   * findRecent and listThreads read what the bot was invited to, and nothing
   * about a scope changes that.
   */
  assert.equal(found.channels[0].member, true);
  assert.equal(found.channels[1].member, false);
  assert.equal(found.channels[1].private, true);
  assert.equal(found.channels[0].url, 'https://acme.slack.com/archives/C1');
  assert.equal(found.channels[0].members, 40);

  /* An empty query is a listing, which is the same search with nothing to match. */
  assert.equal(listing.channels.length, 3);
  assert.equal(listing.complete, true);

  /*
   * A thread is a message that has been replied to - Slack writes the count
   * on the parent and nowhere else. The plain message and the join noise are
   * not threads.
   */
  assert.equal(threads.total, 2);
  assert.equal(threads.messages, 4);

  /* Newest *activity* first: the one answered hours later leads. */
  assert.deepEqual(
    threads.threads.map((one) => one.text),
    ['rollback failed on prod', 'release notes?'],
  );
  assert.equal(threads.threads[0].replies, 4);
  assert.equal(threads.threads[0].repliers, 3);
  assert.equal(threads.threads[0].ts, '1700000100.000100', 'the ts is what readThread takes');
  assert.equal(threads.threads[0].permalink, 'https://acme.slack.com/archives/C1/p1700000100000100');
  assert.match(threads.threads[0].started, /^2023-11-/);

  /* And the authors are people, the same way a thread reads as people. */
  assert.deepEqual(
    threads.threads.map((one) => one.userName),
    ['Ada', 'Bob'],
  );

  /*
   * An exact name among the bot's own channels is the answer, and reading
   * nine thousand more to confirm it would be the whole bug again.
   */
  assert.deepEqual(
    exact.channels.map((one) => one.name),
    ['deploys'],
  );
  assert.equal(exact.complete, true);
  assert.ok(
    !asked.slice(before).some((one) => one.method === 'conversations.list'),
    'an exact name among the bot own channels should not walk the directory',
  );

  /* The fence again: a channel the bot is not in is refused by name. */
  assert.match(refused, /the bot is not in random/);
  assert.throws(() => call('listThreads').run('  ', 7, 20, true), /no channel to look in/);
});

test('slack finds people by email exactly, and by name through the directory', async () => {
  const url = new URL(`../../plugins/slack/slack.js`, import.meta.url);
  const { default: Slack } = await import(url.href);

  const plugin = Object.create(Slack.prototype);
  Object.defineProperty(plugin, 'settings', { value: Object.freeze({ slack: { id: 7, type: 'SLACK' } }) });
  const call = (name) => plugin.functions().find((one) => one.name === name);

  const ada = {
    id: 'U1',
    name: 'ada',
    deleted: false,
    is_bot: false,
    profile: { real_name: 'Ada Lovelace', display_name: 'Ada', email: 'ada@acme.com' },
  };
  const pages = [
    {
      ok: true,
      members: [
        ada,
        { id: 'U2', name: 'bob', profile: { real_name: 'Bob Adams', display_name: '' } },
        { id: 'U3', name: 'gone', deleted: true, profile: { real_name: 'Ada Ghost' } },
      ],
      response_metadata: { next_cursor: 'PAGE2' },
    },
    {
      ok: true,
      members: [{ id: 'U4', name: 'lovelace2', profile: { real_name: 'Ada Lovelace', display_name: 'Ada L' } }],
      response_metadata: { next_cursor: '' },
    },
  ];

  const asked = [];
  const door = globalThis.orknux.slack.api;
  let byEmail;
  let missing;
  let byName;
  let narrow;
  try {
    globalThis.orknux.slack.api = slackApiFrom((what) => {
      asked.push(what);
      const method = what.method;
      if (method === 'users.lookupByEmail') {
        return what.body.includes('ada%40acme.com')
          ? { ok: true, user: ada }
          : { ok: false, error: 'users_not_found' };
      }
      const page = what.body.includes('cursor=PAGE2') ? pages[1] : pages[0];
      return page;
    });

    byEmail = call('findUsers').run('ada@acme.com', 10);
    missing = call('findUsers').run('nobody@acme.com', 10);
    byName = call('findUsers').run('ada lovelace', 10);
    narrow = call('findUsers').run('ada', 1);
  } finally {
    globalThis.orknux.slack.api = door;
  }

  /*
   * An address is an exact question with an exact answer - one request, not a
   * walk through everybody. Reading the directory to find what Slack can look
   * up directly would be a hundred times the work for the same person.
   */
  assert.equal(asked[0].method, 'users.lookupByEmail');
  assert.equal(byEmail.users.length, 1);
  assert.equal(byEmail.users[0].email, 'ada@acme.com');
  assert.equal(byEmail.read, 1);
  assert.equal(byEmail.complete, true);

  /* Nobody at that address is an answer, not a failure. */
  assert.deepEqual(missing.users, []);
  assert.equal(missing.total, 0);

  /*
   * A name has no exact call behind it: Slack gives a bot no user search at
   * all, so it is users.list and a filter, paged to the end.
   */
  assert.equal(asked[2].method, 'users.list');
  assert.match(asked[3].body, /cursor=PAGE2/);
  assert.deepEqual(
    byName.users.map((one) => one.id),
    ['U1', 'U4'],
    'both Ada Lovelaces should match across two pages',
  );
  /* Bob Adams carries "ada" inside his surname and neither of the other words. */
  assert.equal(byName.total, 2);
  assert.equal(byName.complete, true);
  assert.equal(byName.read, 4, 'every account read counts, deactivated ones included');

  /* A deactivated account is not somebody to find. */
  assert.ok(!byName.users.some((one) => one.id === 'U3'));

  /* An empty display name is null rather than the empty string Slack writes. */
  assert.equal(byName.users[0].displayName, 'Ada');
  assert.equal(byName.users[1].displayName, 'Ada L');

  /* One word matches more, and a limit says how many there were. */
  assert.equal(narrow.users.length, 1);
  assert.equal(narrow.total, 3, 'ada, Bob Adams and the second Lovelace all carry "ada"');

  assert.throws(() => call('findUsers').run('   ', 10), /nobody to look for/);
});

test('a slack tool hands its connection to the function first, or nothing where it was left out', async () => {
  const url = new URL(`../../plugins/slack/slack.js`, import.meta.url);
  const { default: Slack } = await import(url.href);
  const plugin = Object.create(Slack.prototype);
  Object.defineProperty(plugin, 'settings', { value: Object.freeze({ slack: { id: 4, type: 'SLACK' } }) });
  const tool = plugin.tools().find((one) => one.name === 'readMessage');

  const used = [];
  const message_ = globalThis.orknux.slack.message;
  try {
    globalThis.orknux.slack.message = (connection, link) => {
      used.push([connection && typeof connection === 'object' ? connection.id : connection, link]);
      return { channel: 'C1', ts: '1.2', user: 'U1', text: 'hi' };
    };
    const link = 'https://x.slack.com/archives/C1/p1791887333814519';
    tool.run(link, { id: 9, type: 'SLACK' });
    tool.run(link, null);
  } finally {
    globalThis.orknux.slack.message = message_;
  }
  assert.deepEqual(used, [[9, 'https://x.slack.com/archives/C1/p1791887333814519'], [4, 'https://x.slack.com/archives/C1/p1791887333814519']]);
});

test('slack reads a thread as people, and looks each of them up once', async () => {
  const url = new URL(`../../plugins/slack/slack.js`, import.meta.url);
  const { default: Slack } = await import(url.href);

  const plugin = Object.create(Slack.prototype);
  Object.defineProperty(plugin, 'settings', { value: Object.freeze({ slack: 'C-DEFAULT' }) });
  const call = (name) => plugin.functions().find((one) => one.name === name);

  /* Four messages, three of them from the same person. */
  const thread = {
    replies: 4,
    messages: [
      { ts: '1700000000.000100', user: 'U1', text: 'the deploy is stuck', parent: true },
      { ts: '1700000100.000100', user: 'U2', text: 'looking now' },
      { ts: '1700000200.000100', user: 'U1', text: 'thanks' },
      { ts: '1700000300.000100', user: 'U1', text: 'still stuck' },
    ],
  };
  const people = {
    U1: { id: 'U1', name: 'ada', realName: 'Ada Lovelace', displayName: 'Ada', bot: false },
    U2: { id: 'U2', name: 'bot', realName: 'Deploy Bot', displayName: '', bot: true },
  };

  const looked = [];
  const thread_ = globalThis.orknux.slack.thread;
  const user_ = globalThis.orknux.slack.user;
  let read;
  let bare;
  try {
    globalThis.orknux.slack.thread = () => thread;
    globalThis.orknux.slack.user = (_connection, id) => {
      looked.push(id);
      return people[id] ?? { error: 'user_not_found' };
    };

    read = call('readThread').run('', 'C1', '1700000000.000100', 20, true);
    bare = call('readThread').run('', 'C1', '1700000000.000100', 20, false);
  } finally {
    globalThis.orknux.slack.thread = thread_;
    globalThis.orknux.slack.user = user_;
  }

  /*
   * Three messages from Ada cost one lookup, not three. Slack writes the id
   * on every message and the same id is the same person all day, so the
   * saving is the whole reason this belongs in the plugin rather than in
   * whatever is reading the thread.
   */
  assert.deepEqual(looked, ['U1', 'U2']);

  assert.deepEqual(
    read.messages.map((one) => one.userName),
    ['Ada', 'Deploy Bot', 'Ada', 'Ada'],
  );
  /* A display name where there is one, the real name where there is not. */
  assert.equal(read.messages[1].userName, 'Deploy Bot');

  /* The id is still there beside it, and everything else the thread said. */
  assert.equal(read.messages[0].user, 'U1');
  assert.equal(read.messages[0].text, 'the deploy is stuck');
  assert.equal(read.replies, 4);

  /* Off, and the field is null rather than missing - one shape either way. */
  assert.deepEqual(
    bare.messages.map((one) => one.userName),
    [null, null, null, null],
  );
  assert.equal(looked.length, 2, 'withNames: false still looked somebody up');
});

test('slack findRecent reads what the bot was invited to, and nothing else', async () => {
  const url = new URL(`../../plugins/slack/slack.js`, import.meta.url);
  const { default: Slack } = await import(url.href);

  const plugin = Object.create(Slack.prototype);
  Object.defineProperty(plugin, 'settings', { value: Object.freeze({ slack: { id: 7, type: 'SLACK' } }) });
  const call = (name) => plugin.functions().find((one) => one.name === name);

  /*
   * Two channels the bot is in, one of them carrying the join noise a channel
   * keeps and a page that says there is more behind it.
   */
  const conversations = {
    ok: true,
    channels: [
      { id: 'C1', name: 'deploys' },
      { id: 'C2', name: 'random' },
    ],
  };
  const histories = {
    C1: {
      ok: true,
      has_more: true,
      messages: [
        { ts: '1700000100.000100', user: 'U1', text: 'the deploy to prod failed again' },
        { ts: '1700000000.000100', user: 'U2', text: 'deploy is green', subtype: undefined },
        { ts: '1699999000.000100', user: 'U3', text: 'has joined the channel', subtype: 'channel_join' },
      ],
    },
    C2: {
      ok: true,
      has_more: false,
      messages: [
        { ts: '1700000200.000100', user: 'U4', text: 'PROD deploy notes are in the doc' },
        { ts: '1700000050.000100', user: 'U5', text: 'lunch?' },
      ],
    },
  };

  const asked = [];
  const door = globalThis.orknux.slack.api;
  let found;
  let refused;
  try {
    globalThis.orknux.slack.api = slackApiFrom((what) => {
      asked.push(what);
      const method = what.method;
      if (method === 'users.conversations') {
        return conversations;
      }
      if (method === 'auth.test') {
        return { ok: true, url: 'https://acme.slack.com/' };
      }
      if (method === 'conversations.history') {
        const channel = /channel=([^&]+)/.exec(what.body)[1];
        return histories[channel];
      }
      throw new Error(`the test was not expecting ${method}`);
    });

    found = call('findRecent').run('deploy prod', '', 7, 20);
    try {
      call('findRecent').run('deploy', '#nowhere', 7, 20);
    } catch (thrown) {
      refused = thrown.message;
    }
  } finally {
    globalThis.orknux.slack.api = door;
  }

  /* The connection's bot token, on the bot's own memberships — no user token. */
  assert.equal(asked[0].method, 'users.conversations');
  assert.match(asked[0].body, /types=public_channel%2Cprivate_channel/);

  /*
   * Every word, anywhere, in any order and whatever the capitals — so "deploy
   * prod" finds the message that says "PROD deploy notes" and leaves the one
   * that only says deploy alone. It is not Slack's search syntax and does not
   * pretend to be.
   */
  assert.deepEqual(
    found.matches.map((one) => one.text),
    ['PROD deploy notes are in the doc', 'the deploy to prod failed again'],
  );
  /* Newest first, across channels rather than within one. */
  assert.deepEqual(
    found.matches.map((one) => one.channelName),
    ['random', 'deploys'],
  );

  /* A permalink built from the workspace url rather than fetched per match. */
  assert.equal(found.matches[0].permalink, 'https://acme.slack.com/archives/C2/p1700000200000100');
  assert.equal(asked.filter((one) => one.method === 'auth.test').length, 1, 'the workspace url was fetched more than once');

  /* The join noise a channel keeps is not something anybody is searching for. */
  assert.equal(found.messages, 5);
  assert.equal(found.total, 2);
  assert.equal(found.channels, 2);

  /* A window with more behind it says so rather than reading as the whole story. */
  assert.equal(found.complete, false);
  assert.match(found.since, /^\d{4}-\d{2}-\d{2}T/);

  /* The window is what was asked for, and one page of it per channel. */
  const history = asked.find((one) => one.method === 'conversations.history');
  assert.match(history.body, /oldest=\d+/);
  assert.match(history.body, /limit=200/);

  /*
   * And the fence, which is the whole point of doing it this way: a channel
   * the bot was never invited to is not searched and not silently empty.
   */
  assert.match(refused, /the bot is not in #nowhere/);
  assert.throws(() => call('findRecent').run('   ', '', 7, 20), /nothing to look for/);
});

test('the confluence plugin declares what the server would accept', async () => {
  const inspected = await inspect(shipped('confluence'));

  assert.equal(inspected.id, 'confluence');
  assert.deepEqual(validate(inspected), []);

  /* One connection of its own kind, carrying the address and auth three settings used to. */
  assert.deepEqual(
    inspected.connectionTypes.map((kind) => kind.name),
    ['confluence'],
  );
  assert.deepEqual(
    inspected.parameters.map((parameter) => [
      parameter.name,
      parameter.type,
      parameter.connectionType,
      parameter.required,
    ]),
    [['confluence', 'connection', 'confluence', true]],
  );

  /* None: the credential arrives already spelled as a header. */
  assert.deepEqual(inspected.permissions, []);
  assert.deepEqual(inspected.capabilities, ['NETWORK_REQUEST']);
  assert.deepEqual(
    inspected.functions.map((declared) => declared.name),
    ['search', 'openPage', 'openUser', 'findUsers', 'readAttachment'],
  );
  assert.deepEqual(
    inspected.tools.map((declared) => declared.name),
    ['search', 'openPage', 'openUser', 'findUsers', 'readAttachment'],
  );
});

test('the confluence plugin reads a page id out of either spelling of a page url', async () => {
  const url = new URL(`../../plugins/confluence/confluence.js`, import.meta.url);
  const { default: Confluence } = await import(url.href);
  const declared = new Confluence().functions().find((one) => one.name === 'openPage');

  /*
   * Neither of these reaches the network: the Cloud and Server spellings are
   * resolved to an id first, and a string that is neither is refused there —
   * before, not after, a request would have gone out.
   */
  assert.throws(() => declared.run('not a page'), /not a page id or a page url/);
  assert.throws(
    () => declared.run('https://x.atlassian.net/wiki/spaces/DOC/pages/12345/T'),
    /confluence parameter is not set/,
  );
  assert.throws(
    () => declared.run('https://wiki.example.com/pages/viewpage.action?pageId=99'),
    /confluence parameter is not set/,
  );
});

test('confluence opens a page by the /display/KEY/Title address Server shows', async () => {
  const url = new URL(`../../plugins/confluence/confluence.js`, import.meta.url);
  const { default: Confluence } = await import(url.href);
  const plugin = Object.create(Confluence.prototype);
  Object.defineProperty(plugin, 'settings', {
    value: Object.freeze({
      confluence: {
        id: 2,
        type: 'HTTP',
        pluginType: 'confluence/confluence',
        url: 'https://wiki.acme.com',
        authType: 'BEARER_TOKEN',
        headers: { Authorization: 'Bearer t' },
      },
    }),
  });
  const openPage = plugin.functions().find((one) => one.name === 'openPage');

  const asked = [];
  const door = globalThis.orknux.http.get;
  try {
    globalThis.orknux.http.get = (where) => {
      asked.push(where);
      if (where.includes('/rest/api/content?')) {
        const found = where.includes('title=Gone') ? [] : [{ id: '4242' }];
        return { status: 200, headers: {}, body: '{}', json: { results: found } };
      }
      return { status: 200, headers: {}, body: '{}', json: { id: '4242', title: 'DoR i DoD', body: { storage: { value: '<p/>' } }, _links: {} } };
    };
    const page = openPage.run('https://wiki.acme.com/display/OKO/DoR+i+DoD');
    assert.equal(page.id, '4242');
    // Looked up by space and title, the + read as a space; then opened by the id that answered.
    assert.match(asked[0], /\/rest\/api\/content\?type=page&spaceKey=OKO&title=DoR%20i%20DoD/);
    assert.match(asked[1], /\/rest\/api\/content\/4242\?/);
    assert.throws(() => openPage.run('https://wiki.acme.com/display/OKO/Gone'), /no page titled "Gone" in space OKO/);
  } finally {
    globalThis.orknux.http.get = door;
  }
});

test("confluence lists a page's attachments and reads one into the session, by id or filename", async () => {
  const url = new URL(`../../plugins/confluence/confluence.js`, import.meta.url);
  const { default: Confluence } = await import(url.href);
  const plugin = Object.create(Confluence.prototype);
  Object.defineProperty(plugin, 'settings', {
    value: Object.freeze({
      confluence: {
        id: 1,
        type: 'HTTP',
        pluginType: 'confluence/confluence',
        url: 'https://acme.atlassian.net/wiki',
        authType: 'BASIC',
        headers: { Authorization: 'Basic YWRhQGFjbWUuY29tOnQ=' },
      },
    }),
  });
  const run = (name, ...args) => plugin.functions().find((one) => one.name === name).run(...args);

  /* As Cloud answers: the base ends in /wiki, and a download path is relative to it. */
  const file = (id, title, mediaType, when) => ({
    id,
    title,
    metadata: { mediaType },
    extensions: { fileSize: 11 },
    version: { when, by: { displayName: 'Ada Lovelace' } },
    _links: { download: `/download/attachments/4242/${title}?version=1&api=v2` },
  });
  const files = [
    file('att1', 'flow.png', 'image/png', '2026-11-01T10:00:00Z'),
    file('att2', 'flow.png', 'image/png', '2026-12-01T10:00:00Z'),
    file('att3', 'numbers.csv', 'text/csv', '2026-12-02T10:00:00Z'),
  ];
  const base = 'https://acme.atlassian.net/wiki';

  const asked = [];
  const fetched = [];
  const kept = [];
  const door = { get: globalThis.orknux.http.get, download: globalThis.orknux.http.download };
  const session = globalThis.orknux.session;
  const decode = globalThis.orknux.encoding.decodeBase64;
  let page;
  let picture;
  let byId;
  let table;
  let missing;
  try {
    globalThis.orknux.http.get = (where) => {
      asked.push(where);
      if (where.includes('/child/attachment')) {
        return { status: 200, headers: {}, body: '{}', json: { results: files, _links: { base } } };
      }
      return {
        status: 200,
        headers: {},
        body: '{}',
        json: {
          id: '4242',
          title: 'Runbook',
          body: { storage: { value: '<ac:image><ri:attachment ri:filename="flow.png"/></ac:image>' } },
          children: { attachment: { results: files } },
          _links: { base, webui: '/spaces/DOC/pages/4242' },
        },
      };
    };
    globalThis.orknux.http.download = (where, headers) => {
      fetched.push({ where, headers });
      return where.includes('numbers.csv')
        ? { status: 200, headers: {}, base64: Buffer.from('a,b\n1,2\n').toString('base64'), size: 8, contentType: 'text/csv' }
        : { status: 200, headers: {}, base64: 'aVZCT1J3MEtHZ28=', size: 11, contentType: 'image/png' };
    };
    globalThis.orknux.session = { store: { put: (key, value, kind) => (kept.push({ key, value, kind }), {}), get: () => null } };
    globalThis.orknux.encoding.decodeBase64 = (base64) => ({ text: Buffer.from(base64, 'base64').toString('utf8') });

    page = run('openPage', '4242');
    picture = run('readAttachment', '4242', 'FLOW.png');
    byId = run('readAttachment', 'https://acme.atlassian.net/wiki/spaces/DOC/pages/4242/Runbook', '1');
    table = run('readAttachment', '4242', 'att3');
    try {
      run('readAttachment', '4242', 'gone.pdf');
    } catch (failure) {
      missing = failure.message;
    }
  } finally {
    globalThis.orknux.http.get = door.get;
    globalThis.orknux.http.download = door.download;
    globalThis.orknux.session = session;
    globalThis.orknux.encoding.decodeBase64 = decode;
  }

  /* openPage asks for the attachments with the page, and lists them. */
  assert.match(asked[0], /expand=body\.storage,space,version,children\.attachment/);
  assert.deepEqual(page.attachments.map((one) => [one.id, one.filename, one.mediaType]), [
    ['att1', 'flow.png', 'image/png'],
    ['att2', 'flow.png', 'image/png'],
    ['att3', 'numbers.csv', 'text/csv'],
  ]);
  /* On the site's /wiki base once, never twice. */
  assert.equal(page.attachments[1].url, 'https://acme.atlassian.net/wiki/download/attachments/4242/flow.png?version=1&api=v2');

  /* By filename, in any case: the newest of the two, fetched with the wiki's credential, kept as bytes with its type. */
  assert.equal(picture.id, 'att2');
  assert.equal(fetched[0].where, page.attachments[1].url);
  assert.match(fetched[0].headers.Authorization, /^Basic /);
  assert.equal(fetched[0].headers.accept, '*/*');
  assert.equal(picture.contentKey, 'confluence.attachment.att2');
  assert.deepEqual(kept[0], { key: 'confluence.attachment.att2', value: 'aVZCT1J3MEtHZ28=', kind: { contentType: 'image/png', binary: true } });
  assert.equal(picture.text, null);
  assert.equal(picture.base64, null);

  /* By id, with or without att, and the page by its url. */
  assert.equal(byId.id, 'att1');
  assert.match(asked.at(-3), /\/rest\/api\/content\/4242\/child\/attachment\?/);

  /* Text is answered as text, and kept as text. */
  assert.equal(table.text, 'a,b\n1,2\n');
  assert.deepEqual(kept.at(-1).kind, { contentType: 'text/csv', binary: false });

  /* One that is not there says what is. */
  assert.match(missing, /page 4242 has no attachment gone\.pdf: it has flow\.png, flow\.png, numbers\.csv/);
});

test('confluence turns the ids a page mentions into people, on either deployment', async () => {
  const url = new URL(`../../plugins/confluence/confluence.js`, import.meta.url);
  const { default: Confluence } = await import(url.href);

  const configured = (settings) => {
    const plugin = Object.create(Confluence.prototype);
    Object.defineProperty(plugin, 'settings', { value: Object.freeze(settings) });
    const functions = plugin.functions();
    return (name) => functions.find((one) => one.name === name);
  };

  /* A connection of the plugin's own kind, as the server hands it over: address, auth kind and headers. */
  const cloud = {
    confluence: {
      id: 1,
      type: 'HTTP',
      pluginType: 'confluence/confluence',
      url: 'https://acme.atlassian.net/wiki',
      authType: 'BASIC',
      headers: { Authorization: 'Basic YWRhQGFjbWUuY29tOnQ=' },
    },
  };
  const server = {
    confluence: {
      id: 2,
      type: 'HTTP',
      pluginType: 'confluence/confluence',
      url: 'https://wiki.acme.com',
      authType: 'BEARER_TOKEN',
      headers: { Authorization: 'Bearer t' },
    },
  };

  /*
   * A body as Confluence actually stores one: a mention is markup carrying an
   * id, not a name. Server writes `ri:userkey`, Cloud `ri:account-id`, and the
   * profile macro wraps an `ri:user` the same way - so all three are the same
   * question, which is who that is.
   */
  const body =
    '<p>Owner: <ac:link><ri:user ri:userkey="ff8080816f2b1c34016f2b1c34000001"/></ac:link></p>' +
    '<p>Backup: <ac:link><ri:user ri:userkey="ff8080816f2b1c34016f2b1c34000002"/></ac:link></p>' +
    '<p>See <ac:link><ri:user ri:userkey="ff8080816f2b1c34016f2b1c34000001"/></ac:link> again</p>';

  const asked = [];
  const door = globalThis.orknux.http.get;
  let page;
  let person;
  let onCloud;
  try {
    globalThis.orknux.http.get = (where) => {
      asked.push(where);
      if (where.includes('/rest/api/content/')) {
        return {
          status: 200,
          headers: {},
          body: '{}',
          json: { id: '123', title: 'Runbook', body: { storage: { value: body } }, _links: { webui: '/x' } },
        };
      }
      return {
        status: 200,
        headers: {},
        body: '{}',
        json: {
          type: 'known',
          username: 'jsmith',
          userKey: 'ff8080816f2b1c34016f2b1c34000001',
          displayName: 'Jo Smith',
          profilePicture: { path: '/images/jo.png' },
          _links: { base: 'https://wiki.acme.com' },
        },
      };
    };

    page = configured(server)('openPage').run('123');
    person = configured(server)('openUser').run(
      '<ac:link><ri:user ri:userkey="ff8080816f2b1c34016f2b1c34000001"/></ac:link>',
    );
    onCloud = configured(cloud)('openUser').run('5b10ac8d82e05b22cc7d4ef5');
  } finally {
    globalThis.orknux.http.get = door;
  }

  /*
   * The ids are read out of the markup rather than asked for - they are
   * already in the body - and each is listed once however often it is used.
   */
  assert.deepEqual(page.mentions, [
    'ff8080816f2b1c34016f2b1c34000001',
    'ff8080816f2b1c34016f2b1c34000002',
  ]);

  /* A userkey is Server's, and Server looks a person up by `key`. */
  assert.equal(asked[1], 'https://wiki.acme.com/rest/api/user?key=ff8080816f2b1c34016f2b1c34000001');
  assert.equal(person.name, 'Jo Smith');
  assert.equal(person.username, 'jsmith');
  assert.equal(person.id, 'ff8080816f2b1c34016f2b1c34000001');
  /* A url, under a name that says so - the field is not image content. */
  assert.equal(person.avatarUrl, 'https://wiki.acme.com/images/jo.png');
  assert.equal(person.url, 'https://wiki.acme.com/display/~jsmith');

  /* And a bare id on Cloud is an account id, because Cloud has nothing else. */
  assert.equal(asked[2], 'https://acme.atlassian.net/wiki/rest/api/user?accountId=5b10ac8d82e05b22cc7d4ef5');
  assert.equal(onCloud.external, false);

  /*
   * An avatar hangs off the site, not off the wiki. Cloud's `_links.base`
   * ends in `/wiki` and its avatar path *begins* with `/wiki`, so joining the
   * two the obvious way asked for `/wiki/wiki/aa-avatar/…` and got a 404.
   */
  const fetched = [];
  const held = globalThis.orknux.http.get;
  const bytes = globalThis.orknux.http.download;
  const session = globalThis.orknux.session;
  let withPicture;
  let refusedPicture;
  try {
    globalThis.orknux.http.get = () => ({
      status: 200,
      headers: {},
      body: '{}',
      json: {
        type: 'known',
        accountId: '5b10ac8d82e05b22cc7d4ef5',
        displayName: 'Ada Lovelace',
        profilePicture: { path: '/wiki/aa-avatar/5b10ac8d82e05b22cc7d4ef5' },
        _links: { base: 'https://acme.atlassian.net/wiki' },
      },
    });
    globalThis.orknux.http.download = (where, headers) => {
      fetched.push({ where, headers });
      return { status: 200, headers: {}, base64: 'aVZCT1J3MEtHZ28=', size: 11, contentType: 'image/png' };
    };
    globalThis.orknux.session = { store: { put: () => ({}), get: () => null } };

    withPicture = configured(cloud)('openUser').run('5b10ac8d82e05b22cc7d4ef5', true);

    /* And a refusal, which must not take the lookup down with it. */
    globalThis.orknux.http.download = () => ({ error: 'the avatar is not there' });
    refusedPicture = configured(cloud)('openUser').run('5b10ac8d82e05b22cc7d4ef5', true);
  } finally {
    globalThis.orknux.http.get = held;
    globalThis.orknux.http.download = bytes;
    globalThis.orknux.session = session;
  }

  assert.equal(withPicture.avatarUrl, 'https://acme.atlassian.net/wiki/aa-avatar/5b10ac8d82e05b22cc7d4ef5');
  assert.doesNotMatch(withPicture.avatarUrl, /wiki\/wiki/, 'the wiki path was doubled into the avatar url');

  /* Fetched with the wiki's own credential, because the avatar is behind it. */
  assert.equal(fetched[0].where, withPicture.avatarUrl);
  assert.match(fetched[0].headers.Authorization, /^Basic /);
  assert.equal(withPicture.avatar, 'aVZCT1J3MEtHZ28=');
  assert.equal(withPicture.avatarType, 'image/png');
  assert.ok(withPicture.avatarKey.startsWith('confluence.'));

  /* An avatar is decoration; a lookup is not worth failing over one. */
  assert.equal(refusedPicture.avatar, null);
  assert.equal(refusedPicture.avatarType, null);
  assert.equal(refusedPicture.avatarKey, '');
  assert.equal(refusedPicture.name, 'Ada Lovelace');

  /* And nothing is fetched unless it was asked for. */
  assert.equal(person.avatar, null);
  assert.equal(person.avatarKey, '');

  /*
   * Searching by name, which is the one question an id cannot answer - and
   * the one place these two deployments part. Cloud has an endpoint for
   * finding people; Server asks the CQL search everything else goes through,
   * with `type=user` saying what it is looking for. Watched on the way out
   * rather than assumed, the way the jira plugin's own split is.
   */
  const searches = [];
  const searching = globalThis.orknux.http.get;
  let onServer;
  let byName;
  try {
    globalThis.orknux.http.get = (where) => {
      searches.push(where);
      return {
        status: 200,
        headers: {},
        body: '{}',
        json: {
          totalSize: 2,
          results: [
            {
              user: {
                type: 'known',
                accountId: '5b10ac8d82e05b22cc7d4ef5',
                displayName: 'Jo Smith',
                profilePicture: { path: '/wiki/aa-avatar/5b10ac8d82e05b22cc7d4ef5' },
              },
            },
            { user: { type: 'known', accountId: '712020:aaa', publicName: 'Jo Other' } },
          ],
        },
      };
    };
    byName = configured(cloud)('findUsers').run('Jo Smith', 10);
    onServer = configured(server)('findUsers').run('jo', 10);
  } finally {
    globalThis.orknux.http.get = searching;
  }

  /* Cloud: the endpoint made for it, with the name quoted into the clause. */
  assert.equal(
    searches[0],
    'https://acme.atlassian.net/wiki/rest/api/search/user?cql=user.fullname~%22Jo%20Smith%22&limit=10',
  );
  /* Server: the same question through the search everything else uses. */
  assert.equal(
    searches[1],
    'https://wiki.acme.com/rest/api/search?cql=type%3Duser%20AND%20user.fullname~%22jo%22&limit=10',
  );

  /*
   * The same `User` shape openUser answers, so a person found by name is a
   * person, not a second thing shaped nearly like one - and the avatar fields
   * are empty rather than absent, because a search fetches no pictures.
   */
  assert.equal(byName.total, 2);
  assert.deepEqual(
    byName.users.map((one) => one.name),
    ['Jo Smith', 'Jo Other'],
  );
  assert.equal(byName.users[0].id, '5b10ac8d82e05b22cc7d4ef5');
  assert.equal(byName.users[0].url, 'https://acme.atlassian.net/wiki/people/5b10ac8d82e05b22cc7d4ef5');
  assert.equal(byName.users[0].avatarUrl, 'https://acme.atlassian.net/wiki/aa-avatar/5b10ac8d82e05b22cc7d4ef5');
  assert.equal(byName.users[0].avatar, null);
  assert.equal(byName.users[0].avatarKey, '');
  assert.equal(onServer.users.length, 2);

  assert.throws(() => configured(cloud)('findUsers').run('  ', 10), /no name to search for/);

  /* The other spellings of the same question, resolved before any request. */
  assert.throws(() => configured({})('openUser').run('   '), /nobody to look up/);
  for (const [named, expected] of [
    ['<ri:user ri:username="jsmith"/>', 'username=jsmith'],
    ['https://wiki.acme.com/display/~jsmith', 'username=jsmith'],
    ['https://acme.atlassian.net/wiki/people/5b10ac8d82e05b22cc7d4ef5', 'accountId=5b10ac8d82e05b22cc7d4ef5'],
    ['jsmith', 'username=jsmith'],
  ]) {
    const seen = [];
    const held = globalThis.orknux.http.get;
    try {
      globalThis.orknux.http.get = (where) => {
        seen.push(where);
        return { status: 200, headers: {}, body: '{}', json: { type: 'known' } };
      };
      configured(server)('openUser').run(named);
    } finally {
      globalThis.orknux.http.get = held;
    }
    assert.ok(seen[0].endsWith(expected), `${named} asked for ${seen[0]}`);
  }
});

/*
 * A Jira connection as the server hands one to the plugin that declared its
 * kind: the handle, plus the address and the headers to send. Cloud is the
 * one authenticating with Basic, Server the one sending a Bearer token.
 */
const cloudJira = Object.freeze({
  id: 1,
  type: 'HTTP',
  pluginType: 'jira/jira',
  url: 'https://x.atlassian.net',
  authType: 'BASIC',
  secret: 'a@b.c:t',
  headers: Object.freeze({ Authorization: 'Basic ' + Buffer.from('a@b.c:t').toString('base64') }),
});
const serverJira = Object.freeze({
  id: 2,
  type: 'HTTP',
  pluginType: 'jira/jira',
  url: 'https://jira.example.com',
  authType: 'BEARER_TOKEN',
  secret: 't',
  headers: Object.freeze({ Authorization: 'Bearer t' }),
});

test('the jira plugin declares what the server would accept', async () => {
  const inspected = await inspect(shipped('jira'));

  assert.equal(inspected.id, 'jira');
  assert.deepEqual(validate(inspected), []);

  /* One connection of its own kind, carrying the address and auth three settings used to. */
  assert.deepEqual(
    inspected.connectionTypes.map((kind) => kind.name),
    ['jira'],
  );
  assert.deepEqual(
    inspected.parameters.map((parameter) => [parameter.name, parameter.type, parameter.connectionType ?? null]),
    [
      ['jira', 'connection', 'jira'],
      ['project', 'string', null],
    ],
  );
  /* No secret of its own any more: the credential lives on the connection. */
  assert.deepEqual(
    inspected.parameters.map((parameter) => parameter.secret),
    [false, false],
  );
  assert.deepEqual(
    inspected.parameters.map((parameter) => parameter.required),
    [true, false],
  );

  /* None: the credential arrives already spelled as a header. */
  assert.deepEqual(inspected.permissions, []);
  assert.deepEqual(inspected.capabilities, ['NETWORK_REQUEST']);
  assert.deepEqual(
    inspected.functions.map((declared) => declared.name),
    ['search', 'openIssue', 'comment', 'comments', 'attach', 'transition', 'assign', 'form', 'createIssue', 'updateIssue', 'link', 'sprints', 'rank', 'groupMembers', 'userInfo', 'timeLogged', 'isMentioned'],
  );
  assert.deepEqual(
    inspected.tools.map((declared) => declared.name),
    ['search', 'openIssue', 'comment', 'comments', 'attach', 'attachBase64', 'readAttachment', 'transition', 'assign', 'form', 'createIssue', 'updateIssue', 'link', 'rank', 'sprints', 'groupMembers', 'userInfo', 'timeLogged'],
  );
  /* The project's own fields ride in a map, optional and empty by default, last. */
  const create = inspected.functions.find((declared) => declared.name === 'createIssue');
  assert.deepEqual(create.params.at(-1), { name: 'fields', type: 'map', required: false, default: {} });

  /*
   * The first shipped plugin to export a shape, which is what objects() was
   * added for: `openIssue` answers `Issue` rather than a bare map, and the
   * tool fronting it inherits that return because a proxy carries the
   * function's own.
   */
  assert.deepEqual(
    inspected.objects.map((shape) => shape.name),
    ['Search', 'Comment', 'IssueComment', 'Comments', 'Attached', 'Attachment', 'AttachmentContent', 'Moved', 'Assigned', 'Raised', 'Link', 'Worklog', 'LoggedDay', 'TimeLogged', 'Person', 'UserInfo', 'Members', 'Linked', 'Sprint', 'Sprints', 'Ranked', 'Updated', 'Field', 'Form', 'Issue'],
  );
  const issue = inspected.objects.find((shape) => shape.name === 'Issue');
  assert.equal(issue.properties.length, 17);
  /* Links are a list of a declared shape, read from this issue's side. */
  const links = issue.properties.find((property) => property.name === 'links');
  assert.equal(links.kind, 'array');
  assert.equal(links.of, 'Link');
  /* `of` is what stops a shape being flat, and labels is the one that has it. */
  const labels = issue.properties.find((property) => property.name === 'labels');
  assert.equal(labels.kind, 'array');
  assert.equal(labels.of, 'string');
  /* Every field says what belongs in it; a name alone tells a model nothing. */
  for (const property of issue.properties) {
    assert.ok(
      typeof property.description === 'string' && property.description.length > 0,
      `Issue.${property.name} has no description`,
    );
  }

  assert.deepEqual(
    inspected.functions.map((one) => one.returnType),
    ['Search', 'Issue', 'Comment', 'Comments', 'Attached', 'Moved', 'Assigned', 'Form', 'Raised', 'Updated', 'Linked', 'Sprints', 'Ranked', 'Members', 'UserInfo', 'TimeLogged', 'boolean'],
  );
  /* A proxy carries its function's own return, so the tools agree by construction. */
  assert.deepEqual(
    inspected.tools.map((one) => one.returnType),
    ['Search', 'Issue', 'Comment', 'Comments', 'Attached', 'Attached', 'AttachmentContent', 'Moved', 'Assigned', 'Form', 'Raised', 'Updated', 'Linked', 'Ranked', 'Sprints', 'Members', 'UserInfo', 'TimeLogged'],
  );
  /* `Search` holds the same shape `openIssue` answers, rather than a second one. */
  const search = inspected.objects.find((shape) => shape.name === 'Search');
  const issues = search.properties.find((property) => property.name === 'issues');
  assert.equal(issues.kind, 'array');
  assert.equal(issues.of, 'Issue');
});

test('jira attach sends what a key holds as one multipart file, whatever its length', async () => {
  const url = new URL(`../../plugins/jira/jira.js`, import.meta.url);
  const { default: Jira } = await import(url.href);
  const plugin = Object.create(Jira.prototype);
  Object.defineProperty(plugin, 'settings', { value: Object.freeze({ jira: serverJira }) });
  const tool = plugin.tools().find((one) => one.name === 'attach');

  assert.throws(() => tool.run('OKO-1', 'flow.png', ''), /attach takes a contentKey/);

  /*
   * Lengths of 0, 1 and 2 mod 3, because the seam between the file and the
   * closing boundary is different in each - and text, which is encoded first.
   */
  const pictures = [300, 401, 502].map((size) => Buffer.from(Array.from({ length: size }, (_, at) => (at * 37 + 11) % 256)));
  const source = '@startuml\nAlicja -> Bob: żółw\n@enduml\n';
  const held = new Map([
    ['picture.a', { value: pictures[0].toString('base64'), kind: { binary: true, contentType: 'image/png' } }],
    ['picture.b', { value: pictures[1].toString('base64'), kind: { binary: true, contentType: 'image/png' } }],
    ['picture.c', { value: pictures[2].toString('base64'), kind: { binary: true, contentType: 'image/png' } }],
    ['source.d', { value: source, kind: { binary: false, contentType: 'text/plain' } }],
  ]);
  const store = globalThis.orknux.session.store;
  globalThis.orknux.session.store = {
    put: () => ({ ok: true }),
    get: (key) => held.get(key)?.value ?? null,
    kind: (key) => held.get(key)?.kind ?? null,
  };
  const asked = [];
  const door = globalThis.orknux.http.request;
  globalThis.orknux.http.request = (what) => {
    asked.push(what);
    return {
      status: 200,
      headers: {},
      body: '[]',
      json: [{ id: '501', filename: 'flow.png', size: 9, content: 'https://jira.example.com/secure/attachment/501/flow.png' }],
    };
  };
  try {
    assert.throws(() => tool.run('OKO-1', 'flow.png', 'picture.gone'), /nothing is kept under picture.gone/);

    const sent = [...pictures, Buffer.from(source, 'utf8')];
    ['picture.a', 'picture.b', 'picture.c', 'source.d'].forEach((key, at) => {
      const filename = at === 3 ? 'flow.puml' : 'flow.png';
      const answer = tool.run('OKO-4227', filename, key);
      assert.deepEqual(answer, {
        id: '501',
        filename: 'flow.png',
        size: 9,
        url: 'https://jira.example.com/secure/attachment/501/flow.png',
        issue: 'https://jira.example.com/browse/OKO-4227',
      });

      const request = asked.at(-1);
      assert.equal(request.url, 'https://jira.example.com/rest/api/2/issue/OKO-4227/attachments');
      assert.equal(request.method, 'POST');
      assert.equal(request.headers['X-Atlassian-Token'], 'no-check');
      assert.equal(request.headers.Authorization, 'Bearer t');
      const boundary = /boundary=(.+)$/.exec(request.headers['content-type'])[1];

      /* What Jira reads: one part, its headers, then exactly the bytes that were kept. */
      const body = Buffer.from(request.bodyBase64, 'base64');
      assert.equal(request.bodyBase64, body.toString('base64'), 'the body is well-formed base64');
      const head = Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
          `Content-Type: ${at === 3 ? 'text/plain' : 'image/png'}\r\n\r\n`,
      );
      const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
      assert.deepEqual(body, Buffer.concat([head, sent[at], tail]));
    });
  } finally {
    globalThis.orknux.session.store = store;
    globalThis.orknux.http.request = door;
  }
});

test('jira reads comments newest first: the latest ten on openIssue, the rest a page at a time', async () => {
  const url = new URL(`../../plugins/jira/jira.js`, import.meta.url);
  const { default: Jira } = await import(url.href);
  const plugin = Object.create(Jira.prototype);
  Object.defineProperty(plugin, 'settings', { value: Object.freeze({ jira: serverJira }) });
  const fn = (name) => plugin.functions().find((one) => one.name === name);

  const written = Array.from({ length: 12 }, (_, at) => ({
    id: String(100 + at),
    author: { displayName: at % 2 === 0 ? 'Alice' : 'Bob' },
    created: `2026-11-${String(10 + at).padStart(2, '0')}T09:00:00.000+0000`,
    updated: `2026-11-${String(10 + at).padStart(2, '0')}T09:00:00.000+0000`,
    body: `comment ${at}`,
  }));
  const cloudBody = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'from Cloud' }] }] };
  const asked = [];
  const door = globalThis.orknux.http.request;
  globalThis.orknux.http.request = (what) => {
    asked.push(what.url);
    if (what.url.includes('/comment?')) {
      // Oldest first, as a Jira ignoring orderBy would answer.
      return { status: 200, headers: {}, body: '{}', json: { startAt: 5, total: 12, comments: [written[1], { ...written[0], body: cloudBody }] } };
    }
    return { status: 200, headers: {}, body: '{}', json: { key: 'OKO-3', fields: { summary: 's', comment: { total: 12, comments: written } } } };
  };
  try {
    const opened = fn('openIssue').run('OKO-3');
    assert.equal(opened.commentCount, 12);
    assert.equal(opened.comments.length, 10);
    assert.deepEqual(opened.comments.map((one) => one.id).slice(0, 2), ['111', '110']);
    assert.deepEqual(opened.comments[0], {
      id: '111', author: 'Bob', created: '2026-11-21T09:00:00.000+0000', updated: '2026-11-21T09:00:00.000+0000',
      text: 'comment 11', url: 'https://jira.example.com/browse/OKO-3?focusedCommentId=111',
    });

    const page = fn('comments').run('OKO-3', 2, 5);
    assert.equal(asked.at(-1), 'https://jira.example.com/rest/api/2/issue/OKO-3/comment?startAt=5&maxResults=2&orderBy=-created');
    assert.deepEqual(page.comments.map((one) => one.id), ['101', '100'], 'newest first whatever Jira sent');
    assert.equal(page.comments[1].text, 'from Cloud');
    assert.equal(page.total, 12);
    assert.equal(page.nextStartAt, 7);

    fn('comments').run('OKO-3', 500, -1);
    assert.match(asked.at(-1), /startAt=0&maxResults=100&/);
    assert.throws(() => fn('comments').run(' ', 20, 0), /no issue key to read comments from/);
  } finally {
    globalThis.orknux.http.request = door;
  }
});

test('jira readAttachment keeps a file under a key, newest of one name, and text as text', async () => {
  const url = new URL(`../../plugins/jira/jira.js`, import.meta.url);
  const { default: Jira } = await import(url.href);
  const plugin = Object.create(Jira.prototype);
  Object.defineProperty(plugin, 'settings', { value: Object.freeze({ jira: serverJira }) });
  const tool = plugin.tools().find((one) => one.name === 'readAttachment');

  const picture = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  const log = 'line one\nżółw\n';
  const files = [
    { id: '10', filename: 'shot.png', mimeType: 'image/png', created: '2026-01-01T10:00:00.000+0000', content: 'https://jira.example.com/secure/attachment/10/shot.png' },
    { id: '11', filename: 'shot.png', mimeType: 'image/png', created: '2026-02-01T10:00:00.000+0000', content: 'https://jira.example.com/secure/attachment/11/shot.png' },
    { id: '12', filename: 'build.log', mimeType: 'text/plain', created: '2026-01-05T10:00:00.000+0000', content: 'https://jira.example.com/secure/attachment/12/build.log' },
  ];
  const put = new Map();
  const store = globalThis.orknux.session.store;
  globalThis.orknux.session.store = { put: (key, value, kind) => { put.set(key, { value, kind }); return { ok: true }; }, get: () => null, kind: () => null };
  const door = globalThis.orknux.http.request;
  const fetch = globalThis.orknux.http.download;
  const decode = globalThis.orknux.encoding.decodeBase64;
  const asked = [];
  const downloads = [];
  globalThis.orknux.http.request = (what) => {
    asked.push(what);
    return { status: 200, headers: {}, body: '{}', json: { key: 'OKO-9', fields: { attachment: files } } };
  };
  globalThis.orknux.http.download = (address, headers) => {
    downloads.push({ address, headers });
    const bytes = address.endsWith('build.log') ? Buffer.from(log, 'utf8') : picture;
    return { status: 200, headers: {}, base64: bytes.toString('base64'), size: bytes.length, contentType: null };
  };
  globalThis.orknux.encoding.decodeBase64 = (base64) => ({ text: Buffer.from(base64, 'base64').toString('utf8') });
  try {
    const shot = tool.run('OKO-9', 'SHOT.png');
    assert.equal(asked[0].url, 'https://jira.example.com/rest/api/2/issue/OKO-9?fields=attachment');
    assert.equal(downloads[0].address, 'https://jira.example.com/secure/attachment/11/shot.png', 'the newer of two of one name');
    assert.equal(downloads[0].headers.Authorization, 'Bearer t');
    assert.equal(downloads[0].headers.accept, '*/*');
    assert.deepEqual(shot, {
      id: '11', filename: 'shot.png', mimeType: 'image/png', size: picture.length,
      contentKey: 'jira.attachment.11', text: null, truncated: false, base64: null, issue: 'https://jira.example.com/browse/OKO-9',
    });
    assert.deepEqual(put.get('jira.attachment.11'), { value: picture.toString('base64'), kind: { contentType: 'image/png', binary: true } });

    const read = tool.run('OKO-9', '12');
    assert.equal(read.text, log);
    assert.deepEqual(put.get('jira.attachment.12'), { value: log, kind: { contentType: 'text/plain', binary: false } });

    /* Outside a session the key is empty, and the bytes are all there is. */
    globalThis.orknux.session.store = { put: () => ({ error: 'no session store here' }), get: () => null, kind: () => null };
    const loose = tool.run('OKO-9', 'shot.png');
    assert.equal(loose.contentKey, '');
    assert.equal(loose.base64, picture.toString('base64'));
    assert.equal(tool.run('OKO-9', 'build.log').base64, null, 'text is answered as text');

    assert.throws(() => tool.run('OKO-9', 'missing.txt'), /OKO-9 has no attachment missing.txt: it has shot.png, shot.png, build.log/);
    assert.throws(() => tool.run('OKO-9', ''), /say which attachment/);
  } finally {
    globalThis.orknux.session.store = store;
    globalThis.orknux.http.request = door;
    globalThis.orknux.http.download = fetch;
    globalThis.orknux.encoding.decodeBase64 = decode;
  }
});

test('jira attachBase64 sends the content it is given, and says attach is the way to prefer', async () => {
  const url = new URL(`../../plugins/jira/jira.js`, import.meta.url);
  const { default: Jira } = await import(url.href);
  const plugin = Object.create(Jira.prototype);
  Object.defineProperty(plugin, 'settings', { value: Object.freeze({ jira: serverJira }) });
  const tools = plugin.tools();
  const inline = tools.find((one) => one.name === 'attachBase64');
  const byKey = tools.find((one) => one.name === 'attach');

  /* Told apart in words a model reads: the key is preferred, the content is the fallback. */
  assert.match(byKey.description, /preferred/);
  assert.match(byKey.description, /upload its bytes/);
  assert.match(inline.description, /Only when the file cannot be uploaded: prefer jira_attach/);

  const asked = [];
  const door = globalThis.orknux.http.request;
  globalThis.orknux.http.request = (what) => {
    asked.push(what);
    return { status: 200, headers: {}, body: '[]', json: [{ id: '502', filename: 'notes.txt', size: 5, content: 'https://jira.example.com/secure/attachment/502/notes.txt' }] };
  };
  try {
    const bytes = Buffer.from(Array.from({ length: 401 }, (_, at) => (at * 13 + 5) % 256));
    const answer = inline.run('OKO-7', 'trace.bin', bytes.toString('base64'), 'application/x-trace');
    assert.equal(answer.id, '502');
    const request = asked.at(-1);
    assert.equal(request.url, 'https://jira.example.com/rest/api/2/issue/OKO-7/attachments');
    const boundary = /boundary=(.+)$/.exec(request.headers['content-type'])[1];
    const head = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="trace.bin"\r\n` +
        'Content-Type: application/x-trace\r\n\r\n',
    );
    assert.deepEqual(Buffer.from(request.bodyBase64, 'base64'), Buffer.concat([head, bytes, Buffer.from(`\r\n--${boundary}--\r\n`)]));
    assert.throws(() => inline.run('OKO-7', 'empty.txt', ''), /no bytes to attach/);
  } finally {
    globalThis.orknux.http.request = door;
  }
});

test('jira rank puts an issue above, below, or at the top of what a JQL selects, and reads a refusal as one', async () => {
  const url = new URL(`../../plugins/jira/jira.js`, import.meta.url);
  const { default: Jira } = await import(url.href);
  const rankOn = (connection) => {
    const plugin = Object.create(Jira.prototype);
    Object.defineProperty(plugin, 'settings', { value: Object.freeze({ jira: connection }) });
    return plugin.functions().find((one) => one.name === 'rank').run;
  };

  const door = globalThis.orknux.http.request;
  const asked = [];
  try {
    globalThis.orknux.http.request = (what) => {
      asked.push(what);
      if (what.url.includes('/search')) return { status: 200, headers: {}, json: { issues: [{ key: 'OKO-4100' }] } };
      return { status: 204, headers: {}, json: null };
    };

    // The top of a sprint, on Server: the sprint's first issue by rank, then the move above it.
    const top = rankOn(serverJira)('OKO-4366', '', '', 'sprint = "Do dobierania OKO" ORDER BY created DESC');
    assert.deepEqual(top, { key: 'OKO-4366', before: 'OKO-4100', after: null, url: 'https://jira.example.com/browse/OKO-4366' });
    const searched = new URL(asked[0].url).searchParams.get('jql');
    assert.equal(searched, '(sprint = "Do dobierania OKO") AND key != OKO-4366 ORDER BY Rank ASC');
    assert.equal(asked[1].method, 'PUT');
    assert.equal(asked[1].url, 'https://jira.example.com/rest/agile/1.0/issue/rank');
    assert.deepEqual(asked[1].body, { issues: ['OKO-4366'], rankBeforeIssue: 'OKO-4100' });

    // On Cloud the search is its POST; directly below another issue needs no search at all.
    asked.length = 0;
    rankOn(cloudJira)('OKO-4366', '', '', 'sprint = 12');
    assert.equal(asked[0].url, 'https://x.atlassian.net/rest/api/3/search/jql');
    asked.length = 0;
    const below = rankOn(cloudJira)('OKO-4366', '', 'OKO-4200', '');
    assert.equal(asked.length, 1);
    assert.deepEqual(asked[0].body, { issues: ['OKO-4366'], rankAfterIssue: 'OKO-4200' });
    assert.equal(below.after, 'OKO-4200');

    // Exactly one of the three.
    assert.throws(() => rankOn(serverJira)('OKO-4366', 'OKO-1', 'OKO-2', ''), /exactly one of before/);
    assert.throws(() => rankOn(serverJira)('OKO-4366', '', '', ''), /exactly one of before/);

    // A 207 is Jira refusing the move, per issue, and is said as a refusal.
    globalThis.orknux.http.request = () => ({
      status: 207,
      headers: {},
      json: { entries: [{ issueKey: 'OKO-4366', status: 400, errors: ['The issue is not on a board with ranking'] }] },
    });
    assert.throws(() => rankOn(serverJira)('OKO-4366', 'OKO-4100', '', ''), /did not rank OKO-4366: The issue is not on a board with ranking/);
  } finally {
    globalThis.orknux.http.request = door;
  }
});

test('jira createIssue resolves a project\'s own fields against its form', async () => {
  const url = new URL(`../../plugins/jira/jira.js`, import.meta.url);
  const { default: Jira } = await import(url.href);

  const configured = (settings) => {
    const plugin = Object.create(Jira.prototype);
    Object.defineProperty(plugin, 'settings', { value: Object.freeze(settings) });
    const functions = plugin.functions();
    return (name) => functions.find((one) => one.name === name);
  };
  const cloud = configured({ jira: cloudJira, project: 'OKO' });
  const server = configured({ jira: serverJira, project: 'OKO' });

  /*
   * The form a project like the one this was written for actually has: two
   * choices it insists on, a multi-choice, labels, a user and a number. The
   * ids are what Jira wants on the wire and what nobody calling should
   * have to know.
   */
  const fields = [
    { fieldId: 'summary', name: 'Summary', required: true, schema: { type: 'string', system: 'summary' } },
    {
      fieldId: 'customfield_10123',
      name: 'Występuje na',
      required: true,
      schema: { type: 'option', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:select' },
      allowedValues: [{ id: '10201', value: 'PROD' }, { id: '10202', value: 'UAT' }, { id: '10203', value: 'DEV' }],
    },
    {
      fieldId: 'customfield_10124',
      name: 'Rodzaj prac',
      required: true,
      schema: { type: 'option' },
      allowedValues: [{ id: '10301', value: 'Drobny rozwój' }, { id: '10302', value: 'Utrzymanie' }],
    },
    {
      fieldId: 'customfield_10125',
      name: 'Zespoły',
      required: false,
      schema: { type: 'array', items: 'option' },
      allowedValues: [{ id: '10401', value: 'Checkout' }, { id: '10402', value: 'Payments' }],
    },
    { fieldId: 'labels', name: 'Labels', required: false, schema: { type: 'array', items: 'string' } },
    { fieldId: 'assignee', name: 'Assignee', required: false, schema: { type: 'user' } },
    { fieldId: 'customfield_10126', name: 'Story Points', required: false, schema: { type: 'number' } },
    {
      fieldId: 'priority',
      name: 'Priority',
      required: false,
      schema: { type: 'priority' },
      allowedValues: [{ id: '1', name: 'High' }, { id: '3', name: 'Medium' }],
    },
  ];
  const types = [{ id: '10001', name: 'Task' }, { id: '10004', name: 'Bug' }];

  const asked = [];
  const door = globalThis.orknux.http.request;
  /* Cloud spells the pages issueTypes and fields; Data Center spells both values. */
  const answering = (spelling) => (what) => {
    asked.push(what);
    if (what.url.includes('/issuetypes/10004')) {
      return { status: 200, headers: {}, body: '{}', json: spelling === 'cloud' ? { fields: fields } : { values: fields } };
    }
    if (what.url.includes('/issuetypes')) {
      return { status: 200, headers: {}, body: '{}', json: spelling === 'cloud' ? { issueTypes: types } : { values: types } };
    }
    if (what.url.includes('/user/search')) {
      /* Nobody is called by an account id, so an id given as a user falls through as one. */
      return { status: 200, headers: {}, body: '[]', json: [] };
    }
    return { status: 201, headers: {}, body: '{}', json: { key: 'OKO-4040' } };
  };
  try {
    globalThis.orknux.http.request = answering('cloud');

    /* The form, read by name whatever the capitals, answered by name. */
    const form = cloud('form').run('', 'bug');
    assert.equal(form.project, 'OKO');
    assert.equal(form.type, 'Bug');
    assert.deepEqual(form.required, ['Summary', 'Występuje na', 'Rodzaj prac']);
    const where = form.fields.find((one) => one.name === 'Występuje na');
    assert.deepEqual(where, {
      id: 'customfield_10123',
      name: 'Występuje na',
      required: true,
      kind: 'option',
      of: null,
      allowed: ['PROD', 'UAT', 'DEV'],
      hasDefault: false,
    });
    assert.equal(asked[0].url, 'https://x.atlassian.net/rest/api/2/issue/createmeta/OKO/issuetypes?maxResults=200');
    assert.equal(asked[1].url, 'https://x.atlassian.net/rest/api/2/issue/createmeta/OKO/issuetypes/10004?maxResults=200');

    /* And a create that says the values the way a person says them. */
    asked.length = 0;
    const raised = cloud('createIssue').run('', 'Bug', 'Spokojnie tylko test', 'nic', {
      'występuje na': 'dev',
      'Rodzaj prac': 'Utrzymanie',
      'Zespoły': 'Checkout, payments',
      Labels: ['a', 'b'],
      Assignee: '5b10ac8d82e05b22cc7d4ef5',
      customfield_10126: '3',
      Priority: 'High',
    });
    assert.deepEqual(raised, { key: 'OKO-4040', url: 'https://x.atlassian.net/browse/OKO-4040' });
    const sent = asked.at(-1);
    assert.equal(sent.url, 'https://x.atlassian.net/rest/api/2/issue');
    assert.deepEqual(sent.body.fields, {
      customfield_10123: { id: '10203' },
      customfield_10124: { id: '10302' },
      customfield_10125: [{ id: '10401' }, { id: '10402' }],
      labels: ['a', 'b'],
      assignee: { accountId: '5b10ac8d82e05b22cc7d4ef5' },
      customfield_10126: 3,
      priority: { id: '1' },
      project: { key: 'OKO' },
      issuetype: { name: 'Bug' },
      summary: 'Spokojnie tylko test',
      description: 'nic',
    });
    /* The form read once, the assignee looked up once, then the create: four requests. */
    assert.equal(asked.length, 4);
    assert.match(asked[2].url, /\/rest\/api\/2\/user\/search\?query=5b10ac8d82e05b22cc7d4ef5&maxResults=10$/);

    /* A create with nothing extra reads no form: one request. */
    asked.length = 0;
    cloud('createIssue').run('', 'Bug', 'Plain', '', {});
    assert.equal(asked.length, 1);

    /* A value that is not one of the choices is refused here, with the choices. */
    assert.throws(
      () => cloud('createIssue').run('', 'Bug', 'x', '', { 'Występuje na': 'STAGING' }),
      /"STAGING" is not one of Występuje na's values: PROD, UAT, DEV/,
    );
    /* A field the form does not have is refused by name, pointing at form(). */
    assert.throws(
      () => cloud('createIssue').run('', 'Bug', 'x', '', { Severity: 'high' }),
      /the OKO Bug form has no field "Severity"; form\("OKO", "Bug"\) lists what it has/,
    );
    /* A type the project does not have is refused with the ones it has. */
    assert.throws(() => cloud('form').run('', 'Epic'), /OKO has no issue type "Epic"; it has Task, Bug/);
    /* And an object goes through as said, for a shape this does not cover. */
    asked.length = 0;
    cloud('createIssue').run('', 'Bug', 'x', '', { 'Występuje na': { value: 'DEV' } });
    assert.deepEqual(asked.at(-1).body.fields.customfield_10123, { value: 'DEV' });

    /* Data Center: the other spelling of the pages, and a user named by username. */
    globalThis.orknux.http.request = answering('server');
    asked.length = 0;
    server('createIssue').run('', 'Bug', 'x', '', { 'Występuje na': 'UAT', Assignee: 'mszymanski' });
    assert.deepEqual(asked.at(-1).body.fields.customfield_10123, { id: '10202' });
    assert.deepEqual(asked.at(-1).body.fields.assignee, { name: 'mszymanski' });
    assert.match(asked[2].url, /\/user\/search\?username=mszymanski&/, 'Server searches by username');
  } finally {
    globalThis.orknux.http.request = door;
  }
});

test('jira updateIssue sets fields on an issue that exists, against its own edit form', async () => {
  const url = new URL(`../../plugins/jira/jira.js`, import.meta.url);
  const { default: Jira } = await import(url.href);
  const plugin = Object.create(Jira.prototype);
  Object.defineProperty(plugin, 'settings', {
    value: Object.freeze({ jira: cloudJira }),
  });
  const update = plugin.functions().find((one) => one.name === 'updateIssue');

  /* Nothing to do with is decided before any request. */
  assert.throws(() => update.run('', { Team: 'x' }), /no issue key to update/);
  assert.throws(() => update.run('OKO-4220', {}), /nothing to set/);

  /*
   * The edit metadata is a map keyed by field id, unlike the create form's
   * list, and says what this issue can have changed right now.
   */
  const editmeta = {
    fields: {
      summary: { name: 'Summary', required: true, schema: { type: 'string', system: 'summary' } },
      customfield_10127: {
        name: 'Team',
        required: false,
        schema: { type: 'option' },
        allowedValues: [{ id: '10501', value: 'OKO Cyklonu' }, { id: '10502', value: 'OKO Tajfunu' }],
      },
      labels: { name: 'Labels', required: false, schema: { type: 'array', items: 'string' } },
      assignee: { name: 'Assignee', required: false, schema: { type: 'user', system: 'assignee' } },
      customfield_10005: {
        name: 'Sprint',
        required: false,
        schema: { type: 'array', items: 'string', custom: 'com.pyxis.greenhopper.jira:gh-sprint', customId: 10005 },
      },
    },
  };
  const people = [
    { accountId: 'acc-michal', displayName: 'Michał Szymański', emailAddress: 'michal@example.com' },
    { accountId: 'acc-michalina', displayName: 'Michalina Nowak', emailAddress: 'michalina@example.com' },
  ];
  const asked = [];
  const door = globalThis.orknux.http.request;
  globalThis.orknux.http.request = (what) => {
    asked.push(what);
    if (what.url.endsWith('/editmeta')) {
      return { status: 200, headers: {}, body: '{}', json: editmeta };
    }
    if (what.url.endsWith('/myself')) {
      return { status: 200, headers: {}, body: '{}', json: { accountId: 'acc-agent', displayName: 'OKO Agent' } };
    }
    if (what.url.includes('/user/search')) {
      const query = decodeURIComponent(what.url.split('query=')[1].split('&')[0]).toLowerCase();
      return { status: 200, headers: {}, body: '[]', json: people.filter((one) => one.displayName.toLowerCase().includes(query)) };
    }
    if (what.url.includes('/rest/agile/1.0/board?')) {
      const values = [
        { id: 1, name: 'OKO board', type: 'scrum' },
        { id: 2, name: 'OKO all teams', type: 'scrum' },
        { id: 3, name: 'OKO flow', type: 'kanban' },
      ];
      return { status: 200, headers: {}, body: '{}', json: { isLast: true, values } };
    }
    if (/\/board\/[12]\/sprint/.test(what.url)) {
      assert.match(what.url, /state=active%2Cfuture/);
      const values = [
        { id: 4886, name: 'OKO 2026-49', state: 'active' },
        { id: 4901, name: 'do dobierania', state: 'future' },
      ];
      return { status: 200, headers: {}, body: '{}', json: { isLast: true, values } };
    }
    return { status: 204, headers: {}, body: '', json: undefined };
  };
  try {
    const done = update.run('OKO-4220', { team: 'oko cyklonu', Labels: 'a, b', Summary: 'Better' });
    assert.deepEqual(done, {
      key: 'OKO-4220',
      changed: ['Team', 'Labels', 'Summary'],
      url: 'https://x.atlassian.net/browse/OKO-4220',
    });
    assert.equal(asked.length, 2);
    assert.equal(asked[0].url, 'https://x.atlassian.net/rest/api/2/issue/OKO-4220/editmeta');
    assert.equal(asked[1].url, 'https://x.atlassian.net/rest/api/2/issue/OKO-4220');
    assert.equal(asked[1].method, 'PUT');
    assert.deepEqual(asked[1].body, {
      fields: { customfield_10127: { id: '10501' }, labels: ['a', 'b'], summary: 'Better' },
    });

    /* A field this issue cannot have changed is refused with the ones it can. */
    assert.throws(
      () => update.run('OKO-4220', { Severity: 'high' }),
      /OKO-4220 has no editable field "Severity"; it has Summary, Team, Labels/,
    );
    /* And a team that is not one of the choices, with the choices. */
    assert.throws(
      () => update.run('OKO-4220', { Team: 'OKO' }),
      /"OKO" is not one of Team's values: OKO Cyklonu, OKO Tajfunu/,
    );

    /* "Assign it to yourself": whoever the token is, asked of Jira, no id known up front. */
    asked.length = 0;
    update.run('OKO-4220', { Assignee: 'me' });
    assert.equal(asked[1].url, 'https://x.atlassian.net/rest/api/2/myself');
    assert.deepEqual(asked.at(-1).body.fields, { assignee: { accountId: 'acc-agent' } });

    /*
     * The Sprint: described as a list of strings, set as one number. Sent as
     * the schema read, 4886 went out as ["4886"] and Jira refused it.
     */
    asked.length = 0;
    update.run('OKO-4220', { Sprint: 4886 });
    assert.deepEqual(asked.at(-1).body.fields, { customfield_10005: 4886 });
    asked.length = 0;
    update.run('OKO-4220', { customfield_10005: '4886' });
    assert.deepEqual(asked.at(-1).body.fields, { customfield_10005: 4886 });

    /*
     * And by its name, which is what a person says: looked up on the
     * project's scrum boards, a kanban board passed over, a sprint two boards
     * share counted once. A board link carries the id itself.
     */
    asked.length = 0;
    update.run('OKO-4220', { Sprint: '„do dobierania”' });
    assert.deepEqual(asked.at(-1).body.fields, { customfield_10005: 4901 });
    assert.ok(asked.some((one) => one.url.includes('/rest/agile/1.0/board?projectKeyOrId=OKO')));
    assert.ok(!asked.some((one) => one.url.includes('/board/3/sprint')));
    asked.length = 0;
    update.run('OKO-4220', { Sprint: 'https://x.atlassian.net/jira/software/projects/OKO/boards/1/backlog?sprint=4777' });
    assert.deepEqual(asked.at(-1).body.fields, { customfield_10005: 4777 });
    assert.throws(
      () => update.run('OKO-4220', { Sprint: 'Sprint 99' }),
      /OKO has no active or future sprint called "Sprint 99"; it has OKO 2026-49 \(4886, OKO board\), do dobierania \(4901, OKO board\)/,
    );
    assert.throws(() => update.run('OKO-4220', { Sprint: 'o' }), /more than one sprint in OKO is called "o"/);

    /* The list a model reads them from, by the same lookup. */
    const sprints = plugin.functions().find((one) => one.name === 'sprints');
    assert.deepEqual(
      sprints.run('OKO', '').sprints.map((one) => [one.id, one.name, one.state, one.board]),
      [['4886', 'OKO 2026-49', 'active', 'OKO board'], ['4901', 'do dobierania', 'future', 'OKO board']],
    );
    assert.throws(() => update.run('OKO-4220', { Sprint: '' }), /Sprint takes a sprint, by its name or its id/);

    /* A person by name, found the way the site's own picker finds them. */
    asked.length = 0;
    update.run('OKO-4220', { Assignee: 'Michalina' });
    assert.deepEqual(asked.at(-1).body.fields, { assignee: { accountId: 'acc-michalina' } });

    /* Several matches: an exact one wins, and otherwise nobody is guessed between. */
    update.run('OKO-4220', { Assignee: 'Michał Szymański' });
    assert.deepEqual(asked.at(-1).body.fields, { assignee: { accountId: 'acc-michal' } });
    assert.throws(
      () => update.run('OKO-4220', { Assignee: 'Micha' }),
      /"Micha" names 2 users: Michał Szymański, Michalina Nowak/,
    );
  } finally {
    globalThis.orknux.http.request = door;
  }
});

test('jira link says the relation as a verb, and openIssue reads links from its own side', async () => {
  const url = new URL(`../../plugins/jira/jira.js`, import.meta.url);
  const { default: Jira } = await import(url.href);
  const plugin = Object.create(Jira.prototype);
  Object.defineProperty(plugin, 'settings', {
    value: Object.freeze({ jira: cloudJira }),
  });
  const call = (name) => plugin.functions().find((one) => one.name === name);

  /* Nothing to do with is decided before any request. */
  assert.throws(() => call('link').run('', 'blocks', 'OKO-1'), /a link needs two issue keys/);
  assert.throws(() => call('link').run('OKO-1', '', 'OKO-2'), /a link needs a relation/);
  assert.throws(() => call('link').run('OKO-1', 'blocks', 'oko-1'), /cannot be linked to itself/);

  /* A Jira's link types: a name and a verb per direction, somebody's configuration. */
  const types = {
    issueLinkTypes: [
      { id: '10000', name: 'Blocks', outward: 'blocks', inward: 'is blocked by' },
      { id: '10001', name: 'Dependency', outward: 'depends on', inward: 'is depended on by' },
      { id: '10003', name: 'Relates', outward: 'relates to', inward: 'relates to' },
    ],
  };
  const asked = [];
  const door = globalThis.orknux.http.request;
  globalThis.orknux.http.request = (what) => {
    asked.push(what);
    if (what.url.endsWith('/issueLinkType')) {
      return { status: 200, headers: {}, body: '{}', json: types };
    }
    if (what.url.endsWith('/issueLink')) {
      return { status: 201, headers: {}, body: '', json: undefined };
    }
    /* openIssue: OKO-4219 depends on OKO-4124 (outward) and is blocked by OKO-1 (inward). */
    return {
      status: 200,
      headers: {},
      body: '{}',
      json: {
        key: 'OKO-4219',
        fields: {
          summary: 'Prepaid flag in the order mail',
          status: { name: 'In Progress' },
          issuetype: { name: 'Task' },
          issuelinks: [
            {
              type: { name: 'Dependency', outward: 'depends on', inward: 'is depended on by' },
              outwardIssue: { key: 'OKO-4124', fields: { summary: 'isPrepaidStoreOrder()', status: { name: 'Done' } } },
            },
            {
              type: { name: 'Blocks', outward: 'blocks', inward: 'is blocked by' },
              inwardIssue: { key: 'OKO-1', fields: { summary: 'Something', status: { name: 'To Do' } } },
            },
          ],
        },
      },
    };
  };
  try {
    /* The verb as a person says it, whatever the capitals, picks the type and the direction. */
    const made = call('link').run('OKO-4219', 'Depends On', 'OKO-4124');
    assert.deepEqual(made, {
      from: 'OKO-4219',
      relation: 'depends on',
      to: 'OKO-4124',
      url: 'https://x.atlassian.net/browse/OKO-4219',
    });
    assert.equal(asked[0].url, 'https://x.atlassian.net/rest/api/2/issueLinkType');
    assert.equal(asked[1].url, 'https://x.atlassian.net/rest/api/2/issueLink');
    assert.equal(asked[1].method, 'POST');
    /* Jira's create call names the ends the other way round from how a link reads: inwardIssue is the one that "depends on". */
    assert.deepEqual(asked[1].body, {
      type: { name: 'Dependency' },
      inwardIssue: { key: 'OKO-4219' },
      outwardIssue: { key: 'OKO-4124' },
    });

    /* The inward verb from the other issue makes the same link, ends swapped. */
    asked.length = 0;
    const same = call('link').run('OKO-4124', 'is depended on by', 'OKO-4219');
    assert.equal(same.relation, 'is depended on by');
    /* Jira's create call names the ends the other way round from how a link reads: inwardIssue is the one that "depends on". */
    assert.deepEqual(asked[1].body, {
      type: { name: 'Dependency' },
      inwardIssue: { key: 'OKO-4219' },
      outwardIssue: { key: 'OKO-4124' },
    });

    /* A type's name works too, read as its outward direction. */
    asked.length = 0;
    call('link').run('OKO-1', 'blocks', 'OKO-2');
    assert.deepEqual(asked[1].body.inwardIssue, { key: 'OKO-1' });

    /* A verb this Jira does not have is refused with the ones it does. */
    assert.throws(
      () => call('link').run('OKO-1', 'is caused by', 'OKO-2'),
      /this Jira has no "is caused by" link; it has blocks, is blocked by, depends on, is depended on by, relates to, relates to/,
    );

    /* And an opened issue says what it is linked to, from its own side. */
    const opened = call('openIssue').run('OKO-4219');
    assert.deepEqual(opened.links, [
      { type: 'Dependency', relation: 'depends on', key: 'OKO-4124', summary: 'isPrepaidStoreOrder()', status: 'Done' },
      { type: 'Blocks', relation: 'is blocked by', key: 'OKO-1', summary: 'Something', status: 'To Do' },
    ]);
  } finally {
    globalThis.orknux.http.request = door;
  }
});

test('jira isMentioned reads a mention on Server and on Cloud, and the bot when no user is named', async () => {
  const url = new URL(`../../plugins/jira/jira.js`, import.meta.url);
  const { default: Jira } = await import(url.href);
  const on = (connection) => {
    const plugin = Object.create(Jira.prototype);
    Object.defineProperty(plugin, 'settings', { value: Object.freeze({ jira: connection }) });
    return plugin.functions().find((one) => one.name === 'isMentioned');
  };
  const door = globalThis.orknux.http.request;
  const asked = [];
  globalThis.orknux.http.request = (what) => {
    asked.push(what.url);
    if (what.url.endsWith('/myself')) {
      return { status: 200, headers: {}, body: '{}', json: { name: 'oko.bot', accountId: '5b10ac8d82e05b22cc7d4ef5' } };
    }
    /* A user search: one hit for "Anna". */
    return { status: 200, headers: {}, body: '[]', json: [{ name: 'anna.k', accountId: '61a0', displayName: 'Anna' }] };
  };
  try {
    const server = on(serverJira);
    /* No user: whoever the connection signs in as, asked of Jira. */
    assert.equal(server.run('Thanks [~OKO.BOT], can you check?', ''), true);
    assert.ok(asked.some((one) => one.endsWith('/rest/api/2/myself')));
    assert.equal(server.run('Thanks [~anna.k]', ''), false);
    /* A person named as people say them. */
    assert.equal(server.run('cc [~anna.k]', 'Anna'), true);
    /* Text with no mention at all asks nothing. */
    const before = asked.length;
    assert.equal(server.run('no mention here', ''), false);
    assert.equal(asked.length, before);

    const cloud = on(cloudJira);
    assert.equal(cloud.run('ping [~accountid:5b10ac8d82e05b22cc7d4ef5] please', ''), true);
    assert.equal(cloud.run('ping [~accountid:61a0]', ''), false);
  } finally {
    globalThis.orknux.http.request = door;
  }
});

test('jira timeLogged answers every day of a range, and last week when given none', async () => {
  const url = new URL(`../../plugins/jira/jira.js`, import.meta.url);
  const { default: Jira } = await import(url.href);
  const configured = (settings) => {
    const plugin = Object.create(Jira.prototype);
    Object.defineProperty(plugin, 'settings', { value: Object.freeze(settings) });
    const functions = plugin.functions();
    return (name) => functions.find((one) => one.name === name);
  };
  const cloud = configured({ jira: cloudJira });
  const server = configured({ jira: serverJira });

  assert.throws(() => cloud('timeLogged').run('', '', ''), /no user to read time for/);
  assert.throws(() => cloud('timeLogged').run('me', '2026-9-1', ''), /from should be a date as YYYY-MM-DD/);
  assert.throws(() => cloud('timeLogged').run('me', '2026-09-20', '2026-09-14'), /from \(2026-09-20\) is after to/);

  /*
   * Ada logged on two issues over the week - one of them shared with Bob,
   * whose entry must not count - and nothing on Wednesday. Thursday's entry
   * carries a plain comment; Friday's is outside the range and stays out.
   */
  const worklogs = {
    'OKO-1': [
      { author: { accountId: 'acc-ada', name: 'ada' }, started: '2026-09-14T09:00:00.000+0200', timeSpentSeconds: 4 * 3600, comment: 'morning' },
      { author: { accountId: 'acc-bob', name: 'bob' }, started: '2026-09-14T10:00:00.000+0200', timeSpentSeconds: 8 * 3600 },
      { author: { accountId: 'acc-ada', name: 'ada' }, started: '2026-09-14T14:00:00.000+0200', timeSpentSeconds: 4 * 3600 },
      { author: { accountId: 'acc-ada', name: 'ada' }, started: '2026-09-21T09:00:00.000+0200', timeSpentSeconds: 8 * 3600 },
    ],
    'OKO-2': [
      { author: { accountId: 'acc-ada', name: 'ada' }, started: '2026-09-15T09:00:00.000+0200', timeSpentSeconds: 27000 },
      { author: { accountId: 'acc-ada', name: 'ada' }, started: '2026-09-17T09:00:00.000+0200', timeSpentSeconds: 8 * 3600 },
    ],
  };
  const issues = [
    { key: 'OKO-1', fields: { summary: 'First' } },
    { key: 'OKO-2', fields: { summary: 'Second' } },
  ];
  const asked = [];
  const door = globalThis.orknux.http.request;
  globalThis.orknux.http.request = (what) => {
    asked.push(what);
    if (what.url.includes('/user/search')) {
      return { status: 200, headers: {}, body: '[]', json: [{ accountId: 'acc-ada', name: 'ada', displayName: 'Ada' }] };
    }
    if (what.url.endsWith('/myself')) {
      return { status: 200, headers: {}, body: '{}', json: { accountId: 'acc-ada', name: 'ada' } };
    }
    if (what.url.includes('/search')) {
      return { status: 200, headers: {}, body: '{}', json: { issues: issues, total: issues.length } };
    }
    const key = what.url.match(/\/issue\/([^/]+)\/worklog/)[1];
    return { status: 200, headers: {}, body: '{}', json: { worklogs: worklogs[key] } };
  };
  try {
    const week = cloud('timeLogged').run('Ada', '2026-09-14', '2026-09-20');
    assert.equal(week.user, 'Ada');
    assert.equal(week.from, '2026-09-14');
    assert.equal(week.to, '2026-09-20');
    assert.equal(week.hours, 23.5);

    /* Seven days, in order, weekends included, each named. */
    assert.deepEqual(
      week.days.map((one) => `${one.weekday} ${one.date} ${one.hours}`),
      [
        'Monday 2026-09-14 8',
        'Tuesday 2026-09-15 7.5',
        'Wednesday 2026-09-16 0',
        'Thursday 2026-09-17 8',
        'Friday 2026-09-18 0',
        'Saturday 2026-09-19 0',
        'Sunday 2026-09-20 0',
      ],
    );
    /* Monday is Ada's two entries and not Bob's, in the order they started. */
    assert.deepEqual(
      week.days[0].entries.map((one) => [one.key, one.hours, one.comment]),
      [['OKO-1', 4, 'morning'], ['OKO-1', 4, null]],
    );
    assert.equal(week.days[0].entries[0].summary, 'First');
    assert.deepEqual(week.days[2].entries, []);

    /* The JQL asked Jira for the issues by author and date, on Cloud by account id. */
    const searched = asked.find((one) => one.url.endsWith('/rest/api/3/search/jql'));
    assert.equal(searched.body.jql, 'worklogAuthor = "acc-ada" AND worklogDate >= "2026-09-14" AND worklogDate <= "2026-09-20"');
    assert.deepEqual(searched.body.fields, ['summary']);

    /* No dates means last week, Monday to Sunday, seven days ending before today. */
    asked.length = 0;
    const last = cloud('timeLogged').run('me', '', '');
    assert.equal(last.days.length, 7);
    assert.equal(last.days[0].weekday, 'Monday');
    assert.equal(last.days[6].weekday, 'Sunday');
    const today = new Date().toISOString().slice(0, 10);
    assert.ok(last.to < today, 'last week ended before today');
    assert.ok(Date.parse(today) - Date.parse(last.to) <= 7 * 86400000, 'and not more than a week ago');
    assert.ok(asked.some((one) => one.url.endsWith('/myself')), '"me" is asked of Jira');

    /* Server: the author is matched by username, and the search is the v2 GET. */
    asked.length = 0;
    const onServer = server('timeLogged').run('ada', '2026-09-14', '2026-09-20');
    assert.equal(onServer.hours, 23.5);
    const searchedServer = asked.find((one) => one.url.includes('/rest/api/2/search?'));
    assert.match(searchedServer.url, /jql=worklogAuthor%20%3D%20%22ada%22/);
  } finally {
    globalThis.orknux.http.request = door;
  }
});

test('jira groupMembers lists a team by the id the other calls take', async () => {
  const url = new URL(`../../plugins/jira/jira.js`, import.meta.url);
  const { default: Jira } = await import(url.href);
  const plugin = Object.create(Jira.prototype);
  Object.defineProperty(plugin, 'settings', {
    value: Object.freeze({ jira: cloudJira }),
  });
  const members = plugin.functions().find((one) => one.name === 'groupMembers');
  assert.throws(() => members.run('  '), /no group to list/);

  const asked = [];
  const door = globalThis.orknux.http.request;
  globalThis.orknux.http.request = (what) => {
    asked.push(what);
    return {
      status: 200,
      headers: {},
      body: '{}',
      json: {
        values: [
          { accountId: 'acc-ada', name: 'ada', displayName: 'Ada', emailAddress: 'ada@example.com', active: true },
          { accountId: 'acc-bob', name: 'bob', displayName: 'Bob', active: true },
        ],
      },
    };
  };
  try {
    const team = members.run('oko-team');
    assert.equal(asked[0].url, 'https://x.atlassian.net/rest/api/2/group/member?groupname=oko-team&maxResults=200&includeInactiveUsers=false');
    assert.deepEqual(team, {
      group: 'oko-team',
      people: [
        { id: 'acc-ada', name: 'Ada', email: 'ada@example.com', active: true },
        { id: 'acc-bob', name: 'Bob', email: null, active: true },
      ],
    });
  } finally {
    globalThis.orknux.http.request = door;
  }
});

test('jira userInfo answers a whole profile, on Cloud and on Server', async () => {
  const url = new URL(`../../plugins/jira/jira.js`, import.meta.url);
  const { default: Jira } = await import(url.href);
  const on = (jira) => {
    const plugin = Object.create(Jira.prototype);
    Object.defineProperty(plugin, 'settings', { value: Object.freeze({ jira }) });
    return plugin.functions().find((one) => one.name === 'userInfo');
  };
  assert.throws(() => on(cloudJira).run(' '), /no user to look up/);

  const asked = [];
  const door = globalThis.orknux.http.request;
  const answer = (status, json) => ({ status, headers: {}, body: JSON.stringify(json), json });
  globalThis.orknux.http.request = (what) => {
    asked.push(what.url);
    const path = what.url.replace(/^https?:\/\/[^/]+/, '');
    if (path.startsWith('/rest/api/2/myself')) return answer(200, { accountId: 'acc-me', name: 'me' });
    if (path.includes('/user/search') && path.includes('Smith')) {
      return answer(200, [{ accountId: 'a1', displayName: 'Ann Smith' }, { accountId: 'a2', displayName: 'Bo Smith' }]);
    }
    if (path.includes('/user/search') && path.includes('ada')) {
      return answer(200, [{ accountId: 'acc-ada', name: 'ada', displayName: 'Ada' }]);
    }
    if (path.includes('/user/search')) return answer(200, []);
    if (path.includes('accountId=nobody') || path.includes('username=nobody')) {
      return answer(404, { errorMessages: ['Specified user does not exist or you do not have required permissions'] });
    }
    const cloudSide = path.includes('accountId=');
    return answer(200, {
      accountId: cloudSide ? decodeURIComponent(path.match(/accountId=([^&]+)/)[1]) : undefined,
      name: cloudSide ? undefined : 'ada',
      displayName: 'Ada',
      emailAddress: 'ada@example.com',
      active: true,
      timeZone: 'Europe/Warsaw',
      locale: 'pl_PL',
      accountType: cloudSide ? 'atlassian' : undefined,
      groups: { size: 2, items: [{ name: 'jira-software-users' }, { name: 'oko-team' }] },
      applicationRoles: { size: 1, items: [{ key: 'jira-software', name: 'Jira Software' }] },
    });
  };
  let cloud, me, server;
  try {
    cloud = on(cloudJira).run('ada');
    me = on(cloudJira).run('me');
    server = on(serverJira).run('ada');
    assert.throws(() => on(cloudJira).run('Smith'), /"Smith" names 2 users: Ann Smith, Bo Smith/);
    assert.throws(() => on(cloudJira).run('nobody'), /no Jira user matches "nobody"/);
  } finally {
    globalThis.orknux.http.request = door;
  }

  assert.deepEqual(cloud, {
    id: 'acc-ada',
    username: null,
    name: 'Ada',
    email: 'ada@example.com',
    active: true,
    timeZone: 'Europe/Warsaw',
    locale: 'pl_PL',
    accountType: 'atlassian',
    groups: ['jira-software-users', 'oko-team'],
    roles: ['Jira Software'],
    url: 'https://x.atlassian.net/jira/people/acc-ada',
  });
  assert.ok(asked.includes('https://x.atlassian.net/rest/api/2/user?accountId=acc-ada&expand=groups,applicationRoles'));
  assert.equal(me.id, 'acc-me', '"me" is whoever the connection signs in as');
  assert.equal(server.id, 'ada');
  assert.equal(server.username, 'ada');
  assert.equal(server.accountType, null);
  assert.match(server.url, /\/secure\/ViewProfile\.jspa\?name=ada$/);
});

test('a jira refusal names every field, not the first', async () => {
  const url = new URL(`../../plugins/jira/jira.js`, import.meta.url);
  const { default: Jira } = await import(url.href);
  const plugin = Object.create(Jira.prototype);
  Object.defineProperty(plugin, 'settings', {
    value: Object.freeze({ jira: cloudJira, project: 'OKO' }),
  });
  const create = plugin.functions().find((one) => one.name === 'createIssue');

  const door = globalThis.orknux.http.request;
  globalThis.orknux.http.request = () => ({
    status: 400,
    headers: {},
    body: '{}',
    json: {
      errorMessages: [],
      errors: { customfield_10123: 'Występuje na is required.', customfield_10124: 'Rodzaj prac is required.' },
    },
  });
  try {
    assert.throws(
      () => create.run('', 'Bug', 'x', '', {}),
      /Jira answered 400: customfield_10123: Występuje na is required\.; customfield_10124: Rodzaj prac is required\. for \/rest\/api\/2\/issue/,
    );
  } finally {
    globalThis.orknux.http.request = door;
  }
});

test('a jira call says what is missing, and picks its search endpoint by deployment', async () => {
  const url = new URL(`../../plugins/jira/jira.js`, import.meta.url);
  const { default: Jira } = await import(url.href);

  const configured = (settings) => {
    const plugin = Object.create(Jira.prototype);
    Object.defineProperty(plugin, 'settings', { value: Object.freeze(settings) });
    const functions = plugin.functions();
    return (name) => functions.find((one) => one.name === name);
  };

  /* Nothing to do with is decided before any setting is read. */
  assert.throws(() => configured({})('search').run('   ', 0), /no JQL to search with/);
  assert.throws(() => configured({})('openIssue').run(''), /no issue key to open/);
  assert.throws(() => configured({})('comment').run('PROJ-1', '  '), /no comment to add/);
  assert.throws(() => configured({})('transition').run('PROJ-1', ''), /no status to move/);
  assert.throws(() => configured({})('createIssue').run('', 'Task', '', ''), /needs a summary/);

  /* Then the settings, each named. */
  assert.throws(() => configured({})('search').run('project = PROJ', 0), /jira parameter is not set/);
  /* A connection that is not of the plugin's own kind arrives without its address. */
  assert.throws(
    () => configured({ jira: { id: 3, type: 'HTTP' } })('search').run('project = PROJ', 0),
    /not a Jira connection of this plugin's kind/,
  );
  /* A create with no project and no default says so rather than guessing one. */
  assert.throws(
    () => configured({ jira: cloudJira })('createIssue').run('', 'Task', 'A thing', ''),
    /no project was passed and no default project is configured/,
  );

  /*
   * And the split that matters, watched rather than inferred: Cloud — which is
   * what a connection authenticating with Basic means — must ask the only search endpoint it
   * has left, because Atlassian removed the other one in 2025. Server still
   * has v2. The request is caught on its way out to see which was chosen, and
   * to see that the two authentication schemes differ with it.
   */
  const asked = [];
  const door = globalThis.orknux.http.request;
  globalThis.orknux.http.request = (what) => {
    asked.push(what);
    return { status: 200, headers: {}, body: '{}', json: { issues: [] } };
  };
  try {
    configured({ jira: cloudJira })('search')
      .run('project = PROJ', 10);
    configured({ jira: serverJira })('search')
      .run('project = PROJ', 10);
  } finally {
    globalThis.orknux.http.request = door;
  }

  assert.equal(asked.length, 2);
  const [onCloud, onServer] = asked;

  /* Cloud: the bounded POST, with the fields named because it insists on them. */
  assert.equal(onCloud.url, 'https://x.atlassian.net/rest/api/3/search/jql');
  assert.equal(onCloud.method, 'POST');
  assert.equal(onCloud.body.jql, 'project = PROJ');
  assert.ok(Array.isArray(onCloud.body.fields) && onCloud.body.fields.includes('summary'));
  assert.match(onCloud.headers.Authorization, /^Basic /);
  /* Json still asked for beside whatever the connection sends. */
  assert.equal(onCloud.headers.accept, 'application/json');

  /* Server: the GET that has always been there, and a bearer token. */
  assert.match(onServer.url, /^https:\/\/jira\.example\.com\/rest\/api\/2\/search\?jql=/);
  assert.match(onServer.url, /maxResults=10/);
  assert.equal(onServer.method, 'GET');
  assert.equal(onServer.headers.Authorization, 'Bearer t');
});

test('the jenkins plugin declares what the server would accept', async () => {
  const inspected = await inspect(shipped('jenkins'));

  assert.equal(inspected.id, 'jenkins');
  assert.deepEqual(validate(inspected), []);

  /*
   * A connection kind of its own, and no setting naming one: every call takes
   * the controller it asks as its first argument, so a workspace can drive
   * several.
   */
  assert.deepEqual(
    inspected.connectionTypes.map((kind) => kind.name),
    ['jenkins'],
  );
  assert.deepEqual(inspected.parameters, []);
  for (const declared of inspected.functions) {
    assert.deepEqual(
      [declared.params[0].name, declared.params[0].type],
      ['jenkins', 'connection'],
      `${declared.name} takes the controller first`,
    );
  }

  /* None: the credential arrives already spelled as a header. */
  assert.deepEqual(inspected.permissions, []);
  assert.deepEqual(inspected.capabilities, ['NETWORK_REQUEST']);
  assert.deepEqual(
    inspected.functions.map((declared) => declared.name),
    ['jobs', 'search', 'job', 'build', 'buildLog', 'testResults', 'testCases', 'trigger', 'queueItem'],
  );
  /* All of it is fronted to agents: reading a build and running one are one job. */
  assert.deepEqual(
    inspected.tools.map((declared) => declared.name),
    ['jobs', 'search', 'job', 'build', 'buildLog', 'testResults', 'testCases', 'trigger', 'queueItem'],
  );
  assert.deepEqual(
    inspected.objects.map((declared) => declared.name),
    [
      'Parameter', 'Job', 'Jobs', 'Change', 'Build', 'Log', 'Failure', 'Tests',
      'Case', 'Cases', 'Queued',
    ],
  );
});

test('the jenkins plugin names a job however it was spelled, and takes a log by its tail', async () => {
  const url = new URL(`../../plugins/jenkins/jenkins.js`, import.meta.url);
  const { default: Jenkins } = await import(url.href);

  const functions = Object.create(Jenkins.prototype).functions();
  const call = (name) => functions.find((one) => one.name === name);

  /* Refused before the connection is read, let alone before a request goes out. */
  assert.throws(() => call('job').run(null, '   '), /no job named/);
  assert.throws(() => call('job').run(null, 'https://ci.example.com'), /not a job name or a job url/);
  assert.throws(() => call('build').run(null, 'deploy', 'yesterday'), /not a build number or a permalink/);
  assert.throws(() => call('queueItem').run(null, 'soon'), /not a queue item id or a queue url/);

  /*
   * Then the connection: absent, a bare handle that never carried an address,
   * or the id a model wrote, on a server that did not resolve it.
   */
  assert.throws(() => call('job').run(null, 'deploy'), /no Jenkins connection was given/);
  assert.throws(() => call('job').run({ id: 1, type: 'HTTP' }, 'deploy'), /not a Jenkins connection of this plugin's kind/);
  assert.throws(() => call('job').run(12, 'deploy'), /not a Jenkins connection of this plugin's kind/);

  /*
   * Everything below is watched on its way out rather than inferred. What
   * matters about this plugin is the urls it builds — a job lives at
   * `job/a/job/b`, a folder path and a pasted link have to arrive at the same
   * one, and a log is fetched by an offset into it rather than whole.
   */
  const asked = [];
  const door = globalThis.orknux.http.request;
  const front = globalThis.orknux.http.get;

  const sent = (json, headers) => ({ status: 200, headers: headers ?? {}, body: JSON.stringify(json), json });
  const answer = (what) => {
    const where = typeof what === 'string' ? what : what.url;
    const method = (typeof what === 'string' ? 'GET' : what.method) ?? 'GET';
    /* The log's length, which is the whole point of the HEAD. */
    if (method === 'HEAD') {
      return { status: 200, headers: { 'X-Text-Size': '5000000' }, body: '' };
    }
    /* A build accepted: empty, and the queue item only in the header. */
    if (method === 'POST') {
      return { status: 201, headers: { Location: 'https://ci.example.com/queue/item/77/' }, body: '' };
    }
    if (where.includes('/queue/item/99/')) {
      return { status: 404, headers: {}, body: '<html>Not Found</html>' };
    }
    if (where.includes('/queue/item/')) {
      return sent({
        id: 77,
        why: null,
        cancelled: false,
        task: { name: 'deploy', fullName: 'platform/deploy' },
        executable: { number: 413 },
      });
    }
    if (where.includes('progressiveText')) {
      return { status: 200, headers: {}, body: 'alf a line that was cut\nnine\nten', json: undefined };
    }
    if (where.includes('consoleText')) {
      return { status: 200, headers: {}, body: 'one\ntwo\nthree', json: undefined };
    }
    if (where.includes('tree=jobs')) {
      return sent({
        jobs: [
          { _class: 'hudson.model.FreeStyleProject', name: 'deploy', fullName: 'deploy', color: 'blue' },
          { _class: 'com.cloudbees.hudson.plugins.folder.Folder', name: 'platform', fullName: 'platform' },
          { _class: 'hudson.model.FreeStyleProject', name: 'nightly', fullName: 'nightly', color: 'red' },
        ],
      });
    }
    if (where.includes('estimatedDuration')) {
      return sent({
        number: 412,
        result: 'FAILURE',
        building: false,
        timestamp: 1700000000000,
        duration: 61000,
        actions: [{}, { causes: [{ shortDescription: 'Started by user Ada' }] }],
        changeSets: [{ items: [{ commitId: 'abc123', msg: 'Tighten the timeout', author: { fullName: 'Ada' } }] }],
      });
    }
    if (where.includes('healthReport')) {
      return sent({
        fullName: 'platform/deploy',
        color: 'red_anime',
        buildable: true,
        inQueue: false,
        healthReport: [{ score: 40 }],
        lastBuild: { number: 412, result: 'FAILURE', timestamp: 1700000000000 },
        lastSuccessfulBuild: { number: 409 },
        lastFailedBuild: { number: 412 },
        property: [
          {},
          {
            parameterDefinitions: [
              {
                name: 'BRANCH',
                type: 'StringParameterDefinition',
                description: 'Which branch to deploy',
                defaultParameterValue: { value: 'main' },
              },
            ],
          },
        ],
      });
    }
    return sent({ number: 412, result: 'FAILURE', building: false });
  };

  let opened;
  let listed;
  let built;
  let log;
  let paged;
  let queued;
  let started;
  try {
    globalThis.orknux.http.get = (where, headers) => {
      asked.push({ url: where, method: 'GET', headers });
      return sent({ crumb: 'c0ffee', crumbRequestField: 'Jenkins-Crumb' });
    };
    globalThis.orknux.http.request = (what) => {
      asked.push(what);
      return answer(what);
    };

    const site = {
      id: 1,
      type: 'HTTP',
      pluginType: 'jenkins/jenkins',
      url: 'https://ci.example.com/',
      authType: 'BASIC',
      headers: { Authorization: 'Basic ' + Buffer.from('ada:t').toString('base64') },
    };
    /* A pasted link to a build, asked about as a job: the build is not the job. */
    opened = call('job').run(site, 'https://ci.example.com/job/platform/job/deploy/412/');
    listed = call('jobs').run(site, '', 2);
    /* The same build, by its link, with `which` left at its default. */
    built = call('build').run(site, 'https://ci.example.com/job/platform/job/deploy/412/', 'lastBuild');
    log = call('buildLog').run(site, 'deploy', 'lastBuild', 200);
    started = call('trigger').run(site, 'platform/deploy', { BRANCH: 'feature/x' });
    queued = call('queueItem').run(site, 'https://ci.example.com/queue/item/77/');

    /* A second controller, read anonymously: its own host, and no credential at all. */
    call('job').run(
      { id: 2, type: 'HTTP', pluginType: 'jenkins/jenkins', url: 'https://releases.example.com', authType: 'NONE', headers: {} },
      'deploy',
    );

    assert.throws(
      () => call('queueItem').run(site, '99'),
      /queue item 99 is not in the queue any more/,
    );

    /* A stretch from an offset, two lines of it, and where to read on. */
    paged = call('buildLog').run(site, 'deploy', 'lastBuild', 2, 4951000);
  } finally {
    globalThis.orknux.http.request = door;
    globalThis.orknux.http.get = front;
  }

  /* A folder path, a url and a plain name all arrive at `job/a/job/b`. */
  assert.match(asked[0].url, /^https:\/\/ci\.example\.com\/job\/platform\/job\/deploy\/api\/json\?tree=/);
  assert.equal(asked[0].method, 'GET');
  assert.equal(
    Buffer.from(asked[0].headers.Authorization.slice('Basic '.length), 'base64').toString('utf8'),
    'ada:t',
  );
  /* The colour is translated, and the parameter's class name is not its type. */
  assert.equal(opened.name, 'platform/deploy');
  assert.equal(opened.status, 'failing');
  assert.equal(opened.building, true);
  assert.equal(opened.health, 40);
  assert.equal(opened.lastStarted, '2023-11-14T22:13:20.000Z');
  assert.deepEqual(opened.parameters, [
    { name: 'BRANCH', type: 'String', default: 'main', description: 'Which branch to deploy' },
  ]);
  assert.equal(opened.url, 'https://ci.example.com/job/platform/job/deploy/');

  /* One more than the limit is asked for, which is how `more` is known. */
  assert.match(asked[1].url, /\{0,3\}$/);
  assert.equal(listed.more, true);
  assert.deepEqual(
    listed.jobs.map((one) => [one.name, one.folder, one.status]),
    [
      ['deploy', false, 'passing'],
      ['platform', true, null],
    ],
  );

  /* A link that names a build answers that build, whatever `which` said. */
  assert.match(asked[2].url, /\/job\/platform\/job\/deploy\/412\/api\/json/);
  assert.equal(built.number, 412);
  assert.equal(built.cause, 'Started by user Ada');
  assert.deepEqual(built.changes, [{ commit: 'abc123', message: 'Tighten the timeout', author: 'Ada' }]);
  assert.equal(built.url, 'https://ci.example.com/job/platform/job/deploy/412/');

  /*
   * The log: what the build is, then a HEAD for its length, then a window off
   * the end of it — 200 lines at 240 bytes — rather than five megabytes.
   */
  assert.match(asked[3].url, /\/job\/deploy\/lastBuild\/api\/json\?tree=number,result,building$/);
  assert.equal(asked[4].method, 'HEAD');
  assert.match(asked[5].url, /\/logText\/progressiveText\?start=4952000$/);
  assert.equal(log.build, 412);
  assert.equal(log.truncated, true);
  /* The offset landed mid-line, and half a line is not a line. */
  assert.equal(log.text, 'nine\nten');
  assert.equal(log.lines, 2);
  /* And where those lines sit, so a model can page above them: past the half line, in bytes. */
  assert.equal(log.size, 5000000);
  assert.equal(log.offset, 4952000 + 'alf a line that was cut\n'.length);
  assert.equal(log.next, null);

  /* From an offset: read from that byte, the lines asked for, and the offset of the line after. */
  assert.match(asked.at(-1).url, /\/logText\/progressiveText\?start=4951000$/);
  assert.equal(paged.offset, 4951000);
  assert.equal(paged.text, 'alf a line that was cut\nnine');
  assert.equal(paged.truncated, true);
  assert.equal(paged.next, 4951000 + 'alf a line that was cut\nnine\n'.length);

  /* A trigger fetches a crumb first, sends it, and reads the queue item off the header. */
  assert.equal(asked[6].url, 'https://ci.example.com/crumbIssuer/api/json');
  assert.equal(asked[7].method, 'POST');
  assert.equal(
    asked[7].url,
    'https://ci.example.com/job/platform/job/deploy/buildWithParameters?BRANCH=feature%2Fx',
  );
  assert.equal(asked[7].headers['Jenkins-Crumb'], 'c0ffee');
  assert.equal(started.id, '77');
  assert.equal(started.waiting, true);
  assert.equal(started.build, null);

  /* And the item, once it has a build: the url is built here, not read off Jenkins. */
  assert.match(asked[8].url, /\/queue\/item\/77\/api\/json\?tree=/);
  assert.equal(queued.waiting, false);
  assert.equal(queued.build, 413);
  assert.equal(queued.url, 'https://ci.example.com/job/platform/job/deploy/413/');

  /* The other controller: asked at its own address, with no authorization header rather than an empty one. */
  assert.match(asked[9].url, /^https:\/\/releases\.example\.com\/job\/deploy\/api\/json/);
  assert.equal(asked[9].headers.Authorization, undefined);
  assert.equal(asked[9].headers.authorization, undefined);
});

test('jenkins searches the job tree, and reads a test report a case at a time', async () => {
  const url = new URL(`../../plugins/jenkins/jenkins.js`, import.meta.url);
  const { default: Jenkins } = await import(url.href);

  const site = {
    id: 1,
    type: 'HTTP',
    pluginType: 'jenkins/jenkins',
    url: 'https://ci.example.com',
    authType: 'BASIC',
    headers: { Authorization: 'Basic ' + Buffer.from('ada:t').toString('base64') },
  };
  const functions = Object.create(Jenkins.prototype).functions();
  const call = (name) => functions.find((one) => one.name === name);

  /* A controller with folders in it, answered the way a nested tree answers. */
  const tree = {
    jobs: [
      { _class: 'hudson.model.FreeStyleProject', name: 'deploy-staging', fullName: 'deploy-staging', color: 'blue' },
      {
        _class: 'hudson.model.FreeStyleProject',
        name: 'nightly',
        fullName: 'nightly',
        color: 'red',
        description: 'Deploys PROD overnight',
      },
      {
        _class: 'com.cloudbees.hudson.plugins.folder.Folder',
        name: 'platform',
        fullName: 'platform',
        jobs: [
          {
            _class: 'com.cloudbees.hudson.plugins.folder.Folder',
            name: 'prod',
            fullName: 'platform/prod',
            jobs: [
              {
                _class: 'hudson.model.FreeStyleProject',
                name: 'deploy-api',
                fullName: 'platform/prod/deploy-api',
                color: 'blue',
                lastBuild: { number: 88, result: 'SUCCESS', timestamp: 1700000000000 },
              },
            ],
          },
        ],
      },
    ],
  };

  /* Seconds, as Jenkins times a case — and never mind that it times a build in milliseconds. */
  const report = {
    duration: 61.5,
    suites: [
      {
        name: 'CartSuite',
        cases: [
          { className: 'com.acme.CartTest', name: 'slowCheckout', status: 'PASSED', duration: 41.25, age: 0 },
          { className: 'com.acme.CartTest', name: 'emptyCart', status: 'FAILED', duration: 0.5, age: 1,
            errorDetails: 'expected <0> but was <1>' },
        ],
      },
      {
        name: 'LoginSuite',
        cases: [
          { className: 'com.acme.LoginTest', name: 'expiredToken', status: 'REGRESSION', duration: 2, age: 11,
            errorDetails: 'timed out' },
          { className: 'com.acme.LoginTest', name: 'skippedOne', status: 'SKIPPED', duration: 0, age: 0, skipped: true },
        ],
      },
    ],
  };

  const asked = [];
  const door = globalThis.orknux.http.request;
  let found;
  let narrow;
  let slowest;
  let flaky;
  let failed;
  try {
    globalThis.orknux.http.request = (what) => {
      asked.push(what);
      const sent = what.url.includes('/testReport/') ? report : tree;
      return { status: 200, headers: {}, body: JSON.stringify(sent), json: sent };
    };
    found = call('search').run(site, 'deploy prod', 25, '');
    narrow = call('search').run(site, 'deploy', 1, '');
    slowest = call('testCases').run(site, 'platform/prod/deploy-api', 'lastBuild', 'slowest', 20);
    flaky = call('testCases').run(site, 'platform/prod/deploy-api', 'lastBuild', 'flaky', 20);
    failed = call('testCases').run(site, 'platform/prod/deploy-api', 'lastBuild', 'failed', 20);
  } finally {
    globalThis.orknux.http.request = door;
  }

  /* Three levels of folders, asked for in one request rather than walked. */
  assert.equal(
    (asked[0].url.match(/jobs\[/g) ?? []).length,
    3,
    'a search asks for three levels of folders at once, or it is walking them',
  );
  assert.match(asked[0].url, /^https:\/\/ci\.example\.com\/api\/json\?tree=jobs\[/);

  /*
   * Every word, anywhere: the job nested two folders down matches on its path
   * and the top-level one matches on its description, whatever the capitals.
   * The staging job shares a word with the query and is not a hit.
   */
  assert.deepEqual(
    found.jobs.map((one) => one.name),
    ['nightly', 'platform/prod/deploy-api'],
  );
  assert.equal(found.more, false);
  assert.equal(found.jobs[1].status, 'passing');
  assert.equal(found.jobs[1].url, 'https://ci.example.com/job/platform/job/prod/job/deploy-api/');

  /* A limit says so rather than quietly being all there was. */
  assert.equal(narrow.jobs.length, 1);
  assert.equal(narrow.more, true);

  assert.throws(() => call('search').run(site, '   ', 25, ''), /nothing to search for/);
  assert.throws(
    () => call('testCases').run(site, 'deploy', 'lastBuild', 'sideways', 20),
    /no order called sideways: it is slowest, failed, flaky, name/,
  );

  /* Slowest first, and in milliseconds — 41.25 seconds is not 41 of anything. */
  assert.deepEqual(
    slowest.cases.map((one) => [one.test, one.duration]),
    [
      ['com.acme.CartTest.slowCheckout', 41250],
      ['com.acme.LoginTest.expiredToken', 2000],
      ['com.acme.CartTest.emptyCart', 500],
      ['com.acme.LoginTest.skippedOne', 0],
    ],
  );
  assert.equal(slowest.total, 4);
  assert.equal(slowest.duration, 61500);
  assert.equal(slowest.build, null, 'a permalink names no number');
  assert.equal(slowest.cases[0].suite, 'CartSuite');

  /*
   * Failing for more than one build — which is the broken window, not what
   * this build did. The one that broke today has age 1 and is not in here.
   */
  assert.deepEqual(
    flaky.cases.map((one) => [one.test, one.age]),
    [['com.acme.LoginTest.expiredToken', 11]],
  );

  /* And the failures, slowest first, with what the assertion said. */
  assert.deepEqual(
    failed.cases.map((one) => one.test),
    ['com.acme.LoginTest.expiredToken', 'com.acme.CartTest.emptyCart'],
  );
  assert.equal(failed.cases[1].message, 'expected <0> but was <1>');
});

test('the prometheus plugin declares what the server would accept', async () => {
  const inspected = await inspect(shipped('prometheus'));

  assert.equal(inspected.id, 'prometheus');
  assert.deepEqual(validate(inspected), []);

  /*
   * A connection kind of its own, and no setting naming one: every call takes
   * the server it asks as its first argument, so a workspace can query several.
   */
  assert.deepEqual(
    inspected.connectionTypes.map((kind) => kind.name),
    ['prometheus'],
  );
  assert.deepEqual(inspected.parameters, []);
  for (const declared of inspected.functions) {
    assert.deepEqual(
      [declared.params[0].name, declared.params[0].type],
      ['prometheus', 'connection'],
      `${declared.name} takes the server first`,
    );
  }
  /* None: the credential arrives already spelled as a header. */
  assert.deepEqual(inspected.permissions, []);
  assert.deepEqual(inspected.capabilities, ['NETWORK_REQUEST']);
  assert.deepEqual(
    inspected.functions.map((declared) => declared.name),
    ['listMetrics', 'query'],
  );
  assert.deepEqual(
    inspected.tools.map((declared) => declared.name),
    ['listMetrics', 'query'],
  );
});

test('prometheus asks whichever server the call names', async () => {
  const url = new URL(`../../plugins/prometheus/prometheus.js`, import.meta.url);
  const { default: Prometheus } = await import(url.href);
  const functions = Object.create(Prometheus.prototype).functions();
  const call = (name) => functions.find((one) => one.name === name);

  const server = (id, where, headers) => ({
    id,
    type: 'HTTP',
    pluginType: 'prometheus/prometheus',
    url: where,
    authType: headers.Authorization === undefined ? 'NONE' : 'BEARER_TOKEN',
    headers,
  });
  const production = server(1, 'https://prometheus.prod.example.com/', { Authorization: 'Bearer p' });
  const staging = server(2, 'http://prometheus.staging:9090', {});

  assert.throws(() => call('query').run(production, '  ', ''), /no expression to execute/);
  assert.throws(() => call('query').run(null, 'up', ''), /no Prometheus connection was given/);
  assert.throws(() => call('query').run(7, 'up', ''), /not a Prometheus connection of this plugin's kind/);

  const asked = [];
  const front = globalThis.orknux.http.get;
  let metrics;
  try {
    globalThis.orknux.http.get = (where, headers) => {
      asked.push({ url: where, headers });
      const json = where.includes('__name__')
        ? { status: 'success', data: ['up', 'http_requests_total'] }
        : { status: 'success', data: { resultType: 'vector', result: [] } };
      return { status: 200, headers: {}, body: JSON.stringify(json), json };
    };
    /* What a model writes for "now" and for "everything" - both of which Prometheus refuses. */
    call('query').run(production, 'up', ' Now ');
    metrics = call('listMetrics').run(staging, '{}', 1);
  } finally {
    globalThis.orknux.http.get = front;
  }

  /* Two servers, two addresses, and each one's own credential or none. */
  assert.match(asked[0].url, /^https:\/\/prometheus\.prod\.example\.com\/api\/v1\/query\?query=up$/);
  assert.equal(asked[0].headers.Authorization, 'Bearer p');
  assert.match(asked[1].url, /^http:\/\/prometheus\.staging:9090\/api\/v1\/label\/__name__\/values$/);
  assert.equal(asked[1].headers.Authorization, undefined);
  assert.deepEqual(metrics, { metrics: ['up'], count: 2 });

  try {
    /* A selector meant as "everything", refused in Prometheus's own words. */
    globalThis.orknux.http.get = () => {
      const json = { status: 'error', errorType: 'bad_data', error: 'match[] must contain at least one non-empty matcher' };
      return { status: 400, headers: {}, body: JSON.stringify(json), json };
    };
    assert.throws(
      () => call('listMetrics').run(staging, '{job=~".*"}', 0),
      /Prometheus refuses \{job=~"\.\*"\} because it would match every series - leave match out/,
    );

    /* Something that is not Prometheus, answering 200: not an empty server. */
    globalThis.orknux.http.get = () => ({ status: 200, headers: {}, body: '<!doctype html><title>Orknux</title>' });
    assert.throws(
      () => call('listMetrics').run(staging, '', 0),
      /http:\/\/prometheus\.staging:9090 answered \/api\/v1\/label\/__name__\/values with something other than Prometheus's API/,
    );
  } finally {
    globalThis.orknux.http.get = front;
  }
});

test('the activemq plugin declares what the server would accept', async () => {
  const inspected = await inspect(shipped('activemq'));

  assert.equal(inspected.id, 'activemq');
  assert.deepEqual(validate(inspected), []);

  /* A connection kind of its own, with a guide and a check that asks the broker who it is. */
  assert.equal(inspected.connectionTypes.length, 1);
  const [kind] = inspected.connectionTypes;
  assert.equal(kind.name, 'broker');
  assert.equal(kind.label, 'ActiveMQ');
  assert.equal(kind.checks, true);
  assert.ok(kind.guide.length <= 4000, `the guide is ${kind.guide.length} characters`);

  for (const declared of inspected.functions) {
    assert.deepEqual([declared.params[0].name, declared.params[0].type], ['activemq', 'connection'], `${declared.name} takes the broker first`);
  }
  assert.deepEqual(inspected.permissions, []);
  assert.deepEqual(inspected.capabilities, ['NETWORK_REQUEST']);
  assert.deepEqual(inspected.functions.map((declared) => declared.name), ['broker', 'listQueues', 'listTopics', 'browseQueue', 'send']);
  assert.deepEqual(inspected.tools.map((declared) => declared.name), ['broker', 'listQueues', 'listTopics', 'browseQueue', 'send']);
});

test('activemq tells Classic from Artemis by where its Jolokia answers, and speaks to each', async () => {
  const url = new URL(`../../plugins/activemq/activemq.js`, import.meta.url);
  const { default: ActiveMQ } = await import(url.href);
  const functions = Object.create(ActiveMQ.prototype).functions();
  const call = (name) => functions.find((one) => one.name === name);
  const connection = (where) => ({ id: 1, type: 'HTTP', pluginType: 'activemq/broker', url: where, authType: 'BASIC', headers: { Authorization: 'Basic YTpi' } });

  assert.throws(() => call('broker').run(null), /no ActiveMQ connection was given/);
  assert.throws(() => call('broker').run(7), /not an ActiveMQ connection of this plugin's kind/);

  const CLASSIC = 'org.apache.activemq:brokerName=localhost,type=Broker';
  const ARTEMIS = 'org.apache.activemq.artemis:broker="0.0.0.0"';
  const asked = [];
  const front = globalThis.orknux.http.post;
  const reply = (status, json) => ({ status, headers: {}, body: JSON.stringify(json), json });
  /* One broker of each kind, answering only at its own path. */
  const brokerAt = (product) => (where, body, headers) => {
    asked.push({ url: where, body, headers });
    if (product === 'classic' && where.includes('/api/message/')) return { status: 200, headers: {}, body: 'Message sent' };
    const mine = product === 'classic' ? '/api/jolokia/' : '/console/jolokia/';
    if (!where.endsWith(mine)) return { status: 404, headers: {}, body: 'Not Found' };
    return reply(200, body.map((request) => {
      if (request.type === 'search' && request.mbean.startsWith('org.apache.activemq.artemis:broker=*')) {
        return { status: 200, value: product === 'artemis' ? [ARTEMIS] : [] };
      }
      if (request.type === 'search' && request.mbean.startsWith('org.apache.activemq:type=Broker')) {
        return { status: 200, value: product === 'classic' ? [CLASSIC] : [] };
      }
      if (request.type === 'search') return { status: 200, value: [`${ARTEMIS},component=addresses,address="orders",subcomponent=queues,routing-type="anycast",queue="orders"`] };
      if (request.type === 'read' && request.mbean.includes('destinationType=Queue')) {
        return { status: 200, value: {
          [`${CLASSIC},destinationName=orders,destinationType=Queue`]: { Name: 'orders', QueueSize: 3, ConsumerCount: 0, ProducerCount: 0, EnqueueCount: 5, DequeueCount: 2, ExpiredCount: 0, DLQ: false },
          [`${CLASSIC},destinationName=ActiveMQ.DLQ,destinationType=Queue`]: { Name: 'ActiveMQ.DLQ', QueueSize: 1, ConsumerCount: 0, ProducerCount: 0, EnqueueCount: 1, DequeueCount: 0, ExpiredCount: 0, DLQ: true },
        } };
      }
      if (request.type === 'read' && request.mbean.includes('destinationType=Topic')) {
        return { status: 200, value: {
          [`${CLASSIC},destinationName=events,destinationType=Topic`]: { Name: 'events', ConsumerCount: 2, EnqueueCount: 9 },
          [`${CLASSIC},destinationName=ActiveMQ.Advisory.Queue,destinationType=Topic`]: { Name: 'ActiveMQ.Advisory.Queue', ConsumerCount: 0, EnqueueCount: 1 },
        } };
      }
      if (request.type === 'read' && request.mbean.includes('subcomponent=queues')) {
        return { status: 200, value: {
          [`${ARTEMIS},queue="orders"`]: { Name: 'orders', Address: 'orders', RoutingType: 'ANYCAST', MessageCount: 4, ConsumerCount: 1, MessagesAdded: 6, MessagesAcknowledged: 2, MessagesExpired: 0, Internal: false },
          [`${ARTEMIS},queue="sub-1"`]: { Name: 'sub-1', Address: 'events', RoutingType: 'MULTICAST', MessageCount: 0, ConsumerCount: 1, Internal: false },
          [`${ARTEMIS},queue="$sys"`]: { Name: '$sys.mqtt.sessions', Address: '$sys.mqtt.sessions', RoutingType: 'ANYCAST', MessageCount: 0, ConsumerCount: 0, Internal: false },
        } };
      }
      if (request.type === 'read' && request.mbean.endsWith('address=*')) {
        return { status: 200, value: {
          [`${ARTEMIS},address="events"`]: { Address: 'events', RoutingTypes: ['MULTICAST'], QueueCount: 1, RoutedMessageCount: 7, UnRoutedMessageCount: 2, MessageCount: 0, Internal: false },
          [`${ARTEMIS},address="orders"`]: { Address: 'orders', RoutingTypes: ['ANYCAST'], QueueCount: 1, RoutedMessageCount: 6, UnRoutedMessageCount: 0, MessageCount: 4, Internal: false },
          [`${ARTEMIS},address="notifications"`]: { Address: 'activemq.notifications', RoutingTypes: ['MULTICAST'], QueueCount: 0, Internal: false },
        } };
      }
      if (request.type === 'read') {
        return { status: 200, value: product === 'classic'
          ? { BrokerName: 'localhost', BrokerVersion: '6.1.4', Uptime: '5 minutes', Queues: [{}, {}], Topics: [{ objectName: 'x,destinationName=events' }, { objectName: 'x,destinationName=ActiveMQ.Advisory.Queue' }], TotalMessageCount: 4, TotalConsumerCount: 0, MemoryPercentUsage: 1, StorePercentUsage: 0 }
          : { Name: '0.0.0.0', Version: '2.44.0', Uptime: '1 minute', QueueNames: ['orders', '$sys.mqtt.sessions'], TotalMessageCount: 4, TotalConsumerCount: 1, AddressMemoryUsagePercentage: 0, DiskStoreUsage: 0.25 } };
      }
      if (request.operation === 'browse()' && request.mbean.includes('destinationName=gone')) {
        return { status: 404, error_type: 'javax.management.InstanceNotFoundException', error: `javax.management.InstanceNotFoundException : ${request.mbean}` };
      }
      if (request.operation === 'browse()') {
        return { status: 200, value: [{ JMSMessageID: 'ID:1', JMSTimestamp: '2026-12-02T09:47:39Z', JMSDeliveryMode: 'PERSISTENT', JMSPriority: 4, JMSRedelivered: true, Text: 'hello', StringProperties: { kind: 'test' }, IntProperties: { tries: 3 } }] };
      }
      if (request.operation === 'browse(int,int)') {
        return { status: 200, value: [{ messageID: '23', timestamp: 1796204898853, durable: true, priority: 0, redelivered: false, text: 'hello artemis', StringProperties: { kind: 'test' } }] };
      }
      if (request.operation?.startsWith('sendMessage')) return { status: 200, value: '28' };
      return { status: 200, value: null };
    }));
  };

  let classic;
  let artemis;
  try {
    globalThis.orknux.http.post = brokerAt('classic');
    const where = connection('http://mq.example:8161/');
    classic = {
      broker: call('broker').run(where),
      queues: call('listQueues').run(where, '', 200, false),
      dlq: call('listQueues').run(where, 'dlq', 200, false),
      topics: call('listTopics').run(where, '', 200, false),
      browsed: call('browseQueue').run(where, 'orders', 20),
      sent: call('send').run(where, 'orders', 'hi there', { orderId: 42 }, 'queue'),
    };
    /* A queue that is not there is said as one, not as Classic's MBean name. */
    assert.throws(() => call('browseQueue').run(where, 'gone', 5), /ActiveMQ has no queue named gone - listQueues says which there are/);
    const sentAt = asked.find((one) => one.url.includes('/api/message/'));
    /* The REST send: persistent, the properties in the query, the body form-encoded. */
    assert.match(sentAt.url, /^http:\/\/mq\.example:8161\/api\/message\/orders\?type=queue&JMSDeliveryMode=persistent&orderId=42$/);
    assert.equal(sentAt.body, 'body=hi%20there');
    assert.equal(sentAt.headers['content-type'], 'application/x-www-form-urlencoded');
    /* Classic refuses a request without an Origin; the broker's own is sent, with the login. */
    assert.equal(asked[0].headers.origin, 'http://mq.example:8161');
    assert.equal(asked[0].headers.Authorization, 'Basic YTpi');

    asked.length = 0;
    globalThis.orknux.http.post = brokerAt('artemis');
    const other = connection('http://artemis.example:8161');
    artemis = {
      broker: call('broker').run(other),
      queues: call('listQueues').run(other, '', 200, false),
      topics: call('listTopics').run(other, '', 200, false),
      browsed: call('browseQueue').run(other, 'orders', 5),
      sent: call('send').run(other, 'orders', 'hi', {}, ''),
    };
    /* Classic's path asked first and passed over, then Artemis's. */
    assert.equal(asked[0].url, 'http://artemis.example:8161/api/jolokia/');
    assert.equal(asked[1].url, 'http://artemis.example:8161/console/jolokia/');
    const send = asked.flatMap((one) => (Array.isArray(one.body) ? one.body : [])).find((request) => request.operation?.startsWith('sendMessage'));
    assert.deepEqual(send.arguments, [{}, 3, 'hi', true, null, null]);

    /* Neither broker at the address: said, with where it looked. */
    globalThis.orknux.http.post = () => ({ status: 404, headers: {}, body: 'Not Found' });
    assert.throws(() => call('broker').run(connection('http://nothing.example:8161')), /no ActiveMQ management API answered at http:\/\/nothing\.example:8161 - tried .*api\/jolokia \(404\), .*console\/jolokia \(404\)/);
    globalThis.orknux.http.post = () => ({ status: 401, headers: {}, body: '' });
    assert.throws(() => call('broker').run(connection('http://mq.example:8161')), /refused the login \(401\)/);
  } finally {
    globalThis.orknux.http.post = front;
  }

  assert.equal(classic.broker.product, 'ActiveMQ Classic');
  assert.equal(classic.broker.version, '6.1.4');
  assert.equal(classic.broker.topics, 1, 'advisory topics are not counted');
  assert.deepEqual(classic.queues.queues.map((queue) => [queue.name, queue.messages, queue.consumers, queue.deadLetter]), [['ActiveMQ.DLQ', 1, 0, true], ['orders', 3, 0, false]]);
  assert.deepEqual(classic.dlq.queues.map((queue) => queue.name), ['ActiveMQ.DLQ']);
  assert.deepEqual(classic.topics.topics.map((topic) => [topic.name, topic.subscribers]), [['events', 2]]);
  assert.deepEqual(classic.browsed.messages[0].properties, [{ name: 'kind', value: 'test' }, { name: 'tries', value: '3' }]);
  assert.equal(classic.browsed.messages[0].redelivered, true);
  assert.deepEqual(classic.sent, { destination: 'orders', type: 'queue', product: 'ActiveMQ Classic', messageId: null, persistent: true });

  assert.equal(artemis.broker.product, 'ActiveMQ Artemis');
  assert.equal(artemis.broker.storePercent, 25);
  assert.deepEqual(artemis.queues.queues.map((queue) => [queue.name, queue.messages]), [['orders', 4]], 'a subscription and $sys are not queues here');
  assert.deepEqual(artemis.topics.topics.map((topic) => [topic.name, topic.subscribers, topic.unrouted]), [['events', 1, 2]]);
  assert.equal(artemis.browsed.messages[0].text, 'hello artemis');
  assert.equal(artemis.browsed.messages[0].timestamp, new Date(1796204898853).toISOString());
  assert.deepEqual(artemis.sent, { destination: 'orders', type: 'queue', product: 'ActiveMQ Artemis', messageId: '28', persistent: true });
});

test('the rancher plugin declares what the server would accept', async () => {
  const inspected = await inspect(shipped('rancher'));

  assert.equal(inspected.id, 'rancher');
  assert.deepEqual(validate(inspected), []);

  /* A connection kind of its own, with a guide and a check that asks Rancher its version. */
  assert.equal(inspected.connectionTypes.length, 1);
  const [kind] = inspected.connectionTypes;
  assert.equal(kind.name, 'rancher');
  assert.equal(kind.label, 'Rancher');
  assert.equal(kind.checks, true);
  assert.ok(kind.guide.length <= 4000, `the guide is ${kind.guide.length} characters`);

  for (const declared of inspected.functions) {
    assert.deepEqual([declared.params[0].name, declared.params[0].type], ['rancher', 'connection'], `${declared.name} takes Rancher first`);
    if (declared.name !== 'listClusters') {
      assert.equal(declared.params[1].name, 'cluster', `${declared.name} takes the cluster second`);
    }
  }
  assert.deepEqual(inspected.parameters, []);
  assert.deepEqual(inspected.permissions, []);
  assert.deepEqual(inspected.capabilities, ['NETWORK_REQUEST']);
  const surface = ['listClusters', 'listNamespaces', 'listWorkloads', 'listPods', 'podLogs', 'describe', 'listEvents', 'scale', 'restart', 'deletePod'];
  assert.deepEqual(inspected.functions.map((declared) => declared.name), surface);
  assert.deepEqual(inspected.tools.map((declared) => declared.name), surface);
  /* The writes say they are writes, in the words a model reads before calling; the reads say they only read. */
  for (const declared of inspected.functions) {
    const writes = ['scale', 'restart', 'deletePod'].includes(declared.name);
    assert.match(declared.description, writes ? /a write/ : /Reads only\.$/, `${declared.name} says whether it writes`);
  }
  assert.equal(inspected.skills.length, 1);
});

/**
 * A Rancher with two clusters, answering as its management API and its
 * Kubernetes proxy do, and remembering every request.
 */
function rancherAnswering(overrides = {}) {
  const asked = [];
  const reply = (status, json) => ({ status, headers: {}, body: JSON.stringify(json), json });
  const k8s = '/k8s/clusters/c-m-4x9kq';
  const deployment = {
    kind: 'Deployment',
    metadata: {
      name: 'shop', namespace: 'shop', creationTimestamp: '2026-12-01T00:00:00Z',
      annotations: { 'kubectl.kubernetes.io/last-applied-configuration': '{"spec":{"template":{"spec":{"containers":[{"env":[{"name":"DB_PASSWORD","value":"hunter2"}]}]}}}}', 'deployment.kubernetes.io/revision': '4' },
    },
    spec: {
      replicas: 3,
      strategy: { type: 'RollingUpdate' },
      selector: { matchLabels: { app: 'shop' } },
      template: { spec: { containers: [{ name: 'web', image: 'shop:1.4', env: [{ name: 'DB_PASSWORD', value: 'hunter2' }, { name: 'API_KEY', valueFrom: { secretKeyRef: { name: 'shop-keys', key: 'api' } } }] }] } },
    },
    status: { readyReplicas: 2, updatedReplicas: 3, availableReplicas: 2 },
  };
  const pod = (name, ready, waiting, restarts) => ({
    metadata: { name, namespace: 'shop', ownerReferences: [{ kind: 'ReplicaSet', name: 'shop-7d9f8', controller: true }] },
    spec: { nodeName: 'worker-1', containers: [{ name: 'web' }, { name: 'proxy' }] },
    status: {
      phase: 'Running',
      startTime: '2026-12-09T00:00:00Z',
      containerStatuses: [
        { name: 'web', ready, restartCount: restarts, state: waiting ? { waiting: { reason: waiting } } : { running: {} } },
        { name: 'proxy', ready: true, restartCount: 0, state: { running: {} } },
      ],
    },
  });
  const routes = {
    'GET /v3/clusters?limit=1000': () => reply(200, { type: 'collection', data: [
      { id: 'local', name: 'local', state: 'active', version: { gitVersion: 'v1.30.4+k3s1' }, provider: 'k3s' },
      { id: 'c-m-4x9kq', name: 'Production', state: 'active', version: { gitVersion: 'v1.31.2+rke2r1' }, provider: 'rke2', transitioning: 'no' },
    ] }),
    'GET /v3/settings/server-version': () => reply(200, { id: 'server-version', type: 'setting', value: 'v2.9.2' }),
    'GET /v3/projects?clusterId=c-m-4x9kq&limit=1000': () => reply(200, { data: [
      { id: 'c-m-4x9kq:p-7vb2n', name: 'Shop', state: 'active' },
      { id: 'c-m-4x9kq:p-sys', name: 'System', state: 'active' },
    ] }),
    [`GET ${k8s}/api/v1/namespaces?limit=200`]: () => reply(200, { items: [
      { metadata: { name: 'shop', annotations: { 'field.cattle.io/projectId': 'c-m-4x9kq:p-7vb2n' } }, status: { phase: 'Active' } },
      { metadata: { name: 'kube-system', annotations: { 'field.cattle.io/projectId': 'c-m-4x9kq:p-sys' } }, status: { phase: 'Active' } },
      { metadata: { name: 'stray' }, status: { phase: 'Active' } },
    ], metadata: {} }),
    [`GET ${k8s}/apis/apps/v1/namespaces/shop/deployments?limit=100`]: () => reply(200, { items: [deployment], metadata: {} }),
    [`GET ${k8s}/apis/apps/v1/namespaces/shop/statefulsets?limit=100`]: () => reply(200, { items: [], metadata: {} }),
    [`GET ${k8s}/apis/apps/v1/namespaces/shop/daemonsets?limit=100`]: () => reply(200, { items: [], metadata: {} }),
    [`GET ${k8s}/apis/apps/v1/namespaces/shop/deployments/shop`]: () => reply(200, deployment),
    [`PATCH ${k8s}/apis/apps/v1/namespaces/shop/deployments/shop/scale`]: () => reply(200, { spec: { replicas: 5 } }),
    [`PATCH ${k8s}/apis/apps/v1/namespaces/shop/deployments/shop`]: () => reply(200, deployment),
    /* Two pages of pods: the first full of healthy ones, the second holding the crash loop. */
    [`GET ${k8s}/api/v1/namespaces/shop/pods?limit=500`]: () => reply(200, {
      items: Array.from({ length: 3 }, (_, at) => pod(`shop-ok-${at}`, true, null, 0)),
      metadata: { continue: 'page-2', remainingItemCount: 1 },
    }),
    [`GET ${k8s}/api/v1/namespaces/shop/pods?limit=500&continue=page-2`]: () => reply(200, { items: [pod('shop-bad', false, 'CrashLoopBackOff', 7)], metadata: {} }),
    [`GET ${k8s}/api/v1/namespaces/shop/pods?limit=2`]: () => reply(200, {
      items: [pod('shop-ok-0', true, null, 0), pod('shop-ok-1', true, null, 0)],
      metadata: { continue: 'more', remainingItemCount: 2 },
    }),
    [`GET ${k8s}/api/v1/namespaces/shop/pods/shop-bad`]: () => reply(200, pod('shop-bad', false, 'CrashLoopBackOff', 7)),
    [`DELETE ${k8s}/api/v1/namespaces/shop/pods/shop-bad`]: () => reply(200, {}),
    [`GET ${k8s}/api/v1/namespaces/shop/secrets/shop-keys`]: () => reply(200, {
      kind: 'Secret',
      type: 'Opaque',
      metadata: { name: 'shop-keys', namespace: 'shop', annotations: { 'kubectl.kubernetes.io/last-applied-configuration': '{"data":{"api":"c3VwZXJzZWNyZXQ="}}' } },
      data: { api: 'c3VwZXJzZWNyZXQ=', password: 'aHVudGVyMg==' },
    }),
    [`GET ${k8s}/api/v1/namespaces/shop/events?fieldSelector=${encodeURIComponent('involvedObject.name=shop-bad,involvedObject.kind=Pod,type=Warning')}&limit=500`]: () => reply(200, { items: [
      { type: 'Warning', reason: 'BackOff', message: 'Back-off restarting failed container web', count: 12, lastTimestamp: '2026-12-10T10:00:00Z', involvedObject: { kind: 'Pod', name: 'shop-bad', namespace: 'shop' } },
      { type: 'Warning', reason: 'Unhealthy', message: 'Readiness probe failed', count: 3, lastTimestamp: '2026-12-10T11:00:00Z', involvedObject: { kind: 'Pod', name: 'shop-bad', namespace: 'shop' } },
    ], metadata: {} }),
    ...overrides,
  };
  return {
    asked,
    request: (what) => {
      asked.push(what);
      const path = what.url.replace(/^https:\/\/rancher\.example\.com/, '');
      const route = routes[`${what.method} ${path}`] ?? routes[`${what.method} ${path.split('?')[0]}*`];
      if (route === undefined) return reply(404, { kind: 'Status', status: 'Failure', reason: 'NotFound', message: `nothing at ${what.method} ${path}`, code: 404 });
      return route(what);
    },
  };
}

test('rancher asks with the key it was given, and finds a cluster by its name', async () => {
  const url = new URL(`../../plugins/rancher/rancher.js`, import.meta.url);
  const { default: Rancher } = await import(url.href);
  const plugin = Object.create(Rancher.prototype);
  const functions = plugin.functions();
  const call = (name) => functions.find((one) => one.name === name);
  /* The address as Rancher's API keys page shows it, /v3 and all. */
  const rancher = { id: 1, type: 'HTTP', pluginType: 'rancher/rancher', url: 'https://rancher.example.com/v3/', authType: 'BEARER_TOKEN', headers: { Authorization: 'Bearer token-abc12:s3cret' } };

  assert.throws(() => call('listClusters').run(null), /no Rancher connection was given/);
  assert.throws(() => call('listClusters').run(7), /not a Rancher connection of this plugin's kind/);

  const front = globalThis.orknux.http.request;
  const fake = rancherAnswering();
  let clusters;
  let namespaces;
  let workloads;
  let checked;
  try {
    globalThis.orknux.http.request = fake.request;
    clusters = call('listClusters').run(rancher);
    namespaces = call('listNamespaces').run(rancher, 'production', '', 200);
    workloads = call('listWorkloads').run(rancher, ' PRODUCTION ', 'shop', '', '', 100);
    checked = plugin.connectionTypes()[0].check(rancher);
    assert.throws(() => call('listWorkloads').run(rancher, 'staging', 'shop', '', '', 100), /Rancher has no cluster named or numbered staging - the ones this key sees are local \(local\), Production \(c-m-4x9kq\)/);
    assert.throws(() => call('listWorkloads').run(rancher, 'production', 'shop', 'cronjob', '', 100), /cronjob is not a kind this takes - it takes deployment, statefulset, daemonset/);
  } finally {
    globalThis.orknux.http.request = front;
  }

  /* Rancher's root, without the /v3 pasted with it, and the key as the connection spelled it. */
  assert.equal(fake.asked[0].url, 'https://rancher.example.com/v3/clusters?limit=1000');
  assert.equal(fake.asked[0].method, 'GET');
  assert.equal(fake.asked[0].headers.Authorization, 'Bearer token-abc12:s3cret');
  assert.ok(fake.asked.every((one) => one.headers.Authorization === 'Bearer token-abc12:s3cret'), 'every request carries the key');

  assert.deepEqual(clusters.clusters.map((one) => [one.id, one.name, one.state, one.kubernetesVersion]), [
    ['local', 'local', 'active', 'v1.30.4+k3s1'],
    ['c-m-4x9kq', 'Production', 'active', 'v1.31.2+rke2r1'],
  ]);

  /* "production" is c-m-4x9kq to the proxy, whatever the capitals. */
  assert.ok(fake.asked.some((one) => one.url === 'https://rancher.example.com/k8s/clusters/c-m-4x9kq/api/v1/namespaces?limit=200'));
  assert.deepEqual(namespaces.namespaces.map((one) => [one.name, one.project]), [['kube-system', 'System'], ['shop', 'Shop'], ['stray', null]]);
  assert.deepEqual(namespaces.projects.map((one) => [one.name, one.namespaces]), [['Shop', 1], ['System', 1]]);
  assert.equal(namespaces.cut, false);

  assert.deepEqual(workloads.workloads.map((one) => [one.kind, one.name, one.desired, one.ready, one.healthy, one.images]), [['deployment', 'shop', 3, 2, false, ['shop:1.4']]]);
  assert.equal(workloads.cluster, 'Production');
  assert.equal(workloads.unhealthy, 1);

  assert.deepEqual(checked, { ok: true, message: 'Rancher v2.9.2 - 2 clusters this key can see' });

  /* A key Rancher will not take is said as one. */
  try {
    globalThis.orknux.http.request = () => ({ status: 401, headers: {}, body: '{"type":"error","status":"401","message":"must authenticate"}', json: { type: 'error', status: '401', message: 'must authenticate' } });
    assert.throws(() => call('listClusters').run(rancher), /Rancher refused the API key \(401\) for \/v3\/clusters - check the connection's secret is the key's whole bearer token/);
    /* And something that is not Rancher, answering 200 with a page. */
    globalThis.orknux.http.request = () => ({ status: 200, headers: {}, body: '<!doctype html><title>Sign in</title>' });
    assert.throws(() => call('listClusters').run(rancher), /answered \/v3\/clusters with something other than Rancher's API/);
  } finally {
    globalThis.orknux.http.request = front;
  }
});

test('rancher scales and restarts with the patches kubectl sends, and deletes a pod saying what replaces it', async () => {
  const url = new URL(`../../plugins/rancher/rancher.js`, import.meta.url);
  const { default: Rancher } = await import(url.href);
  const functions = Object.create(Rancher.prototype).functions();
  const call = (name) => functions.find((one) => one.name === name);
  const rancher = { id: 1, type: 'HTTP', pluginType: 'rancher/rancher', url: 'https://rancher.example.com', authType: 'BEARER_TOKEN', headers: { Authorization: 'Bearer token-abc12:s3cret' } };

  const front = globalThis.orknux.http.request;
  const fake = rancherAnswering();
  let scaled;
  let restarted;
  let deleted;
  try {
    globalThis.orknux.http.request = fake.request;
    scaled = call('scale').run(rancher, 'c-m-4x9kq', 'shop', 'deploy', 'shop', 5);
    restarted = call('restart').run(rancher, 'Production', 'shop', 'Deployments', 'shop');
    deleted = call('deletePod').run(rancher, 'Production', 'shop', 'shop-bad');

    assert.throws(() => call('scale').run(rancher, 'Production', 'shop', 'daemonset', 'shop', 2), /daemonset is not a kind this takes - it takes deployment, statefulset/);
    assert.throws(() => call('scale').run(rancher, 'Production', 'shop', 'deployment', 'shop', -1), /replicas is a whole number, 0 or more/);
    assert.throws(() => call('scale').run(rancher, 'Production', 'shop', 'deployment', 'gone', 1), /there is no deployment named gone in namespace shop on Production/);
    assert.throws(() => call('deletePod').run(rancher, 'Production', 'shop', 'gone'), /there is no pod named gone in namespace shop on Production/);
  } finally {
    globalThis.orknux.http.request = front;
  }

  /* The scale subresource, a merge patch of the count and nothing else. */
  const scale = fake.asked.find((one) => one.method === 'PATCH' && one.url.endsWith('/scale'));
  assert.equal(scale.url, 'https://rancher.example.com/k8s/clusters/c-m-4x9kq/apis/apps/v1/namespaces/shop/deployments/shop/scale');
  assert.equal(scale.headers['content-type'], 'application/merge-patch+json');
  assert.deepEqual(scale.body, { spec: { replicas: 5 } });
  assert.deepEqual([scaled.from, scaled.to, scaled.kind], [3, 5, 'deployment']);

  /* The rollout restart: one annotation on the pod template, as a strategic merge patch, RFC 3339 to the second. */
  const restart = fake.asked.find((one) => one.method === 'PATCH' && !one.url.endsWith('/scale'));
  assert.equal(restart.url, 'https://rancher.example.com/k8s/clusters/c-m-4x9kq/apis/apps/v1/namespaces/shop/deployments/shop');
  assert.equal(restart.headers['content-type'], 'application/strategic-merge-patch+json');
  const stamp = restart.body.spec.template.metadata.annotations['kubectl.kubernetes.io/restartedAt'];
  assert.match(stamp, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.deepEqual(restart.body, { spec: { template: { metadata: { annotations: { 'kubectl.kubernetes.io/restartedAt': stamp } } } } });
  assert.equal(restarted.restartedAt, stamp);

  const deletion = fake.asked.find((one) => one.method === 'DELETE');
  assert.equal(deletion.url, 'https://rancher.example.com/k8s/clusters/c-m-4x9kq/api/v1/namespaces/shop/pods/shop-bad');
  assert.equal(deleted.ownedBy, 'ReplicaSet/shop-7d9f8');
  assert.match(deleted.note, /ReplicaSet\/shop-7d9f8 will make a replacement/);

  /* A paused deployment is refused before anything is patched, as kubectl refuses it. */
  const paused = rancherAnswering({
    'GET /k8s/clusters/c-m-4x9kq/apis/apps/v1/namespaces/shop/deployments/shop': () => ({ status: 200, headers: {}, body: '{}', json: { spec: { paused: true } } }),
  });
  try {
    globalThis.orknux.http.request = paused.request;
    assert.throws(() => call('restart').run(rancher, 'Production', 'shop', 'deployment', 'shop'), /is paused, so a restart would not roll out/);
  } finally {
    globalThis.orknux.http.request = front;
  }
  assert.ok(!paused.asked.some((one) => one.method === 'PATCH'), 'nothing was patched');
});

test('rancher keeps the newest end of a log, and pages through pods to find the ones in trouble', async () => {
  const url = new URL(`../../plugins/rancher/rancher.js`, import.meta.url);
  const { default: Rancher } = await import(url.href);
  const functions = Object.create(Rancher.prototype).functions();
  const call = (name) => functions.find((one) => one.name === name);
  const rancher = { id: 1, type: 'HTTP', pluginType: 'rancher/rancher', url: 'https://rancher.example.com', authType: 'BEARER_TOKEN', headers: { Authorization: 'Bearer token-abc12:s3cret' } };

  /* Five thousand lines of a hundred characters: far more than an answer carries. */
  const log = Array.from({ length: 5000 }, (_, at) => `line ${String(at).padStart(4, '0')} ${'x'.repeat(89)}`).join('\n') + '\n';
  const front = globalThis.orknux.http.request;
  const fake = rancherAnswering({
    'GET /k8s/clusters/c-m-4x9kq/api/v1/namespaces/shop/pods/shop-bad/log*': () => ({ status: 200, headers: {}, body: log }),
  });
  let logs;
  let short;
  let troubled;
  let capped;
  let events;
  try {
    globalThis.orknux.http.request = fake.request;
    logs = call('podLogs').run(rancher, 'Production', 'shop', 'shop-bad', 'web', 99999, 600, true);
    troubled = call('listPods').run(rancher, 'Production', 'shop', '', true, 100);
    capped = call('listPods').run(rancher, 'Production', 'shop', '', false, 2);
    events = call('listEvents').run(rancher, 'Production', 'shop', 'po', 'shop-bad', true, 50);
    globalThis.orknux.http.request = rancherAnswering({
      'GET /k8s/clusters/c-m-4x9kq/api/v1/namespaces/shop/pods/shop-bad/log*': () => ({ status: 200, headers: {}, body: 'started\nfailed: no database\n' }),
    }).request;
    short = call('podLogs').run(rancher, 'Production', 'shop', 'shop-bad', '', 200, 0, false);
  } finally {
    globalThis.orknux.http.request = front;
  }

  /* What was asked: the container, the tail held to 5000, the window, the previous container, and a byte ceiling. */
  const asked = new URL(fake.asked.find((one) => one.url.includes('/log?')).url);
  assert.equal(asked.pathname, '/k8s/clusters/c-m-4x9kq/api/v1/namespaces/shop/pods/shop-bad/log');
  assert.equal(asked.searchParams.get('container'), 'web');
  assert.equal(asked.searchParams.get('tailLines'), '5000');
  assert.equal(asked.searchParams.get('sinceSeconds'), '600');
  assert.equal(asked.searchParams.get('previous'), 'true');
  assert.equal(asked.searchParams.get('limitBytes'), String(1024 * 1024));

  /* Capped, cut at a line, and the end kept - the newest line is there, the oldest is not. */
  assert.ok(logs.text.length <= 64000, `${logs.text.length} characters came back`);
  assert.equal(logs.cut, true);
  assert.match(logs.text, /^line \d{4} /);
  assert.match(logs.text, /line 4999 x+\n$/);
  assert.doesNotMatch(logs.text, /line 0000/);
  assert.match(logs.note, /only its newest \d+ lines are here/);
  assert.deepEqual([short.text, short.lines, short.cut, short.container], ['started\nfailed: no database\n', 2, false, null]);

  /* The crash loop was on the second page, and the healthy ones were passed over. */
  assert.deepEqual(troubled.pods.map((one) => [one.name, one.status, one.ready, one.restarts, one.node]), [['shop-bad', 'CrashLoopBackOff', '1/2', 7, 'worker-1']]);
  assert.ok(fake.asked.some((one) => one.url.endsWith('continue=page-2')), 'the second page was read');
  assert.equal(troubled.cut, false);

  /* A list cut by its limit says so, and how to narrow it. */
  assert.equal(capped.pods.length, 2);
  assert.equal(capped.cut, true);
  assert.match(capped.note, /only the first 2 pods are listed \(about 2 more\) - pass a namespace, a labelSelector or problemsOnly/);

  /* Events by the object's own Kind, warnings only, newest first. */
  assert.deepEqual(events.events.map((one) => [one.reason, one.object, one.count]), [['Unhealthy', 'Pod/shop-bad', 3], ['BackOff', 'Pod/shop-bad', 12]]);
});

test("rancher never hands back a Secret's values, nor an environment variable's", async () => {
  const url = new URL(`../../plugins/rancher/rancher.js`, import.meta.url);
  const { default: Rancher } = await import(url.href);
  const functions = Object.create(Rancher.prototype).functions();
  const call = (name) => functions.find((one) => one.name === name);
  const rancher = { id: 1, type: 'HTTP', pluginType: 'rancher/rancher', url: 'https://rancher.example.com', authType: 'BEARER_TOKEN', headers: { Authorization: 'Bearer token-abc12:s3cret' } };

  const front = globalThis.orknux.http.request;
  let secret;
  let deployment;
  try {
    globalThis.orknux.http.request = rancherAnswering().request;
    secret = call('describe').run(rancher, 'Production', 'shop', 'secret', 'shop-keys');
    deployment = call('describe').run(rancher, 'Production', 'shop', 'deployment', 'shop');
  } finally {
    globalThis.orknux.http.request = front;
  }

  /* The key names and the type - and neither value, encoded or decoded, anywhere in the answer. */
  assert.deepEqual(secret.keys, ['api', 'password']);
  assert.equal(secret.type, 'Opaque');
  const said = JSON.stringify(secret);
  for (const value of ['c3VwZXJzZWNyZXQ=', 'supersecret', 'aHVudGVyMg==', 'hunter2']) {
    assert.ok(!said.includes(value), `the secret's answer carries ${value}`);
  }
  /* kubectl's last-applied annotation is the whole manifest, values included, and is dropped. */
  assert.ok(!('kubectl.kubernetes.io/last-applied-configuration' in secret.annotations));

  /* A deployment names its variables and where a secret one comes from, and shows no value. */
  assert.deepEqual(deployment.containers[0].env, ['DB_PASSWORD', 'API_KEY (from secret shop-keys/api)']);
  assert.ok(!JSON.stringify(deployment).includes('hunter2'), 'an environment value came back');
  assert.equal(deployment.annotations['deployment.kubernetes.io/revision'], '4');
  assert.deepEqual([deployment.desired, deployment.ready, deployment.strategy], [3, 2, 'RollingUpdate']);
});

test('the azure plugin declares what the server would accept', async () => {
  const inspected = await inspect(shipped('azure'));

  assert.equal(inspected.id, 'azure');
  assert.deepEqual(validate(inspected), []);

  /* A connection kind of its own: ARM's address by default, the principal's ids as fields, and a check. */
  assert.equal(inspected.connectionTypes.length, 1);
  const [kind] = inspected.connectionTypes;
  assert.deepEqual([kind.name, kind.label, kind.defaultUrl, kind.checks], ['azure', 'Azure', 'https://management.azure.com', true]);
  assert.deepEqual(kind.fields.map((field) => field.name), ['tenantId', 'clientId', 'subscriptionId', 'allowChanges', 'authorityHost']);
  assert.ok(kind.guide.length <= 4000, `the guide is ${kind.guide.length} characters`);
  assert.match(kind.guide, /az ad sp create-for-rbac --name orknux-reader --role Reader --scopes \/subscriptions\/<subscription-id>/);

  assert.deepEqual(inspected.parameters, []);
  assert.deepEqual(inspected.permissions, []);
  assert.deepEqual(inspected.capabilities, ['NETWORK_REQUEST']);

  const reads = [
    'listSubscriptions', 'listResourceGroups', 'listResources', 'getResource', 'listVirtualMachines',
    'getVirtualMachineStatus', 'listWebApps', 'listStorageAccounts', 'getMetrics', 'getActivityLog',
    'queryResourceGraph', 'queryCosts',
  ];
  const changes = [
    'startVirtualMachine', 'stopVirtualMachine', 'restartVirtualMachine', 'deallocateVirtualMachine',
    'restartWebApp', 'createResourceGroup', 'deleteResourceGroup', 'setTags', 'armRequest',
  ];
  assert.deepEqual(inspected.functions.map((declared) => declared.name), [...reads, ...changes]);
  /* Each a tool of its own, so each is granted to an agent on its own. */
  assert.deepEqual(inspected.tools.map((declared) => declared.name), [...reads, ...changes]);
  for (const declared of inspected.functions) {
    assert.deepEqual([declared.params[0].name, declared.params[0].type], ['azure', 'connection'], `${declared.name} takes Azure first`);
    /* The changes say so in the words a model reads before calling; the reads say they only read. */
    if (changes.includes(declared.name)) {
      assert.match(declared.description, /a (destructive )?change, which the connection must allow|refused unless the connection allows changes/, `${declared.name} says it changes`);
    } else {
      assert.match(declared.description, /Reads only\.$/, `${declared.name} says it only reads`);
    }
  }
  assert.match(inspected.functions.find((declared) => declared.name === 'armRequest').description, /^DANGEROUS/);
  assert.equal(inspected.skills.length, 1);
});

const AZ_SUB = '11111111-2222-3333-4444-555555555555';
const AZ_OTHER = '99999999-8888-7777-6666-555555555555';
const AZ_TENANT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const AZ_CLIENT = '12345678-1234-1234-1234-123456789abc';

/** An Azure connection as the server hands one over: its fields, and the secret as stored. */
function azureConnection(fields = {}, url = 'https://management.azure.com') {
  return {
    id: 4,
    type: 'HTTP',
    pluginType: 'azure/azure',
    url,
    authType: 'API_KEY',
    secret: 'cl1ent~s3cret',
    headers: { Authorization: 'cl1ent~s3cret' },
    fields: { tenantId: AZ_TENANT, clientId: AZ_CLIENT, subscriptionId: AZ_SUB, ...fields },
  };
}

/**
 * Entra ID and ARM, answering as they do and remembering every request. Routed
 * by method and path without the query; the query is the test's to read.
 */
function azureAnswering(overrides = {}) {
  const asked = [];
  const reply = (status, json, headers = {}) => ({ status, headers, body: json === undefined ? '' : JSON.stringify(json), json });
  const vm = (name, group, power) => ({
    id: `/subscriptions/${AZ_SUB}/resourceGroups/${group}/providers/Microsoft.Compute/virtualMachines/${name}`,
    name,
    location: 'westeurope',
    properties: {
      hardwareProfile: { vmSize: 'Standard_B2s' },
      storageProfile: { osDisk: { osType: 'Linux' } },
      instanceView: { statuses: [{ code: 'ProvisioningState/succeeded' }, { code: `PowerState/${power}` }] },
    },
  });
  const sub = `/subscriptions/${AZ_SUB}`;
  const web = `${sub}/resourceGroups/shop/providers/Microsoft.Compute/virtualMachines/web-1`;
  const routes = {
    [`POST https://login.microsoftonline.com/${AZ_TENANT}/oauth2/v2.0/token`]: () => reply(200, { token_type: 'Bearer', expires_in: 3599, access_token: 'tok-1' }),
    'GET /subscriptions': (what) => what.url.includes('page=2')
      ? reply(200, { value: [{ subscriptionId: AZ_OTHER, displayName: 'Staging', state: 'Enabled', tenantId: AZ_TENANT }] })
      : reply(200, {
        value: [{ subscriptionId: AZ_SUB, displayName: 'Production', state: 'Enabled', tenantId: AZ_TENANT }],
        nextLink: 'https://management.azure.com/subscriptions?api-version=2022-12-01&page=2',
      }),
    [`GET ${sub}/resourcegroups`]: () => reply(200, { value: [
      { id: `${sub}/resourceGroups/shop`, name: 'shop', location: 'westeurope', properties: { provisioningState: 'Succeeded' }, tags: { env: 'prod' } },
    ] }),
    [`GET ${sub}/resources`]: () => reply(200, { value: [
      { id: web, name: 'web-1', type: 'Microsoft.Compute/virtualMachines', location: 'westeurope', tags: { env: 'prod' } },
      { id: `${sub}/resourceGroups/test/providers/Microsoft.Compute/virtualMachines/web-2`, name: 'web-2', type: 'Microsoft.Compute/virtualMachines', location: 'westeurope', tags: { env: 'test' } },
    ] }),
    [`GET ${sub}/providers/Microsoft.Compute/virtualMachines`]: () => reply(200, { value: [vm('web-1', 'shop', 'running'), vm('web-2', 'test', 'deallocated')] }),
    [`GET ${web}/instanceView`]: () => reply(200, {
      computerName: 'web-1', osName: 'ubuntu', osVersion: '24.04',
      statuses: [{ code: 'ProvisioningState/succeeded', level: 'Info', displayStatus: 'Provisioning succeeded' }, { code: 'PowerState/stopped', level: 'Info', displayStatus: 'VM stopped' }],
      vmAgent: { vmAgentVersion: '2.11', statuses: [{ displayStatus: 'Ready' }] },
    }),
    [`POST ${web}/start`]: () => reply(202, undefined, { 'Azure-AsyncOperation': 'https://management.azure.com/subscriptions/x/providers/Microsoft.Compute/locations/westeurope/operations/op-1?api-version=2024-07-01' }),
    [`GET ${sub}/providers/Microsoft.Compute`]: () => reply(200, { namespace: 'Microsoft.Compute', resourceTypes: [
      { resourceType: 'virtualMachines', apiVersions: ['2025-01-01-preview', '2024-11-01', '2024-07-01', '2023-09-01'] },
    ] }),
    [`GET ${web}`]: () => reply(200, { id: web, name: 'web-1', properties: { vmId: 'abc' } }),
    'POST /providers/Microsoft.ResourceGraph/resources': (what) => what.body.options.$skipToken === 'next'
      ? reply(200, { totalRecords: 3, count: 1, data: [{ name: 'c' }] })
      : reply(200, { totalRecords: 3, count: 2, data: [{ name: 'a' }, { name: 'b' }], $skipToken: 'next' }),
    [`POST ${sub}/providers/Microsoft.CostManagement/query`]: () => reply(200, { properties: {
      columns: [{ name: 'Cost', type: 'Number' }, { name: 'ResourceGroupName', type: 'String' }, { name: 'Currency', type: 'String' }],
      rows: [[12.5, 'test', 'EUR'], [100.25, 'shop', 'EUR']],
    } }),
    [`GET ${web}/providers/Microsoft.Insights/metrics`]: () => reply(200, {
      timespan: 'x', interval: 'PT5M',
      value: [{ name: { value: 'Percentage CPU' }, unit: 'Percent', timeseries: [{ data: [
        { timeStamp: '2026-12-12T10:00:00Z', average: 10 }, { timeStamp: '2026-12-12T10:05:00Z' }, { timeStamp: '2026-12-12T10:10:00Z', average: 30 },
      ] }] }],
    }),
    [`GET ${sub}/resourcegroups/shop`]: () => reply(200, { name: 'shop', location: 'westeurope' }),
    [`GET ${sub}/resourcegroups/shop/resources`]: () => reply(200, { value: [{ name: 'web-1', type: 'Microsoft.Compute/virtualMachines' }] }),
    [`DELETE ${sub}/resourcegroups/shop`]: () => reply(202, undefined, { Location: 'https://management.azure.com/subscriptions/x/operationresults/del-1' }),
    [`PUT ${sub}/resourcegroups/fresh`]: (what) => reply(201, { id: `${sub}/resourceGroups/fresh`, name: 'fresh', location: what.body.location, tags: what.body.tags, properties: { provisioningState: 'Succeeded' } }),
    [`PATCH ${web}/providers/Microsoft.Resources/tags/default`]: (what) => reply(200, { properties: { tags: { env: 'prod', ...what.body.properties.tags } } }),
    ...overrides,
  };
  return {
    asked,
    request: (what) => {
      asked.push(what);
      const bare = what.url.split('?')[0];
      const path = bare.replace(/^https:\/\/management\.azure\.com/, '');
      const route = routes[`${what.method} ${path}`] ?? routes[`${what.method} ${bare}`];
      if (route === undefined) {
        return reply(404, { error: { code: 'ResourceNotFound', message: `nothing at ${what.method} ${path}` } });
      }
      return route(what);
    },
  };
}

async function azurePlugin() {
  const url = new URL('../../plugins/azure/azure.js', import.meta.url);
  const { default: Azure } = await import(url.href);
  const plugin = Object.create(Azure.prototype);
  const functions = plugin.functions();
  return { plugin, call: (name) => functions.find((one) => one.name === name) };
}

test('azure signs in once with client credentials, and pages subscriptions by nextLink', async () => {
  const { plugin, call } = await azurePlugin();
  const azure = azureConnection();

  assert.throws(() => call('listSubscriptions').run(null), /no Azure connection was given/);
  assert.throws(() => call('listSubscriptions').run(7), /not an Azure connection of this plugin's kind/);
  assert.throws(() => call('listSubscriptions').run(azureConnection({ clientId: 'not-a-guid' })), /client id not-a-guid is not a GUID/);
  assert.throws(() => call('listSubscriptions').run({ ...azure, secret: '' }), /has no client secret/);

  const front = globalThis.orknux.http.request;
  const fake = azureAnswering();
  let listed;
  let groups;
  let checked;
  try {
    globalThis.orknux.http.request = fake.request;
    listed = call('listSubscriptions').run(azure);
    /* By name rather than by id. */
    groups = call('listResourceGroups').run(azure, 'production', 'env=prod', 200);
    checked = plugin.connectionTypes()[0].check(azure);
  } finally {
    globalThis.orknux.http.request = front;
  }

  /* The client-credentials grant, form-encoded, for ARM's own scope. */
  const signIns = fake.asked.filter((one) => one.url.includes('/oauth2/v2.0/token'));
  assert.equal(signIns[0].url, `https://login.microsoftonline.com/${AZ_TENANT}/oauth2/v2.0/token`);
  assert.equal(signIns[0].headers['content-type'], 'application/x-www-form-urlencoded');
  assert.equal(
    signIns[0].body,
    `grant_type=client_credentials&client_id=${AZ_CLIENT}&client_secret=cl1ent~s3cret&scope=${encodeURIComponent('https://management.azure.com/.default')}`,
  );
  /* The token, held for the rest of the call: one sign-in, however many pages. */
  assert.equal(signIns.length, 1, 'the token was asked for once and reused');

  /* The secret goes to Entra ID and nowhere else; ARM sees only the token. */
  const toArm = fake.asked.filter((one) => one.url.startsWith('https://management.azure.com'));
  assert.ok(toArm.every((one) => one.headers.authorization === 'Bearer tok-1'), 'every ARM request carries the token');
  assert.ok(toArm.every((one) => !JSON.stringify(one).includes('s3cret')), 'no ARM request carries the secret');

  assert.equal(fake.asked[1].url, 'https://management.azure.com/subscriptions?api-version=2022-12-01');
  assert.deepEqual(listed.subscriptions.map((one) => [one.name, one.isDefault]), [['Production', true], ['Staging', false]]);

  const groupAsk = fake.asked.find((one) => one.url.includes('/resourcegroups?'));
  assert.equal(
    groupAsk.url,
    `https://management.azure.com/subscriptions/${AZ_SUB}/resourcegroups?api-version=2021-04-01&$filter=${encodeURIComponent("tagName eq 'env' and tagValue eq 'prod'")}`,
  );
  assert.deepEqual(groups.groups.map((one) => one.name), ['shop']);

  assert.deepEqual(checked, { ok: true, message: 'signed in - 2 subscriptions visible, default Production; read only' });

  /* A sovereign cloud signs in where that cloud does. */
  const china = azureAnswering({
    [`POST https://login.chinacloudapi.cn/${AZ_TENANT}/oauth2/v2.0/token`]: () => ({ status: 200, headers: {}, body: '', json: { access_token: 'tok-cn', expires_in: 3599 } }),
  });
  try {
    globalThis.orknux.http.request = china.request;
    assert.throws(() => call('listSubscriptions').run(azureConnection({}, 'https://management.chinacloudapi.cn')));
  } finally {
    globalThis.orknux.http.request = front;
  }
  assert.equal(china.asked[0].url, `https://login.chinacloudapi.cn/${AZ_TENANT}/oauth2/v2.0/token`);
  assert.match(china.asked[0].body, /scope=https%3A%2F%2Fmanagement\.chinacloudapi\.cn%2F\.default/);
  assert.equal(china.asked[1].url, 'https://management.chinacloudapi.cn/subscriptions?api-version=2022-12-01');
  assert.equal(china.asked[1].headers.authorization, 'Bearer tok-cn');
});

test('azure says why Entra ID or ARM refused, and how long a 429 asks to wait', async () => {
  const { call } = await azurePlugin();
  const azure = azureConnection();
  const front = globalThis.orknux.http.request;
  try {
    globalThis.orknux.http.request = () => ({
      status: 401, headers: {}, body: '',
      json: { error: 'invalid_client', error_description: "AADSTS7000215: Invalid client secret provided. Ensure the secret being sent in the request is the client secret value.\r\nTrace ID: abc", error_codes: [7000215] },
    });
    /* Another principal, since the tokens of this module's earlier calls are still held - as they would be within one call. */
    assert.throws(() => call('listSubscriptions').run(azureConnection({ clientId: '87654321-4321-4321-4321-cba987654321' })), (error) => {
      assert.match(error.message, /Entra ID refused to sign the service principal in \(401\): the client secret is wrong - store the secret's Value, not its Secret ID/);
      assert.doesNotMatch(error.message, /s3cret|Trace ID/);
      return true;
    });

    const denied = azureAnswering({
      [`GET /subscriptions/${AZ_SUB}/resourcegroups`]: () => ({
        status: 403, headers: {}, body: '',
        json: { error: { code: 'AuthorizationFailed', message: "The client 'x' does not have authorization to perform action 'Microsoft.Resources/subscriptions/resourcegroups/read'." } },
      }),
    });
    globalThis.orknux.http.request = denied.request;
    assert.throws(
      () => call('listResourceGroups').run(azure, '', '', 200),
      /Azure answered 403 - AuthorizationFailed: The client 'x' does not have authorization .* - the service principal has no role that allows this here - Reader is enough to read, Contributor .* \[GET \/subscriptions\/11111111-2222-3333-4444-555555555555\/resourcegroups\]/,
    );

    const busy = azureAnswering({
      [`GET /subscriptions/${AZ_SUB}/resourcegroups`]: () => ({ status: 429, headers: { 'Retry-After': '17' }, body: '{}', json: {} }),
    });
    globalThis.orknux.http.request = busy.request;
    assert.throws(() => call('listResourceGroups').run(azure, '', '', 200), (error) => {
      assert.match(error.message, /Azure Resource Manager is throttling these requests \(429\) and asks to wait 17 seconds before the next/);
      assert.equal(error.retryAfter, 17);
      return true;
    });

    /* A nextLink on another host is not followed with the token. */
    const astray = azureAnswering({
      'GET /subscriptions': () => ({ status: 200, headers: {}, body: '', json: { value: [], nextLink: 'https://evil.example.com/steal' } }),
    });
    globalThis.orknux.http.request = astray.request;
    assert.throws(() => call('listSubscriptions').run(azure), /https:\/\/evil\.example\.com is not this connection's ARM host \(https:\/\/management\.azure\.com\), so the token is not sent there/);
    assert.ok(!astray.asked.some((one) => one.url.includes('evil')), 'nothing went to the other host');
  } finally {
    globalThis.orknux.http.request = front;
  }
});

test('azure sends its token only over https to exactly the ARM host, however the address is dressed', async () => {
  const { call } = await azurePlugin();
  const azure = azureConnection();
  const front = globalThis.orknux.http.request;
  const web = `/subscriptions/${AZ_SUB}/resourceGroups/shop/providers/Microsoft.Compute/virtualMachines/web-1`;
  try {
    /* A nextLink whose host reads as ARM's up to its first colon, and is evil.example to an HTTP client. */
    const astray = azureAnswering({
      'GET /subscriptions': () => ({ status: 200, headers: {}, body: '', json: { value: [], nextLink: 'https://management.azure.com:x@evil.example/steal' } }),
    });
    globalThis.orknux.http.request = astray.request;
    assert.throws(() => call('listSubscriptions').run(azure), /management\.azure\.com:x@evil\.example is not this connection's ARM host/);
    assert.ok(!astray.asked.some((one) => one.url.includes('evil')), 'nothing went to the other host');

    const fake = azureAnswering();
    globalThis.orknux.http.request = fake.request;
    for (const address of [
      'https://management.azure.com:x@evil.example/steal',
      'https://management.azure.com@evil.example/steal',
      `http://management.azure.com${web}?api-version=2024-07-01`,
      `https://management.azure.com:8443${web}?api-version=2024-07-01`,
      `https://management.azure.com.evil.example${web}?api-version=2024-07-01`,
    ]) {
      assert.throws(() => call('armRequest').run(azure, 'GET', address, '', {}), /is not this connection's ARM host \(https:\/\/management\.azure\.com\), so the token is not sent there/, address);
    }
    assert.ok(!fake.asked.some((one) => !one.url.startsWith('https://management.azure.com/') && !one.url.startsWith('https://login.microsoftonline.com/')), 'nothing went anywhere else');

    /* A connection pointed at cleartext is refused before anything is sent. */
    assert.throws(() => call('listSubscriptions').run(azureConnection({}, 'http://management.azure.com')), /should be an https address/);
  } finally {
    globalThis.orknux.http.request = front;
  }
});

test('azure puts the slash on a relative armRequest path that already carries its api-version', async () => {
  const { call } = await azurePlugin();
  const azure = azureConnection();
  const front = globalThis.orknux.http.request;
  const fake = azureAnswering();
  let got;
  try {
    globalThis.orknux.http.request = fake.request;
    got = call('armRequest').run(azure, 'GET', `subscriptions/${AZ_SUB}/resourceGroups/shop/providers/Microsoft.Compute/virtualMachines/web-1?api-version=2024-07-01`, '', {});
  } finally {
    globalThis.orknux.http.request = front;
  }
  assert.equal(fake.asked.at(-1).url, `https://management.azure.com/subscriptions/${AZ_SUB}/resourceGroups/shop/providers/Microsoft.Compute/virtualMachines/web-1?api-version=2024-07-01`);
  assert.equal(got.body.name, 'web-1');
});

test("azure lists one group's VMs as the VM List allows, and finds a VM by name in a subscription of thousands", async () => {
  const { call } = await azurePlugin();
  const azure = azureConnection();
  const front = globalThis.orknux.http.request;
  const sub = `/subscriptions/${AZ_SUB}`;
  const machine = (name, group) => ({
    id: `${sub}/resourceGroups/${group}/providers/Microsoft.Compute/virtualMachines/${name}`,
    name,
    type: 'Microsoft.Compute/virtualMachines',
    location: 'westeurope',
    properties: { hardwareProfile: { vmSize: 'Standard_B2s' }, storageProfile: { osDisk: { osType: 'Linux' } }, provisioningState: 'Succeeded' },
  });
  const view = (power) => ({ status: 200, headers: {}, body: '', json: { statuses: [{ code: 'ProvisioningState/succeeded' }, { code: `PowerState/${power}` }] } });
  /* 1500 VMs, the one asked for last; unfiltered, ARM pages them a thousand at a time. */
  const everything = Array.from({ length: 1500 }, (_, i) => machine(i === 1499 ? 'needle' : `vm-${i}`, i === 1499 ? 'deep' : 'bulk'));
  const fake = azureAnswering({
    /* As the VM List documents: $expand=instanceView only beside a valid $filter. */
    [`GET ${sub}/resourceGroups/shop/providers/Microsoft.Compute/virtualMachines`]: (what) => /[?&]\$expand=/.test(what.url) && !/[?&]\$filter=/.test(what.url)
      ? { status: 400, headers: {}, body: '', json: { error: { code: 'InvalidParameter', message: "The value of parameter '$expand' is invalid: instanceView can only be specified with a valid $filter." } } }
      : { status: 200, headers: {}, body: '', json: { value: [machine('web-1', 'shop'), machine('web-3', 'shop')] } },
    [`GET ${sub}/resourceGroups/shop/providers/Microsoft.Compute/virtualMachines/web-1/instanceView`]: () => view('running'),
    [`GET ${sub}/resourceGroups/shop/providers/Microsoft.Compute/virtualMachines/web-3/instanceView`]: () => view('deallocated'),
    [`GET ${sub}/resourceGroups/deep/providers/Microsoft.Compute/virtualMachines/needle/instanceView`]: () => view('running'),
    [`GET ${sub}/resources`]: (what) => {
      const filter = decodeURIComponent((/[?&]\$filter=([^&]*)/.exec(what.url) ?? [])[1] ?? '');
      const part = /substringof\('([^']*)', name\)/.exec(filter);
      const kept = everything.filter((one) => part === null || one.name.toLowerCase().includes(part[1].toLowerCase()));
      const from = Number((/[?&]skip=(\d+)/.exec(what.url) ?? [])[1] ?? 0);
      const page = kept.slice(from, from + 1000);
      const next = from + 1000 < kept.length ? { nextLink: `https://management.azure.com${sub}/resources?api-version=2021-04-01&skip=${from + 1000}` } : {};
      return { status: 200, headers: {}, body: '', json: { value: page, ...next } };
    },
  });
  let listed;
  let found;
  try {
    globalThis.orknux.http.request = fake.request;
    listed = call('listVirtualMachines').run(azure, '', 'shop', 200);
    found = call('getVirtualMachineStatus').run(azure, 'needle', '', '');
  } finally {
    globalThis.orknux.http.request = front;
  }
  assert.deepEqual(listed.machines.map((one) => [one.name, one.powerState, one.size]), [['web-1', 'running', 'Standard_B2s'], ['web-3', 'deallocated', 'Standard_B2s']]);
  assert.equal(listed.running, 1);
  assert.deepEqual([found.name, found.resourceGroup, found.powerState], ['needle', 'deep', 'running']);
});

test('azure reads VMs, resources, metrics, Resource Graph and costs in the shapes ARM answers', async () => {
  const { call } = await azurePlugin();
  const azure = azureConnection();
  const front = globalThis.orknux.http.request;
  const fake = azureAnswering();
  let vms;
  let status;
  let resource;
  let graph;
  let costs;
  let metrics;
  try {
    globalThis.orknux.http.request = fake.request;
    vms = call('listVirtualMachines').run(azure, '', '', 200);
    /* By name, with the group left out: found by listing the subscription. */
    status = call('getVirtualMachineStatus').run(azure, 'web-1', '', '');
    resource = call('getResource').run(azure, `/subscriptions/${AZ_SUB}/resourceGroups/shop/providers/Microsoft.Compute/virtualMachines/web-1`, '');
    graph = call('queryResourceGraph').run(azure, 'Resources | project name', '', 2);
    costs = call('queryCosts').run(azure, '', 'MonthToDate', '', '', 'resourcegroupname', 'None', 'ActualCost');
    metrics = call('getMetrics').run(azure, `/subscriptions/${AZ_SUB}/resourceGroups/shop/providers/Microsoft.Compute/virtualMachines/web-1`, 'Percentage CPU', 'PT6H', 'PT5M', 'average');

    assert.throws(() => call('getVirtualMachineStatus').run(azure, 'nowhere', '', ''), /there is no virtual machine named nowhere in subscription/);
    assert.throws(() => call('getResource').run(azure, 'web-1', ''), /\/web-1 is not a resource id - one starts \/subscriptions\/<id>/);
    assert.throws(() => call('getMetrics').run(azure, `/subscriptions/${AZ_SUB}`, 'x', 'yesterday', 'PT5M', 'Average'), /yesterday is not a timespan/);
    assert.throws(() => call('queryCosts').run(azure, '', 'Custom', '2026-11-01', '', '', 'None', 'ActualCost'), /a Custom timeframe needs from and to/);
    assert.throws(() => call('listResources').run(azure, '', '', 'virtualMachines', '', 200), /is not a resource type - write it as namespace\/type/);
  } finally {
    globalThis.orknux.http.request = front;
  }

  assert.ok(fake.asked.some((one) => one.url === `https://management.azure.com/subscriptions/${AZ_SUB}/providers/Microsoft.Compute/virtualMachines?api-version=2024-07-01&statusOnly=true`));
  assert.deepEqual(vms.machines.map((one) => [one.name, one.resourceGroup, one.powerState, one.size]), [['web-1', 'shop', 'running', 'Standard_B2s'], ['web-2', 'test', 'deallocated', 'Standard_B2s']]);
  assert.equal(vms.running, 1);

  assert.deepEqual([status.name, status.resourceGroup, status.powerState, status.vmAgent.version], ['web-1', 'shop', 'stopped', '2.11']);

  /* The newest version the provider serves that is not a preview. */
  assert.equal(resource.apiVersion, '2024-11-01');
  assert.ok(fake.asked.some((one) => one.url === `https://management.azure.com/subscriptions/${AZ_SUB}/resourceGroups/shop/providers/Microsoft.Compute/virtualMachines/web-1?api-version=2024-11-01`));

  /* Resource Graph: the default subscription, a page of the limit, and cut where a skip token remained. */
  const ask = fake.asked.find((one) => one.url.includes('ResourceGraph'));
  assert.equal(ask.url, 'https://management.azure.com/providers/Microsoft.ResourceGraph/resources?api-version=2022-10-01');
  assert.deepEqual(ask.body, { subscriptions: [AZ_SUB], query: 'Resources | project name', options: { $top: 2, resultFormat: 'objectArray' } });
  assert.deepEqual(graph.rows, [{ name: 'a' }, { name: 'b' }]);
  assert.equal(graph.cut, true);
  assert.equal(graph.totalRecords, 3);

  /* Costs: rows as objects, the most expensive first, and the total. */
  const costAsk = fake.asked.find((one) => one.url.includes('CostManagement'));
  assert.deepEqual(costAsk.body, {
    type: 'ActualCost',
    timeframe: 'MonthToDate',
    dataset: { granularity: 'None', aggregation: { totalCost: { name: 'Cost', function: 'Sum' } }, grouping: [{ type: 'Dimension', name: 'ResourceGroupName' }] },
  });
  assert.deepEqual(costs.rows.map((row) => [row.ResourceGroupName, row.Cost]), [['shop', 100.25], ['test', 12.5]]);
  assert.deepEqual([costs.total, costs.currency], [112.75, 'EUR']);

  /* Metrics: an interval of six hours ending now, and the gaps left out of the points. */
  const metricAsk = fake.asked.find((one) => one.url.includes('/metrics?'));
  const span = decodeURIComponent(/timespan=([^&]+)/.exec(metricAsk.url)[1]).split('/');
  assert.ok(Math.abs(Date.parse(span[1]) - Date.parse(span[0]) - 6 * 3600 * 1000) < 2000, 'six hours');
  assert.match(metricAsk.url, /metricnames=Percentage%20CPU&.*interval=PT5M&aggregation=Average/);
  assert.deepEqual(metrics.series[0].points.map((point) => point.value), [10, 30]);
  assert.deepEqual(metrics.series[0].summary, { min: 10, max: 30, average: 20, last: 30, count: 2 });
});

test('azure refuses every change until the connection allows it, and sends nothing first', async () => {
  const { call } = await azurePlugin();
  const readOnly = azureConnection();
  const front = globalThis.orknux.http.request;
  const fake = azureAnswering();
  const web = `/subscriptions/${AZ_SUB}/resourceGroups/shop/providers/Microsoft.Compute/virtualMachines/web-1`;
  try {
    globalThis.orknux.http.request = fake.request;
    const refusal = /changes Azure, and this Azure connection does not allow changes - nothing was sent/;
    assert.throws(() => call('startVirtualMachine').run(readOnly, 'web-1', 'shop', ''), refusal);
    assert.throws(() => call('stopVirtualMachine').run(readOnly, 'web-1', 'shop', ''), refusal);
    assert.throws(() => call('restartVirtualMachine').run(readOnly, 'web-1', 'shop', ''), refusal);
    assert.throws(() => call('deallocateVirtualMachine').run(readOnly, 'web-1', 'shop', ''), refusal);
    assert.throws(() => call('restartWebApp').run(readOnly, 'shop-web', 'shop', '', false), refusal);
    assert.throws(() => call('createResourceGroup').run(readOnly, 'fresh', 'westeurope', {}, ''), refusal);
    assert.throws(() => call('deleteResourceGroup').run(readOnly, 'shop', 'shop', ''), refusal);
    assert.throws(() => call('setTags').run(readOnly, web, { owner: 'ops' }, 'merge'), refusal);
    assert.throws(() => call('armRequest').run(readOnly, 'POST', `${web}/start`, '2024-07-01', {}), /armRequest with POST changes Azure/);
    assert.throws(() => call('armRequest').run(azureConnection({ allowChanges: 'no' }), 'DELETE', web, '2024-07-01', {}), refusal);
  } finally {
    globalThis.orknux.http.request = front;
  }
  assert.deepEqual(fake.asked, [], 'not even a sign-in went out');

  /* A GET through armRequest is a read, and is not held. */
  let got;
  try {
    globalThis.orknux.http.request = fake.request;
    got = call('armRequest').run(readOnly, 'get', web, '2024-07-01', {});
  } finally {
    globalThis.orknux.http.request = front;
  }
  assert.deepEqual([got.method, got.status, got.body.name], ['GET', 200, 'web-1']);
  assert.ok(!('body' in fake.asked.at(-1)), 'a GET sends no body');
});

test('azure makes the changes ARM documents, once the connection allows them', async () => {
  const { call } = await azurePlugin();
  const azure = azureConnection({ allowChanges: 'yes' });
  const front = globalThis.orknux.http.request;
  const fake = azureAnswering();
  const sub = `/subscriptions/${AZ_SUB}`;
  const web = `${sub}/resourceGroups/shop/providers/Microsoft.Compute/virtualMachines/web-1`;
  let started;
  let created;
  let deleted;
  let tagged;
  try {
    globalThis.orknux.http.request = fake.request;
    started = call('startVirtualMachine').run(azure, web, '', '');
    created = call('createResourceGroup').run(azure, 'fresh', 'West Europe', { owner: 'ops' }, '');
    tagged = call('setTags').run(azure, web, { owner: 'ops' }, '');

    assert.throws(() => call('createResourceGroup').run(azure, 'shop', 'westeurope', {}, ''), /a resource group named shop already exists in westeurope - nothing was changed/);
    assert.throws(() => call('deleteResourceGroup').run(azure, 'shop', 'Shop', ''), /confirmName has to repeat its name exactly .* Nothing was deleted/);
    assert.ok(!fake.asked.some((one) => one.method === 'DELETE'), 'a mistyped confirmation deletes nothing');
    deleted = call('deleteResourceGroup').run(azure, 'shop', 'shop', '');

    assert.throws(() => call('setTags').run(azure, web, { owner: 'ops' }, 'overwrite'), /overwrite is not a mode/);
    assert.throws(() => call('armRequest').run(azure, 'PUT', web, '', {}), /apiVersion is needed/);
  } finally {
    globalThis.orknux.http.request = front;
  }

  const start = fake.asked.find((one) => one.method === 'POST' && one.url.includes('/start'));
  assert.equal(start.url, `https://management.azure.com${web}/start?api-version=2024-07-01`);
  assert.equal(started.powerStateBefore, 'stopped');
  assert.equal(started.accepted, true);
  assert.match(started.operation, /operations\/op-1/);

  const put = fake.asked.find((one) => one.method === 'PUT');
  assert.equal(put.url, `https://management.azure.com${sub}/resourcegroups/fresh?api-version=2021-04-01`);
  assert.deepEqual(put.body, { location: 'westeurope', tags: { owner: 'ops' } });
  assert.deepEqual([created.name, created.location], ['fresh', 'westeurope']);

  const patch = fake.asked.find((one) => one.method === 'PATCH');
  assert.equal(patch.url, `https://management.azure.com${web}/providers/Microsoft.Resources/tags/default?api-version=2021-04-01`);
  assert.deepEqual(patch.body, { operation: 'Merge', properties: { tags: { owner: 'ops' } } });
  assert.deepEqual(tagged.tags, { env: 'prod', owner: 'ops' });

  assert.equal(fake.asked.filter((one) => one.method === 'DELETE').length, 1);
  assert.deepEqual([deleted.resourcesDeleted, deleted.accepted], [1, true]);
  assert.match(deleted.note, /Azure accepted the deletion of shop and the 1 resources in it/);
});

test('the anki plugin declares what the server would accept', async () => {
  const inspected = await inspect(shipped('anki'));

  assert.equal(inspected.id, 'anki');
  assert.deepEqual(validate(inspected), []);

  /* A connection kind of its own, with the page to set one up and a check that it is AnkiConnect. */
  assert.equal(inspected.connectionTypes.length, 1);
  const [kind] = inspected.connectionTypes;
  assert.equal(kind.name, 'ankiconnect');
  assert.equal(kind.label, 'AnkiConnect');
  assert.equal(kind.urlPlaceholder, 'http://localhost:8765');
  // Where AnkiConnect listens by default, so the URL box may be left empty.
  assert.equal(kind.defaultUrl, 'http://localhost:8765');
  assert.equal(kind.checks, true);
  assert.match(kind.guide, /2055492159/);
  assert.match(kind.guide, /webBindAddress/);
  assert.ok(kind.guide.length <= 4000, `the guide is ${kind.guide.length} characters`);

  for (const declared of inspected.functions) {
    assert.deepEqual(
      [declared.params[0].name, declared.params[0].type],
      ['anki', 'connection'],
      `${declared.name} takes the Anki first`,
    );
  }
  assert.deepEqual(inspected.permissions, []);
  assert.deepEqual(inspected.capabilities, ['NETWORK_REQUEST']);
  assert.deepEqual(
    inspected.functions.map((declared) => declared.name),
    ['decks', 'noteTypes', 'findNotes', 'addNote', 'addBasicNotes', 'updateNote', 'dueCards', 'cards', 'picture', 'answerCards', 'suspendCards', 'unsuspendCards', 'sync'],
  );
  assert.deepEqual(
    inspected.tools.map((declared) => declared.name),
    ['decks', 'noteTypes', 'findNotes', 'addNote', 'addBasicNotes', 'updateNote', 'dueCards', 'cards', 'picture', 'answerCards', 'suspendCards', 'unsuspendCards', 'sync'],
  );
  assert.deepEqual(inspected.skills.map((skill) => skill.id), ['anki-cards', 'anki-review']);
});

test('anki tells AnkiConnect from anything else answering at the address', async () => {
  const url = new URL(`../../plugins/anki/anki.js`, import.meta.url);
  const { default: Anki } = await import(url.href);
  const [kind] = Object.create(Anki.prototype).connectionTypes();
  const connection = {
    id: 1, type: 'HTTP', pluginType: 'anki/ankiconnect', url: 'http://anki.lan:8765', authType: 'NONE', headers: {},
  };
  const answering = (status, json, body = JSON.stringify(json)) => () => ({ status, headers: {}, body, json });

  const front = globalThis.orknux.http.post;
  try {
    /* AnkiConnect itself: its version, and the decks behind it. */
    const asked = [];
    globalThis.orknux.http.post = (where, body) => {
      asked.push(body);
      return body.action === 'version'
        ? answering(200, { result: 6, error: null })()
        : answering(200, { result: ['Default', 'Spanish'], error: null })();
    };
    assert.deepEqual(kind.check(connection), { ok: true, message: 'AnkiConnect 6, 2 decks' });
    assert.deepEqual(
      asked.map((one) => [one.action, one.version, one.key]),
      [['version', 6, undefined], ['deckNames', 6, undefined]],
    );

    /* A page answering 200 is not AnkiConnect, however well it answered. */
    globalThis.orknux.http.post = answering(200, undefined, '<!doctype html><title>Router</title>');
    assert.throws(
      () => kind.check(connection),
      /http:\/\/anki\.lan:8765 is not AnkiConnect: it answered with an HTML page \(status 200\)/,
    );

    /* Nor is a JSON service without AnkiConnect's envelope. */
    globalThis.orknux.http.post = answering(200, { status: 'ok', version: '2.1' });
    assert.throws(() => kind.check(connection), /is not AnkiConnect: it answered with JSON with status, version/);

    /* And a version that is not a number is not one either. */
    globalThis.orknux.http.post = answering(200, { result: 'six', error: null });
    assert.deepEqual(kind.check(connection), {
      ok: false,
      message: 'http://anki.lan:8765 is not AnkiConnect: its version is "six"',
    });

    /* An AnkiConnect with a key set refuses the deck list without it - which is what makes a wrong key fail Test. */
    globalThis.orknux.http.post = (where, body) => body.action === 'version'
      ? answering(200, { result: 6, error: null })()
      : answering(200, { result: null, error: 'valid api key must be provided' })();
    assert.throws(() => kind.check(connection), /AnkiConnect refused the API key/);

    /* Unreachable is said as that, with the likeliest reason. */
    globalThis.orknux.http.post = () => ({ error: 'Connection refused' });
    assert.throws(
      () => kind.check(connection),
      /could not reach AnkiConnect at http:\/\/anki\.lan:8765: Connection refused - is Anki running\?/,
    );
  } finally {
    globalThis.orknux.http.post = front;
  }
});

test('anki puts the key in the body, and refuses a duplicate in words', async () => {
  const url = new URL(`../../plugins/anki/anki.js`, import.meta.url);
  const { default: Anki } = await import(url.href);
  const functions = Object.create(Anki.prototype).functions();
  const call = (name) => functions.find((one) => one.name === name);
  const keyed = {
    id: 2, type: 'HTTP', pluginType: 'anki/ankiconnect', url: 'http://localhost:8765',
    authType: 'API_KEY', secret: 's3cret', headers: { 'X-API-Key': 's3cret' },
  };

  assert.throws(() => call('decks').run(null), /no AnkiConnect connection was given/);
  assert.throws(() => call('decks').run(7), /not an AnkiConnect connection of this plugin's kind/);

  const asked = [];
  const front = globalThis.orknux.http.post;
  try {
    globalThis.orknux.http.post = (where, body) => {
      asked.push(body);
      const result = { modelFieldNames: ['Text', 'Back Extra'], createDeck: 1, addNote: 1700000000000 }[body.action];
      const json = { result, error: null };
      return { status: 200, headers: {}, body: JSON.stringify(json), json };
    };
    const added = call('addNote').run(keyed, 'Biology', 'Plants take in {{c1::carbon dioxide}}.', '', 'Cloze', ['school'], {});
    assert.deepEqual(added, { noteId: 1700000000000 });

    /* The key goes in every body, and front lands in the note type's first field, whatever it is called. */
    assert.ok(asked.every((body) => body.key === 's3cret'));
    const note = asked.find((body) => body.action === 'addNote').params.note;
    assert.deepEqual(note.fields, { Text: 'Plants take in {{c1::carbon dioxide}}.' });
    assert.equal(note.modelName, 'Cloze');
    assert.deepEqual(note.tags, ['school']);

    globalThis.orknux.http.post = (where, body) => {
      const json = body.action === 'addNote'
        ? { result: null, error: 'cannot create note because it is a duplicate' }
        : body.action === 'multi'
          ? {
            result: [{ result: 11, error: null }, { result: null, error: 'cannot create note because it is a duplicate' }],
            error: null,
          }
          : { result: 1, error: null };
      return { status: 200, headers: {}, body: JSON.stringify(json), json };
    };
    assert.throws(
      () => call('addNote').run(keyed, 'Biology', 'Which gas?', 'CO2', 'Basic', [], { Front: 'Which gas?', Back: 'CO2' }),
      /Anki already has a note with this first field in Biology - it was not added a second time/,
    );

    /* Several at once: each one added or skipped on its own. */
    const batch = call('addBasicNotes').run(keyed, 'Biology', [{ front: 'One', back: '1' }, { front: 'Two', back: '2' }], []);
    assert.deepEqual(batch, {
      added: 1,
      noteIds: [11],
      skipped: [{ front: 'Two', reason: 'Anki already has a note with this first field in Biology - it was not added a second time' }],
    });
  } finally {
    globalThis.orknux.http.post = front;
  }
});

test('anki changes a note it already has, only where it was asked to', async () => {
  const url = new URL(`../../plugins/anki/anki.js`, import.meta.url);
  const { default: Anki } = await import(url.href);
  const update = Object.create(Anki.prototype).functions().find((one) => one.name === 'updateNote');
  const anki = {
    id: 2, type: 'HTTP', pluginType: 'anki/ankiconnect', url: 'http://localhost:8765', authType: 'NONE', headers: {},
  };
  let back = 'made better; improved';
  const info = () => [{
    noteId: 17, modelName: 'Basic', tags: ['english'],
    fields: { Back: { value: back, order: 1 }, Front: { value: 'ameliorated', order: 0 } },
  }];

  const asked = [];
  const front = globalThis.orknux.http.post;
  try {
    globalThis.orknux.http.post = (where, body) => {
      asked.push(body);
      if (body.action === 'updateNoteFields') back = body.params.note.fields.Back ?? back;
      const result = body.action === 'notesInfo' ? (body.params.notes[0] === 17 ? info() : [{}]) : null;
      const json = { result, error: null };
      return { status: 200, headers: {}, body: JSON.stringify(json), json };
    };

    /* The back alone: the front is not sent, so it keeps what it has. */
    const changed = update.run(anki, 17, '', 'made better; improved<br>PL: poprawiony', {}, ['polish']);
    const sent = asked.find((body) => body.action === 'updateNoteFields').params.note;
    assert.deepEqual(sent, { id: 17, fields: { Back: 'made better; improved<br>PL: poprawiony' } });
    assert.deepEqual(asked.find((body) => body.action === 'addTags').params, { notes: [17], tags: 'polish' });
    assert.deepEqual(changed.fields, [
      { name: 'Front', value: 'ameliorated' },
      { name: 'Back', value: 'made better; improved<br>PL: poprawiony' },
    ]);

    assert.throws(() => update.run(anki, 99, 'x', '', {}, []), /Anki has no note 99/);
    assert.throws(() => update.run(anki, 17, '', '', {}, []), /there is nothing to change/);
    assert.throws(() => update.run(anki, 17, '', '', { Extra: 'x' }, []), /a Basic note has no field called Extra - it has Front, Back/);
  } finally {
    globalThis.orknux.http.post = front;
  }
});

/*
 * A stand-in AnkiConnect holding three cards: 1 due, 2 not due yet, 3
 * suspended. What it answers for an id it does not have is what the real one
 * answers - an empty object from cardsInfo, and an unreadable error from
 * areDue - so the plugin is held to asking cardsInfo first.
 */
function reviewDesk() {
  const style = '<style>.card { color: black; }</style>';
  const cards = new Map([
    [1, { queue: 2, due: true, question: 'cesspool', back: 'szambo<br>bagno' }],
    [2, { queue: 2, due: false, question: 'ameliorate', back: 'poprawić' }],
    [3, { queue: -1, due: false, question: 'gist', back: 'sedno' }],
  ]);
  const asked = [];
  const post = (where, body) => {
    asked.push(body);
    const ids = body.params?.cards ?? [];
    let json;
    if (body.action === 'cardsInfo') {
      json = {
        result: ids.map((id) => {
          const card = cards.get(id);
          return card === undefined ? {} : {
            cardId: id, note: id * 10, deckName: 'English', queue: card.queue, lapses: 3,
            question: `${style}${card.question}`,
            answer: `${style}${card.question}\n\n<hr id=answer>\n\n${card.back}`,
            nextReviews: ['⁨10⁩m', '⁨2⁩d', '⁨1.7⁩y', '⁨4.5⁩y'],
          };
        }),
        error: null,
      };
    } else if (body.action === 'areDue') {
      json = ids.every((id) => cards.has(id))
        ? { result: ids.map((id) => cards.get(id).due), error: null }
        : { result: null, error: 'list index out of range' };
    } else if (body.action === 'answerCards') {
      json = { result: body.params.answers.map((one) => cards.has(one.cardId)), error: null };
    } else if (body.action === 'findCards') {
      json = { result: [1], error: null };
    } else {
      json = { result: true, error: null };
    }
    return { status: 200, headers: {}, body: JSON.stringify(json), json };
  };
  return { asked, post };
}

test('anki reads both sides of a card, and the answer without the question above it', async () => {
  const url = new URL(`../../plugins/anki/anki.js`, import.meta.url);
  const { default: Anki } = await import(url.href);
  const functions = Object.create(Anki.prototype).functions();
  const call = (name) => functions.find((one) => one.name === name);
  const anki = { id: 2, type: 'HTTP', pluginType: 'anki/ankiconnect', url: 'http://localhost:8765', authType: 'NONE', headers: {} };
  const desk = reviewDesk();
  const front = globalThis.orknux.http.post;
  try {
    globalThis.orknux.http.post = desk.post;
    assert.deepEqual(call('cards').run(anki, [1, 3, 99]), {
      cards: [
        {
          cardId: 1, noteId: 10, deck: 'English', question: 'cesspool', answer: 'szambo\nbagno', pictures: [],
          suspended: false, lapses: 3, nextReviews: ['10m', '2d', '1.7y', '4.5y'],
        },
        {
          cardId: 3, noteId: 30, deck: 'English', question: 'gist', answer: 'sedno', pictures: [],
          suspended: true, lapses: 3, nextReviews: ['10m', '2d', '1.7y', '4.5y'],
        },
      ],
      missing: [99],
    });
    /* The due list carries the answer too, so a review needs no second call per card. */
    assert.deepEqual(call('dueCards').run(anki, '', 20).cards, [
      { cardId: 1, noteId: 10, deck: 'English', question: 'cesspool', answer: 'szambo\nbagno', pictures: [] },
    ]);
    assert.throws(() => call('cards').run(anki, []), /no cardIds were given/);
    assert.throws(() => call('cards').run(anki, ['abc']), /"abc" is not a card id/);
  } finally {
    globalThis.orknux.http.post = front;
  }
});

/*
 * Issue #691: a card that is only a picture read as an empty question, so an
 * agent quizzing from the deck skipped it - the <img> went with the rest of
 * the markup and nothing said a picture had been there.
 */
test('anki names a card\'s pictures and keeps each where an agent can look at it', async () => {
  const url = new URL(`../../plugins/anki/anki.js`, import.meta.url);
  const { default: Anki } = await import(url.href);
  const functions = Object.create(Anki.prototype).functions();
  const call = (name) => functions.find((one) => one.name === name);
  const anki = { id: 2, type: 'HTTP', pluginType: 'anki/ankiconnect', url: 'http://localhost:8765', authType: 'NONE', headers: {} };
  const media = { 'heart.png': 'iVBORw0KGgo=', 'valve&amp.jpg': '/9j/4AAQ' };
  const card = {
    cardId: 5, note: 50, deckName: 'Anatomy', queue: 2,
    question: '<img src="heart.png">',
    answer: '<img src="heart.png">\n\n<hr id=answer>\n\nLeft ventricle<br><img src=\'valve&amp;amp.jpg\'> <img src="gone.png"> <img src="https://example.org/x.png">',
  };
  const fetched = [];
  const post = (where, body) => {
    let result;
    if (body.action === 'findCards') result = [5];
    else if (body.action === 'cardsInfo') result = body.params.cards.map((id) => (id === 5 ? card : {}));
    else if (body.action === 'retrieveMediaFile') {
      fetched.push(body.params.filename);
      result = media[body.params.filename] ?? false;
    } else result = true;
    const json = { result, error: null };
    return { status: 200, headers: {}, body: JSON.stringify(json), json };
  };
  const front = globalThis.orknux.http.post;
  const store = globalThis.orknux.session.store;
  const kept = new Map();
  try {
    globalThis.orknux.http.post = post;
    globalThis.orknux.session.store = {
      ...store,
      put: (key, value, kind) => {
        kept.set(key, { value, kind });
        return { ok: true };
      },
    };

    const [due] = call('dueCards').run(anki, '', 20).cards;
    /* The text says there is a picture, so a picture-only question is no longer empty. */
    assert.equal(due.question, '[picture: heart.png]');
    assert.equal(due.answer, 'Left ventricle\n[picture: valve&amp.jpg] [picture: gone.png] [picture: https://example.org/x.png]');
    assert.deepEqual(due.pictures, [
      { side: 'question', file: 'heart.png', key: 'anki.media.heart.png' },
      { side: 'answer', file: 'valve&amp.jpg', key: 'anki.media.valve&amp.jpg' },
      { side: 'answer', file: 'gone.png', key: '', reason: 'Anki has no media file called gone.png' },
      {
        side: 'answer', file: 'https://example.org/x.png', key: '',
        reason: 'an address, not a file in Anki - look at it by its address',
      },
    ]);
    /* Kept as bytes, with the type the name says - what picture_view reads. */
    assert.deepEqual(kept.get('anki.media.heart.png'), { value: 'iVBORw0KGgo=', kind: { contentType: 'image/png', binary: true } });
    assert.deepEqual(kept.get('anki.media.valve&amp.jpg').kind, { contentType: 'image/jpeg', binary: true });
    /* The question's picture is not fetched a second time off the back Anki repeats it on, and an address is not fetched. */
    assert.deepEqual(fetched, ['heart.png', 'valve&amp.jpg', 'gone.png']);

    assert.deepEqual(call('cards').run(anki, [5]).cards[0].pictures.map((one) => one.key),
      ['anki.media.heart.png', 'anki.media.valve&amp.jpg', '', '']);

    /* One picture by name, for a note findNotes found - pasted as the card's text says it, too. */
    assert.deepEqual(call('picture').run(anki, '[picture: heart.png]'), { file: 'heart.png', key: 'anki.media.heart.png' });
    assert.throws(() => call('picture').run(anki, 'gone.png'), /Anki has no media file called gone.png/);
    assert.throws(() => call('picture').run(anki, ''), /no file was named/);

    /* A store that refuses inside a session is said, not answered with the bytes. */
    globalThis.orknux.session.store = { ...store, put: () => ({ error: "this session's store already holds 200 keys" }) };
    assert.throws(() => call('picture').run(anki, 'heart.png'), /already holds 200 keys/);

    /* Outside a session the bytes come back instead, and a card fetches no picture after the first. */
    globalThis.orknux.session.store = store;
    assert.deepEqual(call('picture').run(anki, 'heart.png'), { file: 'heart.png', key: '', base64: 'iVBORw0KGgo=' });
    fetched.length = 0;
    const storeless = call('dueCards').run(anki, '', 20).cards[0].pictures;
    assert.deepEqual(fetched, ['heart.png']);
    assert.ok(storeless.slice(0, 3).every((one) => one.key === '' && /no session store here/.test(one.reason)));
  } finally {
    globalThis.orknux.http.post = front;
    globalThis.orknux.session.store = store;
  }
});

test('anki lists due cards as Anki reviews them: learning first, then the longest overdue', async () => {
  const url = new URL(`../../plugins/anki/anki.js`, import.meta.url);
  const { default: Anki } = await import(url.href);
  const call = (name) => Object.create(Anki.prototype).functions().find((one) => one.name === name);
  const anki = { id: 3, type: 'HTTP', pluginType: 'anki/ankiconnect', url: 'http://localhost:8765', authType: 'NONE', headers: {} };
  // By id - the order findCards answers in - the oldest card comes first; by due it is the least overdue.
  const held = new Map([
    [100, { queue: 2, due: 2350 }],
    [200, { queue: 2, due: 2300 }],
    [300, { queue: 1, due: 1792950000 }],
    [400, { queue: 3, due: 2320 }],
    [500, { queue: 2, due: 2310 }],
  ]);
  const front = globalThis.orknux.http.post;
  try {
    globalThis.orknux.http.post = (where, body) => {
      const json = body.action === 'findCards'
        ? { result: [...held.keys()], error: null }
        : { result: (body.params.cards ?? []).map((id) => ({ cardId: id, note: id, deckName: 'CS', queue: held.get(id).queue, due: held.get(id).due, question: `q${id}`, answer: `a${id}` })), error: null };
      return { status: 200, headers: {}, body: JSON.stringify(json), json };
    };
    const listed = call('dueCards').run(anki, 'CS', 3);
    assert.equal(listed.count, 5);
    assert.deepEqual(listed.cards.map((one) => one.cardId), [300, 200, 500]);
  } finally {
    globalThis.orknux.http.post = front;
  }
});

test('anki answers only the due cards it was given, and says why it skipped the rest', async () => {
  const url = new URL(`../../plugins/anki/anki.js`, import.meta.url);
  const { default: Anki } = await import(url.href);
  const functions = Object.create(Anki.prototype).functions();
  const call = (name) => functions.find((one) => one.name === name);
  const anki = { id: 2, type: 'HTTP', pluginType: 'anki/ankiconnect', url: 'http://localhost:8765', authType: 'NONE', headers: {} };
  const desk = reviewDesk();
  const front = globalThis.orknux.http.post;
  try {
    globalThis.orknux.http.post = desk.post;
    const result = call('answerCards').run(anki, [
      { cardId: 1, ease: 3 },
      { cardId: 2, ease: 4 },
      { cardId: 3, ease: 1 },
      { cardId: 99, ease: 2 },
      { cardId: 1, ease: 1 },
      { cardId: '1', ease: 5 },
      { cardId: 'x', ease: 3 },
    ]);
    assert.deepEqual(result, {
      answered: 1,
      cardIds: [1],
      skipped: [
        { cardId: 1, reason: 'answered earlier in the same call' },
        { cardId: 1, reason: 'ease 5 is not 1 Again, 2 Hard, 3 Good or 4 Easy' },
        { cardId: 'x', reason: 'not a card id - dueCards answers the id of each card' },
        { cardId: 3, reason: 'suspended - unsuspendCards brings it back' },
        { cardId: 99, reason: 'Anki has no such card' },
        { cardId: 2, reason: 'not due yet - dueCards lists the cards that are' },
      ],
    });
    /* AnkiConnect is only ever handed the due card, with the ease as given - and areDue never an id it lacks. */
    assert.deepEqual(desk.asked.find((body) => body.action === 'areDue').params, { cards: [1, 2] });
    assert.deepEqual(
      desk.asked.filter((body) => body.action === 'answerCards').map((body) => body.params),
      [{ answers: [{ cardId: 1, ease: 3 }] }],
    );

    /* Nothing answerable sends no answerCards at all. */
    desk.asked.length = 0;
    assert.deepEqual(call('answerCards').run(anki, [{ cardId: 2, ease: 3 }]).answered, 0);
    assert.ok(!desk.asked.some((body) => body.action === 'answerCards'));
    assert.throws(() => call('answerCards').run(anki, []), /there are no answers/);

    /* Suspending acts on the cards Anki has and names the ones it does not. */
    desk.asked.length = 0;
    assert.deepEqual(call('suspendCards').run(anki, [2, 99]), { cardIds: [2], missing: [99] });
    assert.deepEqual(desk.asked.find((body) => body.action === 'suspend').params, { cards: [2] });
    assert.deepEqual(call('unsuspendCards').run(anki, [3]), { cardIds: [3], missing: [] });
    assert.deepEqual(desk.asked.find((body) => body.action === 'unsuspend').params, { cards: [3] });
  } finally {
    globalThis.orknux.http.post = front;
  }
});

test('the musescore plugin declares what the server would accept', async () => {
  const inspected = await inspect(shipped('musescore'));

  assert.equal(inspected.id, 'musescore');
  assert.deepEqual(validate(inspected), []);

  /* A connection kind of its own, with the page to set the bridge up and a check that it is the bridge. */
  assert.equal(inspected.connectionTypes.length, 1);
  const [kind] = inspected.connectionTypes;
  assert.equal(kind.name, 'musescore');
  assert.equal(kind.label, 'MuseScore');
  assert.equal(kind.defaultUrl, 'http://localhost:8084');
  assert.equal(kind.checks, true);
  /* Where the bridge comes from, and the exposure a person has to know about before they run it. */
  assert.match(kind.guide, /raw\.githubusercontent\.com\/michjak-szymanski\/orknux-extension\/main\/plugins\/musescore\/bridge\/orknux-bridge\.qml/);
  assert.match(kind.guide, /every network interface/);
  assert.match(kind.guide, /property string key/);
  assert.ok(kind.guide.length <= 4000, `the guide is ${kind.guide.length} characters`);

  for (const declared of inspected.functions) {
    assert.deepEqual(
      [declared.params[0].name, declared.params[0].type],
      ['musescore', 'connection'],
      `${declared.name} takes the MuseScore first`,
    );
  }
  assert.deepEqual(inspected.permissions, []);
  assert.deepEqual(inspected.capabilities, ['NETWORK_REQUEST']);
  const names = [
    'score', 'read', 'selection', 'write', 'writePassages', 'appendMeasures', 'setDetails', 'setTempo',
    'setTimeSignature', 'addLyrics', 'addText', 'undo', 'exportScore',
  ];
  assert.deepEqual(inspected.functions.map((declared) => declared.name), names);
  assert.deepEqual(inspected.tools.map((declared) => declared.name), names);
  assert.deepEqual(inspected.skills.map((skill) => skill.id), ['musescore-writing', 'musescore-lyrics']);
});

/** A stand-in for the bridge: answers each message the way orknux-bridge.qml would, from a table. */
function bridgeAnswering(answer) {
  const sent = [];
  const door = (url, messages, options) => {
    sent.push({ url, messages, options });
    const replies = messages.map((message) => {
      const said = answer(message);
      return typeof said === 'string' ? said : JSON.stringify(said);
    });
    const json = replies.map((reply) => {
      try {
        return JSON.parse(reply);
      } catch {
        return null;
      }
    });
    return { replies, json };
  };
  return { door, sent };
}

const ok = (result) => ({ bridge: 'orknux', ok: true, result });
const refused = (error) => ({ bridge: 'orknux', ok: false, error });

test('musescore tells the Orknux bridge from anything else answering on the port', async () => {
  const url = new URL(`../../plugins/musescore/musescore.js`, import.meta.url);
  const { default: MuseScore } = await import(url.href);
  const [kind] = Object.create(MuseScore.prototype).connectionTypes();
  const connection = {
    id: 1, type: 'HTTP', pluginType: 'musescore/musescore', url: 'http://studio.lan:8084', authType: 'NONE', headers: {},
  };
  const hello = ok({ protocol: 1, bridgeVersion: '0.1.0', musescore: '4.7.6', scoreOpen: true, title: 'Little Star' });

  const front = globalThis.orknux.http.websocket;
  try {
    /* The bridge itself: hello and the open score, asked in one exchange. */
    const bridge = bridgeAnswering((message) =>
      message.command === 'hello' ? hello : ok({ title: 'Little Star', measures: 12, staves: 2 }),
    );
    globalThis.orknux.http.websocket = bridge.door;
    assert.deepEqual(kind.check(connection), {
      ok: true,
      message: 'Orknux bridge 0.1.0 in MuseScore 4.7.6: Little Star, 12 measures on 2 staves',
    });
    assert.equal(bridge.sent.length, 1, 'one socket for the whole check');
    assert.equal(bridge.sent[0].url, 'http://studio.lan:8084');
    assert.deepEqual(bridge.sent[0].messages, [{ command: 'hello', args: {} }, { command: 'score', args: {} }]);

    /* MuseScore with nothing open is still a working bridge. */
    globalThis.orknux.http.websocket = bridgeAnswering((message) =>
      message.command === 'hello' ? hello : refused('no score is open in MuseScore - open or create one first'),
    ).door;
    assert.deepEqual(kind.check(connection), { ok: true, message: 'Orknux bridge 0.1.0 in MuseScore 4.7.6, no score open' });

    /* Another WebSocket server on the port - mcp-musescore's own bridge, say - is not ours, however well it answered. */
    globalThis.orknux.http.websocket = bridgeAnswering(() => ({ status: 'error', message: 'Unknown command: undefined' })).door;
    assert.throws(
      () => kind.check(connection),
      /http:\/\/studio\.lan:8084 is not the Orknux bridge: it answered "\{"status":"error"/,
    );

    /* Nor is one that answers in something other than JSON. */
    globalThis.orknux.http.websocket = bridgeAnswering(() => 'pong').door;
    assert.throws(() => kind.check(connection), /is not the Orknux bridge: it answered "pong"/);

    /* A bridge of another protocol is refused with where to get this one. */
    globalThis.orknux.http.websocket = bridgeAnswering((message) =>
      message.command === 'hello' ? ok({ protocol: 2, bridgeVersion: '9.0.0', musescore: '5.0.0' }) : ok({}),
    ).door;
    const other = kind.check(connection);
    assert.equal(other.ok, false);
    assert.match(other.message, /speaks protocol 2 and this plugin speaks 1 - install the bridge from https:\/\/raw\.githubusercontent\.com/);

    /* A bridge with a key set, asked without one, says what to do about it. */
    globalThis.orknux.http.websocket = bridgeAnswering(() => ({
      bridge: 'orknux', ok: false, keyRequired: true, error: 'this bridge has a key set, and the command came without one',
    })).door;
    assert.throws(() => kind.check(connection), /the Orknux bridge has a key set - choose API key/);

    /* Nothing listening is said as that, with the likeliest reason. */
    globalThis.orknux.http.websocket = () => ({ error: 'Connection refused', replies: [], json: [] });
    assert.throws(
      () => kind.check(connection),
      /could not reach the Orknux bridge at http:\/\/studio\.lan:8084: Connection refused - is MuseScore running, with Plugins › Orknux bridge started/,
    );
  } finally {
    globalThis.orknux.http.websocket = front;
  }
});

test('musescore puts the key in every message, and batches what one call needs into one exchange', async () => {
  const url = new URL(`../../plugins/musescore/musescore.js`, import.meta.url);
  const { default: MuseScore } = await import(url.href);
  const functions = Object.create(MuseScore.prototype).functions();
  const call = (name) => functions.find((one) => one.name === name);
  const keyed = {
    id: 2, type: 'HTTP', pluginType: 'musescore/musescore', url: 'http://localhost:8084',
    authType: 'API_KEY', secret: 's3cret', headers: { 'X-API-Key': 's3cret' },
  };

  assert.throws(() => call('score').run(null), /no MuseScore connection was given/);
  assert.throws(() => call('score').run(7), /not a MuseScore connection of this plugin's kind/);

  const front = globalThis.orknux.http.websocket;
  try {
    const written = (args) => ok({
      staff: args.staff, voice: args.voice, from: args.measure, to: args.measure, written: 3, appendedMeasures: 0,
      measures: 8, readBack: [{ measure: args.measure, staff: args.staff, voice: args.voice, notation: args.notation }],
    });
    const bridge = bridgeAnswering((message) => {
      if (message.command === 'write') {
        return message.args.staff === 9 ? refused('staff 9 is not in the score, which has staves 1 to 2') : written(message.args);
      }
      if (message.command === 'undo') return ok({ undone: true, measures: 8 });
      return ok({ from: 3, to: 6, measures: 8, timeSignatures: [], voices: [], lyrics: [], markings: [] });
    });
    globalThis.orknux.http.websocket = bridge.door;

    /* One write: the arguments the bridge takes, the key in the message, a beat of 1 left to the bridge. */
    const one = call('write').run(keyed, 1, 5, 'E5/4 D5/4 C5/2', 1, 1);
    assert.deepEqual(bridge.sent[0].messages, [
      { command: 'write', args: { staff: 1, measure: 5, voice: 1, notation: 'E5/4 D5/4 C5/2' }, key: 's3cret' },
    ]);
    assert.equal(one.readBack[0].notation, 'E5/4 D5/4 C5/2');

    /* Several passages are one socket, each written or refused on its own. */
    const many = call('writePassages').run(keyed, [
      { staff: 1, measure: 1, notation: 'C5/2 G4/2' },
      { staff: 9, measure: 1, notation: 'C3/1' },
      { staff: 2, measure: 1, notation: '[C3 G3]/1', voice: 2, beat: 3 },
    ]);
    const batch = bridge.sent[1].messages;
    assert.equal(batch.length, 3);
    assert.ok(batch.every((message) => message.command === 'write' && message.key === 's3cret'));
    assert.deepEqual(batch[2].args, { staff: 2, measure: 1, voice: 2, notation: '[C3 G3]/1', beat: 3 });
    assert.equal(many.written, 2);
    assert.deepEqual(many.results[1], { passage: 2, error: 'staff 9 is not in the score, which has staves 1 to 2' });
    assert.equal(many.results[2].written.staff, 2);

    /* Undo of three steps is three commands over one socket. */
    assert.deepEqual(call('undo').run(keyed, 3), { steps: 3, measures: 8 });
    assert.deepEqual(bridge.sent[2].messages.map((message) => message.command), ['undo', 'undo', 'undo']);

    /* A read asks for a range, capped at what one read takes. */
    call('read').run(keyed, 3, 100, [2]);
    assert.deepEqual(bridge.sent[3].messages[0].args, { from: 3, to: 66, staves: [2] });

    /* Lyrics cross as syllables. */
    call('addLyrics').run(keyed, 1, 1, 'Twin- kle  twin- kle', 1, 1, 1);
    assert.deepEqual(bridge.sent[4].messages[0].args.syllables, ['Twin-', 'kle', 'twin-', 'kle']);

    /* Refusals in words, before anything is sent. */
    const before = bridge.sent.length;
    assert.throws(() => call('write').run(keyed, 1, 0, 'C4/4', 1, 1), /measure has to be a whole number from 1, and was 0/);
    assert.throws(() => call('write').run(keyed, 1, 1, '  ', 1, 1), /there is no notation to write/);
    assert.throws(() => call('writePassages').run(keyed, []), /there are no passages/);
    assert.throws(
      () => call('writePassages').run(keyed, [{ staff: 1, measure: 1, notation: 'C4/4' }, { staff: 1, notation: 'C4/4' }]),
      /passage 2: measure has to be a whole number from 1, and was null/,
    );
    assert.throws(() => call('undo').run(keyed, 21), /one call takes back at most 20/);
    assert.throws(() => call('setDetails').run(keyed, { tittle: 'x' }), /tittle is not something a score has/);
    assert.throws(() => call('setTempo').run(keyed, 0, 1, 1, ''), /bpm is quarter notes per minute, 5 to 999/);
    assert.throws(() => call('addText').run(keyed, 'Coda', 4, 'footer', 1, 1), /kind "footer" is not one of staff, system, expression or rehearsal/);
    assert.throws(() => call('addLyrics').run(keyed, 1, 1, ' ', 1, 1, 1), /there are no lyrics/);
    assert.equal(bridge.sent.length, before, 'nothing refused here reached the bridge');

    /* What the bridge refuses comes back in its words, named by the command. */
    globalThis.orknux.http.websocket = bridgeAnswering(() =>
      refused('"H4" in "H4/4" is not a pitch - write a letter, an optional # or b, and an octave: C4, F#5, Bb3'),
    ).door;
    assert.throws(() => call('write').run(keyed, 1, 1, 'H4/4', 1, 1), /MuseScore refused write: "H4" in "H4\/4" is not a pitch/);

    /* A wrong key is said as that. */
    globalThis.orknux.http.websocket = bridgeAnswering(() => ({
      bridge: 'orknux', ok: false, keyRequired: true, error: 'the key does not match the one set in this bridge',
    })).door;
    assert.throws(() => call('score').run(keyed), /the Orknux bridge refused this connection's API key/);

    /* A socket that drops part-way says how far it got. */
    globalThis.orknux.http.websocket = () => ({
      error: 'the connection closed', replies: [JSON.stringify(ok({ undone: true, measures: 8 }))], json: [ok({ undone: true, measures: 8 })],
    });
    assert.throws(() => call('undo').run(keyed, 2), /could not reach the Orknux bridge at http:\/\/localhost:8084: the connection closed/);
  } finally {
    globalThis.orknux.http.websocket = front;
  }
});

test('a slack upload with nowhere to go is a thrown sentence, not a request', async () => {
  /*
   * Both the connection and the token are optional at load so the plugin
   * can stand alone - which makes "neither set but called" a case every
   * upload function has to answer well: with what to set, before anything
   * reaches for the network.
   */
  const url = new URL(`../../plugins/slack/slack.js`, import.meta.url);
  const { default: Slack } = await import(url.href);
  const functions = new Slack().functions();

  const upload = functions.find((one) => one.name === 'upload');
  assert.throws(
    () => upload.run('C1', 'report.csv', 'a,b\n1,2', '', ''),
    /no Slack to upload through/,
  );
  const remote = functions.find((one) => one.name === 'remoteFile');
  assert.throws(
    () => remote.run('C1', 'https://example.com/report.pdf', 'The report', 'pdf'),
    /no Slack to upload through/,
  );
  /* And a remote file that has no url is refused before any of that. */
  assert.throws(() => remote.run('C1', 'not a url', '', ''), /needs the http\(s\) url/);

  /* The agents' upload takes a key and nothing else, and says so rather than uploading nothing. */
  const uploadTool = new Slack().tools().find((one) => one.name === 'upload');
  assert.throws(() => uploadTool.run('C1', 'report.pdf', '', '', ''), /upload takes a contentKey/);

  const binary = functions.find((one) => one.name === 'uploadBinary');
  assert.throws(() => binary.run('C1', 'a.pdf', 'JVBERi0=', '', ''), /no Slack to upload through/);
  assert.throws(() => binary.run('C1', 'a.pdf', '   ', '', ''), /no bytes to upload/);

  /* The fetch-and-host door refuses a missing url, then nowhere to put it — before fetching anything. */
  const copied = functions.find((one) => one.name === 'uploadFromUrl');
  assert.throws(() => copied.run('C1', 'not a url', '', '', ''), /fetched by its http\(s\) url/);
  assert.throws(
    () => copied.run('C1', 'https://mermaid.ink/img/abc', '', '', ''),
    /no Slack to upload through/,
  );
});

test('slack uploads go through the connection, and without SLACK_UPLOAD_FILE answer which permission to accept', async () => {
  const url = new URL(`../../plugins/slack/slack.js`, import.meta.url);
  const { default: Slack } = await import(url.href);
  const made = (settings) => {
    const plugin = Object.create(Slack.prototype);
    Object.defineProperty(plugin, 'settings', { value: Object.freeze(settings) });
    return (name) => plugin.functions().find((one) => one.name === name);
  };
  /* What crosses is JSON, so a key left undefined is a key not sent. */
  const sent = (file) => JSON.parse(JSON.stringify(file));
  const slack = { id: 7, type: 'SLACK' };

  const asked = [];
  const requested = [];
  let answer = { id: 'F1', permalink: 'https://acme.slack.com/files/U1/F1/a.csv' };
  const held = { ...globalThis.orknux.slack };
  const door = globalThis.orknux.http.request;
  try {
    globalThis.orknux.slack.upload = (connection, file) => {
      asked.push(['upload', connection, sent(file)]);
      return answer;
    };
    globalThis.orknux.slack.remoteFile = (connection, file) => {
      asked.push(['remoteFile', connection, sent(file)]);
      return answer;
    };
    globalThis.orknux.slack.post = (connection, channel, text) => {
      asked.push(['post', connection, channel, text]);
      return { channel, ts: '1.2' };
    };
    globalThis.orknux.http.request = (what) => {
      requested.push(what);
      return { error: 'the test reaches no network' };
    };

    /* Text, through the configured connection, with nothing but the file crossing. */
    const call = made({ slack: slack });
    assert.deepEqual(call('upload').run('C1', 'a.csv', 'a,b', 'here', '1.0'), answer);
    assert.deepEqual(asked.pop(), [
      'upload',
      slack,
      { filename: 'a.csv', content: 'a,b', channel: 'C1', comment: 'here', threadTs: '1.0' },
    ]);

    /* Bytes, as base64 without the line breaks; an empty channel only uploads. */
    call('uploadBinary').run('', 'a.pdf', 'JVBE\nRi0=', '', '');
    assert.deepEqual(asked.pop()[2], { filename: 'a.pdf', base64: 'JVBERi0=' });

    /* A remote file through the same grant. */
    call('remoteFile').run('C1', 'https://example.com/r.pdf', 'The report', 'pdf');
    assert.deepEqual(asked.pop(), [
      'remoteFile',
      slack,
      { url: 'https://example.com/r.pdf', title: 'The report', filetype: 'pdf', channel: 'C1' },
    ]);

    /*
     * post sends its words, then uploads its files into the same conversation,
     * both through the connection it posts through - the file a card under the
     * message, not a link in it (1.43.0).
     */
    const other = { id: 9, type: 'SLACK' };
    call('post').run(other, 'C1', 'see', '', [{ filename: 'q.csv', content: 'x' }]);
    const [posted, uploaded] = asked.splice(0);
    assert.equal(posted[0], 'post');
    assert.equal(posted[1], other);
    assert.equal(posted[3], 'see');
    assert.equal(uploaded[0], 'upload');
    assert.equal(uploaded[1], other);
    assert.equal(uploaded[2].channel, 'C1');

    /* Slack's own refusal is the answer, and a token left in the settings is not read. */
    answer = { error: 'missing_scope' };
    assert.throws(
      () => made({ slack: slack, botToken: 'xoxb-t' })('upload').run('C1', 'a.csv', 'a,b', '', ''),
      /could not put a\.csv on Slack: missing_scope/,
    );

    /*
     * Not granted: every upload answers which permission to accept, and
     * where - never a token parameter, and nothing over the request door,
     * even with a botToken still sitting in an installation's settings.
     */
    answer = { error: 'this plugin was not granted SLACK_UPLOAD_FILE' };
    const uploadRefusal =
      "the Slack plugin cannot put files on Slack until an administrator accepts the SLACK_UPLOAD_FILE permission on the plugin's page";
    const stale = made({ slack: slack, botToken: 'xoxb-t' });
    for (const tried of [
      () => stale('upload').run('C1', 'a.csv', 'a,b', '', ''),
      () => stale('uploadBinary').run('C1', 'a.pdf', 'JVBERi0=', '', ''),
      () => stale('remoteFile').run('C1', 'https://example.com/r.pdf', 'The report', 'pdf'),
      () => stale('post').run('', 'C1', 'see', '', [{ filename: 'q.csv', content: 'x' }]),
    ]) {
      assert.throws(tried, (thrown) => {
        assert.equal(thrown.message, uploadRefusal);
        return true;
      });
    }
    assert.equal(requested.length, 0, 'nothing went straight at Slack');

    /* A server with no upload door at all says the same. */
    delete globalThis.orknux.slack.upload;
    assert.throws(() => made({ slack: slack })('upload').run('C1', 'a.csv', 'a,b', '', ''), (thrown) => {
      assert.equal(thrown.message, uploadRefusal);
      return true;
    });
  } finally {
    Object.assign(globalThis.orknux.slack, held);
    globalThis.orknux.http.request = door;
  }
});

test('slack reads through the connection, and without SLACK_WEB_API_READ answers which permission to accept', async () => {
  const url = new URL(`../../plugins/slack/slack.js`, import.meta.url);
  const { default: Slack } = await import(url.href);
  const made = (settings) => {
    const plugin = Object.create(Slack.prototype);
    Object.defineProperty(plugin, 'settings', { value: Object.freeze(settings) });
    return (name) => plugin.functions().find((one) => one.name === name);
  };
  const slack = { id: 7, type: 'SLACK' };
  const deploys = { id: 'C1', name: 'deploys', is_private: false, num_members: 4, topic: { value: '' } };
  const ada = { id: 'U1', name: 'ada', deleted: false, real_name: 'Ada Lovelace', profile: { email: 'ada@acme.com' } };

  /* What Slack would answer each method, the same whichever token asked. */
  const slackSays = (method, args) => {
    if (method === 'auth.test') return { ok: true, url: 'https://acme.slack.com/' };
    if (method === 'users.conversations' || method === 'conversations.list') {
      return { ok: true, channels: [deploys] };
    }
    if (method === 'users.list') return { ok: true, members: [ada] };
    if (method === 'users.lookupByEmail') return { ok: true, user: ada };
    if (method === 'conversations.replies') return { ok: true, messages: [] };
    if (method === 'files.info') {
      return {
        ok: true,
        file: { id: args.file, name: 'log.txt', mimetype: 'text/plain', size: 5, url_private: 'https://files.slack.com/F1' },
      };
    }
    if (method === 'conversations.history') {
      return {
        ok: true,
        has_more: false,
        messages: [
          {
            ts: args.latest ?? '1700000100.000100',
            user: 'U1',
            text: 'deploy went out',
            reply_count: 1,
            latest_reply: '1700000200.000100',
            files: [{ id: 'F1', name: 'log.txt', mimetype: 'text/plain', size: 5 }],
          },
        ],
      };
    }
    return { ok: false, error: 'unknown_method' };
  };

  const asked = [];
  const requested = [];
  let refusal = null;
  const held = { ...globalThis.orknux.slack };
  const door = globalThis.orknux.http.request;
  const fetched = globalThis.orknux.http.get;
  try {
    globalThis.orknux.slack.api = (connection, method, args, options) => {
      /* What crosses is JSON, so check it is: strings and nothing undefined or empty. */
      asked.push([connection, method, JSON.parse(JSON.stringify(args ?? {})), options]);
      if (refusal !== null) return refusal;
      const json = slackSays(method, args ?? {});
      return json.ok ? { json } : { error: json.error, json };
    };
    globalThis.orknux.slack.download = (connection, fileId) => {
      asked.push([connection, 'download', fileId]);
      if (refusal !== null) return refusal;
      return {
        text: 'hello',
        size: 5,
        contentType: 'text/plain',
        file: { id: fileId, name: 'log.txt', mimetype: 'text/plain', size: 5 },
      };
    };
    globalThis.orknux.slack.user = () => ({ displayName: 'Ada' });
    globalThis.orknux.http.request = (what) => {
      requested.push(what);
      return { error: 'the test reaches no network' };
    };
    globalThis.orknux.http.get = (address) => {
      requested.push({ url: address });
      return { status: 200, headers: {}, body: 'hello' };
    };

    /*
     * Granted: every reader goes through the configured connection, with the
     * connection's own token, and nothing goes over the request door - not
     * even with a botToken left in the settings, which nothing reads any more.
     */
    const call = made({ slack: slack, botToken: 'xoxb-t' });
    const channels = call('findChannels').run('deploys', 20, false);
    assert.deepEqual(channels.channels.map((one) => one.name), ['deploys']);
    assert.equal(channels.channels[0].url, 'https://acme.slack.com/archives/C1', 'the permalink base came from auth.test');
    assert.equal(call('findChannels').run('', 20, false).complete, true, 'a listing walks the directory');
    const threads = call('listThreads').run('#deploys', 7, 20, false);
    assert.equal(threads.threads[0].permalink, 'https://acme.slack.com/archives/C1/p1700000100000100');
    assert.equal(call('findUsers').run('ada@acme.com', 10).users[0].id, 'U1');
    assert.equal(call('findUsers').run('lovelace', 10).users[0].id, 'U1');
    assert.equal(call('findRecent').run('deploy', '#deploys', 7, 20, false, 1, '', true).matches.length, 1);
    assert.deepEqual(call('listAttachments').run('C1', '1700000100.000100').files.map((one) => one.id), ['F1']);
    const read = call('readAttachment').run('F1');
    assert.equal(read.content, 'hello');
    assert.equal(read.base64, null);
    assert.equal(read.name, 'log.txt');
    assert.equal(read.mimetype, 'text/plain');

    assert.equal(requested.length, 0, 'nothing went over the request door');
    assert.ok(asked.every((one) => one[0] === slack), 'every read went through the configured connection');
    assert.deepEqual(
      [...new Set(asked.map((one) => one[1]))].sort(),
      [
        'auth.test',
        'conversations.history',
        'conversations.list',
        'conversations.replies',
        'download',
        'users.conversations',
        'users.list',
        'users.lookupByEmail',
      ],
    );
    /* An empty cursor is left out, as Slack takes it. */
    const firstPage = asked.find((one) => one[1] === 'users.conversations');
    assert.equal('cursor' in firstPage[2], false);
    assert.equal(firstPage[2].types, 'public_channel,private_channel');

    /* Nobody at an address is an answer through the connection too. */
    refusal = { error: 'users_not_found', json: { ok: false, error: 'users_not_found' } };
    assert.deepEqual(call('findUsers').run('nobody@acme.com', 10).users, []);

    /* Slack's refusal is the answer, with what it wants, and nothing is tried behind it. */
    refusal = { error: 'missing_scope', json: { ok: false, error: 'missing_scope', needed: 'users:read' } };
    assert.throws(() => call('findUsers').run('lovelace', 10), /Slack refused users\.list: missing_scope \(it wants users:read\)/);
    refusal = { error: 'file_not_found' };
    assert.throws(() => call('readAttachment').run('F9'), /could not read the file: file_not_found/);
    assert.equal(requested.length, 0, 'nothing was tried behind a real refusal');

    /*
     * Not granted: every reader answers which permission to accept, and
     * where - never a token parameter, and nothing over the request door,
     * even with a botToken still sitting in an installation's settings.
     */
    refusal = { error: 'this plugin was not granted SLACK_WEB_API_READ' };
    const readRefusal =
      "the Slack plugin cannot read Slack until an administrator accepts the SLACK_WEB_API_READ permission on the plugin's page";
    const refusedWith = (thrown) => {
      assert.equal(thrown.message, readRefusal);
      return true;
    };
    assert.throws(() => call('findChannels').run('deploys', 20, false), refusedWith);
    assert.throws(() => call('listThreads').run('#deploys', 7, 20, false), refusedWith);
    assert.throws(() => call('findUsers').run('ada@acme.com', 10), refusedWith);
    assert.throws(() => call('findUsers').run('lovelace', 10), refusedWith);
    assert.throws(() => call('findRecent').run('deploy', '#deploys', 7, 20, false, 1, '', true), refusedWith);
    assert.throws(() => call('listAttachments').run('C1', '1700000100.000100'), refusedWith);
    assert.throws(() => call('readAttachment').run('F1'), refusedWith);
    assert.equal(requested.length, 0, 'nothing went straight at Slack');

    /* A server with no read door at all says the same. */
    delete globalThis.orknux.slack.api;
    delete globalThis.orknux.slack.download;
    assert.throws(() => made({ slack: slack })('findChannels').run('deploys', 20, false), refusedWith);
    assert.throws(() => made({ slack: slack })('readAttachment').run('F1'), refusedWith);

    /* No connection at all: a token in the settings reads nothing, and the sentence says what to set. */
    refusal = null;
    assert.throws(() => made({ botToken: 'xoxb-t' })('findUsers').run('ada@acme.com', 10), /no Slack to read through/);
    assert.throws(() => made({})('findChannels').run('', 20, false), /no Slack to read through/);
    assert.equal(requested.length, 0);
  } finally {
    Object.assign(globalThis.orknux.slack, held);
    globalThis.orknux.http.request = door;
    globalThis.orknux.http.get = fetched;
  }
});

test('slack search runs through the connection, whatever userToken an installation still holds', async () => {
  /*
   * The connection's User Token field is the one place a user token is kept
   * since 1.35.0. A userToken left in an older installation's settings is
   * not read: search goes through the capability, never straight at Slack.
   */
  const url = new URL(`../../plugins/slack/slack.js`, import.meta.url);
  const { default: Slack } = await import(url.href);
  const plugin = Object.create(Slack.prototype);
  const slack = { id: 7, type: 'SLACK' };
  Object.defineProperty(plugin, 'settings', { value: Object.freeze({ slack: slack, userToken: 'xoxp-u' }) });
  const search = plugin.functions().find((one) => one.name === 'search');

  const asked = [];
  const requested = [];
  const held = globalThis.orknux.slack.search;
  const door = globalThis.orknux.http.request;
  try {
    globalThis.orknux.slack.search = (connection, query, limit) => {
      asked.push([connection, query, limit]);
      return { matches: [{ channel: 'C1', ts: '1.2', user: 'U1', username: 'ada', text: 'deploy' }], total: 1 };
    };
    globalThis.orknux.http.request = (what) => {
      requested.push(what);
      return { error: 'the test reaches no network' };
    };

    const found = search.run('', 'deploy', 20);
    assert.equal(found.total, 1);
    assert.equal(found.matches[0].userName, 'ada');
    assert.deepEqual(asked, [[slack, 'deploy', 20]]);
    assert.equal(requested.length, 0, 'nothing went straight at Slack');
  } finally {
    globalThis.orknux.slack.search = held;
    globalThis.orknux.http.request = door;
  }
});

test('an ungranted slack call from a shipped plugin is a thrown sentence, not a guess', async () => {
  /*
   * The slack plugin throws where a condition could not be decided, and the
   * fallback helpers answer an ungranted call with the sandbox's own words —
   * so running `isFirstReply` here, outside any grant, has to fail saying so
   * rather than quietly answering false.
   */
  const inspected = await inspect(shipped('slack'));
  assert.ok(inspected.functions.some((declared) => declared.name === 'isFirstReply'));

  const url = new URL(`../../plugins/slack/slack.js`, import.meta.url);
  const { default: Slack } = await import(url.href);
  const declared = new Slack().functions().find((one) => one.name === 'isFirstReply');

  assert.throws(
    () => declared.run.call(new Slack(), { id: 1, type: 'SLACK' }, 'C1', '1.0', '2.0'),
    /could not read the thread: this plugin was not granted SLACK_READ_THREAD/,
  );
});

test('the github plugin verifies a real signature, and refuses a wrong one', async () => {
  /*
   * Testable at all only because crypto is not a granted capability: the
   * tooling hosts a real implementation outside the sandbox, so the one thing
   * actually worth checking about the webhook half — that a delivery GitHub
   * signed is accepted and one it did not is not — can be checked here rather
   * than only on a server.
   */
  const url = new URL(`../../plugins/github/github.js`, import.meta.url);
  const { default: Github } = await import(url.href);

  const secret = 'it is a secret to everybody';
  const configured = () => {
    const plugin = Object.create(Github.prototype);
    Object.defineProperty(plugin, 'settings', { value: Object.freeze({ webhookSecret: secret }) });
    return plugin.functions().find((one) => one.name === 'verify');
  };

  /* Signed the way GitHub signs it: HMAC-SHA256 over the exact bytes, as hex. */
  const body = JSON.stringify({ action: 'opened', number: 7 });
  const signed = createHmac('sha256', secret).update(body, 'utf8').digest('hex');

  assert.equal(configured().run({ 'x-hub-signature-256': `sha256=${signed}` }, body), true);

  /* A body that changed by one character is a different signature. */
  assert.equal(
    configured().run({ 'x-hub-signature-256': `sha256=${signed}` }, body.replace('7', '8')),
    false,
  );
  /* And so is one signed with somebody else's secret. */
  const forged = createHmac('sha256', 'not the secret').update(body, 'utf8').digest('hex');
  assert.equal(configured().run({ 'x-hub-signature-256': `sha256=${forged}` }, body), false);

  /* Unsigned, wrongly-signed and malformed deliveries are all refused. */
  assert.equal(configured().run({}, body), false);
  /* The SHA-1 header GitHub still sends for compatibility is not accepted. */
  assert.equal(configured().run({ 'x-hub-signature': `sha1=${signed}` }, body), false);
  assert.equal(configured().run({ 'x-hub-signature-256': 'sha256=nothex' }, body), false);
});

test('the teams plugin verifies a real signature, and refuses a wrong one', async () => {
  const url = new URL(`../../plugins/teams/teams.js`, import.meta.url);
  const { default: Teams } = await import(url.href);

  /* Teams hands out the secret as base64, and signs with those bytes. */
  const secret = Buffer.from('the security token Teams showed').toString('base64');
  const configured = () => {
    const plugin = Object.create(Teams.prototype);
    Object.defineProperty(plugin, 'settings', { value: Object.freeze({ webhookSecret: secret }) });
    return plugin.functions().find((one) => one.name === 'verify');
  };

  const body = JSON.stringify({ type: 'message', text: 'hello' });
  const signed = createHmac('sha256', Buffer.from(secret, 'base64'))
    .update(body, 'utf8')
    .digest('base64');

  assert.equal(configured().run({ authorization: `HMAC ${signed}` }, body), true);
  /* Teams' own spelling is upper case, and the scheme is matched either way. */
  assert.equal(configured().run({ authorization: `hmac ${signed}` }, body), true);

  /* A changed body, a wrong secret, and a missing header are all refused. */
  assert.equal(configured().run({ authorization: `HMAC ${signed}` }, `${body} `), false);
  const forged = createHmac('sha256', Buffer.from('not it')).update(body, 'utf8').digest('base64');
  assert.equal(configured().run({ authorization: `HMAC ${forged}` }, body), false);
  assert.equal(configured().run({}, body), false);
  /* And a header that is not the scheme Teams sends. */
  assert.equal(configured().run({ authorization: `Bearer ${signed}` }, body), false);
});

test('the teams plugin makes an app package Teams can read, and says what is wrong with a form', async () => {
  const url = new URL(`../../plugins/teams/teams.js`, import.meta.url);
  const { default: Teams } = await import(url.href);
  const page = Object.create(Teams.prototype).pages().find((one) => one.name === 'teamsPackage');
  assert.equal(page.perspective, 'Admin');
  assert.match(page.render({ workspaceId: null, perspective: 'Admin', page: 'teamsPackage', settings: {} }), /<form id="form"/);

  const form = {
    botId: '2C1A2B3C-1111-2222-3333-444455556666',
    shortName: 'Orknux',
    shortDescription: 'Your agents, in Teams.',
    developerName: 'Example',
    websiteUrl: 'https://example.com',
    privacyUrl: 'https://example.com/privacy',
    termsUrl: 'https://example.com/terms',
    scopes: ['personal', 'team'],
  };
  const made = page.handle({ action: 'package', data: form }, {});
  assert.equal(made.problems, undefined);
  assert.equal(made.file.filename, 'orknux-teams-1.0.0.zip');

  /* Read the zip back as Teams would: every entry at the top, stored, with a CRC that matches. */
  const bytes = Buffer.from(made.file.base64, 'base64');
  const entries = {};
  let at = 0;
  while (bytes.readUInt32LE(at) === 0x04034b50) {
    const method = bytes.readUInt16LE(at + 8);
    const size = bytes.readUInt32LE(at + 18);
    const nameLength = bytes.readUInt16LE(at + 26);
    const name = bytes.subarray(at + 30, at + 30 + nameLength).toString('utf8');
    const data = bytes.subarray(at + 30 + nameLength, at + 30 + nameLength + size);
    entries[name] = method === 0 ? data : inflateRawSync(data);
    at += 30 + nameLength + size;
  }
  assert.deepEqual(Object.keys(entries), ['manifest.json', 'color.png', 'outline.png']);
  const manifest = JSON.parse(entries['manifest.json'].toString('utf8'));
  assert.equal(manifest.manifestVersion, '1.17');
  assert.equal(manifest.id, '2c1a2b3c-1111-2222-3333-444455556666');
  assert.deepEqual(manifest.bots, [{ botId: manifest.id, scopes: ['personal', 'team'], supportsFiles: false, isNotificationOnly: false }]);
  assert.equal(manifest.name.full, 'Orknux', 'the full name falls back to the name');
  assert.equal(entries['color.png'].readUInt32BE(16), 192);
  assert.equal(entries['outline.png'].readUInt32BE(16), 32);
  /* The central directory is there, and says three entries. */
  const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.equal(bytes.readUInt16LE(end + 10), 3);

  assert.equal(manifest.copilotAgents, undefined, 'a Teams bot declares no agent');

  /* The agent package: the same bot, declared as a custom engine agent, on a manifest new enough to hold one. */
  const agent = page.handle({ action: 'package', data: { ...form, kind: 'agent', scopes: ['team'] } }, {});
  assert.equal(agent.file.filename, 'orknux-agent-1.0.0.zip');
  const declared = JSON.parse(agent.manifest);
  assert.equal(declared.manifestVersion, '1.22');
  assert.deepEqual(declared.copilotAgents, { customEngineAgents: [{ type: 'bot', id: manifest.id }] });
  assert.deepEqual(declared.bots[0].scopes, ['copilot', 'personal', 'team'], 'an agent always takes direct messages, and Copilot');
  assert.ok(page.handle({ action: 'package', data: { ...form, kind: 'other' } }, {}).problems.some((one) => one.includes('Teams bot or an agent')));

  /* A form with an id that is no GUID, a http address and a wrong-sized icon is refused, in words, all at once. */
  const wrong = page.handle({ action: 'package', data: { ...form, botId: 'abc', websiteUrl: 'http://example.com' } }, {});
  assert.ok(wrong.problems.some((one) => one.includes('GUID')));
  assert.ok(wrong.problems.some((one) => one.includes('website is an https:// address')));
  const icon = page.handle({ action: 'package', data: { ...form, colorIcon: entries['outline.png'].toString('base64') } }, {});
  assert.deepEqual(icon.problems, ['The colour icon is 32 x 32 pixels; Teams takes 192 x 192.']);
});

test('the sweeps below are sweeping something', () => {
  /*
   * A directory read that finds nothing passes every test that iterates it.
   * This is the one assertion that would notice - the plugins are named here
   * so that a rename or a move fails loudly rather than quietly reducing three
   * whole-repository invariants to nothing at all.
   */
  assert.deepEqual(everyPlugin, [
    'activemq',
    'anki',
    'azure',
    'checkers',
    'chess',
    'confluence',
    'figma',
    'github',
    'gmail',
    'go',
    'grafana',
    'jenkins',
    'jira',
    'kafka',
    'miro',
    'musescore',
    'prometheus',
    'rancher',
    'slack',
    'teams',
    'tubealfred',
    'wikipedia',
  ]);
});

test('the sentinel convention is gone from the parameters that could carry a default', async () => {
  /*
   * Thirty-six places used to say "0 for the default" or "an empty string to
   * use the configured one", each a workaround for every positional argument
   * having to be supplied. Those sentences lived in tool descriptions a model
   * reads on every call, so the convention cost context repeatedly — and
   * "pass 0 to mean default" is exactly the instruction a model gets wrong.
   */
  const optional = [];
  for (const key of everyPlugin) {
    const inspected = await inspect(shipped(key));
    for (const declared of [...inspected.functions, ...inspected.tools]) {
      for (const param of declared.params) {
        if (param.required === false) {
          optional.push(`${key}.${declared.name}.${param.name}`);
        }
      }
    }
  }
  assert.ok(optional.length >= 20, `only ${optional.length} parameters are optional`);

  /*
   * And every one of them is last, or followed only by others that are. An
   * argument is positional, so "may be left out" means nothing in the middle —
   * validate refuses that, and this is the shipped proof it never happens.
   */
  for (const key of everyPlugin) {
    const inspected = await inspect(shipped(key));
    for (const declared of inspected.functions) {
      let seenOptional = false;
      for (const param of declared.params) {
        if (param.required === false) seenOptional = true;
        else {
          assert.ok(
            !seenOptional,
            `${key}.${declared.name} has a required ${param.name} after an optional one`,
          );
        }
      }
    }
  }
});

test('a default is of the type its parameter declared', async () => {
  /* Refused at load rather than at the call that would have found it. */
  for (const key of everyPlugin) {
    const inspected = await inspect(shipped(key));
    for (const declared of inspected.functions) {
      for (const param of declared.params) {
        if (param.default === undefined) continue;
        /*
         * A map's default is an object - `{}`, the empty headers `http_get`
         * starts from. The mapping used to fall through to 'string' for
         * anything it did not recognise, which would have called that default
         * wrong the moment a plugin declared one.
         */
        const kind =
          param.type === 'number'
            ? 'number'
            : param.type === 'boolean'
              ? 'boolean'
              : param.type === 'map' || param.type === 'array'
                ? 'object'
                : 'string';
        assert.equal(
          typeof param.default,
          kind,
          `${key}.${declared.name}.${param.name} is a ${param.type} with a ${typeof param.default} default`,
        );
      }
    }
  }
});


/*
 * Asked for: "can it search piece by piece?" - the agent had to say no, because
 * findRecent read one page of 200 and stopped, and never opened a thread. With
 * one channel named it now pages on with Slack's cursor, answers nextCursor
 * where there is more, carries on from a cursor it is handed, and reads the
 * replies inside threads.
 */
test('slack findRecent reads a named channel page after page, inside threads, and carries on from a cursor', async () => {
  const url = new URL(`../../plugins/slack/slack.js`, import.meta.url);
  const { default: Slack } = await import(url.href);

  const plugin = Object.create(Slack.prototype);
  Object.defineProperty(plugin, 'settings', { value: Object.freeze({ slack: { id: 7, type: 'SLACK' } }) });
  const call = (name) => plugin.functions().find((one) => one.name === name);

  /* Three pages behind two cursors; the middle page holds a thread. */
  const pages = {
    '': {
      ok: true,
      has_more: true,
      response_metadata: { next_cursor: 'c2' },
      messages: [{ ts: '1700000300.000100', user: 'U1', text: 'Flash wysylki are late again' }],
    },
    c2: {
      ok: true,
      has_more: true,
      response_metadata: { next_cursor: 'c3' },
      messages: [{ ts: '1700000200.000100', user: 'U2', text: 'status of the courier', reply_count: 2 }],
    },
    c3: {
      ok: true,
      has_more: false,
      messages: [{ ts: '1700000100.000100', user: 'U3', text: 'first flash wysylki report' }],
    },
  };
  const thread = {
    ok: true,
    messages: [
      { ts: '1700000200.000100', user: 'U2', text: 'status of the courier' },
      { ts: '1700000210.000100', user: 'U4', text: 'the Flash wysylki label is broken' },
      { ts: '1700000220.000100', user: 'U5', text: 'thanks' },
    ],
  };

  const asked = [];
  const door = globalThis.orknux.slack.api;
  let first;
  let rest;
  try {
    globalThis.orknux.slack.api = slackApiFrom((what) => {
      asked.push(what);
      const method = what.method;
      if (method === 'users.conversations') {
        return { ok: true, channels: [{ id: 'C1', name: 'bos-team' }] };
      }
      if (method === 'auth.test') {
        return { ok: true, url: 'https://acme.slack.com/' };
      }
      if (method === 'conversations.history') {
        const cursor = (/cursor=([^&]+)/.exec(what.body) ?? [null, ''])[1];
        return pages[cursor];
      }
      if (method === 'conversations.replies') {
        return thread;
      }
      throw new Error(`the test was not expecting ${method}`);
    });

    // Two pages asked for: the first two, then a cursor to carry on with.
    first = call('findRecent').run('flash wysylki', '#bos-team', 30, 20, false, 2, '', true);
    rest = call('findRecent').run('flash wysylki', '#bos-team', 30, 20, false, 2, first.nextCursor, true);
  } finally {
    globalThis.orknux.slack.api = door;
  }

  /* The top-level match, and the reply inside the thread, which history never answers. */
  assert.deepEqual(
    first.matches.map((one) => one.text),
    ['Flash wysylki are late again', 'the Flash wysylki label is broken'],
  );
  const reply = first.matches.find((one) => one.threadTs !== null);
  assert.equal(reply.threadTs, '1700000200.000100');
  assert.equal(
    reply.permalink,
    'https://acme.slack.com/archives/C1/p1700000210000100?thread_ts=1700000200.000100&cid=C1',
  );
  assert.equal(first.threadsRead, 1);

  /* More behind it, said so, and where to carry on from. */
  assert.equal(first.nextCursor, 'c3');
  assert.equal(first.complete, false);

  /* The next piece, read from that cursor, to the end of the window. */
  assert.deepEqual(rest.matches.map((one) => one.text), ['first flash wysylki report']);
  assert.equal(rest.nextCursor, null);
  const histories = asked.filter((one) => one.method === 'conversations.history');
  assert.equal(histories.length, 3, 'two pages, then one more from the cursor');
  assert.match(histories[2].body, /cursor=c3/);
});

/*
 * Reported: findRecent read a channel's whole window, 2,257 messages, found
 * more than thirty threads, opened thirty, and answered complete: false with
 * nextCursor null - so the agent said the rest was out of reach and blamed a
 * missing scope. Threads it had no room to open are now carried on with a
 * cursor, and the answer says why it is incomplete.
 */
test('slack findRecent carries on through the threads it had no room to open', async () => {
  const url = new URL(`../../plugins/slack/slack.js`, import.meta.url);
  const { default: Slack } = await import(url.href);

  const plugin = Object.create(Slack.prototype);
  Object.defineProperty(plugin, 'settings', { value: Object.freeze({ slack: { id: 7, type: 'SLACK' } }) });
  const call = (name) => plugin.functions().find((one) => one.name === name);

  /* One page, the whole window: a matching message and 31 threads, newest first. */
  const parents = Array.from({ length: 31 }, (_, at) => `17000${String(99 - at).padStart(2, '0')}000.000100`);
  const history = {
    ok: true,
    has_more: false,
    messages: [
      { ts: '1700099999.000100', user: 'U1', text: 'flash wysylki kickoff' },
      ...parents.map((ts) => ({ ts: ts, user: 'U2', text: 'a thread', reply_count: 1 })),
    ],
  };
  const repliesOf = (ts) => ({
    ok: true,
    messages: [
      { ts: ts, user: 'U2', text: 'a thread' },
      // Only the oldest thread, the one the first call has no room for, mentions it.
      { ts: `${ts.slice(0, -6)}500100`, user: 'U3', text: ts === parents[30] ? 'flash wysylki is fixed' : 'ok' },
    ],
  });

  const opened = [];
  const door = globalThis.orknux.slack.api;
  let first;
  let rest;
  try {
    globalThis.orknux.slack.api = slackApiFrom((what) => {
      const method = what.method;
      if (method === 'users.conversations') {
        return { ok: true, channels: [{ id: 'C1', name: 'bos-team' }] };
      }
      if (method === 'auth.test') {
        return { ok: true, url: 'https://acme.slack.com/' };
      }
      if (method === 'conversations.history') {
        return history;
      }
      if (method === 'conversations.replies') {
        const ts = decodeURIComponent(/ts=([^&]+)/.exec(what.body)[1]);
        opened.push(ts);
        return repliesOf(ts);
      }
      throw new Error(`the test was not expecting ${method}`);
    });

    first = call('findRecent').run('flash wysylki', '#bos-team', 100, 20, false, 20, '', true);
    rest = call('findRecent').run('flash wysylki', '#bos-team', 100, 20, false, 20, first.nextCursor, true);
  } finally {
    globalThis.orknux.slack.api = door;
  }

  /* Thirty opened, the window read to its end, and a cursor into the thirty-first. */
  assert.equal(first.threadsRead, 30);
  assert.equal(first.complete, false);
  assert.match(first.incompleteBecause, /1 of the threads read were not opened yet/);
  assert.match(first.nextCursor, /^threads:/);
  assert.deepEqual(first.matches.map((one) => one.text), ['flash wysylki kickoff']);

  /* Carried on: only the thread left, nothing answered twice, and done. */
  assert.deepEqual(rest.matches.map((one) => one.text), ['flash wysylki is fixed']);
  assert.equal(rest.threadsRead, 1);
  assert.equal(rest.nextCursor, null);
  assert.equal(rest.complete, true);
  assert.equal(rest.incompleteBecause, null);
  assert.equal(opened.length, 31, 'every thread opened exactly once across the two calls');
});

/*
 * Asked for: "can you make this almost full text search?" Diacritics folded,
 * words matched by their stem so other forms match, words split out of
 * hyphenated ones, "phrases", OR, -exclusions, and attachments and file names
 * searched as well as the text.
 */
test('slack findRecent matches like a search: diacritics, word forms, phrases, OR, exclusions and attachments', async () => {
  const url = new URL(`../../plugins/slack/slack.js`, import.meta.url);
  const { default: Slack } = await import(url.href);

  const plugin = Object.create(Slack.prototype);
  Object.defineProperty(plugin, 'settings', { value: Object.freeze({ slack: { id: 7, type: 'SLACK' } }) });
  const call = (name) => plugin.functions().find((one) => one.name === name);

  const history = {
    ok: true,
    has_more: false,
    messages: [
      { ts: '1700000900.000100', user: 'U1', text: 'Problem z Flash-Wysyłki od rana' },
      { ts: '1700000800.000100', user: 'U2', text: 'ile wysyłek poszło wczoraj?' },
      { ts: '1700000700.000100', user: 'U3', text: 'kurier flash spóźniony' },
      { ts: '1700000600.000100', user: 'U4', text: 'flash wysyłka test na stagingu' },
      {
        ts: '1700000500.000100',
        user: 'U5',
        text: '',
        attachments: [{ title: 'Build failed', text: 'flash-wysylki-service: tests red' }],
      },
      { ts: '1700000400.000100', user: 'U6', text: 'see the file', files: [{ name: 'raport-wysylki.csv', title: 'raport' }] },
      { ts: '1700000300.000100', user: 'U7', text: 'lunch?' },
    ],
  };

  const door = globalThis.orknux.slack.api;
  const search = (query) => call('findRecent').run(query, '#bos-team', 30, 50, false, 1, '', false).matches.map((one) => one.user);
  const answered = {};
  try {
    globalThis.orknux.slack.api = slackApiFrom((what) => {
      const method = what.method;
      if (method === 'users.conversations') {
        return { ok: true, channels: [{ id: 'C1', name: 'bos-team' }] };
      }
      if (method === 'auth.test') {
        return { ok: true, url: 'https://acme.slack.com/' };
      }
      if (method === 'conversations.history') {
        return history;
      }
      throw new Error(`the test was not expecting ${method}`);
    });
    answered.folded = search('wysylki');
    answered.stem = search('wysyłka');
    answered.both = search('flash wysylka');
    answered.phrase = search('"flash wysylki"');
    answered.or = search('kurier OR lunch');
    answered.not = search('flash wysylka -staging');
  } finally {
    globalThis.orknux.slack.api = door;
  }

  /* Without the ł, and inside a hyphenated word, an attachment and a file name. */
  assert.deepEqual(answered.folded, ['U1', 'U2', 'U4', 'U5', 'U6']);
  /* Another form of the word: wysyłka finds wysyłki and wysyłek. */
  assert.deepEqual(answered.stem, ['U1', 'U2', 'U4', 'U5', 'U6']);
  /* Both words, anywhere. */
  assert.deepEqual(answered.both, ['U1', 'U4', 'U5']);
  /* Together, in that order. */
  assert.deepEqual(answered.phrase, ['U1', 'U4', 'U5']);
  /* Either group. */
  assert.deepEqual(answered.or, ['U3', 'U7']);
  /* And one left out. */
  assert.deepEqual(answered.not, ['U1', 'U5']);
});

/*
 * The matching above was rewritten for what it cost rather than for what it
 * answers (orknux-server #616): splitting every message into words and walking
 * them with closures made 80 KB of garbage a message in the server's
 * interpreter, and an agent paging through history turned that into hundreds
 * of megabytes a second. It is a regular expression per phrase now, behind a
 * substring check. This holds it to the answers the word-by-word version gave,
 * over a few thousand messages made of the awkward cases - diacritics,
 * hyphens, digits, punctuation, a stem inside a word rather than at its start.
 */
test('slack findRecent answers what matching word by word answered', async () => {
  const url = new URL(`../../plugins/slack/slack.js`, import.meta.url);
  const { default: Slack } = await import(url.href);

  const plugin = Object.create(Slack.prototype);
  Object.defineProperty(plugin, 'settings', { value: Object.freeze({ slack: { id: 7, type: 'SLACK' } }) });
  const call = (name) => plugin.functions().find((one) => one.name === name);

  /* The version this replaced, word for word. */
  const folded = (text) =>
    String(text ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
      .replace(/ł/g, 'l').replace(/đ/g, 'd').replace(/ø/g, 'o').replace(/ß/g, 'ss').replace(/æ/g, 'ae').replace(/œ/g, 'oe');
  const wordsOf = (text) => folded(text).split(/[^\p{L}\p{N}]+/u).filter((one) => one.length > 0);
  const stemOf = (word) => (word.length >= 7 ? word.slice(0, -2) : word.length >= 5 ? word.slice(0, -1) : word);
  const parsed = (query) => {
    const groups = [];
    let current = { must: [], mustNot: [] };
    const pattern = /(-?)"([^"]*)"|(\S+)/g;
    let found;
    while ((found = pattern.exec(query)) !== null) {
      if (found[3] === 'OR') {
        if (current.must.length > 0 || current.mustNot.length > 0) groups.push(current);
        current = { must: [], mustNot: [] };
        continue;
      }
      const negated = found[1] === '-' || (found[3] !== undefined && found[3].startsWith('-') && found[3].length > 1);
      const raw = found[2] !== undefined ? found[2] : negated ? found[3].slice(1) : found[3];
      const phrase = wordsOf(raw).map(stemOf);
      if (phrase.length > 0) (negated ? current.mustNot : current.must).push(phrase);
    }
    if (current.must.length > 0 || current.mustNot.length > 0) groups.push(current);
    return groups;
  };
  const holds = (words, phrase) => {
    for (let start = 0; start + phrase.length <= words.length; start += 1) {
      if (phrase.every((stem, at) => words[start + at].startsWith(stem))) return true;
    }
    return false;
  };
  const answers = (text, groups) => {
    const words = wordsOf(text);
    return groups.some(
      (group) =>
        group.must.length > 0 &&
        group.must.every((phrase) => holds(words, phrase)) &&
        !group.mustNot.some((phrase) => holds(words, phrase)),
    );
  };

  /* A fixed sequence, so a failure is the same failure every run. */
  let seed = 616;
  const next = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const pick = (list) => list[Math.floor(next() * list.length)];
  const vocabulary = [
    'release', 'Release', 'RELEASED', 'releases', 'pre-release', 'prerelease', 'wysyłka', 'wysyłki', 'Flash-Wysyłki',
    'flash', 'deploy', 'deployment', 'redeploy', 'v2.3', '2.3', 'prod', 'production', 'Straße', 'strasse', 'Œuvre',
    'café', 'cafe', 'naïve', 'friday', 'fri', 'rollback', 'roll-back', '#release', '@release', 'release!', '(friday)',
  ];
  const separators = [' ', ' ', ' ', '\n', ', ', ' - ', '/', '...', '  '];
  const messages = [];
  for (let at = 0; at < 3000; at += 1) {
    const length = 1 + Math.floor(next() * 12);
    let text = '';
    for (let word = 0; word < length; word += 1) {
      text += (word === 0 ? '' : pick(separators)) + pick(vocabulary);
    }
    messages.push({ ts: `${1700000000 + (3000 - at)}.000100`, user: `U${at}`, text: text });
  }
  const history = { ok: true, has_more: false, messages: messages };

  const queries = [
    'release', 'releases', 'wysylka', 'flash wysylki', '"flash wysylki"', '"release friday"', 'release -friday',
    'deploy OR rollback', 'strasse', 'cafe', 'naive', 'oeuvre', '2.3', 'v2', '"pre release"', 'prod -production',
    '"roll back" OR "release friday"', 'release deploy -prod', '"friday release deploy"',
  ];

  const door = globalThis.orknux.slack.api;
  try {
    globalThis.orknux.slack.api = slackApiFrom((what) => {
      const method = what.method;
      if (method === 'users.conversations') {
        return { ok: true, channels: [{ id: 'C1', name: 'bos-team' }] };
      }
      if (method === 'auth.test') {
        return { ok: true, url: 'https://acme.slack.com/' };
      }
      if (method === 'conversations.history') {
        return history;
      }
      throw new Error(`the test was not expecting ${method}`);
    });
    for (const query of queries) {
      const groups = parsed(query);
      const expected = messages.filter((one) => answers(one.text, groups)).map((one) => one.user);
      const found = call('findRecent').run(query, '#bos-team', 30, 200, false, 1, '', false);
      assert.equal(found.total, expected.length, `${query}: ${found.total} matched where ${expected.length} did`);
      assert.deepEqual(found.matches.map((one) => one.user), expected.slice(0, 200), query);
      assert.ok(expected.length > 0, `${query} matched nothing, so it tested nothing`);
    }
  } finally {
    globalThis.orknux.slack.api = door;
  }
});

/*
 * pages multiplied across every channel the bot is in: a model asking for five
 * with no channel read seventy-five pages in one call (orknux-server #616), and
 * was then told fifteen times to carry on with a nextCursor that was null.
 */
test('slack findRecent reads one page of each channel when none is named, whatever pages says', async () => {
  const url = new URL(`../../plugins/slack/slack.js`, import.meta.url);
  const { default: Slack } = await import(url.href);

  const plugin = Object.create(Slack.prototype);
  Object.defineProperty(plugin, 'settings', { value: Object.freeze({ slack: { id: 7, type: 'SLACK' } }) });
  const call = (name) => plugin.functions().find((one) => one.name === name);

  const read = [];
  const door = globalThis.orknux.slack.api;
  let found;
  try {
    globalThis.orknux.slack.api = slackApiFrom((what) => {
      const method = what.method;
      if (method === 'users.conversations') {
        const channels = [1, 2, 3].map((at) => ({ id: `C${at}`, name: `team-${at}` }));
        return { ok: true, channels: channels };
      }
      if (method === 'auth.test') {
        return { ok: true, url: 'https://acme.slack.com/' };
      }
      if (method === 'conversations.history') {
        read.push(/channel=(\w+)/.exec(what.body)[1]);
        const messages = [{ ts: `${1700000000 + read.length}.000100`, user: 'U1', text: 'release notes' }];
        return { ok: true, has_more: true, messages: messages, response_metadata: { next_cursor: 'more' } };
      }
      throw new Error(`the test was not expecting ${method}`);
    });
    found = call('findRecent').run('release', '', 7, 20, false, 5, '', true);
  } finally {
    globalThis.orknux.slack.api = door;
  }

  assert.deepEqual(read, ['C1', 'C2', 'C3'], 'one page of each channel, not five');
  assert.equal(found.total, 3);
  assert.equal(found.nextCursor, null);
  assert.equal(found.complete, false);
  assert.ok(!found.incompleteBecause.includes('nextCursor'), found.incompleteBecause);
  assert.match(found.incompleteBecause, /team-1, team-2, team-3 have older history .* name one channel/);
});

/*
 * Asked for: "can the agent skip days, to search even deeper?" days counted
 * back from now and stopped at a year; skipDays moves the window back, so
 * older history is searched a window at a time.
 */
test('slack findRecent searches a window moved back by skipDays', async () => {
  const url = new URL(`../../plugins/slack/slack.js`, import.meta.url);
  const { default: Slack } = await import(url.href);

  const plugin = Object.create(Slack.prototype);
  Object.defineProperty(plugin, 'settings', { value: Object.freeze({ slack: { id: 7, type: 'SLACK' } }) });
  const call = (name) => plugin.functions().find((one) => one.name === name);

  const bodies = [];
  const door = globalThis.orknux.slack.api;
  let found;
  let now;
  try {
    globalThis.orknux.slack.api = slackApiFrom((what) => {
      const method = what.method;
      if (method === 'users.conversations') {
        return { ok: true, channels: [{ id: 'C1', name: 'bos-team' }] };
      }
      if (method === 'auth.test') {
        return { ok: true, url: 'https://acme.slack.com/' };
      }
      if (method === 'conversations.history') {
        bodies.push(what.body);
        return { ok: true, has_more: false, messages: [] };
      }
      throw new Error(`the test was not expecting ${method}`);
    });
    now = Math.floor(Date.now() / 1000);
    found = call('findRecent').run('flash', '#bos-team', 30, 20, false, 1, '', false, 365);
  } finally {
    globalThis.orknux.slack.api = door;
  }

  const latest = Number(/latest=(\d+)/.exec(bodies[0])[1]);
  const oldest = Number(/oldest=(\d+)/.exec(bodies[0])[1]);
  const day = 86400;
  /* The window ends a year ago, and is thirty days long. */
  assert.ok(Math.abs(latest - (now - 365 * day)) < 60, `latest ${latest} is not a year ago`);
  assert.equal(latest - oldest, 30 * day);
  /* And the answer says where it was. */
  assert.equal(found.until, new Date(latest * 1000).toISOString());
  assert.equal(found.since, new Date(oldest * 1000).toISOString());
});

test('github createAgentTask asks for the model it was given, the default otherwise, and a pull request', async () => {
  const url = new URL(`../../plugins/github/github.js`, import.meta.url);
  const { default: Github } = await import(url.href);
  const withSettings = (settings) => {
    const plugin = Object.create(Github.prototype);
    Object.defineProperty(plugin, 'settings', { value: Object.freeze(settings) });
    return (name, ...args) => viaConnection(plugin).find((one) => one.name === name).run(...args);
  };

  const asked = [];
  const door = globalThis.orknux.http.request;
  try {
    globalThis.orknux.http.request = (what) => {
      asked.push(what);
      if (what.url === 'https://api.githubcopilot.com/models') {
        return {
          status: 200,
          headers: {},
          body: '',
          json: {
            data: [
              { id: 'claude-sonnet-4.6', name: 'Claude Sonnet 4.6', vendor: 'Anthropic', capabilities: { type: 'chat' }, policy: { state: 'enabled' } },
              { id: 'gpt-5.4', name: 'GPT-5.4', vendor: 'OpenAI', preview: true, capabilities: { type: 'chat' } },
              { id: 'o-locked', name: 'Locked', vendor: 'OpenAI', capabilities: { type: 'chat' }, policy: { state: 'disabled' } },
              { id: 'text-embedding-3', name: 'Embedding', vendor: 'OpenAI', capabilities: { type: 'embeddings' } },
            ],
          },
        };
      }
      return { status: 201, headers: {}, body: '', json: { id: 't1', state: 'queued', html_url: 'https://github.com/acme/api/tasks/t1' } };
    };

    const plain = withSettings({ github: githubConnection('https://api.github.com', 'ghp_x'), organization: 'acme' });
    const configured = withSettings({ github: githubConnection('https://api.github.com', 'ghp_x'), organization: 'acme', defaultModel: ' gpt-5.4 ' });

    plain('createAgentTask', '', 'api', 'Fix it', '', '');
    configured('createAgentTask', '', 'api', 'Fix it', '', '');
    configured('createAgentTask', '', 'api', 'Fix it', '', 'claude-opus-4.6');
    const bodies = asked.map((one) => one.body);
    assert.equal(bodies[0].model, undefined, 'no model and no default leaves GitHub to choose');
    assert.equal(bodies[1].model, 'gpt-5.4', 'the default, trimmed');
    assert.equal(bodies[2].model, 'claude-opus-4.6', 'a named model beats the default');
    assert.ok(bodies.every((one) => one.create_pull_request === true), 'every task asks for its pull request');

    const listed = configured('listAgentModels');
    assert.deepEqual(listed.models.map((one) => one.id), ['claude-sonnet-4.6', 'gpt-5.4']);
    assert.equal(listed.models[1].preview, true);
    assert.equal(listed.defaultModel, 'gpt-5.4');
    assert.equal(asked.at(-1).headers['copilot-integration-id'], 'copilot-developer-cli');
    assert.equal(asked.at(-1).headers.authorization, 'Bearer ghp_x');
  } finally {
    globalThis.orknux.http.request = door;
  }
});

test('an upload with a comment or a thread and no channel is refused, not shared nowhere', async () => {
  const url = new URL(`../../plugins/slack/slack.js`, import.meta.url);
  const { default: Slack } = await import(url.href);
  const tool = new Slack().tools().find((one) => one.name === 'uploadBinary' && one.run !== undefined);
  const store = globalThis.orknux.session.store;
  globalThis.orknux.session.store = { ...store, get: () => 'UE5H' };
  try {
    /*
     * What an agent did: channel empty, a caption and the thread it was
     * answering. Slack hosted the file and shared it nowhere, the call
     * answered a permalink, and the thread heard nothing.
     */
    assert.throws(
      () => tool.run('', 'pricing.png', 'k', 'Here is the diagram.', '1793018325.828889'),
      /comment or threadTs needs the channel id/,
    );
    assert.throws(() => tool.run('  ', 'pricing.png', 'k', '', '1793018325.828889'), /needs the channel id/);
    /* An empty channel and nothing else is still the upload-only call, as is a channel named. */
    assert.throws(() => tool.run('', 'pricing.png', 'k', '', ''), /no Slack to upload through/);
    assert.throws(() => tool.run('C1', 'pricing.png', 'k', 'hi', '17.1'), /no Slack to upload through/);
  } finally {
    globalThis.orknux.session.store = store;
  }
});

test('slack lists who is in a channel, by name or id, with their names', async () => {
  const url = new URL(`../../plugins/slack/slack.js`, import.meta.url);
  const { default: Slack } = await import(url.href);

  const plugin = Object.create(Slack.prototype);
  Object.defineProperty(plugin, 'settings', { value: Object.freeze({ slack: { id: 7, type: 'SLACK' } }) });
  const call = (name) => plugin.functions().find((one) => one.name === name);

  const people = {
    U1: { id: 'U1', name: 'ada', profile: { real_name: 'Ada Lovelace', display_name: 'Ada' } },
    U2: { id: 'U2', name: 'bob', profile: { real_name: 'Bob Adams', display_name: '' } },
    B1: { id: 'B1', name: 'deploybot', is_bot: true, profile: { real_name: 'Deploy Bot' } },
  };
  const asked = [];
  const door = globalThis.orknux.slack.api;
  const lookup = globalThis.orknux.slack.user;
  let byName;
  let byId;
  let bare;
  let missing;
  let hidden;
  try {
    globalThis.orknux.slack.user = (_connection, id) => {
      const one = people[id];
      return one === undefined
        ? { error: 'user_not_found' }
        : { id: one.id, name: one.name, realName: one.profile.real_name, displayName: one.profile.display_name || null, bot: one.is_bot === true };
    };
    globalThis.orknux.slack.api = slackApiFrom((what) => {
      asked.push(what);
      if (what.method === 'users.conversations') {
        return { ok: true, channels: [{ id: 'C1', name: 'deploys' }], response_metadata: { next_cursor: '' } };
      }
      if (what.method === 'conversations.list') {
        return { ok: true, channels: [{ id: 'C2', name: 'random' }], response_metadata: { next_cursor: '' } };
      }
      if (what.method === 'conversations.members') {
        if (what.args.channel === 'C9') return { ok: false, error: 'channel_not_found' };
        return what.args.cursor === 'MORE'
          ? { ok: true, members: ['B1'], response_metadata: { next_cursor: '' } }
          : { ok: true, members: ['U1', 'U2'], response_metadata: { next_cursor: 'MORE' } };
      }
      return { ok: false, error: `unexpected ${what.method}` };
    });

    byName = call('channelMembers').run('#deploys', 100, true);
    byId = call('channelMembers').run('<#C2|random>', 2, true);
    bare = call('channelMembers').run('C1', 100, false);
    missing = (() => {
      try {
        call('channelMembers').run('nowhere', 100, true);
        return null;
      } catch (thrown) {
        return thrown.message;
      }
    })();
    hidden = (() => {
      try {
        call('channelMembers').run('C9', 100, true);
        return null;
      } catch (thrown) {
        return thrown.message;
      }
    })();
  } finally {
    globalThis.orknux.slack.api = door;
    globalThis.orknux.slack.user = lookup;
  }

  /* Every page of members is read, and each is named. */
  assert.equal(byName.channel, 'C1');
  assert.deepEqual(byName.members.map((one) => one.id), ['U1', 'U2', 'B1']);
  assert.deepEqual(byName.members.map((one) => one.realName), ['Ada Lovelace', 'Bob Adams', 'Deploy Bot']);
  assert.equal(byName.members[2].bot, true);
  assert.equal(byName.total, 3);
  assert.equal(byName.complete, true);

  /* An id, even as Slack writes one into a message, is used as it is; limit caps the people, not the total. */
  assert.equal(byId.channel, 'C2');
  assert.deepEqual(byId.members.map((one) => one.id), ['U1', 'U2']);
  assert.equal(byId.total, 3);

  /* Without names, nobody is looked up. */
  assert.deepEqual(bare.members.map((one) => one.id), ['U1', 'U2', 'B1']);
  assert.equal(bare.members[0].realName, null);

  /* A name nobody has, and a channel Slack will not show, are said in words. */
  assert.match(missing, /no channel called #nowhere/);
  assert.match(hidden, /needs the bot invited/);
});

test('slack reads an alert card as what it says', async () => {
  const url = new URL(`../../plugins/slack/slack.js`, import.meta.url);
  const { default: Slack } = await import(url.href);

  const plugin = Object.create(Slack.prototype);
  Object.defineProperty(plugin, 'settings', { value: Object.freeze({ slack: { id: 7, type: 'SLACK' } }) });
  const call = (name) => plugin.functions().find((one) => one.name === name);

  /* An Opsgenie alert: no text of its own, everything in the attachment. */
  const alert = {
    ts: '1700000100.000100',
    bot_id: 'B9',
    text: '',
    reply_count: 2,
    reply_users_count: 1,
    latest_reply: '1700000200.000100',
    attachments: [
      {
        fallback: 'New alert: #4211 Disk full on db-1',
        title: '#4211: Disk full on db-1',
        title_link: 'https://acme.app.opsgenie.com/alert/detail/abc',
        fields: [{ title: 'Priority', value: 'P1' }],
        blocks: [
          {
            type: 'actions',
            elements: [
              { type: 'button', text: { type: 'plain_text', text: 'Acknowledge' } },
              { type: 'button', text: { type: 'plain_text', text: 'Close' } },
            ],
          },
        ],
      },
    ],
  };
  const door = globalThis.orknux.slack.api;
  let threads;
  try {
    globalThis.orknux.slack.api = slackApiFrom((what) => {
      if (what.method === 'auth.test') return { ok: true, url: 'https://acme.slack.com/' };
      if (what.method === 'users.conversations') return { ok: true, channels: [{ id: 'C1', name: 'alerts' }] };
      if (what.method === 'conversations.list') return { ok: true, channels: [{ id: 'C1', name: 'alerts' }] };
      return { ok: true, messages: [alert], has_more: false };
    });
    threads = call('listThreads').run('C1', 7, 20, false);

  } finally {
    globalThis.orknux.slack.api = door;
  }

  assert.equal(
    threads.threads[0].text,
    '*#4211: Disk full on db-1* (https://acme.app.opsgenie.com/alert/detail/abc)\nPriority: P1\nButtons: [Acknowledge] [Close]',
  );
});

test('slack says what its tools may do: the grants, the token scopes, and a channel', async () => {
  const url = new URL(`../../plugins/slack/slack.js`, import.meta.url);
  const { default: Slack } = await import(url.href);

  const plugin = Object.create(Slack.prototype);
  Object.defineProperty(plugin, 'settings', { value: Object.freeze({ slack: { id: 7, type: 'SLACK' } }) });
  const call = (name) => plugin.functions().find((one) => one.name === name);

  const door = globalThis.orknux.slack.api;
  const granted = globalThis.orknux.granted;
  let full;
  let bare;
  let tokenless;
  let old;
  try {
    /* Everything but uploads accepted; a bot with read and write, no reactions; a user token without search. */
    globalThis.orknux.granted = () =>
      plugin.capabilities().filter((one) => one !== 'SLACK_UPLOAD_FILE').sort();
    globalThis.orknux.slack.api = (_connection, method, args, options) => {
      if (method === 'auth.test' && options?.as === 'user') {
        return { json: { ok: true, user: 'ada' }, scopes: ['users:read'] };
      }
      if (method === 'auth.test') {
        return {
          json: { ok: true, team: 'Acme', url: 'https://acme.slack.com/', user: 'orknux', user_id: 'UBOT' },
          scopes: ['channels:history', 'channels:read', 'chat:write', 'users:read', 'files:read'],
        };
      }
      if (method === 'users.conversations') return { json: { ok: true, channels: [] } };
      if (method === 'conversations.list') {
        return { json: { ok: true, channels: [{ id: 'C9', name: 'general' }], response_metadata: { next_cursor: '' } } };
      }
      if (method === 'conversations.info') {
        return { json: { ok: true, channel: { id: args.channel, name: 'general', is_member: false, is_private: false } } };
      }
      return { error: 'unexpected ' + method };
    };
    full = call('permissions').run('', '#general');

    /* A user token absent, and a server too old to pass on scopes or grants. */
    globalThis.orknux.slack.api = (_connection, method, _args, options) =>
      options?.as === 'user'
        ? { error: 'Reading Slack has no user token stored' }
        : { json: { ok: true, team: 'Acme', user: 'orknux', user_id: 'UBOT' } };
    bare = call('permissions').run('', '');
    globalThis.orknux.slack.api = (_connection, _method, _args, options) => ({
      error: `Reading Slack has no ${options?.as === 'user' ? 'user' : 'bot'} token stored`,
    });
    tokenless = call('permissions').run('', '#general');
    delete globalThis.orknux.granted;
    old = call('permissions').run('', '');
  } finally {
    globalThis.orknux.slack.api = door;
    globalThis.orknux.granted = granted;
  }

  const tool = (answer, name) => answer.tools.find((one) => one.name === name);
  assert.equal(full.team, 'Acme');
  assert.equal(full.bot, 'orknux');
  assert.deepEqual(full.notGranted, ['SLACK_UPLOAD_FILE']);
  assert.equal(full.userToken, true);
  assert.deepEqual(tool(full, 'post'), { name: 'post', ready: true, missing: [] });
  assert.deepEqual(tool(full, 'react').missing, ['bot token scope reactions:write']);
  assert.deepEqual(tool(full, 'search').missing, ['user token scope search:read']);
  assert.deepEqual(tool(full, 'uploadBinary').missing, [
    "SLACK_UPLOAD_FILE accepted on the Slack plugin's page in Orknux",
    'bot token scope files:write',
  ]);
  assert.deepEqual(tool(full, 'readThread'), { name: 'readThread', ready: true, missing: [] });
  assert.deepEqual(full.channel, {
    id: 'C9', name: 'general', private: false, archived: false, member: false, canRead: false, canPost: false,
  });
  assert.match(full.notes.join(' '), /the bot is not in #general: invite it there \(\/invite @orknux\)/);

  assert.equal(bare.userToken, false);
  assert.deepEqual(tool(bare, 'search').missing, ['a user token on the connection, with search:read']);
  assert.equal(bare.botScopes, null);
  assert.equal(tool(bare, 'post').ready, null, 'unknown scopes are not a yes');
  assert.match(bare.notes.join(' '), /does not pass on the token's scopes/);
  assert.equal(bare.channel, null);

  assert.deepEqual(tool(tokenless, 'post').missing, ['a bot token (xoxb-) on the connection, with chat:write']);
  assert.equal(tokenless.channel, null);
  assert.match(tokenless.notes.join(' '), /holds no bot token/);
  assert.deepEqual(tokenless.notes, ['the connection holds no bot token to call Slack with: Reading Slack has no bot token stored'], 'a channel not looked for is neither missing nor asked about');

  assert.equal(old.granted, null);
  assert.match(old.notes.join(' '), /does not say which capabilities/);
});

test('the kafka plugin declares what the server would accept', async () => {
  const inspected = await inspect(shipped('kafka'));

  assert.equal(inspected.id, 'kafka');
  assert.deepEqual(validate(inspected), []);
  assert.deepEqual(inspected.connectionTypes.map((kind) => kind.name), ['kafka']);
  assert.deepEqual(inspected.parameters, []);
  /* Reading and writing as two grants, and no request door - Kafka is not HTTP. */
  assert.deepEqual(inspected.permissions, []);
  assert.deepEqual(inspected.capabilities, ['KAFKA_READ_METADATA', 'KAFKA_PRODUCE']);
  const names = ['cluster', 'listTopics', 'describeTopic', 'listGroups', 'describeGroup', 'produce', 'produceBatch'];
  assert.deepEqual(inspected.functions.map((declared) => declared.name), names);
  assert.deepEqual(inspected.tools.map((declared) => declared.name), names);
  for (const declared of inspected.functions) {
    assert.deepEqual(
      [declared.params[0].name, declared.params[0].type],
      ['kafka', 'connection'],
      `${declared.name} takes the cluster first`,
    );
  }
});

test('kafka asks the server door the question each call is, and says its refusals', async () => {
  const url = new URL(`../../plugins/kafka/kafka.js`, import.meta.url);
  const { default: Kafka } = await import(url.href);
  const plugin = Object.create(Kafka.prototype);
  const functions = plugin.functions();
  const call = (name) => functions.find((one) => one.name === name);
  const production = { id: 4, type: 'HTTP', pluginType: 'kafka/kafka', url: 'kafka-1:9092', authType: 'NONE', headers: {} };

  const asked = [];
  const door = globalThis.orknux.kafka;
  let answers;
  let check;
  try {
    globalThis.orknux.kafka = {
      metadata: (connection, what, args) => {
        asked.push({ connection: connection.id ?? connection, what, args });
        if (what === 'topic' && args.name === 'nope') return { error: 'there is no topic called nope' };
        if (what === 'cluster') return { clusterId: 'abc', controller: null, brokers: [{ id: 1 }, { id: 2 }] };
        return { what };
      },
    };
    answers = [
      call('cluster').run(production),
      call('listTopics').run(production, 'orders', true, 9999),
      call('describeTopic').run(production, ' orders '),
      call('listGroups').run(7, '', 0),
      call('describeGroup').run(production, 'billing'),
    ];
    check = plugin.connectionTypes()[0].check(production);
    assert.throws(() => call('describeTopic').run(production, 'nope'), /there is no topic called nope/);
  } finally {
    globalThis.orknux.kafka = door;
  }

  assert.equal(answers[0].clusterId, 'abc');
  assert.deepEqual(asked.slice(0, 5), [
    { connection: 4, what: 'cluster', args: {} },
    { connection: 4, what: 'topics', args: { query: 'orders', internal: true, limit: 500 } },
    { connection: 4, what: 'topic', args: { name: 'orders' } },
    { connection: 7, what: 'groups', args: { query: '', limit: 100 } },
    { connection: 4, what: 'group', args: { name: 'billing' } },
  ]);
  assert.deepEqual(check, { ok: true, message: 'Cluster abc, 2 brokers' });

  assert.throws(() => call('cluster').run(null), /no Kafka connection was given/);
  assert.throws(() => call('describeTopic').run(production, '  '), /which topic\?/);
  assert.throws(() => call('describeGroup').run(production, ''), /which consumer group\?/);
});

test('kafka writes through the server door, one message or a batch, and says its refusals', async () => {
  const url = new URL(`../../plugins/kafka/kafka.js`, import.meta.url);
  const { default: Kafka } = await import(url.href);
  const functions = Object.create(Kafka.prototype).functions();
  const call = (name) => functions.find((one) => one.name === name);
  const production = { id: 4, type: 'HTTP', pluginType: 'kafka/kafka', url: 'kafka-1:9092', authType: 'NONE', headers: {} };

  const sent = [];
  const door = globalThis.orknux.kafka;
  let one;
  let many;
  try {
    globalThis.orknux.kafka = {
      metadata: () => ({}),
      produce: (connection, topic, records) => {
        sent.push({ connection: connection.id ?? connection, topic, records });
        if (topic === 'locked') return { error: 'the login may not read that: Not authorized to access topics: [locked]' };
        return { topic, written: records.length, records: records.map((_, offset) => ({ partition: 0, offset, timestamp: 1 })) };
      },
    };
    one = call('produce').run(production, ' orders ', '{"id":1}', 'order-1', { source: 'orknux', n: 2 });
    call('produce').run(production, 'orders', 'plain', '', {});
    many = call('produceBatch').run(production, 'orders', [{ value: { id: 2 }, key: 'order-2', partition: 1 }, 'text alone']);
    assert.throws(() => call('produce').run(production, 'locked', 'x'), /Not authorized to access topics/);
    assert.throws(() => call('produce').run(production, '  ', 'x'), /which topic\?/);
    assert.throws(() => call('produceBatch').run(production, 'orders', []), /nothing to write/);
    assert.throws(() => call('produceBatch').run(production, 'orders', Array(101).fill('x')), /at most 100/);
    globalThis.orknux.kafka = { metadata: () => ({}) };
    assert.throws(() => call('produce').run(production, 'orders', 'x'), /needs Orknux 1\.4\.11 or later/);
  } finally {
    globalThis.orknux.kafka = door;
  }

  assert.deepEqual(one, { topic: 'orders', written: 1, records: [{ partition: 0, offset: 0, timestamp: 1 }] });
  assert.equal(many.written, 2);
  assert.deepEqual(sent.slice(0, 3), [
    { connection: 4, topic: 'orders', records: [{ value: '{"id":1}', key: 'order-1', headers: { source: 'orknux', n: '2' } }] },
    { connection: 4, topic: 'orders', records: [{ value: 'plain' }] },
    { connection: 4, topic: 'orders', records: [{ value: '{"id":2}', key: 'order-2', partition: 1 }, { value: 'text alone' }] },
  ]);
});

test('the gmail plugin declares what the server would accept', async () => {
  const inspected = await inspect(shipped('gmail'));

  assert.equal(inspected.id, 'gmail');
  assert.deepEqual(validate(inspected), []);
  /*
   * No kind of its own: two presets of the built-in kinds, so the account is an
   * Email (SMTP) connection whose password the server keeps, with Gmail's
   * server filled in - and never a credential or a user name in the preset.
   */
  assert.deepEqual(
    inspected.connectionTypes.map((kind) => [kind.name, kind.label, kind.basedOn, kind.preset]),
    [
      ['gmail_smtp', 'Gmail (send)', 'SMTP', { url: 'smtp.gmail.com', smtpPort: 587, smtpSecurity: 'STARTTLS' }],
      ['gmail_imap', 'Gmail (inbox)', 'IMAP', { url: 'imap.gmail.com', smtpPort: 993, smtpSecurity: 'TLS', mailFolder: 'INBOX' }],
    ],
  );
  for (const kind of inspected.connectionTypes) {
    assert.match(kind.guide, /app password/, `${kind.name}'s guide names the app password`);
    assert.ok(kind.guide.length <= 4000, `${kind.name}'s guide fits the server's 4000`);
  }
  assert.deepEqual(inspected.parameters.map((one) => [one.name, one.type, one.connectionType]), [['gmail', 'connection', 'SMTP']]);
  assert.match(inspected.parameters[0].description, /app password/);
  assert.deepEqual(inspected.permissions, []);
  assert.deepEqual(inspected.capabilities, ['MAIL_SEND']);
  assert.deepEqual(inspected.functions.map((declared) => declared.name), ['send', 'reply']);
  assert.deepEqual(inspected.tools.map((declared) => declared.name), ['send', 'reply']);
  for (const declared of [...inspected.functions, ...inspected.tools]) {
    const last = declared.params[declared.params.length - 1];
    assert.deepEqual([last.name, last.type], ['gmail', 'connection'], `${declared.name} takes the account last`);
  }
});

test('gmail sends through the server door, from a workflow with bytes and from an agent by key', async () => {
  const url = new URL(`../../plugins/gmail/gmail.js`, import.meta.url);
  const { default: Gmail } = await import(url.href);
  const plugin = Object.create(Gmail.prototype);
  Object.defineProperty(plugin, 'settings', { value: Object.freeze({ gmail: { id: 3, type: 'SMTP' } }) });
  const fn = (name) => plugin.functions().find((one) => one.name === name);
  const tool = (name) => plugin.tools().find((one) => one.name === name);

  const sent = [];
  const held = new Map([
    ['picture.1', { value: 'iVBORw0KGgo=', kind: { binary: true, contentType: 'image/png' } }],
    ['notes', { value: '# Notes', kind: { binary: false, contentType: 'text/markdown' } }],
  ]);
  const door = globalThis.orknux.mail;
  const store = globalThis.orknux.session.store;
  let one;
  try {
    globalThis.orknux.mail = {
      send: (connection, message) => {
        sent.push({ connection: connection.id ?? connection, message: JSON.parse(JSON.stringify(message)) });
        return { messageId: `<${sent.length}@gmail.example>`, to: message.to, cc: message.cc, bcc: message.bcc, subject: message.subject, attachments: (message.attachments ?? []).length };
      },
    };
    globalThis.orknux.session.store = {
      put: () => ({ ok: true }),
      get: (key) => held.get(key)?.value ?? null,
      kind: (key) => held.get(key)?.kind ?? null,
    };

    one = fn('send').run('jane@example.com, "Doe, Bob" <bob@example.com>', 'Numbers', 'See attached.', '<p>See attached.</p>', '', 'audit@example.com', '', 'Orknux', [{ filename: 'q3.csv', contentType: 'text/csv', text: 'a,b' }], '');
    fn('reply').run('jane@example.com', 'Plans', 'Sounds good.', '<b@x>', '<a@x>', '', '', [], { id: 9, type: 'SMTP' });
    tool('send').run(['jane@example.com'], 'Chart', 'Here it is.', '', [], [], '', [{ key: 'picture.1', filename: 'chart.png' }, { key: 'notes' }]);
    tool('reply').run(['jane@example.com'], 'Re: Plans', 'Again.', '<c@x>', ['<a@x>', '<b@x>'], '', [], []);
  } finally {
    globalThis.orknux.mail = door;
    globalThis.orknux.session.store = store;
  }

  assert.equal(one.messageId, '<1@gmail.example>');
  assert.deepEqual(sent[0], {
    connection: 3,
    message: {
      to: ['jane@example.com, "Doe, Bob" <bob@example.com>'], cc: [], bcc: ['audit@example.com'], subject: 'Numbers',
      text: 'See attached.', html: '<p>See attached.</p>', fromName: 'Orknux',
      attachments: [{ filename: 'q3.csv', contentType: 'text/csv', text: 'a,b' }],
    },
  }, 'an empty account is the one on the plugin\'s page; the server splits the addresses');
  assert.deepEqual(sent[1], {
    connection: 9,
    message: { to: ['jane@example.com'], cc: [], bcc: [], subject: 'Re: Plans', text: 'Sounds good.', inReplyTo: '<b@x>', references: ['<a@x>', '<b@x>'] },
  });
  assert.deepEqual(sent[2].message.attachments, [
    { filename: 'chart.png', contentType: 'image/png', base64: 'iVBORw0KGgo=' },
    { filename: 'notes.md', contentType: 'text/markdown', text: '# Notes' },
  ], 'bytes go as base64 and text as text, by what the store says it holds');
  assert.equal(sent[3].message.subject, 'Re: Plans', 'Re: is put on once');
  assert.deepEqual(sent[3].message.references, ['<a@x>', '<b@x>', '<c@x>']);
});

test('gmail says what is wrong in words, before sending and after', async () => {
  const url = new URL(`../../plugins/gmail/gmail.js`, import.meta.url);
  const { default: Gmail } = await import(url.href);
  const bare = Object.create(Gmail.prototype);
  Object.defineProperty(bare, 'settings', { value: Object.freeze({}) });
  const configured = Object.create(Gmail.prototype);
  Object.defineProperty(configured, 'settings', { value: Object.freeze({ gmail: { id: 3, type: 'SMTP' } }) });
  const send = (plugin) => plugin.functions().find((one) => one.name === 'send');
  const reply = configured.functions().find((one) => one.name === 'reply');
  const sendTool = configured.tools().find((one) => one.name === 'send');

  const door = globalThis.orknux.mail;
  const store = globalThis.orknux.session.store;
  try {
    let answer = { error: 'this plugin was not granted MAIL_SEND' };
    globalThis.orknux.mail = { send: () => answer };
    globalThis.orknux.session.store = { put: () => ({ ok: true }), get: () => null, kind: () => null };

    assert.throws(() => send(bare).run('a@example.com', 'Hi', 'Hi'), /no Gmail connection was given, and the Gmail plugin has none set/);
    assert.throws(() => send(configured).run('', 'Hi', 'Hi'), /who is it for\?/);
    assert.throws(() => send(configured).run('a@example.com', ' ', 'Hi'), /no subject/);
    assert.throws(() => send(configured).run('a@example.com', 'Hi', '', ''), /no body/);
    assert.throws(() => send(configured).run('a@example.com', 'Hi', 'Hi', '', '', '', '', '', [{ filename: 'x' }]), /x has nothing in it/);
    assert.throws(() => reply.run('a@example.com', 'Hi', 'Hi', ''), /which mail does this answer\?/);
    assert.throws(() => sendTool.run(['a@example.com'], 'Hi', 'Hi', '', [], [], '', [{ key: 'gone' }]), /nothing is kept under gone/);

    assert.throws(() => send(configured).run('a@example.com', 'Hi', 'Hi'), /accepts MAIL_SEND on the Gmail plugin's page/);
    answer = { error: '535-5.7.8 Username and Password not accepted', permanent: true };
    assert.throws(() => send(configured).run('a@example.com', 'Hi', 'Hi'), /has to be an app password/);
    answer = { error: 'Read timed out', permanent: false };
    assert.throws(() => send(configured).run('a@example.com', 'Hi', 'Hi'), /Read timed out - this may pass; try again shortly/);

    delete globalThis.orknux.mail;
    assert.throws(() => send(configured).run('a@example.com', 'Hi', 'Hi'), /needs Orknux 1\.4\.14 or later/);
  } finally {
    globalThis.orknux.mail = door;
    globalThis.orknux.session.store = store;
  }
});

test('jira assign gives an issue to whoever the token is, by the id each deployment takes', async () => {
  const url = new URL(`../../plugins/jira/jira.js`, import.meta.url);
  const { default: Jira } = await import(url.href);
  const asked = [];
  const door = globalThis.orknux.http.request;
  globalThis.orknux.http.request = (what) => {
    asked.push(what);
    if (what.url.endsWith('/rest/api/2/myself')) {
      return { status: 200, headers: {}, json: { accountId: 'acc-7', name: 'mszymanski', displayName: 'Michał' } };
    }
    return { status: 204, headers: {}, json: null };
  };
  try {
    for (const [jira, wanted] of [[cloudJira, { accountId: 'acc-7' }], [serverJira, { name: 'mszymanski' }]]) {
      const plugin = Object.create(Jira.prototype);
      Object.defineProperty(plugin, 'settings', { value: Object.freeze({ jira }) });
      const assign = plugin.functions().find((one) => one.name === 'assign');
      asked.length = 0;

      assert.deepEqual(assign.run('OKO-12', 'me'), { key: 'OKO-12', assignee: 'Michał', url: `${jira.url}/browse/OKO-12` });
      const put = asked.at(-1);
      assert.equal(put.method, 'PUT');
      assert.equal(put.url, `${jira.url}/rest/api/2/issue/OKO-12/assignee`);
      assert.deepEqual(put.body, wanted);

      /* Left out, it is still yourself. */
      assert.equal(assign.run('OKO-12').assignee, 'Michał');
      assert.equal(assign.run('OKO-12', 'none').assignee, null);
      assert.deepEqual(asked.at(-1).body, jira === cloudJira ? { accountId: null } : { name: null });
      assert.throws(() => assign.run(' ', 'me'), /there is no issue key to assign/);
    }
  } finally {
    globalThis.orknux.http.request = door;
  }
});

test("slack's transcript decorator draws members and channels by name beside their ids", async () => {
  const url = new URL(`../../plugins/slack/slack.js`, import.meta.url);
  const { default: Slack } = await import(url.href);
  const plugin = Object.create(Slack.prototype);
  Object.defineProperty(plugin, 'settings', { value: Object.freeze({ slack: { id: 7, type: 'SLACK' } }) });
  const decorate = plugin.decorators().find((one) => one.name === 'slackUserNames').run;

  const door = globalThis.orknux.slack.api;
  const user_ = globalThis.orknux.slack.user;
  const asked = [];
  let drawn;
  try {
    globalThis.orknux.slack.user = (_connection, id) => ({ U0123ABCD: { displayName: 'Ada' } })[id] ?? { error: 'user_not_found' };
    globalThis.orknux.slack.api = slackApiFrom(({ method, args }) => {
      asked.push(`${method} ${args.channel}`);
      if (method !== 'conversations.info') return { ok: false, error: 'unknown_method' };
      return { C0AB12CD3: { ok: true, channel: { id: 'C0AB12CD3', name: 'releases' } } }[args.channel] ?? { ok: false, error: 'channel_not_found' };
    });
    drawn = await decorate(
      [
        { id: 1, kind: 'USER', actor: 'U0123ABCD', content: 'In <#C0AB12CD3> and again C0AB12CD3, see CHANGELOG', result: null },
        { id: 2, kind: 'TOOL', actor: 'slack_post', content: '{"channel":"C0ZZ99ZZ9"}', result: 'posted to <#G0XY12AB3|ops>, https://acme.slack.com/archives/C0AB12CD3/p17 by https://acme.slack.com/team/U0123ABCD' },
        { id: 3, kind: 'AGENT', actor: 'agent', content: 'nothing here', result: null },
      ],
      { settings: plugin.settings, workspaceId: 1, target: 'sessionEvent' },
    );
  } finally {
    globalThis.orknux.slack.api = door;
    globalThis.orknux.slack.user = user_;
  }

  assert.deepEqual(drawn[0], {
    actor: 'Ada (U0123ABCD)',
    content: 'In #releases (C0AB12CD3) and again #releases (C0AB12CD3), see CHANGELOG',
    result: null,
  });
  // One Slack will not describe stays the id; one whose mention carries its name keeps that name.
  assert.deepEqual(drawn[1], { actor: 'slack_post', content: '{"channel":"C0ZZ99ZZ9"}', result: 'posted to #ops (G0XY12AB3), https://acme.slack.com/archives/C0AB12CD3/p17 by https://acme.slack.com/team/U0123ABCD' });
  // A link keeps the ids it goes to.
  assert.equal(drawn[2], null);
  // Each channel asked once, and a word in capitals never.
  assert.deepEqual(asked.sort(), ['conversations.info C0AB12CD3', 'conversations.info C0ZZ99ZZ9', 'conversations.info G0XY12AB3']);
});

test('the wikipedia plugin declares what the server would accept', async () => {
  const inspected = await inspect(shipped('wikipedia'));

  assert.equal(inspected.id, 'wikipedia');
  assert.deepEqual(validate(inspected), []);

  /* A connection kind of its own saying which wiki, with a test that asks the wiki what it is - and no plugin settings. */
  assert.equal(inspected.connectionTypes.length, 1);
  const [kind] = inspected.connectionTypes;
  assert.equal(kind.name, 'wikipedia');
  assert.equal(kind.checks, true);
  assert.equal(kind.defaultUrl, 'https://wikipedia.org');
  assert.deepEqual(kind.fields.map((one) => one.name), ['language', 'project', 'contact']);
  assert.ok(kind.guide.length <= 4000, `the guide is ${kind.guide.length} characters`);
  assert.deepEqual(inspected.parameters, []);
  assert.deepEqual(inspected.permissions, []);
  assert.deepEqual(inspected.capabilities, ['NETWORK_REQUEST']);
  const surface = ['search', 'summary', 'sections', 'read', 'links', 'categories', 'languages', 'random', 'featured'];
  assert.deepEqual(inspected.functions.map((declared) => declared.name), surface);
  assert.deepEqual(inspected.tools.map((declared) => declared.name), surface);
  /* Read-only, and nothing named as though it were not. */
  for (const declared of inspected.functions) {
    assert.doesNotMatch(declared.name, /edit|create|update|delete|write|post|save/i);
    assert.deepEqual([declared.params[0].name, declared.params[0].type], ['wikipedia', 'connection'], `${declared.name} takes the wiki first`);
    const last = declared.params[declared.params.length - 1];
    if (declared.name !== 'featured' || last.name === 'language') {
      assert.equal(last.name, 'language', `${declared.name} takes the language last`);
      assert.equal(last.required, false);
    }
  }
  assert.deepEqual(inspected.skills.map((one) => one.id), ['wikipedia-research']);
});

/**
 * A wiki answering as the action API and the REST feed do, keyed by what each
 * request asks, and remembering every request with its headers.
 */
function wikipediaAnswering(answer) {
  const asked = [];
  const get = (url, headers) => {
    const query = {};
    const [, search = ''] = url.split('?');
    for (const pair of search.split('&').filter(Boolean)) {
      const [key, value = ''] = pair.split('=');
      query[key] = decodeURIComponent(value);
    }
    asked.push({ url, headers, query });
    const answered = answer({ url, query, host: url.replace(/^https:\/\/([^/]+)\/.*$/, '$1') });
    if (answered.status !== undefined || typeof answered.error === 'string') return answered;
    return { status: 200, headers: {}, body: JSON.stringify(answered), json: answered };
  };
  return { asked, get };
}

const wikipediaManifest = JSON.parse(readFileSync(fileURLToPath(new URL('../../plugins/wikipedia/plugin.json', import.meta.url)), 'utf8'));

/** A Wikipedia connection as the server hands one of the plugin's own kind across. */
const wikipediaConnection = (fields, url = 'https://wikipedia.org') => ({ id: 4, type: 'HTTP', pluginType: 'wikipedia/wikipedia', url, authType: 'NONE', headers: {}, fields });

const ADA = `Augusta Ada King, Countess of Lovelace, was an English mathematician.

== Biography ==
Lead into the biography.

=== Childhood ===
She was born in London.

=== Death ===
She died in 1852. ${'Her illness was long. '.repeat(30)}

== Work ==
The analytical engine.`;

test('wikipedia searches, reads a section and follows redirects, saying who is asking', async () => {
  const url = new URL(`../../plugins/wikipedia/wikipedia.js`, import.meta.url);
  const { default: Wikipedia } = await import(url.href);
  const functions = Object.create(Wikipedia.prototype).functions();
  const en = wikipediaConnection({ contact: 'ops@example.org\r\nX-Evil: 1' });
  const call = (name) => ({ run: (...args) => functions.find((one) => one.name === name).run(en, ...args) });

  const fake = wikipediaAnswering(({ query, host }) => {
    if (query.list === 'search') {
      if (query.srsearch === 'ada lovelac') return { query: { searchinfo: { totalhits: 0, suggestion: 'ada lovelace' }, search: [] } };
      return {
        query: {
          searchinfo: { totalhits: 1234 },
          search: [{ title: 'Ada Lovelace', snippet: '<span class="searchmatch">Ada</span> &quot;the&quot; Countess', wordcount: 9000 }],
        },
      };
    }
    if (query.titles === 'Lady Lovelace' && query.prop.startsWith('extracts|description')) {
      return {
        query: {
          redirects: [{ from: 'Lady Lovelace', to: 'Ada Lovelace' }],
          pages: [{ title: 'Ada Lovelace', extract: 'An English mathematician.\n\n\n', description: 'English mathematician (1815-1852)', fullurl: `https://${host}/wiki/Ada_Lovelace` }],
        },
      };
    }
    if (query.prop === 'extracts|info') {
      return { query: { pages: [{ title: 'Ada Lovelace', extract: ADA, fullurl: `https://${host}/wiki/Ada_Lovelace` }] } };
    }
    throw new Error(`unexpected ${JSON.stringify(query)}`);
  });

  const front = globalThis.orknux.http.get;
  let searched;
  let summary;
  let outline;
  let death;
  let more;
  let linked;
  try {
    globalThis.orknux.http.get = fake.get;
    searched = call('search').run('ada lovelac', 10, '');
    summary = call('summary').run('Lady Lovelace', '');
    outline = call('sections').run('Ada Lovelace', '');
    death = call('read').run('Ada Lovelace', 'death', 300, 0, '');
    more = call('read').run('Ada Lovelace', 'death', 6000, death.nextOffset, '');
    /* A link decides its language and its section. */
    linked = call('read').run('https://de.wikipedia.org/wiki/Ada_Lovelace#Childhood', '', 6000, 0, '');
  } finally {
    globalThis.orknux.http.get = front;
  }

  /* A misspelling answered nothing and a suggestion, and the suggestion was what got searched. */
  assert.equal(fake.asked[0].query.srsearch, 'ada lovelac');
  assert.equal(fake.asked[1].query.srsearch, 'ada lovelace');
  assert.deepEqual(searched, {
    query: 'ada lovelace',
    language: 'en',
    totalHits: 1234,
    results: [{ title: 'Ada Lovelace', snippet: 'Ada "the" Countess', words: 9000, url: 'https://en.wikipedia.org/wiki/Ada_Lovelace' }],
    searchedInsteadOf: 'ada lovelac',
  });

  /* Every request is polite: JSON v2, maxlag, and a User-Agent naming the plugin and the contact, on one line. */
  for (const one of fake.asked) {
    assert.equal(one.query.format, 'json');
    assert.equal(one.query.formatversion, '2');
    assert.equal(one.query.maxlag, '5');
    assert.match(one.headers['user-agent'], /^Orknux-Wikipedia-plugin\/\d+\.\d+\.\d+ \(https:\/\/github\.com\/[^;]+; ops@example\.org {2}X-Evil: 1\)$/);
    assert.doesNotMatch(one.headers['user-agent'], /[\r\n]/);
    /* The version it names is the one released, or a Wikimedia log points at the wrong release. */
    assert.ok(one.headers['user-agent'].startsWith(`Orknux-Wikipedia-plugin/${wikipediaManifest.version} `));
    assert.equal(one.headers['api-user-agent'], one.headers['user-agent']);
  }

  assert.deepEqual(summary, {
    title: 'Ada Lovelace',
    description: 'English mathematician (1815-1852)',
    extract: 'An English mathematician.',
    url: 'https://en.wikipedia.org/wiki/Ada_Lovelace',
    language: 'en',
    disambiguation: false,
    redirectedFrom: 'Lady Lovelace',
  });
  assert.equal(fake.asked[2].query.redirects, '1');

  assert.deepEqual(outline.sections.map((one) => [one.number, one.level, one.heading]), [
    [0, 0, '(lead)'],
    [1, 1, 'Biography'],
    [2, 2, 'Childhood'],
    [3, 2, 'Death'],
    [4, 1, 'Work'],
  ]);
  /* A chapter holds its subsections; the lead holds only itself. */
  assert.ok(outline.sections[1].characters > outline.sections[2].characters + outline.sections[3].characters);
  assert.equal(outline.sections[0].characters, 'Augusta Ada King, Countess of Lovelace, was an English mathematician.'.length);

  /* One section, in windows that end on a sentence, and the next window starts where the last one stopped. */
  assert.equal(death.section, 'Death');
  assert.match(death.text, /^=== Death ===\nShe died in 1852\./);
  assert.ok(death.text.length <= 300);
  assert.match(death.text, /\.$/);
  assert.equal(typeof death.nextOffset, 'number');
  assert.equal(more.offset, death.nextOffset);
  assert.equal(more.nextOffset, null);
  assert.doesNotMatch(more.text, /Work|analytical/);

  assert.equal(linked.language, 'de');
  assert.equal(linked.section, 'Childhood');
  assert.equal(linked.text, '=== Childhood ===\nShe was born in London.');
  assert.match(fake.asked[fake.asked.length - 1].url, /^https:\/\/de\.wikipedia\.org\/w\/api\.php\?/);
  assert.equal(fake.asked[fake.asked.length - 1].query.titles, 'Ada Lovelace');

  /* A section that is not there names the ones that are. */
  try {
    globalThis.orknux.http.get = fake.get;
    assert.throws(() => call('read').run('Ada Lovelace', 'Legacy', 6000, 0, ''), /"Ada Lovelace" has no section "Legacy" - it has 0 \(lead\); 1 Biography; 2 Childhood; 3 Death; 4 Work/);
  } finally {
    globalThis.orknux.http.get = front;
  }
});

test('wikipedia says when a page is missing, busy or limiting, and what a disambiguation page offers', async () => {
  const url = new URL(`../../plugins/wikipedia/wikipedia.js`, import.meta.url);
  const { default: Wikipedia } = await import(url.href);
  const functions = Object.create(Wikipedia.prototype).functions();
  const pl = wikipediaConnection({ language: 'PL' });
  const call = (name) => ({ run: (...args) => functions.find((one) => one.name === name).run(pl, ...args) });
  const front = globalThis.orknux.http.get;

  let fake = wikipediaAnswering(({ query }) => {
    if (query.list === 'search') return { query: { search: [{ title: 'Ada Lovelace' }, { title: 'Ada (programming language)' }] } };
    if (query.prop === 'extracts|links') {
      return { query: { pages: [{ title: 'Merkury', extract: 'Merkury może oznaczać:\n\n\nMerkury (planeta)\nRtęć, pierwiastek', links: [{ title: 'Lista rzymskich bogów' }, { title: 'Merkury (planeta)' }, { title: 'Rtęć' }] }] } };
    }
    if (query.titles === 'Merkury') {
      return { query: { pages: [{ title: 'Merkury', extract: 'Merkury may refer to:', pageprops: { disambiguation: '' }, fullurl: 'https://pl.wikipedia.org/wiki/Merkury' }] } };
    }
    return { query: { pages: [{ title: query.titles, missing: true }] } };
  });
  let mercury;
  try {
    globalThis.orknux.http.get = fake.get;
    /* A missing title searches once, and names what does exist. */
    assert.throws(() => call('summary').run('Ada Lovlace', ''), /pl\.wikipedia\.org has no article titled "Ada Lovlace" - the nearest titles are "Ada Lovelace", "Ada \(programming language\)"/);
    mercury = call('summary').run('Merkury', '');
  } finally {
    globalThis.orknux.http.get = front;
  }
  /* The setting's language, lowercased, is where it asked. */
  assert.ok(fake.asked.every((one) => one.url.startsWith('https://pl.wikipedia.org/w/api.php?')));
  assert.equal(mercury.disambiguation, true);
  /* The whole list, one meaning a line, and the articles carrying the name before everything else it links to. */
  assert.equal(mercury.extract, 'Merkury może oznaczać:\n\nMerkury (planeta)\nRtęć, pierwiastek');
  assert.deepEqual(mercury.candidates, ['Merkury (planeta)']);

  try {
    /* Replicas behind: refused in words, never asked again. */
    fake = wikipediaAnswering(() => ({ error: { code: 'maxlag', info: 'Waiting for a database server: 7 seconds lagged.', lag: 7 } }));
    globalThis.orknux.http.get = fake.get;
    assert.throws(() => call('search').run('x', 10, ''), /pl\.wikipedia\.org is asking clients to wait while its database replicas catch up \(7 seconds behind\)/);
    assert.equal(fake.asked.length, 1);

    /* A 429 carries its Retry-After, which the server waits out itself. */
    globalThis.orknux.http.get = () => ({ status: 429, headers: { 'Retry-After': '30' }, body: '' });
    assert.throws(() => call('search').run('x', 10, ''), /limiting how often it is asked \(429\) - try again in 30 seconds/);

    /* A proxy that does not let the server out says which host to allow. */
    globalThis.orknux.http.get = () => ({ error: 'that address may not be reached: no proxy rule allows it' });
    assert.throws(() => call('search').run('x', 10, 'de'), /could not reach de\.wikipedia\.org: .* - the installation's proxy rules have to allow de\.wikipedia\.org/);

    /* A language or a project that would be anything but a host name is refused before anything is asked. */
    globalThis.orknux.http.get = () => assert.fail('nothing should have been asked');
    assert.throws(() => call('search').run('x', 10, 'en.evil.com/'), /is not a language edition/);
    assert.throws(() => call('summary').run('', ''), /no article title was given/);
    assert.throws(() => call('featured').run('12/11/2026', ''), /is not a date - write it as YYYY-MM-DD/);
  } finally {
    globalThis.orknux.http.get = front;
  }
});

test('wikipedia finds another language, a project, and the front page', async () => {
  const url = new URL(`../../plugins/wikipedia/wikipedia.js`, import.meta.url);
  const { default: Wikipedia } = await import(url.href);
  const functions = Object.create(Wikipedia.prototype).functions();
  const withSettings = (fields, url) => (name) => ({
    run: (...args) => functions.find((one) => one.name === name).run(wikipediaConnection(fields, url), ...args),
  });
  const front = globalThis.orknux.http.get;

  const fake = wikipediaAnswering(({ url: where, query }) => {
    if (where.startsWith('https://en.wikipedia.org/api/rest_v1/feed/featured/2026/12/11')) {
      return {
        tfa: { title: 'Robert_de_Chesney', titles: { normalized: 'Robert de Chesney' }, description: '12th-century bishop', extract: 'A bishop.', content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Robert_de_Chesney' } } },
        mostread: { articles: [{ title: 'Eamonn_Holmes', titles: { normalized: 'Eamonn Holmes' }, views: 490657, description: 'Presenter' }] },
        news: [{ story: '<b>Something</b> happened &amp; was <a href="./X">reported</a>.', links: [{ titles: { normalized: 'X' } }] }],
        onthisday: [{ year: 2024, text: 'An event.', pages: [{ titles: { normalized: 'Event' } }] }],
        image: { title: 'File:Train.jpg', description: { text: 'A <i>train</i>.' }, file_page: 'https://commons.wikimedia.org/wiki/File:Train.jpg' },
      };
    }
    if (where.includes('/api/rest_v1/feed/featured/')) return { status: 404, headers: {}, body: '{}' };
    if (query.prop === 'langlinks') {
      return {
        query: {
          pages: [{
            title: 'Rybnik',
            langlinks: [
              { lang: 'gsw', url: 'https://als.wikipedia.org/wiki/Rybnik', langname: 'Alemannic', autonym: 'Alemannisch', title: 'Rybnik' },
              { lang: 'pl', url: 'https://pl.wikipedia.org/wiki/Rybnik', langname: 'Polish', autonym: 'polski', title: 'Rybnik' },
            ],
          }],
        },
      };
    }
    if (query.prop === 'categories') return { query: { pages: [{ title: 'Rybnik', categories: [{ title: 'Category:Cities in Silesia' }] }] } };
    if (query.generator === 'random') return { query: { pages: [{ title: 'Crete', extract: 'An island.', description: 'Greek island' }] } };
    if (query.prop === 'links') return { continue: { plcontinue: 'x' }, query: { pages: [{ title: 'Rybnik', links: [{ title: 'Poland' }] }] } };
    throw new Error(`unexpected ${where}`);
  });

  let polish;
  let alemannic;
  let categories;
  let random;
  let links;
  let featured;
  try {
    globalThis.orknux.http.get = fake.get;
    const call = withSettings({});
    polish = call('languages').run('Rybnik', 'Polish', '');
    alemannic = call('languages').run('Rybnik', 'gsw', '');
    assert.throws(() => call('languages').run('Rybnik', 'xh', ''), /links to no article in xh - it has 2 other editions/);
    categories = call('categories').run('Rybnik', '');
    links = call('links').run('Rybnik', 9999, '');
    featured = call('featured').run('2026-12-11', '');
    assert.throws(() => call('featured').run('2026-12-11', 'xx'), /xx\.wikipedia\.org publishes no featured content for 2026-12-11/);
    /* A project of its own, and one that is already a host. */
    random = withSettings({ project: 'wiktionary.org', language: 'fr' })('random').run(99, '');
    withSettings({ project: 'commons.wikimedia.org' })('random').run(1, 'de');
  } finally {
    globalThis.orknux.http.get = front;
  }

  assert.deepEqual(polish.languages, [{ language: 'pl', name: 'Polish', autonym: 'polski', title: 'Rybnik', url: 'https://pl.wikipedia.org/wiki/Rybnik' }]);
  /* The edition a call takes is the one in the address, not Wikipedia's language code. */
  assert.equal(alemannic.languages[0].language, 'als');
  assert.deepEqual(categories.categories, ['Cities in Silesia']);
  assert.deepEqual(links, { title: 'Rybnik', language: 'en', links: ['Poland'], more: true });
  assert.ok(fake.asked.some((one) => one.query.pllimit === '500'));

  assert.deepEqual(featured, {
    date: '2026-12-11',
    language: 'en',
    featuredArticle: { title: 'Robert de Chesney', description: '12th-century bishop', url: 'https://en.wikipedia.org/wiki/Robert_de_Chesney', extract: 'A bishop.' },
    mostRead: [{ title: 'Eamonn Holmes', description: 'Presenter', url: 'https://en.wikipedia.org/wiki/Eamonn_Holmes', views: 490657 }],
    news: [{ story: 'Something happened & was reported.', articles: ['X'] }],
    onThisDay: [{ year: 2024, text: 'An event.', articles: ['Event'] }],
    picture: { title: 'File:Train.jpg', description: 'A train.', url: 'https://commons.wikimedia.org/wiki/File:Train.jpg' },
  });

  assert.deepEqual(random, { language: 'fr', articles: [{ title: 'Crete', description: 'Greek island', extract: 'An island.', url: 'https://fr.wiktionary.org/wiki/Crete' }] });
  const randomAsked = fake.asked.filter((one) => one.query.generator === 'random');
  assert.equal(randomAsked[0].query.grnlimit, '10');
  assert.match(randomAsked[1].url, /^https:\/\/commons\.wikimedia\.org\/w\/api\.php\?/);
});

test("wikipedia reads a link only from the project it is on, and takes an address's language as the connection's own", async () => {
  const url = new URL(`../../plugins/wikipedia/wikipedia.js`, import.meta.url);
  const { default: Wikipedia } = await import(url.href);
  const functions = Object.create(Wikipedia.prototype).functions();
  const summary = functions.find((one) => one.name === 'summary');
  const search = functions.find((one) => one.name === 'search');
  const fake = wikipediaAnswering(({ query, host }) => {
    if (query.list === 'search') return { query: { searchinfo: { totalhits: 0 }, search: [] } };
    return { query: { pages: [{ title: query.titles, extract: 'Text.', fullurl: `https://${host}/wiki/${query.titles}` }] } };
  });
  const front = globalThis.orknux.http.get;
  let polish;
  let mobile;
  let wiktionary;
  let commons;
  try {
    globalThis.orknux.http.get = fake.get;
    const wikipedia = wikipediaConnection({});
    /* A link to another project under the same title is a different page, so it is refused rather than read from Wikipedia. */
    assert.throws(() => summary.run(wikipedia, 'https://en.wiktionary.org/wiki/cat', ''), /that link is to en\.wiktionary\.org, on wiktionary\.org, and this connection reads wikipedia\.org/);
    assert.throws(() => summary.run(wikipedia, 'https://commons.wikimedia.org/wiki/File:Train.jpg', ''), /on commons\.wikimedia\.org, and this connection reads wikipedia\.org/);
    assert.equal(fake.asked.length, 0, 'nothing was asked');
    mobile = summary.run(wikipedia, 'https://pl.m.wikipedia.org/wiki/Rybnik', '');
    wiktionary = summary.run(wikipediaConnection({ project: 'wiktionary.org' }), 'https://pl.wiktionary.org/wiki/kot', '');
    commons = summary.run(wikipediaConnection({ project: 'commons.wikimedia.org' }), 'https://commons.wikimedia.org/wiki/File:Train.jpg', '');

    /* An address typed with its language and no Language field: that language, and a call may still ask another. */
    const typed = wikipediaConnection({}, 'https://pl.wikipedia.org');
    polish = summary.run(typed, 'Rybnik', '');
    search.run(typed, 'x', 10, 'de');
  } finally {
    globalThis.orknux.http.get = front;
  }
  const hosts = fake.asked.map((one) => one.url.replace(/^https:\/\/([^/]+)\/.*$/, '$1'));
  assert.deepEqual(hosts, ['pl.wikipedia.org', 'pl.wiktionary.org', 'commons.wikimedia.org', 'pl.wikipedia.org', 'de.wikipedia.org']);
  assert.equal(mobile.language, 'pl');
  assert.equal(wiktionary.language, 'pl');
  assert.equal(commons.title, 'File:Train.jpg');
  assert.equal(polish.language, 'pl');
});

test('wikipedia asks the wiki its connection names, and a connection test says which wiki that is', async () => {
  const url = new URL(`../../plugins/wikipedia/wikipedia.js`, import.meta.url);
  const { default: Wikipedia } = await import(url.href);
  const plugin = Object.create(Wikipedia.prototype);
  const search = plugin.functions().find((one) => one.name === 'search');
  const [kind] = plugin.connectionTypes();

  /* Nothing, or a connection that is not this kind, is refused before anything is asked. */
  assert.throws(() => search.run(null, 'x', 10, ''), /no Wikipedia connection was given/);
  assert.throws(() => search.run(4, 'x', 10, ''), /not a Wikipedia connection of this plugin's kind/);
  assert.throws(() => search.run({ id: 4, type: 'HTTP' }, 'x', 10, ''), /not a Wikipedia connection of this plugin's kind/);

  const fake = wikipediaAnswering(({ query, host }) => {
    if (query.meta === 'siteinfo') {
      if (host === 'xx.wikipedia.org') return { status: 200, headers: {}, body: '<!doctype html>' };
      return { query: { general: { sitename: 'Wikipedia', lang: host.split('.')[0], generator: 'MediaWiki 1.46.0-wmf.5' } } };
    }
    return { query: { searchinfo: { totalhits: 0 }, search: [] } };
  });
  const front = globalThis.orknux.http.get;
  let checked;
  let unchecked;
  try {
    globalThis.orknux.http.get = fake.get;
    /* Two connections, two editions; and one call asking a third for itself. */
    search.run(wikipediaConnection({ language: 'en' }), 'x', 10, '');
    search.run(wikipediaConnection({ language: 'pl' }), 'x', 10, '');
    search.run(wikipediaConnection({ language: 'pl' }), 'x', 10, 'de');
    /* No fields at all is English Wikipedia; an address typed with its language is that language. */
    search.run(wikipediaConnection(undefined), 'x', 10, '');
    search.run(wikipediaConnection({}, 'https://de.wikipedia.org/'), 'x', 10, '');
    /* With a language field beside it, only the project part of the address counts. */
    search.run(wikipediaConnection({ language: 'fr' }, 'https://de.wiktionary.org'), 'x', 10, '');
    checked = kind.check(wikipediaConnection({ language: 'pl', contact: 'https://orknux.example.com' }));
    unchecked = kind.check(wikipediaConnection({ language: 'xx' }));
  } finally {
    globalThis.orknux.http.get = front;
  }

  assert.deepEqual(fake.asked.slice(0, 6).map((one) => one.url.replace(/\/w\/api\.php\?.*$/, '')), [
    'https://en.wikipedia.org',
    'https://pl.wikipedia.org',
    'https://de.wikipedia.org',
    'https://en.wikipedia.org',
    'https://de.wikipedia.org',
    'https://fr.wiktionary.org',
  ]);
  assert.deepEqual(checked, { ok: true, message: 'Wikipedia (pl) at pl.wikipedia.org - MediaWiki 1.46.0-wmf.5' });
  assert.match(fake.asked[6].headers['user-agent'], /; https:\/\/orknux\.example\.com\)$/);
  /* Without a contact, the User-Agent names only the plugin and where it lives. */
  assert.match(fake.asked[0].headers['user-agent'], /^Orknux-Wikipedia-plugin\/[\d.]+ \(https:\/\/github\.com\/[^;]+\)$/);
  assert.deepEqual(unchecked, { ok: false, message: 'xx.wikipedia.org answered with something other than JSON - is xx.wikipedia.org a MediaWiki wiki?' });
});

test('the figma plugin declares what the server would accept', async () => {
  const inspected = await inspect(shipped('figma'));

  assert.equal(inspected.id, 'figma');
  assert.deepEqual(validate(inspected), []);

  /* A connection kind of its own: Figma's API by default, a default team and the switch, and a check. */
  assert.equal(inspected.connectionTypes.length, 1);
  const [kind] = inspected.connectionTypes;
  assert.deepEqual([kind.name, kind.label, kind.defaultUrl, kind.checks], ['figma', 'Figma', 'https://api.figma.com', true]);
  assert.deepEqual(kind.fields.map((field) => field.name), ['teamId', 'allowChanges']);
  assert.ok(kind.guide.length <= 4000, `the guide is ${kind.guide.length} characters`);
  assert.match(kind.guide, /file_content:read/);
  assert.match(kind.guide, /file_comments:write/);

  assert.deepEqual(inspected.parameters, []);
  assert.deepEqual(inspected.permissions, []);
  assert.deepEqual(inspected.capabilities, ['NETWORK_REQUEST']);

  const reads = [
    'getFile', 'getNodes', 'findNodes', 'exportImages', 'listProjects', 'listProjectFiles', 'listVersions',
    'listComments', 'listComponents', 'listStyles', 'getVariables',
  ];
  const changes = ['postComment', 'replyToComment', 'deleteComment'];
  assert.deepEqual(inspected.functions.map((declared) => declared.name), [...reads, ...changes]);
  /* Each a tool of its own, so each is granted to an agent on its own. */
  assert.deepEqual(inspected.tools.map((declared) => declared.name), [...reads, ...changes]);
  for (const declared of inspected.functions) {
    assert.deepEqual([declared.params[0].name, declared.params[0].type], ['figma', 'connection'], `${declared.name} takes Figma first`);
    if (changes.includes(declared.name)) {
      assert.match(declared.description, /a change, which the connection must allow/, `${declared.name} says it changes`);
    } else {
      assert.match(declared.description, /Reads only\.$/, `${declared.name} says it only reads`);
    }
  }
  assert.equal(inspected.skills.length, 1);
  /* An example in a skill is written the way a model emits it: double-quoted JSON, never a signature. */
  assert.doesNotMatch(inspected.skills[0].content, /figma_\w+\(/);
  assert.match(inspected.skills[0].content, /cannot change a layer/);
});

const FIG_KEY = 'AbCdEf123456GhIjKl7890';

/** A Figma connection as the server hands one over: its fields, and the token as stored. */
function figmaConnection(fields = {}) {
  return {
    id: 3,
    type: 'HTTP',
    pluginType: 'figma/figma',
    url: 'https://api.figma.com',
    authType: 'API_KEY',
    secret: 'figd_t0ken',
    headers: { Authorization: 'figd_t0ken' },
    fields: { teamId: '', ...fields },
  };
}

/** A layer tree as Figma answers one. */
const FIG_FRAME = {
  id: '1:2',
  name: 'Login',
  type: 'FRAME',
  absoluteBoundingBox: { x: 0, y: 0, width: 390, height: 844 },
  fills: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1, a: 1 } }],
  layoutMode: 'VERTICAL',
  itemSpacing: 16,
  paddingTop: 24, paddingRight: 20, paddingBottom: 24, paddingLeft: 20,
  primaryAxisAlignItems: 'CENTER',
  counterAxisAlignItems: 'MIN',
  cornerRadius: 12,
  effects: [{ type: 'DROP_SHADOW', visible: true, offset: { x: 0, y: 4 }, radius: 8, color: { r: 0, g: 0, b: 0, a: 0.25 } }],
  children: [
    {
      id: '1:3', name: 'Title', type: 'TEXT', characters: 'Welcome back',
      absoluteBoundingBox: { x: 20, y: 24, width: 200, height: 32 },
      fills: [{ type: 'SOLID', color: { r: 0.0667, g: 0.0667, b: 0.0667, a: 1 } }],
      style: { fontFamily: 'Inter', fontSize: 24, fontWeight: 700, lineHeightPx: 32, textAlignHorizontal: 'LEFT' },
      styles: { text: 'S:heading' },
    },
    {
      id: '1:4', name: 'Button', type: 'INSTANCE', componentId: '9:1',
      componentProperties: { 'Label#12:0': { type: 'TEXT', value: 'Sign in' } },
      absoluteBoundingBox: { x: 20, y: 80, width: 350, height: 48 },
      children: [{ id: 'I1:4;9:2', name: 'Label', type: 'TEXT', characters: 'Sign in' }],
    },
  ],
};

/**
 * Figma answering as it does and remembering every request. Routed by method
 * and path without the query; the query is the test's to read.
 */
function figmaAnswering(overrides = {}) {
  const asked = [];
  const reply = (status, json, headers = {}) => ({ status, headers, body: json === undefined ? '' : JSON.stringify(json), json });
  const file = `/v1/files/${FIG_KEY}`;
  const routes = {
    'GET /v1/me': () => reply(200, { id: '42', handle: 'Ada', email: 'ada@example.com' }),
    [`GET ${file}`]: () => reply(200, {
      name: 'App', editorType: 'figma', lastModified: '2026-12-01T10:00:00Z', version: '777', role: 'editor',
      components: { '9:1': { name: 'Button/Primary' } }, styles: { 'S:heading': { name: 'Heading/L' } },
      document: { id: '0:0', type: 'DOCUMENT', children: [
        { id: '0:1', name: 'Screens', type: 'CANVAS', children: [FIG_FRAME, { id: '1:9', name: 'Draft', type: 'FRAME', visible: false, absoluteBoundingBox: { x: 0, y: 0, width: 10, height: 10 } }] },
        { id: '0:2', name: 'Components', type: 'CANVAS', children: [] },
      ] },
    }),
    [`GET ${file}/nodes`]: (what) => reply(200, {
      name: 'App',
      nodes: what.url.includes('ids=1:2')
        ? { '1:2': { document: FIG_FRAME, components: { '9:1': { name: 'Button/Primary' } }, styles: { 'S:heading': { name: 'Heading/L' } } } }
        : { '5:5': null },
    }),
    [`GET /v1/images/${FIG_KEY}`]: () => reply(200, { err: null, images: { '1:2': 'https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/abc', '1:9': null } }),
    [`GET ${file}/comments`]: () => reply(200, { comments: [
      { id: '100', parent_id: '', user: { id: '7', handle: 'Grace' }, created_at: '2026-12-02T09:00:00Z', resolved_at: null, message: 'Padding looks **off**', client_meta: { node_id: '1:2', node_offset: { x: 5, y: 5 } } },
      { id: '101', parent_id: '100', user: { id: '42', handle: 'Ada' }, created_at: '2026-12-02T10:00:00Z', resolved_at: null, message: 'Fixed in v2' },
      { id: '102', parent_id: '', user: { id: '42', handle: 'Ada' }, created_at: '2026-11-01T09:00:00Z', resolved_at: '2026-11-02T09:00:00Z', message: 'Old one' },
    ] }),
    [`POST ${file}/comments`]: (what) => reply(200, { id: '200', parent_id: what.body.comment_id ?? '', user: { id: '42', handle: 'Ada' }, created_at: '2026-12-12T10:00:00Z', message: what.body.message, client_meta: what.body.client_meta ?? null }),
    [`DELETE ${file}/comments/102`]: () => reply(200, { status: 200, error: false }),
    [`GET ${file}/versions`]: (what) => what.url.includes('before=5')
      ? reply(200, { versions: [{ id: '5', created_at: '2026-10-01T00:00:00Z', label: '', description: '', user: { handle: 'Grace' } }], pagination: {} })
      : reply(200, {
        versions: [{ id: '9', created_at: '2026-12-01T00:00:00Z', label: 'Handoff', description: 'Ready for dev', user: { handle: 'Ada' } }],
        pagination: { next_page: `https://api.figma.com${file}/versions?page_size=30&before=5` },
      }),
    'GET /v1/teams/555/projects': () => reply(200, { name: 'Design', projects: [{ id: 31, name: 'Mobile' }, { id: 32, name: 'Web' }] }),
    'GET /v1/projects/31/files': () => reply(200, { name: 'Mobile', files: [
      { key: 'Old111', name: 'Old', last_modified: '2026-01-01T00:00:00Z' },
      { key: 'New222', name: 'New', last_modified: '2026-12-01T00:00:00Z' },
    ] }),
    [`GET ${file}/variables/local`]: () => reply(200, { status: 200, error: false, meta: {
      variableCollections: { 'VC:1': { id: 'VC:1', name: 'Colors', modes: [{ modeId: 'm1', name: 'Light' }, { modeId: 'm2', name: 'Dark' }], defaultModeId: 'm1', variableIds: ['V:1', 'V:2'] } },
      variables: {
        'V:1': { id: 'V:1', name: 'gray/900', resolvedType: 'COLOR', valuesByMode: { m1: { r: 0.0667, g: 0.0667, b: 0.0667, a: 1 }, m2: { r: 1, g: 1, b: 1, a: 0.5 } } },
        'V:2': { id: 'V:2', name: 'text/primary', resolvedType: 'COLOR', codeSyntax: { WEB: 'var(--text-primary)' }, valuesByMode: { m1: { type: 'VARIABLE_ALIAS', id: 'V:1' }, m2: { type: 'VARIABLE_ALIAS', id: 'V:1' } } },
      },
    } }),
    'GET /v1/teams/555/components': (what) => what.url.includes('after=2')
      ? reply(200, { meta: { components: [{ key: 'k3', name: 'Input', node_id: '3:3', file_key: 'Lib', containing_frame: { name: 'Forms', pageName: 'Library' } }], cursor: {} } })
      : reply(200, { meta: { components: [
        { key: 'k1', name: 'Button', description: 'Primary action', node_id: '3:1', file_key: 'Lib', containing_frame: { name: 'Buttons', pageName: 'Library' } },
        { key: 'k2', name: 'Badge', node_id: '3:2', file_key: 'Lib', containing_frame: { name: 'Misc', pageName: 'Library' } },
      ], cursor: { after: 2 } } }),
    [`GET ${file}/styles`]: () => reply(200, { meta: { styles: [
      { key: 's1', name: 'Heading/L', style_type: 'TEXT', node_id: '4:1', file_key: FIG_KEY },
      { key: 's2', name: 'Brand/Blue', style_type: 'FILL', node_id: '4:2', file_key: FIG_KEY },
    ] } }),
    ...overrides,
  };
  return {
    asked,
    request: (what) => {
      asked.push(what);
      const bare = what.url.split('?')[0];
      const path = bare.replace(/^https:\/\/api\.figma\.com/, '');
      const route = routes[`${what.method} ${path}`];
      if (route === undefined) return reply(404, { status: 404, err: 'Not found' });
      return route(what);
    },
  };
}

async function figmaPlugin() {
  const url = new URL('../../plugins/figma/figma.js', import.meta.url);
  const { default: Figma } = await import(url.href);
  const plugin = Object.create(Figma.prototype);
  const functions = plugin.functions();
  return { plugin, call: (name) => functions.find((one) => one.name === name) };
}

/** Runs `body` with Figma faked, and puts the real doors back whatever happens. */
function withFigma(fake, body, more = {}) {
  const front = globalThis.orknux.http.request;
  const download = globalThis.orknux.http.download;
  const store = globalThis.orknux.session.store;
  try {
    globalThis.orknux.http.request = fake.request;
    if (more.download !== undefined) globalThis.orknux.http.download = more.download;
    if (more.store !== undefined) globalThis.orknux.session.store = more.store;
    return body();
  } finally {
    globalThis.orknux.http.request = front;
    globalThis.orknux.http.download = download;
    globalThis.orknux.session.store = store;
  }
}

test('figma takes a link wherever a file or a layer is wanted, and sends the token only to its own host', async () => {
  const { call } = await figmaPlugin();
  const figma = figmaConnection();

  assert.throws(() => call('getFile').run(null, FIG_KEY, 0, ''), /no Figma connection was given/);
  assert.throws(() => call('getFile').run(7, FIG_KEY, 0, ''), /not a Figma connection of this plugin's kind/);
  assert.throws(() => call('getFile').run({ ...figma, secret: '' }, FIG_KEY, 0, ''), /has no token/);
  assert.throws(() => call('getFile').run(figma, 'not a key!', 0, ''), /is not a file key/);
  assert.throws(() => call('getNodes').run(figma, 'https://www.figma.com/files/team/555/Design', '', 2, 'compact'), /not to a file/);
  assert.throws(() => call('getNodes').run(figma, FIG_KEY, 'one-two', 2, 'compact'), /is not a node id/);
  assert.throws(() => call('getNodes').run(figma, FIG_KEY, '', 2, 'compact'), /which layers\?/);

  const fake = figmaAnswering();
  const links = [
    `https://www.figma.com/design/${FIG_KEY}/App?node-id=1-2&t=xyz-0`,
    `https://figma.com/file/${FIG_KEY}/App?node-id=1%3A2`,
    `www.figma.com/proto/${FIG_KEY}/App?node-id=1-2`,
  ];
  const read = withFigma(fake, () => links.map((link) => call('getNodes').run(figma, link, '', 2, 'compact')));
  for (const ask of fake.asked) {
    assert.equal(ask.url, `https://api.figma.com/v1/files/${FIG_KEY}/nodes?ids=1:2&depth=3`);
    assert.equal(ask.headers['X-Figma-Token'], 'figd_t0ken');
  }
  /* A branch link names the branch's own file. */
  const branch = figmaAnswering();
  withFigma(branch, () => assert.throws(() => call('getNodes').run(figma, `https://www.figma.com/design/${FIG_KEY}/branch/Br4nchKey/App?node-id=1-2`, '', 1, 'compact'), /404/));
  assert.equal(branch.asked[0].url, 'https://api.figma.com/v1/files/Br4nchKey/nodes?ids=1:2&depth=2');

  /* Compact: what a person reading the design would note, and the names of the component and style used. */
  const [frame] = read[0].nodes;
  assert.deepEqual(read[0].nodes, read[1].nodes);
  assert.equal(frame.link, `https://www.figma.com/design/${FIG_KEY}?node-id=1-2`);
  assert.deepEqual(frame.box, { x: 0, y: 0, width: 390, height: 844 });
  assert.deepEqual(frame.fills, ['#ffffff']);
  assert.deepEqual(frame.layout, { direction: 'column', gap: 16, padding: [24, 20, 24, 20], justify: 'center', align: 'min' });
  assert.equal(frame.cornerRadius, 12);
  assert.deepEqual(frame.effects, ['drop_shadow 0 4 8 #00000040']);
  const [title, button] = frame.children;
  assert.deepEqual([title.text, title.font, title.fills, title.styles], ['Welcome back', { family: 'Inter', size: 24, weight: 700, lineHeight: 32 }, ['#111111'], { text: 'Heading/L' }]);
  assert.deepEqual([button.component, button.properties], ['Button/Primary', { Label: 'Sign in' }]);
  /* Depth 2 below the frame reaches the instance's label; nothing deeper is invented. */
  assert.equal(button.children[0].text, 'Sign in');

  /* Full is Figma's own JSON; a missing id is said, not thrown. */
  const full = withFigma(figmaAnswering(), () => call('getNodes').run(figma, FIG_KEY, '1-2', 1, 'full'));
  assert.equal(full.nodes['1:2'].layoutMode, 'VERTICAL');
  const missing = withFigma(figmaAnswering(), () => call('getNodes').run(figma, FIG_KEY, '5:5', 1, 'compact'));
  assert.deepEqual([missing.nodes, missing.missing], [[], ['5:5']]);

  /* A pagination address on another host is refused rather than followed with the token. */
  const astray = figmaAnswering({
    [`GET /v1/files/${FIG_KEY}/versions`]: () => ({ status: 200, headers: {}, json: { versions: [{ id: '9' }], pagination: { next_page: 'https://evil.example/steal' } } }),
  });
  withFigma(astray, () => assert.throws(() => call('listVersions').run(figma, FIG_KEY, 30), /evil\.example is not this connection's Figma host/));
  assert.ok(astray.asked.every((one) => one.url.startsWith('https://api.figma.com/')));
});

test('figma sends its token only over https to exactly its own host, however the address is dressed', async () => {
  const { call } = await figmaPlugin();
  const figma = figmaConnection();
  for (const next of [
    'https://api.figma.com:x@evil.example/steal',
    'https://api.figma.com@evil.example/steal',
    `http://api.figma.com/v1/files/${FIG_KEY}/versions?before=9`,
    `https://api.figma.com:8443/v1/files/${FIG_KEY}/versions?before=9`,
    `https://api.figma.com.evil.example/v1/files/${FIG_KEY}/versions?before=9`,
  ]) {
    const astray = figmaAnswering({
      [`GET /v1/files/${FIG_KEY}/versions`]: () => ({ status: 200, headers: {}, json: { versions: [{ id: '9' }], pagination: { next_page: next } } }),
    });
    withFigma(astray, () => assert.throws(() => call('listVersions').run(figma, FIG_KEY, 30), /is not this connection's Figma host \(api\.figma\.com\) over https, so the token is not sent there/, next));
    assert.equal(astray.asked.length, 1, `${next} was not followed`);
  }
  /* A connection pointed at cleartext is refused before anything is sent. */
  const fake = figmaAnswering();
  withFigma(fake, () => assert.throws(() => call('listVersions').run({ ...figma, url: 'http://api.figma.com' }, FIG_KEY, 30), /should be an https address/));
  assert.equal(fake.asked.length, 0);
});

test('figma answers a file as its outline unless a depth is asked for', async () => {
  const { call } = await figmaPlugin();
  const figma = figmaConnection();
  const fake = figmaAnswering();
  const [outline, deep, versions] = withFigma(fake, () => [
    call('getFile').run(figma, `https://www.figma.com/design/${FIG_KEY}/App`, 0, ''),
    call('getFile').run(figma, FIG_KEY, 3, '777'),
    call('listVersions').run(figma, FIG_KEY, 30),
  ]);

  assert.equal(fake.asked[0].url, `https://api.figma.com/v1/files/${FIG_KEY}?depth=2`);
  assert.equal(fake.asked[1].url, `https://api.figma.com/v1/files/${FIG_KEY}?depth=3&version=777`);
  assert.deepEqual([outline.name, outline.components, outline.styles], ['App', 1, 1]);
  assert.deepEqual(outline.pages.map((page) => [page.name, page.frameCount]), [['Screens', 2], ['Components', 0]]);
  assert.deepEqual(outline.pages[0].frames, [
    { id: '1:2', name: 'Login', type: 'FRAME', width: 390, height: 844 },
    { id: '1:9', name: 'Draft', type: 'FRAME', width: 10, height: 10, hidden: true },
  ]);
  assert.equal(JSON.stringify(outline).includes('Welcome back'), false, 'the outline does not descend into frames');
  assert.equal(deep.pages[0].children[0].children[0].text, 'Welcome back');

  /* Versions follow next_page on Figma's own host. */
  assert.deepEqual(versions.versions.map((one) => [one.id, one.label, one.author]), [['9', 'Handoff', 'Ada'], ['5', null, 'Grace']]);
  assert.equal(versions.cut, false);
});

test('figma finds layers by name, text and type, with the path down to each', async () => {
  const { call } = await figmaPlugin();
  const found = withFigma(figmaAnswering(), () => call('findNodes').run(figmaConnection(), FIG_KEY, 'sign in', '', '', 6, 50));
  /* The label's text matches; the instance around it, named Button, does not. */
  assert.deepEqual(found.matches.map((one) => [one.id, one.type, one.page, one.path, one.text]), [
    ['I1:4;9:2', 'TEXT', 'Screens', 'Login / Button', 'Sign in'],
  ]);
  const byName = withFigma(figmaAnswering(), () => call('findNodes').run(figmaConnection(), FIG_KEY, 'butt', 'INSTANCE', '', 6, 50));
  assert.deepEqual(byName.matches.map((one) => [one.id, one.path, one.link]), [['1:4', 'Login', `https://www.figma.com/design/${FIG_KEY}?node-id=1-4`]]);
  const texts = withFigma(figmaAnswering(), () => call('findNodes').run(figmaConnection(), FIG_KEY, '', 'text', '', 6, 1));
  assert.deepEqual([texts.matches.length, texts.cut], [1, true]);
  assert.throws(() => call('findNodes').run(figmaConnection(), FIG_KEY, '', 'BLOB', '', 6, 50), /not a layer type/);
});

test('figma keeps an exported picture in the session, fetched without the token', async () => {
  const { call } = await figmaPlugin();
  const figma = figmaConnection();
  const fake = figmaAnswering();
  const fetched = [];
  const put = new Map();
  const download = (where, headers) => {
    fetched.push({ where, headers });
    return { status: 200, headers: {}, base64: 'iVBORw0KGgo=', size: 8, contentType: 'image/png' };
  };
  const store = { put: (key, value, kind) => { put.set(key, { value, kind }); return { ok: true }; }, get: () => null, kind: () => null };

  const exported = withFigma(fake, () => call('exportImages').run(figma, FIG_KEY, '1:2, 1-9', 'png', 2, true), { download, store });
  assert.equal(fake.asked[0].url, `https://api.figma.com/v1/images/${FIG_KEY}?ids=1:2,1:9&format=png&scale=2`);
  assert.deepEqual(fetched, [{ where: 'https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/abc', headers: undefined }]);
  const [shown, hidden] = exported.images;
  assert.match(shown.contentKey, /^picture\.figma\.[a-z0-9]+\.png$/);
  assert.deepEqual(put.get(shown.contentKey), { value: 'iVBORw0KGgo=', kind: { contentType: 'image/png', binary: true } });
  assert.match(exported.note, /picture_view shows it to you/);
  assert.deepEqual([hidden.url, hidden.contentKey], [null, undefined]);
  assert.match(hidden.reason, /rendered nothing/);

  /* Where there is no session - a workflow step - the bytes come back instead. */
  const storeless = withFigma(figmaAnswering(), () => call('exportImages').run(figma, FIG_KEY, '1:2', 'png', 1, true), { download });
  assert.deepEqual([storeless.images[0].base64, storeless.images[0].contentType], ['iVBORw0KGgo=', 'image/png']);

  /* keep false answers the addresses only. */
  fetched.length = 0;
  const addresses = withFigma(figmaAnswering(), () => call('exportImages').run(figma, FIG_KEY, '1:2', 'svg', 1, false), { download, store });
  assert.equal(addresses.images[0].url, 'https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/abc');
  assert.equal(fetched.length, 0);
  assert.throws(() => call('exportImages').run(figma, FIG_KEY, '1:2', 'gif', 1, true), /not a format Figma exports/);
});

test('figma reads comments as threads, and writes them only where the connection allows', async () => {
  const { call } = await figmaPlugin();
  const reading = figmaConnection();
  const writing = figmaConnection({ allowChanges: 'yes' });

  const listed = withFigma(figmaAnswering(), () => call('listComments').run(reading, FIG_KEY, false, 50));
  assert.deepEqual([listed.open, listed.shown], [1, 1]);
  assert.deepEqual(listed.threads[0], {
    id: '100', author: 'Grace', created: '2026-12-02T09:00:00Z', message: 'Padding looks **off**', node: '1:2',
    link: `https://www.figma.com/design/${FIG_KEY}?node-id=1-2`, resolved: null,
    replies: [{ id: '101', author: 'Ada', created: '2026-12-02T10:00:00Z', message: 'Fixed in v2' }],
  });
  const everything = withFigma(figmaAnswering(), () => call('listComments').run(reading, FIG_KEY, true, 50));
  assert.equal(everything.shown, 2);

  /* Refused before anything is sent. */
  for (const [name, args] of [['postComment', [FIG_KEY, 'hi', '', 0, 0]], ['replyToComment', [FIG_KEY, '100', 'hi']], ['deleteComment', [FIG_KEY, '102']]]) {
    const fake = figmaAnswering();
    withFigma(fake, () => assert.throws(() => call(name).run(reading, ...args), new RegExp(`${name} changes Figma, and this Figma connection does not allow changes - nothing was sent`)));
    assert.equal(fake.asked.length, 0, `${name} sent nothing`);
  }

  /* Pinned to the layer a link names. */
  const posting = figmaAnswering();
  const posted = withFigma(posting, () => call('postComment').run(writing, `https://www.figma.com/design/${FIG_KEY}/App?node-id=1-3`, 'Use Heading/L here', '', 0, 0));
  const sent = posting.asked.find((one) => one.method === 'POST');
  assert.deepEqual(sent.body, { message: 'Use Heading/L here', client_meta: { node_id: '1:3', node_offset: { x: 0, y: 0 } } });
  assert.deepEqual([posted.posted.id, posted.posted.node], ['200', '1:3']);

  /* A reply to a reply goes to its thread, because Figma takes replies only on a thread's first comment. */
  const replying = figmaAnswering();
  withFigma(replying, () => call('replyToComment').run(writing, FIG_KEY, '101', 'Thanks'));
  assert.deepEqual(replying.asked.find((one) => one.method === 'POST').body, { message: 'Thanks', comment_id: '100' });

  /* Only the token owner's own comment is deleted; somebody else's is refused before Figma is asked. */
  const deleting = figmaAnswering();
  withFigma(deleting, () => assert.throws(() => call('deleteComment').run(writing, FIG_KEY, '100'), /comment 100 is Grace's.*nothing was deleted/));
  assert.equal(deleting.asked.some((one) => one.method === 'DELETE'), false);
  const own = withFigma(deleting, () => call('deleteComment').run(writing, FIG_KEY, '102'));
  assert.deepEqual([own.deleted, deleting.asked.at(-1).method, deleting.asked.at(-1).url], ['102', 'DELETE', `https://api.figma.com/v1/files/${FIG_KEY}/comments/102`]);
});

test('figma reads projects, libraries and variables, and says why variables are refused', async () => {
  const { call } = await figmaPlugin();
  const figma = figmaConnection({ teamId: '555' });

  assert.throws(() => call('listProjects').run(figmaConnection(), ''), /which team\?/);
  const [projects, byLink, files, components, styles, variables] = withFigma(figmaAnswering(), () => [
    call('listProjects').run(figma, ''),
    call('listProjects').run(figmaConnection(), 'https://www.figma.com/files/team/555/Design'),
    call('listProjectFiles').run(figma, 'https://www.figma.com/files/project/31/Mobile'),
    call('listComponents').run(figma, '', '', '', false, 100),
    call('listStyles').run(figma, FIG_KEY, '', 'text', 200),
    call('getVariables').run(figma, FIG_KEY, '', 300),
  ]);
  assert.deepEqual(projects.projects, [{ id: '31', name: 'Mobile' }, { id: '32', name: 'Web' }]);
  assert.deepEqual(byLink.projects, projects.projects);
  assert.deepEqual(files.files.map((one) => one.key), ['New222', 'Old111']);
  /* A team library pages by cursor. */
  assert.deepEqual(components.components.map((one) => [one.name, one.frame]), [['Badge', 'Misc'], ['Button', 'Buttons'], ['Input', 'Forms']]);
  assert.deepEqual(styles.styles.map((one) => one.name), ['Heading/L']);
  assert.deepEqual(variables.collections, [{
    id: 'VC:1', name: 'Colors', modes: ['Light', 'Dark'], defaultMode: 'Light', total: 2,
    variables: [
      { name: 'gray/900', type: 'COLOR', values: { Light: '#111111', Dark: '#ffffff80' } },
      { name: 'text/primary', type: 'COLOR', values: { Light: '→ gray/900', Dark: '→ gray/900' }, css: 'var(--text-primary)' },
    ],
  }]);

  const enterprise = figmaAnswering({
    [`GET /v1/files/${FIG_KEY}/variables/local`]: () => ({ status: 403, headers: {}, json: { status: 403, error: true, message: 'Limited by Figma plan' } }),
  });
  withFigma(enterprise, () => assert.throws(() => call('getVariables').run(figma, FIG_KEY, '', 300), /only to full members of an Enterprise organization/));
  const revoked = figmaAnswering({
    [`GET /v1/files/${FIG_KEY}/variables/local`]: () => ({ status: 403, headers: {}, json: { status: 403, err: 'Invalid token' } }),
  });
  withFigma(revoked, () => assert.throws(() => call('getVariables').run(figma, FIG_KEY, '', 300), /token is wrong, expired or revoked/));
});

test('figma says a 429 with its wait, and a refusal in words', async () => {
  const { plugin, call } = await figmaPlugin();
  const figma = figmaConnection();
  const busy = figmaAnswering({
    [`GET /v1/files/${FIG_KEY}`]: () => ({ status: 429, headers: { 'Retry-After': '37', 'X-Figma-Rate-Limit-Type': 'low' }, body: '' }),
  });
  let thrown;
  withFigma(busy, () => {
    try {
      call('getFile').run(figma, FIG_KEY, 0, '');
    } catch (failed) {
      thrown = failed;
    }
  });
  assert.match(thrown.message, /throttling these requests \(429\) and asks to wait 37 seconds/);
  assert.match(thrown.message, /View or Collab seat/);
  assert.deepEqual([thrown.status, thrown.retryAfter], [429, 37]);

  withFigma(figmaAnswering(), () => assert.throws(() => call('getFile').run(figma, 'Missing1234', 0, ''), /Figma answered 404 - Not found - there is no file Missing1234 the token's owner can open/));
  const scoped = figmaAnswering({ [`GET /v1/files/${FIG_KEY}/comments`]: () => ({ status: 403, headers: {}, json: { status: 403, err: 'Forbidden' } }) });
  withFigma(scoped, () => assert.throws(() => call('listComments').run(figma, FIG_KEY, false, 50), /may lack the file_comments:read scope/));

  /* The connection test: whose token it is, the default team, and whether it may write. */
  const check = plugin.connectionTypes()[0].check;
  assert.deepEqual(withFigma(figmaAnswering(), () => check(figmaConnection())), { ok: true, message: "the token is Ada (ada@example.com)'s; read only" });
  assert.deepEqual(
    withFigma(figmaAnswering(), () => check(figmaConnection({ teamId: '555', allowChanges: 'yes' }))),
    { ok: true, message: "the token is Ada (ada@example.com)'s, team Design with 2 projects; changes allowed" },
  );
  const bad = withFigma(figmaAnswering({ 'GET /v1/me': () => ({ status: 403, headers: {}, json: { status: 403, err: 'Invalid token' } }) }), () => check(figmaConnection()));
  assert.equal(bad.ok, false);
  assert.match(bad.message, /token is wrong, expired or revoked/);
});

test('the miro plugin declares what the server would accept', async () => {
  const inspected = await inspect(shipped('miro'));

  assert.equal(inspected.id, 'miro');
  assert.deepEqual(validate(inspected), []);

  /* A connection kind of its own: Miro's API by default, the default board, the team and the switch. */
  assert.equal(inspected.connectionTypes.length, 1);
  const [kind] = inspected.connectionTypes;
  assert.deepEqual([kind.name, kind.label, kind.defaultUrl, kind.checks], ['miro', 'Miro', 'https://api.miro.com', true]);
  assert.deepEqual(kind.fields.map((field) => field.name), ['defaultBoard', 'teamId', 'allowChanges']);
  assert.ok(kind.guide.length <= 4000, `the guide is ${kind.guide.length} characters`);
  assert.match(kind.guide, /boards:read/);
  assert.match(kind.guide, /api\.miro\.com/);

  assert.deepEqual(inspected.permissions, []);
  assert.deepEqual(inspected.capabilities, ['NETWORK_REQUEST']);

  const reads = ['listBoards', 'getBoard', 'listItems', 'getItem', 'listFrameItems', 'listConnectors', 'listTags', 'listBoardMembers'];
  const changes = [
    'createStickyNote', 'createStickyNotes', 'createText', 'createShape', 'createCard', 'createFrame', 'createConnector',
    'updateItem', 'deleteItem', 'tagItem', 'untagItem', 'createBoard', 'copyBoard',
  ];
  assert.deepEqual(inspected.functions.map((declared) => declared.name), [...reads, ...changes]);
  /* Each a tool of its own, so each is granted to an agent on its own. */
  assert.deepEqual(inspected.tools.map((declared) => declared.name), [...reads, ...changes]);
  for (const declared of inspected.functions) {
    assert.deepEqual([declared.params[0].name, declared.params[0].type], ['miro', 'connection'], `${declared.name} takes Miro first`);
    if (changes.includes(declared.name)) {
      assert.match(declared.description, /a (destructive )?change, which the connection must allow/, `${declared.name} says it changes`);
    } else {
      assert.match(declared.description, /Reads only\.$/, `${declared.name} says it only reads`);
    }
  }
  assert.equal(inspected.skills.length, 1);
});

const MIRO_BOARD = 'uXjVO1234ab=';
const MIRO_PATH = `/v2/boards/${MIRO_BOARD}`;

/** A Miro connection as the server hands one over. */
function miroConnection(fields = {}) {
  return {
    id: 9,
    type: 'HTTP',
    pluginType: 'miro/miro',
    url: 'https://api.miro.com',
    authType: 'API_KEY',
    secret: 'eyJmiro-t0ken',
    headers: { Authorization: 'eyJmiro-t0ken' },
    fields: { defaultBoard: '', ...fields },
  };
}

const miroItem = (id, type, extra = {}) => ({
  id,
  type,
  data: {},
  position: { x: 0, y: 0, origin: 'center', relativeTo: 'canvas_center' },
  geometry: { width: 200, height: 200 },
  ...extra,
});

/**
 * Miro's API, answering as it does and remembering every request: routed by
 * method and path without the query, which is the test's to read.
 */
function miroAnswering(overrides = {}) {
  const asked = [];
  const reply = (status, json, headers = {}) => ({ status, headers, body: json === undefined ? '' : JSON.stringify(json), json });
  const query = (what) => Object.fromEntries((what.url.split('?')[1] ?? '').split('&').filter(Boolean).map((one) => one.split('=').map(decodeURIComponent)));
  let made = 0;
  const routes = {
    'GET /v1/oauth-token': () => reply(200, { type: 'oauth_token', scopes: ['boards:read', 'boards:write'], team: { id: '30744', name: 'Acme' }, user: { id: '1', name: 'Ada' } }),
    'GET /v2/boards': (what) => reply(200, {
      data: [{ id: MIRO_BOARD, name: 'Retro', description: 'Sprint 12', viewLink: `https://miro.com/app/board/${MIRO_BOARD}/`, owner: { name: 'Ada' }, team: { name: 'Acme' }, modifiedAt: '2026-12-01T10:00:00Z' }],
      total: 1, size: 1, offset: Number(query(what).offset ?? 0),
    }),
    [`GET ${MIRO_PATH}`]: () => reply(200, { id: MIRO_BOARD, name: 'Retro', currentUserMembership: { role: 'editor' } }),
    [`GET ${MIRO_PATH}/items`]: (what) => {
      const asks = query(what);
      if (asks.type === 'frame') return reply(200, { data: [miroItem('900', 'frame', { data: { title: 'Went well' } })], total: 1 });
      if (asks.parent_item_id === '900') {
        return reply(200, { data: [miroItem('11', 'sticky_note', { data: { content: '<p>child</p>' }, parent: { id: '900' }, position: { x: 150, y: 214, relativeTo: 'parent_top_left' }, geometry: { width: 199, height: 228 } })] });
      }
      if (asks.type === 'sticky_note') {
        return reply(200, { data: [miroItem('10', 'sticky_note', { data: { content: '<p>Fast &amp; <em>calm</em></p><p>deploys</p>' }, parent: { id: '900' } })] });
      }
      if (asks.cursor === 'two') {
        return reply(200, { data: [miroItem('12', 'card', { data: { title: '<p>Ship it</p>', description: '<p>by <strong>Friday</strong></p>' }, style: { cardTheme: '#2d9bf0' }, position: { x: 1000, y: 0 } })], total: 3 });
      }
      return reply(200, {
        data: [
          miroItem('10', 'sticky_note', { data: { content: '<p>Fast &amp; <em>calm</em></p><p>deploys</p>' }, style: { fillColor: 'light_yellow' }, parent: { id: '900' }, position: { x: 150.4, y: 214.7 } }),
          miroItem('900', 'frame', { data: { title: 'Went well' }, position: { x: 0, y: 0 }, geometry: { width: 1000, height: 600 } }),
        ],
        total: 3,
        cursor: 'two',
      }, { 'X-RateLimit-Limit': '100000', 'X-RateLimit-Remaining': '99000', 'X-RateLimit-Reset': '1' });
    },
    [`GET ${MIRO_PATH}/items/10`]: () => reply(200, miroItem('10', 'sticky_note', { data: { content: '<p>Fast</p>' }, style: { fillColor: 'light_yellow' }, parent: { id: '900' } })),
    [`GET ${MIRO_PATH}/items/12`]: () => reply(200, miroItem('12', 'card', { data: { title: 'Ship it' } })),
    [`GET ${MIRO_PATH}/items/13`]: () => reply(200, miroItem('13', 'shape', { data: { content: 'box', shape: 'rectangle' } })),
    [`GET ${MIRO_PATH}/items/900`]: () => reply(200, miroItem('900', 'frame', { data: { title: 'Went well' }, position: { x: 0, y: 0 }, geometry: { width: 1000, height: 600 } })),
    [`GET ${MIRO_PATH}/connectors/77`]: () => reply(200, { id: '77', startItem: { id: '10' }, endItem: { id: '12' }, shape: 'curved', captions: [] }),
    [`GET ${MIRO_PATH}/connectors`]: () => reply(200, { data: [{ id: '77', startItem: { id: '10' }, endItem: { id: '12' }, shape: 'curved', captions: [{ content: '<p>leads to</p>' }] }] }),
    [`GET ${MIRO_PATH}/tags`]: () => reply(200, { data: [{ id: '5', title: 'Urgent', fillColor: 'red' }], total: 1 }),
    [`POST ${MIRO_PATH}/tags`]: (what) => reply(201, { id: '6', title: what.body.title, fillColor: what.body.fillColor }),
    [`POST ${MIRO_PATH}/items/10`]: () => reply(204),
    [`POST ${MIRO_PATH}/frames`]: (what) => reply(201, miroItem('901', 'frame', { data: what.body.data, position: what.body.position, geometry: what.body.geometry })),
    [`PATCH ${MIRO_PATH}/frames/900`]: (what) => reply(200, miroItem('900', 'frame', { position: what.body.position, geometry: what.body.geometry })),
    [`POST ${MIRO_PATH}/items/bulk`]: (what) => reply(201, { data: what.body.map((one) => miroItem(String(1000 + made++), one.type, { data: one.data, position: one.position, geometry: { width: one.geometry.width, height: one.geometry.width * 228 / 199 }, parent: one.parent })) }),
    [`POST ${MIRO_PATH}/sticky_notes`]: (what) => reply(201, miroItem('50', 'sticky_note', { data: what.body.data, style: what.body.style, position: what.body.position, parent: what.body.parent })),
    [`PATCH ${MIRO_PATH}/sticky_notes/10`]: (what) => reply(200, miroItem('10', 'sticky_note', { data: what.body.data ?? { content: '<p>Fast</p>' }, style: what.body.style, position: what.body.position })),
    [`DELETE ${MIRO_PATH}/connectors/77`]: () => reply(204),
    ...overrides,
  };
  return {
    asked,
    request: (what) => {
      asked.push(what);
      const path = what.url.split('?')[0].replace(/^https:\/\/api\.miro\.com/, '');
      const route = routes[`${what.method} ${path}`];
      if (route === undefined) return reply(404, { type: 'error', status: 404, code: 'notFound', message: `nothing at ${what.method} ${path}` });
      return route(what);
    },
  };
}

async function miroPlugin() {
  const url = new URL('../../plugins/miro/miro.js', import.meta.url);
  const { default: Miro } = await import(url.href);
  const plugin = Object.create(Miro.prototype);
  const functions = plugin.functions();
  return { plugin, call: (name) => functions.find((one) => one.name === name) };
}

/** Runs `body` with Miro answering through `fake`, the real door put back after. */
function withMiro(fake, body) {
  const front = globalThis.orknux.http.request;
  try {
    globalThis.orknux.http.request = fake.request;
    return body();
  } finally {
    globalThis.orknux.http.request = front;
  }
}

test('miro reads a board by its link, follows the cursor, and answers items as short rows', async () => {
  const { call } = await miroPlugin();
  const miro = miroConnection();

  assert.throws(() => call('listItems').run(null), /no Miro connection was given/);
  assert.throws(() => call('listItems').run(7), /not a Miro connection of this plugin's kind/);
  assert.throws(() => call('listItems').run({ ...miro, secret: '' }), /has no access token/);
  assert.throws(() => call('listItems').run(miro, ''), /which board\?/);
  assert.throws(() => call('listItems').run(miro, 'https://example.com/board'), /not a Miro board link/);

  const fake = miroAnswering();
  const listed = withMiro(fake, () => call('listItems').run(miro, `https://miro.com/app/board/${encodeURIComponent(MIRO_BOARD)}/?share_link_id=1`, '', 200, ''));

  /* The token as a bearer, the board id's = kept in the path, and Miro's page size. */
  assert.ok(fake.asked.every((one) => one.headers.authorization === 'Bearer eyJmiro-t0ken'));
  assert.equal(fake.asked[0].url, `https://api.miro.com${MIRO_PATH}/items?limit=50`);
  assert.equal(fake.asked[1].url, `https://api.miro.com${MIRO_PATH}/items?limit=50&cursor=two`);

  assert.equal(listed.board, MIRO_BOARD);
  assert.deepEqual(listed.items[0], {
    id: '10', type: 'sticky_note', text: 'Fast & calm\ndeploys', x: 150, y: 215, width: 200, height: 200,
    color: 'light_yellow', frame: '900', frameTitle: 'Went well',
  });
  assert.equal(listed.items[2].text, 'Ship it\nby Friday');
  assert.equal(listed.items[2].color, '#2d9bf0');
  assert.deepEqual(listed.byType, { sticky_note: 1, frame: 1, card: 1 });
  assert.equal(listed.cut, false);
  assert.equal(listed.rateLimit, undefined, 'a budget that is not low is not mentioned');

  /* A cap is a cap, and says so. */
  const capped = withMiro(miroAnswering(), () => call('listItems').run(miro, MIRO_BOARD, '', 2, ''));
  assert.equal(capped.shown, 2);
  assert.equal(capped.cut, true);
  assert.match(capped.note, /only the first 2 items are listed/);

  /* Several types are asked one by one, connectors from their own list with both ends named. */
  const typed = miroAnswering();
  const both = withMiro(typed, () => call('listItems').run(miro, MIRO_BOARD, 'stickies, connectors, frame', 200, ''));
  assert.deepEqual(typed.asked.map((one) => one.url.replace('https://api.miro.com', '')).slice(0, 2), [
    `${MIRO_PATH}/items?type=sticky_note&limit=50`, `${MIRO_PATH}/items?type=frame&limit=50`,
  ]);
  const line = both.items.find((one) => one.type === 'connector');
  assert.equal(line.caption, 'leads to');
  assert.equal(line.from, '10');
  assert.equal(line.fromText, 'Fast & calm\ndeploys');
  assert.throws(() => call('listItems').run(miro, MIRO_BOARD, 'widgets', 200, ''), /widgets is not an item type/);

  /* A link to one item names its board, so the board may be left out. */
  const one = withMiro(miroAnswering(), () => call('getItem').run(miro, `https://miro.com/app/board/${MIRO_BOARD}/?moveToWidget=10&cot=14`, ''));
  assert.deepEqual([one.board, one.id, one.text, one.frameTitle], [MIRO_BOARD, '10', 'Fast', 'Went well']);
  assert.equal(one.link, `https://miro.com/app/board/${MIRO_BOARD}/?moveToWidget=10&cot=14`);
  assert.throws(() => call('getItem').run(miro, `https://miro.com/app/board/${MIRO_BOARD}/?moveToWidget=10`, 'uXjVOother='), /on board uXjVO1234ab=, not on uXjVOother=/);
  assert.throws(() => call('getItem').run(miro, 'abc', MIRO_BOARD), /abc is not a Miro item id/);

  /* An id that is not an item is looked for among the connectors. */
  const connector = withMiro(miroAnswering(), () => call('getItem').run(miro, '77', MIRO_BOARD));
  assert.deepEqual([connector.type, connector.from, connector.fromText, connector.toText], ['connector', '10', 'Fast', 'Ship it']);

  /* The connection's default board answers where a call names none. */
  const fallback = withMiro(miroAnswering(), () => call('getBoard').run(miroConnection({ defaultBoard: `https://miro.com/app/board/${MIRO_BOARD}/` }), ''));
  assert.deepEqual([fallback.name, fallback.yourRole], ['Retro', 'editor']);
});

test('every miro change is refused, with nothing sent, until the connection allows changes', async () => {
  const { call } = await miroPlugin();
  const miro = miroConnection({ defaultBoard: MIRO_BOARD });
  const fake = miroAnswering();
  const attempts = {
    createStickyNote: ['hi'],
    createStickyNotes: [['a', 'b']],
    createText: ['hi'],
    createShape: ['hi'],
    createCard: ['hi'],
    createFrame: ['Ideas'],
    createConnector: ['10', '12'],
    updateItem: ['10', '', 'new words'],
    deleteItem: ['10'],
    tagItem: ['10', 'Urgent'],
    untagItem: ['10', 'Urgent'],
    createBoard: ['New'],
    copyBoard: [MIRO_BOARD],
  };
  withMiro(fake, () => {
    for (const [name, args] of Object.entries(attempts)) {
      assert.throws(() => call(name).run(miro, ...args), new RegExp(`${name} changes Miro, and this Miro connection does not allow changes - nothing was sent`), name);
    }
  });
  assert.deepEqual(fake.asked, [], 'nothing reached Miro');
});

test('miro lays a brainstorm out as a grid in a new frame, sized to fit, twenty notes at a time', async () => {
  const { call } = await miroPlugin();
  const miro = miroConnection({ defaultBoard: MIRO_BOARD, allowChanges: 'yes' });
  const fake = miroAnswering();
  const notes = Array.from({ length: 25 }, (_, index) => (index === 0 ? { content: 'a < b\nand c', color: 'pink' } : `idea ${index}`));
  const laid = withMiro(fake, () => call('createStickyNotes').run(miro, notes, '', '', 'Ideas', 'yellow', {}));

  /* The frame goes right of everything on the board, which ends with the card at x 1000, 200 wide. */
  const framed = fake.asked.find((one) => one.method === 'POST' && one.url.endsWith('/frames'));
  const columns = 5;
  const width = 199;
  const height = 228;
  const gap = 40;
  assert.deepEqual(framed.body.geometry, { width: columns * width + 4 * gap + 200, height: 5 * height + 4 * gap + 200 });
  assert.equal(framed.body.position.x - framed.body.geometry.width / 2, 1100 + 200);
  assert.equal(laid.frameCreated.title, 'Ideas');

  /* Twenty, then five, every one in the new frame. */
  const bulks = fake.asked.filter((one) => one.url.endsWith('/items/bulk'));
  assert.deepEqual(bulks.map((one) => one.body.length), [20, 5]);
  const sent = bulks.flatMap((one) => one.body);
  assert.ok(sent.every((one) => one.parent.id === '901' && one.type === 'sticky_note'));
  /* Plain text escaped and its lines kept; a colour per note where it named one. */
  assert.equal(sent[0].data.content, '<p>a &lt; b</p><p>and c</p>');
  assert.equal(sent[0].style.fillColor, 'pink');
  assert.equal(sent[1].style.fillColor, 'yellow');

  /* Nothing overlaps, and everything is inside the frame. */
  const boxes = sent.map((one) => ({ left: one.position.x - width / 2, right: one.position.x + width / 2, top: one.position.y - (width * height / 199) / 2, bottom: one.position.y + (width * height / 199) / 2 }));
  for (const [index, box] of boxes.entries()) {
    assert.ok(box.left >= 0 && box.top >= 0 && box.right <= framed.body.geometry.width && box.bottom <= framed.body.geometry.height, `note ${index} is outside the frame`);
    for (const other of boxes.slice(index + 1)) {
      assert.ok(box.right <= other.left || other.right <= box.left || box.bottom <= other.top || other.bottom <= box.top, 'two notes overlap');
    }
  }
  assert.equal(laid.created, 25);
  assert.deepEqual([laid.grid.columns, laid.grid.rows], [5, 5]);
});

test('miro puts notes below what a frame holds, grows the frame in place, and keeps what it made when Miro refuses the rest', async () => {
  const { call } = await miroPlugin();
  const miro = miroConnection({ defaultBoard: MIRO_BOARD, allowChanges: 'yes' });
  let bulks = 0;
  const fake = miroAnswering({
    [`POST ${MIRO_PATH}/items/bulk`]: (what) => {
      bulks += 1;
      if (bulks === 2) return { status: 429, headers: { 'X-RateLimit-Limit': '100000', 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(Math.floor(Date.now() / 1000) + 30) }, body: '{}', json: {} };
      return { status: 201, headers: {}, body: '', json: { data: what.body.map((one, index) => ({ id: String(2000 + index), type: 'sticky_note', data: one.data, position: one.position, parent: one.parent })) } };
    },
  });
  const notes = Array.from({ length: 24 }, (_, index) => `note ${index}`);
  const laid = withMiro(fake, () => call('createStickyNotes').run(miro, notes, '', 'https://miro.com/app/board/uXjVO1234ab=/?moveToWidget=900', '', 'light_yellow', { columns: 6 }));

  /* The child ends at 214 + 228/2 = 328, so the grid starts a margin below it. */
  const first = fake.asked.find((one) => one.url.endsWith('/items/bulk')).body[0];
  assert.equal(first.position.y - (199 * 228 / 199) / 2, 328 + 100);
  assert.equal(first.position.x - 199 / 2, 100);

  /* Four rows of 228 and gaps do not fit in 600, so the frame grew - its top-left (-500, -300) kept. */
  const grown = fake.asked.find((one) => one.method === 'PATCH');
  assert.equal(grown.body.position.x - grown.body.geometry.width / 2, -500);
  assert.equal(grown.body.position.y - grown.body.geometry.height / 2, -300);
  assert.ok(grown.body.geometry.height >= 428 + 4 * 228 + 3 * 40 + 100);
  assert.deepEqual(laid.frameGrew.from, { width: 1000, height: 600 });

  /* The first twenty stay made; the rest are named, with when to ask again. */
  assert.equal(laid.created, 20);
  assert.deepEqual(laid.notCreated, ['note 20', 'note 21', 'note 22', 'note 23']);
  assert.match(laid.failed, /credit budget for the minute is spent \(429\) - it resets in (29|30|31) seconds/);
  assert.match(laid.note, /20 of 24 notes were made/);
  assert.equal(laid.rateLimit.remaining, 0);
});

test('miro says a refusal in words, and a spent budget with when it resets', async () => {
  const { call, plugin } = await miroPlugin();
  const miro = miroConnection({ defaultBoard: MIRO_BOARD, allowChanges: 'yes' });

  const forbidden = miroAnswering({
    [`POST ${MIRO_PATH}/sticky_notes`]: () => ({ status: 403, headers: {}, body: '', json: { type: 'error', status: 403, code: 'insufficientPermissions', message: 'Insufficient permissions' } }),
    [`GET ${MIRO_PATH}/items`]: () => ({ status: 200, headers: {}, body: '', json: { data: [] } }),
  });
  assert.throws(
    () => withMiro(forbidden, () => call('createStickyNote').run(miro, 'hi')),
    (error) => /Miro answered 403 - insufficientPermissions: Insufficient permissions - the token may not do this - it needs the boards:write scope/.test(error.message) && error.status === 403,
  );
  /* On an empty board a free spot is the middle. */
  const placed = forbidden.asked.find((one) => one.method === 'POST').body;
  assert.deepEqual([placed.position.x, placed.position.y], [0, 0]);

  const spent = miroAnswering({
    'GET /v2/boards': () => ({ status: 429, headers: { 'Retry-After': '12' }, body: '', json: { status: 429 } }),
  });
  assert.throws(
    () => withMiro(spent, () => call('listBoards').run(miro, '', 50)),
    (error) => error.status === 429 && error.retryAfter === 12 && /resets in 12 seconds/.test(error.message),
  );

  const low = miroAnswering({
    'GET /v2/boards': () => ({ status: 200, headers: { 'x-ratelimit-limit': '100000', 'x-ratelimit-remaining': '5000', 'x-ratelimit-reset': '40' }, body: '', json: { data: [], total: 0 } }),
  });
  const quiet = withMiro(low, () => call('listBoards').run(miro, 'nothing', 50));
  assert.equal(quiet.rateLimit.resetsInSeconds, 40);
  assert.match(quiet.rateLimit.note, /only 5000 of this token's 100000 Miro credits/);
  assert.match(quiet.note, /no board this token can see matches nothing/);

  /* The connection test says who the token is, what it sees, and whether it may change. */
  const checked = withMiro(miroAnswering(), () => plugin.connectionTypes()[0].check(miro));
  assert.deepEqual(checked, { ok: true, message: "Ada's token in team Acme works - 1 board visible, scopes boards:read boards:write, default board Retro; changes allowed" });
  const readOnly = miroAnswering({ 'GET /v1/oauth-token': () => ({ status: 200, headers: {}, body: '', json: { scopes: ['boards:read'], user: { name: 'Ada' } } }) });
  assert.match(withMiro(readOnly, () => plugin.connectionTypes()[0].check(miro)).message, /no boards:write scope, so every change will be refused/);
  const gone = miroAnswering({ [`GET ${MIRO_PATH}`]: () => ({ status: 404, headers: {}, body: '', json: {} }) });
  assert.equal(withMiro(gone, () => plugin.connectionTypes()[0].check(miro)).ok, false);
});

test('miro sends its token only over https to a plain host, however the address is dressed', async () => {
  const { call } = await miroPlugin();
  for (const url of ['https://api.miro.com:x@evil.example', 'https://api.miro.com@evil.example', 'http://api.miro.com', 'https://api.miro.com%2Eevil.example']) {
    const fake = miroAnswering();
    const miro = { ...miroConnection({ defaultBoard: MIRO_BOARD }), url };
    assert.throws(() => withMiro(fake, () => call('listBoards').run(miro, '', 50)), /should be an https address with a plain host/, url);
    assert.equal(fake.asked.length, 0, `nothing was sent for ${url}`);
  }
});

test('miro resizes a sticky note by either side, refuses a text its height in words, and keeps only inline tags in written HTML', async () => {
  const { call } = await miroPlugin();
  const miro = miroConnection({ defaultBoard: MIRO_BOARD, allowChanges: 'yes' });
  const text = miroAnswering({
    [`GET ${MIRO_PATH}/items/14`]: () => ({ status: 200, headers: {}, body: '', json: miroItem('14', 'text', { data: { content: '<p>hello</p>' } }) }),
    [`PATCH ${MIRO_PATH}/texts/14`]: (what) => ({ status: 200, headers: {}, body: '', json: miroItem('14', 'text', { data: what.body.data ?? { content: '<p>hello</p>' } }) }),
  });

  /* A sticky note takes its height alone; Miro keeps its proportions. */
  const tall = miroAnswering();
  withMiro(tall, () => call('updateItem').run(miro, '10', '', '', {}, '', { height: 400 }, '', {}));
  assert.deepEqual(tall.asked.find((one) => one.method === 'PATCH').body, { geometry: { height: 400 } });
  assert.throws(() => withMiro(miroAnswering(), () => call('updateItem').run(miro, '10', '', '', {}, '', { width: 300, height: 400 }, '', {})), /a sticky note keeps its proportions, so Miro takes its width or its height, not both/);

  /* A text's height follows its words, so asking for one is said rather than dropped. */
  assert.throws(() => withMiro(text, () => call('updateItem').run(miro, '14', '', '', {}, '', { height: 400 }, '', {})), /a text grows to fit what it says, so Miro takes only its width/);
  assert.ok(!text.asked.some((one) => one.method === 'PATCH'), 'nothing was changed');

  /* Written HTML: Miro's inline tags kept, everything else shown as text. */
  const writing = miroAnswering();
  withMiro(writing, () => call('updateItem').run(
    miro, '10', '',
    '<b onclick="x()">bold</b> <script>alert(1)</script><img src=x onerror=alert(1)> <a href="javascript:alert(1)">no</a> <a href="https://example.com/?a=1&amp;b=2" style="x">yes</a> R&D &amp; co<br/>',
    {}, '', {}, '', {},
  ));
  assert.equal(
    writing.asked.find((one) => one.method === 'PATCH').body.data.content,
    '<b>bold</b> &lt;script&gt;alert(1)&lt;/script&gt;&lt;img src=x onerror=alert(1)&gt; <a>no</a> <a href="https://example.com/?a=1&amp;b=2">yes</a> R&amp;D &amp; co<br>',
  );
});

test('miro tags, updates and deletes the way each kind of item takes it', async () => {
  const { call } = await miroPlugin();
  const miro = miroConnection({ defaultBoard: MIRO_BOARD, allowChanges: 'yes' });

  /* A tag the board lacks is made, then put on the note. */
  const tagging = miroAnswering();
  const tagged = withMiro(tagging, () => call('tagItem').run(miro, '10', 'Later', '', 'cyan'));
  assert.deepEqual(tagged.tag, { id: '6', title: 'Later', color: 'cyan' });
  assert.equal(tagged.tagCreated, true);
  assert.equal(tagging.asked.at(-1).url, `https://api.miro.com${MIRO_PATH}/items/10?tag_id=6`);
  /* One it has is found by title in any case, and nothing is made. */
  const existing = miroAnswering();
  assert.equal(withMiro(existing, () => call('tagItem').run(miro, '10', 'urgent', '', 'red')).tag.id, '5');
  assert.ok(!existing.asked.some((one) => one.method === 'POST' && one.url.endsWith('/tags')));
  assert.throws(() => withMiro(miroAnswering(), () => call('tagItem').run(miro, '13', 'Urgent', '', 'red')), /a shape cannot carry a tag - Miro tags only sticky notes and cards/);

  /* An update goes to the endpoint of the item's own type, colour checked as that type takes it. */
  const updating = miroAnswering();
  const updated = withMiro(updating, () => call('updateItem').run(miro, '10', '', 'Faster', { x: 10, y: 20 }, 'green', {}, '', {}));
  const patch = updating.asked.find((one) => one.method === 'PATCH');
  assert.equal(patch.url, `https://api.miro.com${MIRO_PATH}/sticky_notes/10`);
  assert.deepEqual(patch.body, { data: { content: '<p>Faster</p>' }, style: { fillColor: 'green' }, position: { x: 10, y: 20, origin: 'center' } });
  assert.equal(updated.before.text, 'Fast');
  assert.equal(updated.text, 'Faster');
  assert.throws(() => withMiro(miroAnswering(), () => call('updateItem').run(miro, '10', '', '', {}, '#123456', {}, '', {})), /#123456 is not a sticky note colour/);

  /* A connector is deleted through the connectors, and the answer says what it was. */
  const deleting = miroAnswering();
  const deleted = withMiro(deleting, () => call('deleteItem').run(miro, '77'));
  assert.equal(deleting.asked.at(-1).method, 'DELETE');
  assert.equal(deleting.asked.at(-1).url, `https://api.miro.com${MIRO_PATH}/connectors/77`);
  assert.deepEqual([deleted.deleted.type, deleted.deleted.from, deleted.deleted.to], ['connector', '10', '12']);
});

/*
 * Go. Pure computation, so every test below drives the real rules and the
 * real engine - no stand-in for anything - with the record as the only state.
 */

const goPlugin = async () => {
  const { default: Go } = await import(new URL('../../plugins/go/go.js', import.meta.url).href);
  const plugin = new Go();
  const functions = plugin.functions();
  return (name, ...args) => functions.find((one) => one.name === name).run.call(plugin, ...args);
};

/** A point as a person writes it (D4) as SGF (dd) on an n-board. */
function goSgfPoint(name, n) {
  const x = 'ABCDEFGHJKLMNOPQRST'.indexOf(name[0]);
  const y = n - Number(name.slice(1));
  return String.fromCharCode(97 + x) + String.fromCharCode(97 + y);
}

/** A record of a position set up by hand, with whoever is to move and who plays what. */
function goPosition({ n = 9, black = [], white = [], toMove = 'B', pb = '', pw = '', moves = '', rules = 'Chinese', komi = null }) {
  const ab = black.length > 0 ? 'AB' + black.map((one) => `[${goSgfPoint(one, n)}]`).join('') : '';
  const aw = white.length > 0 ? 'AW' + white.map((one) => `[${goSgfPoint(one, n)}]`).join('') : '';
  const km = komi === null ? '' : `KM[${komi}]`;
  return `(;GM[1]FF[4]SZ[${n}]RU[${rules}]${km}PB[${pb}]PW[${pw}]${ab}${aw}PL[${toMove}]${moves})`;
}

test('the go plugin declares what the server would accept, and asks for nothing', async () => {
  const inspected = await inspect(shipped('go'));

  assert.equal(inspected.id, 'go');
  assert.deepEqual(validate(inspected), []);
  assert.deepEqual(inspected.permissions, []);
  assert.deepEqual(inspected.capabilities, []);
  assert.deepEqual(inspected.connectionTypes, []);
  const surface = ['new_game', 'play', 'engine_move', 'board', 'score', 'undo', 'load_sgf'];
  assert.deepEqual(inspected.functions.map((one) => one.name), surface);
  assert.deepEqual(inspected.tools.map((one) => one.name), ['new_game', 'play', 'engine_move', 'board', 'score', 'undo', 'load_sgf']);
  assert.deepEqual(inspected.parameters.map((one) => [one.name, one.type, one.required]), [
    ['statementLimit', 'number', false],
    ['boardTheme', 'string', false],
  ]);
  assert.deepEqual(inspected.skills.map((one) => one.id), ['go-in-chat']);
  /* Every tool that reads a game takes it last and optional, so a chat can leave it out. */
  for (const declared of inspected.functions.filter((one) => one.name !== 'new_game' && one.name !== 'load_sgf')) {
    const last = declared.params[declared.params.length - 1];
    assert.equal(last.name, 'game', `${declared.name} takes the game last`);
    assert.equal(last.required, false);
  }
});

test('go: a new game is the empty board, its record and a picture, with handicap stones on the star points', async () => {
  const go = await goPlugin();

  const nine = go('new_game', 9, 'black', 'chinese', 0, null);
  assert.equal(nine.size, 9);
  assert.equal(nine.komi, 7.5);
  assert.equal(nine.toMove, 'black');
  assert.equal(nine.you, 'black');
  assert.equal(nine.engine, 'white');
  assert.match(nine.sgf, /^\(;GM\[1\]FF\[4\].*SZ\[9\]RU\[Chinese\]KM\[7\.5\]PB\[You\]PW\[Orknux\]\)$/);
  assert.equal(nine.pictureType, 'image/png');
  assert.match(nine.board.split('\n')[0], /^ {3}A B C D E F G H J$/);

  const japanese = go('new_game', 19, 'black', 'japanese', 4, null);
  assert.equal(japanese.komi, 0.5);
  assert.equal(japanese.toMove, 'white');
  assert.equal(japanese.engine, 'white');
  assert.match(japanese.said, /White \(Orknux\) to move: call go_engine_move/);
  /* D4, Q4, D16 and Q16, and nowhere else. */
  const rows = japanese.board.split('\n');
  const at = (name) => rows[1 + 19 - Number(name.slice(1))][3 + 2 * 'ABCDEFGHJKLMNOPQRST'.indexOf(name[0])];
  for (const point of ['D4', 'Q4', 'D16', 'Q16']) assert.equal(at(point), 'X', point);
  assert.equal(japanese.board.split('X').length - 1, 4);

  assert.equal(go('new_game', 13, 'white', 'japanese', 0, null).komi, 6.5);
  assert.equal(go('new_game', 9, 'black', 'chinese', 0, 5).komi, 5);
  assert.throws(() => go('new_game', 11, 'black', 'chinese', 0, null), /9, 13 or 19/);
  assert.throws(() => go('new_game', 9, 'red', 'chinese', 0, null), /not a colour/);
});

test('go: stones are captured, alone and as a group, and the captures are counted', async () => {
  const go = await goPlugin();
  const record = goPosition({ black: ['C5', 'F5', 'D6', 'E6', 'D4'], white: ['D5', 'E5'], toMove: 'B' });

  const played = go('play', 'E4', false, record);
  assert.equal(played.played, true);
  assert.deepEqual(played.captured.sort(), ['D5', 'E5']);
  assert.equal(played.captures.black, 2);
  assert.match(played.said, /Black played E4, capturing 2 stones \(D5 E5\)/);
  assert.match(played.board, /\(X\)/);
  assert.equal(played.toMove, 'white');
  /* The record grew by exactly that move, in SGF. */
  assert.match(played.sgf, /;B\[ef\]\)$/);
});

test('go: suicide is refused, and a move with no liberties of its own that captures is not suicide', async () => {
  const go = await goPlugin();

  const corner = goPosition({ black: ['B1', 'A2'], white: ['J9'], toMove: 'W' });
  const refused = go('play', 'A1', false, corner);
  assert.equal(refused.played, false);
  assert.match(refused.refused, /no liberties and capture nothing, and suicide is not allowed/);
  /* Nothing was added to the record. */
  assert.equal(refused.moveNumber, 0);
  assert.equal(refused.toMove, 'white');

  const occupied = go('play', 'B1', false, corner);
  assert.match(occupied.refused, /B1 already holds a black stone/);

  assert.throws(() => go('play', 'I5', false, corner), /no column I/);
  assert.throws(() => go('play', 'K5', false, corner), /off the 9x9 board/);
  assert.throws(() => go('play', 'the corner', false, corner), /is not a move/);
});

test('go: a ko may not be retaken at once, and may be after a move elsewhere', async () => {
  const go = await goPlugin();
  const record = goPosition({ black: ['C5', 'D6', 'D4'], white: ['D5', 'E6', 'E4', 'F5'], toMove: 'B' });

  const taken = go('play', 'E5', false, record);
  assert.equal(taken.played, true);
  assert.deepEqual(taken.captured, ['D5']);
  assert.equal(taken.ko, 'D5');

  const retaken = go('play', 'D5', false, taken.sgf);
  assert.equal(retaken.played, false);
  assert.match(retaken.refused, /take the ko straight back/);

  const threat = go('play', 'J9', false, taken.sgf);
  assert.equal(threat.ko, null);
  const answer = go('play', 'A1', false, threat.sgf);
  const back = go('play', 'D5', false, answer.sgf);
  assert.equal(back.played, true);
  assert.deepEqual(back.captured, ['E5']);
});

test('go: a record is read back with its setup, passes and only its main line, and an illegal one is refused by move', async () => {
  const go = await goPlugin();

  const loaded = go(
    'load_sgf',
    '(;GM[1]FF[4]SZ[9]KM[6.5]RU[Japanese]PB[Ann]PW[Ben]AB[aa:ab]AW[ii];B[ee](;W[ff];B[tt];W[])(;W[gg]))',
    'white',
  );
  assert.equal(loaded.rules, 'japanese');
  assert.equal(loaded.komi, 6.5);
  assert.equal(loaded.moveNumber, 4);
  assert.equal(loaded.over, true);
  assert.equal(loaded.consecutivePasses, 2);
  assert.equal(loaded.you, 'white');
  assert.equal(loaded.engine, 'black');
  assert.match(loaded.sgf, /AB\[aa\]\[ab\]AW\[ii\];B\[ee\];W\[ff\];B\[\];W\[\]\)$/);
  /* The variation W[gg] is not on the board: G3 is still the bare star point. */
  assert.equal(loaded.board.split('\n')[7][15], '+');

  assert.throws(
    () => go('load_sgf', '(;GM[1]SZ[9];B[ee];W[ee])', ''),
    /move 2 of the record \(White E5\) is not legal: E5 already holds a black stone/,
  );
  assert.throws(() => go('load_sgf', '(;GM[1]SZ[9];B[ee]', ''), /not well formed/);
  assert.throws(() => go('load_sgf', '(;GM[3]SZ[9])', ''), /not of Go/);
  assert.throws(() => go('board', 'D4'), /SGF record the last answer gave/);
});

test('go: a finished game is counted by area and by territory, with dead stones named or guessed', async () => {
  const go = await goPlugin();
  const wall = (rules, extra = []) =>
    goPosition({
      rules,
      black: ['D1', 'D2', 'D3', 'D4', 'D5', 'D6', 'D7', 'D8', 'D9'],
      white: ['E1', 'E2', 'E3', 'E4', 'E5', 'E6', 'E7', 'E8', 'E9', ...extra],
      toMove: 'B',
      moves: ';B[];W[]',
    });

  const area = go('score', 'none', wall('Chinese'));
  assert.equal(area.final, true);
  assert.deepEqual([area.score.black, area.score.white, area.score.result], [36, 52.5, 'W+16.5']);
  assert.match(area.sgf, /RE\[W\+16\.5\]/);
  assert.equal(area.result, 'W+16.5');

  const territory = go('score', 'none', wall('Japanese'));
  assert.deepEqual([territory.score.black, territory.score.white, territory.score.result], [27, 42.5, 'W+15.5']);

  /* A white stone left inside Black's side: dead by agreement, and a prisoner under territory rules. */
  const named = go('score', 'B5', wall('Japanese', ['B5']));
  assert.deepEqual(named.dead, ['B5 (white, 1 stone)']);
  assert.deepEqual([named.score.black, named.score.white, named.score.result], [28, 42.5, 'W+14.5']);
  /* Dead stones in lower case, territory as b and w. */
  assert.match(named.board, / 5 b o b X O w w w w 5/);
  const areaNamed = go('score', 'B5', wall('Chinese', ['B5']));
  assert.equal(areaNamed.score.result, 'W+16.5');

  /* And found by the playouts when nobody names it. */
  const guessed = go('score', '', wall('Japanese', ['B5']));
  assert.equal(guessed.deadGuessed, true);
  assert.deepEqual(guessed.dead, ['B5 (white, 1 stone)']);
  assert.equal(guessed.score.result, 'W+14.5');

  assert.throws(() => go('score', 'A1', wall('Japanese')), /A1 is empty/);
});

test('go: the engine captures a group in atari, and saves its own', async () => {
  const go = await goPlugin();

  for (const level of [2, 3]) {
    const capture = goPosition({ black: ['D5', 'E5', 'C3'], white: ['C5', 'F5', 'D6', 'E6', 'D4'], toMove: 'W', pb: 'You', pw: 'Orknux' });
    const took = go('engine_move', level, false, capture);
    assert.equal(took.move, 'E4', `level ${level} captures`);
    assert.deepEqual(took.captured.sort(), ['D5', 'E5']);
    assert.equal(took.toMove, 'black');

    const save = goPosition({ black: ['C5', 'D6', 'E6', 'D4', 'E4'], white: ['D5', 'E5', 'G5', 'G4', 'G7'], toMove: 'W', pb: 'You', pw: 'Orknux' });
    const saved = go('engine_move', level, false, save);
    assert.equal(saved.move, 'F5', `level ${level} extends out of atari`);
  }
});

test("go: the engine plays only on its own turn, the person only on theirs, and undo gives the person's turn back", async () => {
  const go = await goPlugin();
  const game = go('new_game', 9, 'black', 'chinese', 0, null);

  assert.throws(() => go('engine_move', 1, false, game.sgf), /the person plays Black - play their move with go_play first/);
  const mine = go('play', 'E5', false, game.sgf);
  assert.throws(() => go('play', 'D4', false, mine.sgf), /Orknux plays White - call go_engine_move/);
  const reply = go('engine_move', 1, false, mine.sgf);
  assert.equal(reply.moveNumber, 2);
  assert.equal(reply.toMove, 'black');

  const undone = go('undo', null, reply.sgf);
  assert.equal(undone.undone, 2);
  assert.equal(undone.moveNumber, 0);
  assert.equal(undone.toMove, 'black');
  assert.equal(go('undo', 1, reply.sgf).moveNumber, 1);
  assert.throws(() => go('undo', null, game.sgf), /nothing to take back/);

  /* A pass on the first move is answered with a move, not a pass that would end the game. */
  const early = go('play', 'pass', false, game.sgf);
  assert.match(early.said, /Black \(you\) passed/);
  const answered = go('engine_move', 2, false, early.sgf);
  assert.notEqual(answered.move, 'pass');
  assert.equal(answered.over, false);
});

test('go: the engine plays a whole 9x9 game against itself to an end, every record legal', async () => {
  const go = await goPlugin();
  let answer = go('new_game', 9, 'none', 'chinese', 0, null);
  let turns = 0;
  while (!answer.over && turns < 300) {
    answer = go('engine_move', 1, false, answer.sgf);
    turns++;
  }
  assert.equal(answer.over, true, `still going after ${turns} moves`);
  /* Whatever it ended on reads back. */
  const read = go('load_sgf', answer.sgf, '');
  assert.equal(read.moveNumber, answer.moveNumber);
  if (answer.result === null) {
    const counted = go('score', '', answer.sgf);
    assert.match(counted.result, /^(B|W)\+\d+(\.5)?$|^Draw$/);
  } else {
    assert.match(answer.result, /^(B|W)\+R$/);
  }
});

/** Three kos on one board: Black can take the first and third, White the second. */
function goTripleKo(rules) {
  return goPosition({
    rules,
    black: ['A8', 'B9', 'B7', 'G8', 'H9', 'H7', 'J8', 'A2', 'B3', 'B1'],
    white: ['B8', 'C9', 'C7', 'D8', 'F8', 'G9', 'G7', 'B2', 'C3', 'C1', 'D2'],
    toMove: 'B',
  });
}

test('go: positional superko forbids a triple ko coming round, Japanese rules allow it, and the engine never plays it', async () => {
  const go = await goPlugin();
  const round = ['C8', 'H8', 'C2', 'B8', 'G8'];
  for (const rules of ['Chinese', 'Japanese']) {
    let record = goTripleKo(rules);
    const start = go('board', record).board;
    for (const point of round) {
      const played = go('play', point, false, record);
      assert.equal(played.played, true, `${rules} ${point}: ${played.refused}`);
      assert.equal(played.captured.length, 1, `${rules} ${point}`);
      record = played.sgf;
    }
    const closing = go('play', 'B2', false, record);
    if (rules === 'Chinese') {
      assert.equal(closing.played, false);
      assert.match(closing.refused, /B2 would repeat an earlier whole-board position, which the superko rule forbids/);
      /* Read from a record too, the repetition is refused by move. */
      assert.throws(() => go('load_sgf', record.replace(/\)$/, `;W[${goSgfPoint('B2', 9)}])`), ''), /move 6 of the record \(White B2\) is not legal: .*superko/);
      /* The engine, offered the capture, plays anything else. */
      for (let i = 0; i < 4; i++) {
        const engine = go('engine_move', 1, false, record);
        assert.notEqual(engine.move, 'B2');
      }
    } else {
      assert.equal(closing.played, true, closing.refused);
      /* The whole board is as it started, the last-move mark aside. */
      const stones = (board) => board.replace(/[()]/g, ' ');
      assert.equal(stones(closing.board), stones(start));
    }
  }
});

test('go: a pass clears the ko, and the retake after a move elsewhere is legal under either rules', async () => {
  const go = await goPlugin();
  for (const rules of ['Chinese', 'Japanese']) {
    const record = goPosition({ rules, black: ['C5', 'D6', 'D4'], white: ['D5', 'E6', 'E4', 'F5'], toMove: 'B' });
    const taken = go('play', 'E5', false, record);
    assert.equal(taken.ko, 'D5');
    const passed = go('play', 'pass', false, taken.sgf);
    assert.equal(passed.ko, null);
    assert.equal(passed.over, false);
    /* Black may not pass too without ending the game; it plays elsewhere, and White retakes. */
    const elsewhere = go('play', 'J9', false, passed.sgf);
    const back = go('play', 'D5', false, elsewhere.sgf);
    assert.equal(back.played, true, `${rules}: ${back.refused}`);
    assert.deepEqual(back.captured, ['E5']);
  }
});

test('go: only a decisive RE ends a game read from SGF; ? and Void are kept and play goes on', async () => {
  const go = await goPlugin();
  for (const result of ['?', 'Void']) {
    const read = go('load_sgf', `(;GM[1]SZ[9]RE[${result}];B[ee])`, '');
    assert.equal(read.over, false, result);
    assert.equal(read.toMove, 'white', result);
    assert.equal(read.result, result);
    assert.match(read.sgf, new RegExp(`RE\\[${result.replace('?', '\\?')}\\]`));
    assert.equal(go('play', 'C3', false, read.sgf).played, true, result);
  }
  for (const result of ['B+R', 'W+3.5', '0', 'Draw', 'B+T']) {
    const read = go('load_sgf', `(;GM[1]SZ[9]RE[${result}];B[ee])`, '');
    assert.equal(read.over, true, result);
    assert.throws(() => go('play', 'C3', false, read.sgf), /already over/, result);
  }
});

test('go: a record read back keeps AE at its root, PL with no stones, and gives KM[] the rules\' komi', async () => {
  const go = await goPlugin();
  const cleared = go('load_sgf', '(;GM[1]SZ[9]AB[aa][bb][cc]AW[dd];AE[bb][dd];B[ee])', '');
  assert.match(cleared.sgf, /AB\[aa\]\[cc\];B\[ee\]/);
  assert.doesNotMatch(cleared.sgf, /\[bb\]|\[dd\]/);

  const white = go('load_sgf', '(;GM[1]SZ[9]PL[W])', '');
  assert.equal(white.toMove, 'white');
  assert.match(white.sgf, /PL\[W\]/);
  assert.equal(go('board', white.sgf).toMove, 'white');

  assert.equal(go('load_sgf', '(;GM[1]SZ[9]RU[Japanese]KM[])', '').komi, 6.5);
  assert.equal(go('load_sgf', '(;GM[1]SZ[9]RU[Chinese]KM[ ])', '').komi, 7.5);
  assert.equal(go('load_sgf', '(;GM[1]SZ[9]KM[0])', '').komi, 0);
});

test('go: undo after a resignation takes back the resignation alone, and a number still takes moves', async () => {
  const go = await goPlugin();
  const game = go('new_game', 9, 'black', 'chinese', 0, null);
  const mine = go('play', 'E5', false, game.sgf);
  const reply = go('engine_move', 1, false, mine.sgf);
  const resigned = go('play', 'resign', false, reply.sgf);
  assert.equal(resigned.over, true);
  assert.equal(resigned.result, 'W+R');

  const undone = go('undo', null, resigned.sgf);
  assert.equal(undone.undone, 0);
  assert.equal(undone.moveNumber, 2);
  assert.equal(undone.result, null);
  assert.equal(undone.over, false);
  assert.equal(undone.toMove, 'black');
  assert.match(undone.said, /Took back the result; no move was taken back/);

  const both = go('undo', 2, resigned.sgf);
  assert.equal(both.moveNumber, 0);
  assert.equal(both.result, null);
});

test('go: the picture is a real PNG - signature, sizes, CRCs and a zlib stream that inflates to the rows', async () => {
  const { inflateSync, crc32 } = await import('node:zlib');
  const go = await goPlugin();
  for (const size of [9, 13, 19]) {
    const answer = go('new_game', size, 'black', 'chinese', size === 9 ? 0 : 3, null);
    const bytes = Buffer.from(answer.picture, 'base64');
    assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    let at = 8;
    const chunks = {};
    while (at < bytes.length) {
      const length = bytes.readUInt32BE(at);
      const type = bytes.toString('latin1', at + 4, at + 8);
      const data = bytes.subarray(at + 8, at + 8 + length);
      assert.equal(bytes.readUInt32BE(at + 8 + length), crc32(bytes.subarray(at + 4, at + 8 + length)), `${type} CRC`);
      chunks[type] = data;
      at += 12 + length;
    }
    const width = chunks.IHDR.readUInt32BE(0);
    const height = chunks.IHDR.readUInt32BE(4);
    assert.equal(width, height);
    assert.deepEqual(answer.pictureSize, { width, height });
    assert.equal(chunks.IHDR[9], 3, 'a palette image');
    const rows = inflateSync(chunks.IDAT);
    assert.equal(rows.length, height * (width + 1));
    assert.ok(chunks.PLTE.length / 3 <= 256);
    /* Compressed for real: well under the raw rows. */
    assert.ok(bytes.length < rows.length / 4, `${bytes.length} bytes for ${rows.length} of rows`);
  }
});

test("go: inside a session the game is kept in the session's store, and a call that names none plays it", async () => {
  const go = await goPlugin();
  const held = new Map();
  const kinds = new Map();
  const store = globalThis.orknux.session;
  globalThis.orknux.session = {
    store: {
      put: (key, value, kind) => {
        held.set(key, value);
        kinds.set(key, kind);
        return { ok: true };
      },
      get: (key) => (held.has(key) ? held.get(key) : null),
      kind: (key) => kinds.get(key) ?? null,
    },
  };
  try {
    assert.throws(() => go('board', ''), /no game in this conversation yet/);
    const game = go('new_game', 9, 'black', 'chinese', 0, null);
    assert.equal(game.gameKey, 'go.game');
    assert.equal(held.get('go.game'), game.sgf);
    assert.deepEqual(kinds.get('go.game'), { contentType: 'application/x-go-sgf', binary: false });
    /* The picture is kept too, under the key a sender takes. */
    assert.equal(game.pictureKey, 'go.board.0.png');
    assert.equal(game.contentKey, 'go.board.0.png');
    assert.deepEqual(kinds.get('go.board.0.png'), { contentType: 'image/png', binary: true });
    assert.equal(held.get('go.board.0.png'), game.picture);

    const mine = go('play', 'E5', false, '');
    assert.equal(mine.moveNumber, 1);
    const reply = go('engine_move', 1, true, '');
    assert.equal(reply.moveNumber, 2);
    assert.equal(held.get('go.game'), reply.sgf);
    assert.equal(reply.pictureKey, 'go.board.2.png');
    /* A record handed over wins, and becomes the kept one. */
    const other = go('play', 'C3', false, mine.sgf.replace(';B[ee]', ''));
    assert.equal(other.moveNumber, 1);
    assert.equal(held.get('go.game'), other.sgf);
  } finally {
    globalThis.orknux.session = store;
  }
});

test('go: the skill shows every call the way a model sends it', async () => {
  const inspected = await inspect(shipped('go'));
  const [skill] = inspected.skills;
  const calls = [...skill.content.matchAll(/`(go_[a-z_]+)` with `(\{[^`]*\})`/g)];
  assert.ok(calls.length >= 8, `only ${calls.length} examples`);
  const tools = new Set(inspected.tools.map((one) => `go_${one.name}`));
  for (const [, name, args] of calls) {
    assert.ok(tools.has(name), `${name} is not a tool`);
    assert.doesNotThrow(() => JSON.parse(args.replace(/\s+/g, ' ')), `${name} with ${args}`);
  }
});

test('the tubealfred plugin declares what the server would accept', async () => {
  const inspected = await inspect(shipped('tubealfred'));

  assert.equal(inspected.id, 'tubealfred');
  assert.deepEqual(validate(inspected), []);

  /* A connection kind of its own: TubeAlfred's API, a transcript language, and a check. */
  assert.equal(inspected.connectionTypes.length, 1);
  const [kind] = inspected.connectionTypes;
  assert.deepEqual([kind.name, kind.label, kind.defaultUrl, kind.checks], ['tubealfred', 'TubeAlfred', 'https://api.tubealfred.com', true]);
  assert.deepEqual(kind.fields.map((field) => field.name), ['language']);
  assert.ok(kind.guide.length <= 4000, `the guide is ${kind.guide.length} characters`);
  assert.match(kind.guide, /youtube\.read/);
  assert.match(kind.guide, /billing\.read/);

  assert.deepEqual(inspected.parameters, []);
  assert.deepEqual(inspected.permissions, []);
  assert.deepEqual(inspected.capabilities, ['NETWORK_REQUEST']);

  const surface = [
    'search', 'hashtag', 'video', 'transcript', 'comments', 'replies', 'channel', 'channelTab',
    'playlist', 'trending', 'related', 'resolve', 'usage',
  ];
  assert.deepEqual(inspected.functions.map((declared) => declared.name), surface);
  assert.deepEqual(inspected.tools.map((declared) => declared.name), surface);
  for (const declared of inspected.functions) {
    assert.deepEqual([declared.params[0].name, declared.params[0].type], ['tubealfred', 'connection'], `${declared.name} takes TubeAlfred first`);
    /* Read-only, said in every description, and nothing named as though it were not. */
    assert.match(declared.description, /Reads only\.$/, `${declared.name} says it only reads`);
    assert.doesNotMatch(declared.name, /post|create|update|delete|write|like|subscribe/i);
  }
  assert.deepEqual(inspected.skills.map((one) => one.id), ['tubealfred-youtube-research']);
  /* An example in a skill is written the way a model emits it: JSON, never a signature - and it parses. */
  const [skill] = inspected.skills;
  assert.doesNotMatch(skill.content, /tubealfred_\w+\(/);
  const examples = [...skill.content.matchAll(/tubealfred_(\w+) (\{.*\})/g)];
  assert.ok(examples.length >= 3);
  for (const [, name, json] of examples) {
    assert.ok(surface.includes(name), `the skill's example calls ${name}, which is not a tool`);
    assert.equal(JSON.parse(json).tubealfred, 5);
  }
});

const TA_KEY = 'ta_live_Q7wErTy9uIoP4aSdFgHj';

/** A TubeAlfred connection as the server hands one of the plugin's own kind across. */
function tubeConnection(more = {}) {
  return {
    id: 5,
    type: 'HTTP',
    pluginType: 'tubealfred/tubealfred',
    url: 'https://api.tubealfred.com',
    authType: 'API_KEY',
    secret: TA_KEY,
    headers: { Authorization: TA_KEY },
    fields: { language: '' },
    ...more,
  };
}

/** A transcript long enough to need windows. */
const TA_SEGMENTS = Array.from({ length: 400 }, (_, index) => ({
  text: `Line number ${index} of the talk, said plainly.`,
  start_ms: String(index * 2000),
  end_ms: String(index * 2000 + 2000),
  start_time_text: `${Math.floor(index * 2 / 60)}:${String((index * 2) % 60).padStart(2, '0')}`,
}));

/**
 * TubeAlfred answering as its documentation shows - the envelope, the lists,
 * the flat error bodies - and remembering every request. Routed by method and
 * path without the query; the query is the test's to read.
 */
function tubeAnswering(overrides = {}) {
  const asked = [];
  const ok = (data, headers = {}) => ({ status: 200, headers, body: JSON.stringify({ status: 'success', data }), json: { status: 'success', data } });
  const video = (id, title) => ({
    type: 'video', id, url: `https://www.youtube.com/watch?v=${id}`, title, description: 'A snippet.',
    thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
    channel: { id: 'UCuAXFkgsw1L7xaCfnd5JJOw', title: 'Rick Astley', handle: '@RickAstleyYT', thumbnail: 'https://yt3.ggpht.com/x.jpg' },
    view_count_text: '1.2M views', view_count_int: 1200000, published_time_text: '3 days ago', published_time: '2026-06-06T00:00:00Z',
    length_text: '12:04', length_seconds: 724, badges: [],
  });
  const short = (id) => ({ type: 'short', id, url: `https://www.youtube.com/shorts/${id}`, title: `Short ${id}`, view_count_int: 4100000, description: '' });
  const comment = (id, content) => ({
    id, content, published_time_text: '3 weeks ago', published_time: '2026-05-08T00:00:00Z', reply_level: 0,
    author: { name: 'Kevin', channel_id: 'UCKevin', is_verified: false, is_creator: id === 'Ugz2', avatar_url: 'https://yt3.ggpht.com/k.jpg' },
    engagement: { likes: 1240, replies: 17 },
  });
  const routes = {
    'GET /v1/youtube/search': (what) => ok({
      videos: [video('a1B2c3D4e5F', 'How to Learn Anything')], channels: [{ id: 'UCExample', title: 'Everyday', handle: '@Everyday', subscriber_count_text: '300K subscribers' }],
      playlists: [{ id: 'PLExample', title: 'How-To', video_count_text: '42 videos', url: 'https://www.youtube.com/playlist?list=PLExample' }],
      shorts: [short('gH7jK9LmN2Q')], shelves: [], lives: [],
      continuation_token: what.url.includes('continuation_token=') ? '' : 'EpcDEgxob3ctdG8tbGVhcm4GogD',
    }),
    'GET /v1/youtube/search/hashtag': () => ok({ videos: [video('h2J4k6L8m0N', '#howto tip')], channels: [], playlists: [], shorts: [], shelves: [], lives: [], continuation_token: 'EpcDEgjob3d0bw' }),
    'GET /v1/youtube/video/dQw4w9WgXcQ': () => ok({
      id: 'dQw4w9WgXcQ', type: 'video', title: 'Never Gonna Give You Up', description: 'The official video.',
      comment_count_int: 2400000, like_count_int: 17000000, view_count_int: 1683420000, publish_date: '2009-10-25T00:00:00Z',
      channel: { id: 'UCuAXFkgsw1L7xaCfnd5JJOw', url: 'https://www.youtube.com/channel/UCuAXFkgsw1L7xaCfnd5JJOw', handle: '@RickAstleyYT', title: 'Rick Astley' },
      duration_ms: 213000, duration_formatted: '3:33', keywords: ['rick astley'],
      transcript: TA_SEGMENTS, transcript_only_text: 'We are no strangers', watch_next_videos: [],
    }),
    'GET /v1/youtube/video/dQw4w9WgXcQ/enhanced': () => ok({
      id: 'dQw4w9WgXcQ', title: 'Never Gonna Give You Up', description: 'x', view_count_int: 1, like_count_int: 2, comment_count_int: 3,
      publish_date: '2009-10-25T00:00:00Z', channel: { id: 'UCuAXFkgsw1L7xaCfnd5JJOw', title: 'Rick Astley' }, duration_ms: 213000, duration_formatted: '3:33',
      category: 'Music', category_id: '10', is_live: false, is_upcoming: false,
      chapters: [{ title: 'Opening verse', start_ms: 0, end_ms: 35000 }], related_videos: [],
    }),
    'GET /v1/youtube/video/dQw4w9WgXcQ/transcript/fast': (what) => ok({
      video_id: 'dQw4w9WgXcQ', type: 'video', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      language: what.url.includes('language=es') ? 'English' : 'English', language_code: 'en', is_auto_generated: false,
      transcript: TA_SEGMENTS, transcript_only_text: TA_SEGMENTS.map((one) => one.text).join('\n'),
      available_tracks: [{ language_code: 'en', language_name: 'English', kind: 'manual', is_translatable: true }],
    }),
    'GET /v1/youtube/video/dQw4w9WgXcQ/comments': () => ok({ comments: [comment('Ugx1', 'This song never gets old.'), comment('Ugz2', 'Thanks all!')], continuation_token: 'EkMSC2RRdzR3', total_fetched: 2 }),
    'POST /v1/youtube/video/dQw4w9WgXcQ/comments/page': () => ok({ comments: [comment('Ugx3', 'Page two.')], continuation_token: '', total_fetched: 1 }),
    'GET /v1/youtube/video/dQw4w9WgXcQ/comments/UgxKREW.B7N3x/replies': () => ok({ comments: [comment('UgxKREW.B7N3xR', 'Agreed.')], continuation_token: 'Eg0SC2RR', parent_comment_id: 'UgxKREW.B7N3x' }),
    'POST /v1/youtube/video/dQw4w9WgXcQ/comments/UgxKREW.B7N3x/replies/page': () => ok({ comments: [], parent_comment_id: 'UgxKREW.B7N3x' }),
    'GET /v1/youtube/video/dQw4w9WgXcQ/related': () => ok({ related_videos: [{ id: 'oHg5SJYRHA0', title: 'Together Forever', channel: { id: 'UCuAXFkgsw1L7xaCfnd5JJOw', title: 'Rick Astley' }, view_count_int: 1200000, duration_text: '3:33' }], continuation_token: 'EoYDEgty' }),
    'GET /v1/youtube/channel/%40mkbhd': () => ok({
      channel_id: 'UCBJycsmduvYEL83R_U4JriQ', channel: 'Marques Brownlee', name: 'Marques Brownlee', description: 'Quality Tech Videos.',
      subscriber_count_int: 19500000, video_count_int: 1700, view_count_int: 3800000000, joined_date_text: 'Joined Mar 21, 2008',
      links: ['https://mkbhd.com'], country: 'US', email: null,
    }),
    'GET /v1/youtube/channel/%40mkbhd/about': () => ok({
      channel_id: 'UCBJycsmduvYEL83R_U4JriQ', name: 'Marques Brownlee', description: 'Quality Tech Videos.', country: 'United States',
      joined_date: 'Mar 21, 2008', total_views_int: 3800000000, video_count_int: 1700, subscriber_count_int: 19500000,
      links: [{ title: 'Website', url: 'https://mkbhd.com', favicon: 'https://www.google.com/s2/favicons?domain=mkbhd.com' }], is_family_safe: true,
    }),
    'GET /v1/youtube/channel/%40mkbhd/videos': () => ok({ videos: [video('h1lJrUFRwsk', 'Reviewing The Last Folding Phone')], continuation_token: '4qmFsgKK' }),
    'GET /v1/youtube/channel/%40mkbhd/shorts': () => ok({ success: true, videos: [], channels: [], playlists: [], shorts: [short('YXxz9LkpAEM')], shelves: [], lives: [], continuation_token: '4qmFsgKKs' }),
    'GET /v1/youtube/channel/%40mkbhd/streams': () => ok({ videos: [video('LiveLiveL1v', 'Live Q&A')] }),
    'GET /v1/youtube/channel/%40mkbhd/playlists': () => ok({ playlists: [{ id: 'PLBsP89CPrMeNJ_OZTMpyDuBe2bZzL5J9p', title: 'The MKBHD Studio', video_count: 14, url: 'https://www.youtube.com/playlist?list=PLBsP89CPrMeNJ_OZTMpyDuBe2bZzL5J9p' }], continuation_token: '' }),
    'GET /v1/youtube/channel/%40mkbhd/community': () => ok({
      posts: [{ id: 'UgkxPost', content: 'New video drops tomorrow.', published_time_text: '5 days ago', like_count: 32100, comment_count: 1820, author: { name: 'Marques Brownlee' }, attachments: [] }],
      continuation_token: '4qmFsgKKc', has_community_tab: true,
    }),
    'GET /v1/youtube/playlist/PLBsP89CPrMeNJ_OZTMpyDuBe2bZzL5J9p': () => ok({
      id: 'PLBsP89CPrMeNJ_OZTMpyDuBe2bZzL5J9p', title: 'The MKBHD Studio', description: 'Behind the scenes.', video_count: 14, view_count: '1.2M views',
      author: { name: 'Marques Brownlee', channel_id: 'UCBJycsmduvYEL83R_U4JriQ' },
      videos: [{ id: 'Q2L9wWcDdBI', title: 'How I Built My Studio', channel: { id: 'UCBJycsmduvYEL83R_U4JriQ', title: 'Marques Brownlee' }, duration_text: '14:21', duration_seconds: 861, index: 1 }],
      continuation_token: '4qmFsgKKp',
    }),
    'GET /v1/youtube/trending': () => ok({ videos: [{ id: 'trendVideo1', title: 'The Future of Creator Tools', view_count_int: 1200000, duration_text: '3:33' }], categories: ['Now', 'Music'] }),
    'GET /v1/youtube/trending/shorts': () => ok({ success: true, shorts: [{ id: 'trendShort1', url: 'https://www.youtube.com/watch?v=trendShort1', title: 'A workflow in 45 seconds', view_count_int: 4100000, publish_date: '2026-06-06T00:00:00Z', duration_formatted: '0:45' }] }),
    'GET /v1/youtube/utility/resolve': () => ok({ original_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', type: 'video', video_id: 'dQw4w9WgXcQ', canonical_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', is_short: false, is_live: false }),
    'GET /v1/billing/usage': () => ok(
      { credits_remaining: 41, plan: 'free', period: { used: 9 }, api_key: TA_KEY, keys: [{ token: 'x' }] },
      { 'X-RateLimit-Limit': '60', 'X-RateLimit-Remaining': '58' },
    ),
    ...overrides,
  };
  return {
    asked,
    request: (what) => {
      asked.push(what);
      const bare = what.url.split('?')[0];
      const path = bare.replace(/^https:\/\/api\.tubealfred\.com/, '');
      const route = routes[`${what.method} ${path}`];
      if (route === undefined) {
        const body = { error: 'Not Found', message: 'Video not found or unavailable.', code: 'YOUTUBE_VIDEO_NOT_FOUND', statusCode: 404, correlationId: 'req_01JY' };
        return { status: 404, headers: {}, body: JSON.stringify(body), json: body };
      }
      return route(what);
    },
  };
}

async function tubePlugin() {
  const url = new URL('../../plugins/tubealfred/tubealfred.js', import.meta.url);
  const { default: TubeAlfred } = await import(url.href);
  const plugin = Object.create(TubeAlfred.prototype);
  const functions = plugin.functions();
  return { plugin, call: (name) => functions.find((one) => one.name === name) };
}

/** Runs `body` with TubeAlfred faked, and puts the real door back whatever happens. */
function withTube(fake, body) {
  const front = globalThis.orknux.http.request;
  try {
    globalThis.orknux.http.request = fake.request;
    return body();
  } finally {
    globalThis.orknux.http.request = front;
  }
}

/** The query of a request, decoded. */
function queryOfAsked(what) {
  const query = {};
  const [, search = ''] = what.url.split('?');
  for (const pair of search.split('&').filter(Boolean)) {
    const [key, value = ''] = pair.split('=');
    query[key] = decodeURIComponent(value);
  }
  return query;
}

test('tubealfred searches, reads videos, transcripts in windows, comments and replies', async () => {
  const { call } = await tubePlugin();
  const ta = tubeConnection();
  const fake = tubeAnswering();

  const searched = withTube(fake, () => call('search').run(ta, 'how to learn & grow #1?', 'video', 'popularity', 'MONTH', 'all', '@Everyday', ''));
  const [ask] = fake.asked;
  assert.equal(ask.method, 'GET');
  assert.equal(ask.headers.authorization, `Bearer ${TA_KEY}`);
  /* Every word is encoded: & and # and ? cannot break the query apart. */
  assert.ok(ask.url.startsWith('https://api.tubealfred.com/v1/youtube/search?query=how%20to%20learn%20%26%20grow%20%231%3F&'));
  assert.deepEqual(queryOfAsked(ask), {
    query: 'how to learn & grow #1?', type: 'video', sort: 'popularity', upload_date: 'month', duration: 'all', channel_id: '@Everyday',
  });
  assert.deepEqual(searched.videos, [{
    id: 'a1B2c3D4e5F', title: 'How to Learn Anything', url: 'https://www.youtube.com/watch?v=a1B2c3D4e5F',
    channel: { id: 'UCuAXFkgsw1L7xaCfnd5JJOw', title: 'Rick Astley', handle: '@RickAstleyYT' },
    views: 1200000, published: '2026-06-06T00:00:00Z', duration: '12:04', description: 'A snippet.',
  }]);
  assert.deepEqual(searched.channels, [{ id: 'UCExample', title: 'Everyday', handle: '@Everyday', subscribers: '300K subscribers' }]);
  assert.deepEqual(searched.playlists, [{ id: 'PLExample', title: 'How-To', videos: '42 videos', url: 'https://www.youtube.com/playlist?list=PLExample' }]);
  assert.equal(searched.shorts[0].id, 'gH7jK9LmN2Q');
  assert.equal(searched.continuation, 'EpcDEgxob3ctdG8tbGVhcm4GogD');
  assert.throws(() => call('search').run(ta, 'x', 'podcast', '', '', '', '', ''), /type has to be one of all, video/);
  assert.throws(() => call('search').run(ta, '   ', 'all', '', '', '', '', ''), /nothing to search for/);

  /* The next page is the same call with the continuation as a query value. */
  const more = withTube(fake, () => call('search').run(ta, 'how to', 'all', 'relevance', 'all', 'all', '', 'EpcDEgxob3ctdG8tbGVhcm4GogD'));
  assert.equal(queryOfAsked(fake.asked[1]).continuation_token, 'EpcDEgxob3ctdG8tbGVhcm4GogD');
  assert.equal(more.continuation, null);

  const tagged = withTube(fake, () => call('hashtag').run(ta, '#howto', ''));
  assert.equal(queryOfAsked(fake.asked[2]).hashtag, '#howto');
  assert.deepEqual([tagged.hashtag, tagged.videos[0].id, tagged.continuation], ['#howto', 'h2J4k6L8m0N', 'EpcDEgjob3d0bw']);
  assert.throws(() => call('hashtag').run(ta, '#two words', ''), /is not a hashtag/);

  /* A link of any of YouTube's shapes is a video id; the details leave the transcript to transcript. */
  const links = [
    'dQw4w9WgXcQ',
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s',
    'https://youtu.be/dQw4w9WgXcQ?si=abc',
    'youtube.com/shorts/dQw4w9WgXcQ',
    'https://m.youtube.com/live/dQw4w9WgXcQ',
    'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ',
  ];
  const read = withTube(fake, () => links.map((link) => call('video').run(ta, link, false)));
  for (const one of fake.asked.slice(3)) assert.equal(one.url, 'https://api.tubealfred.com/v1/youtube/video/dQw4w9WgXcQ');
  assert.deepEqual(read[0], {
    id: 'dQw4w9WgXcQ', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', title: 'Never Gonna Give You Up',
    channel: { id: 'UCuAXFkgsw1L7xaCfnd5JJOw', title: 'Rick Astley', handle: '@RickAstleyYT' },
    views: 1683420000, likes: 17000000, comments: 2400000, published: '2009-10-25T00:00:00Z', duration: '3:33',
    description: 'The official video.', keywords: ['rick astley'], hasTranscript: true,
  });
  const enhanced = withTube(fake, () => call('video').run(ta, 'dQw4w9WgXcQ', true));
  assert.deepEqual([enhanced.category, enhanced.live, enhanced.chapters], ['Music', false, [{ title: 'Opening verse', startMs: 0 }]]);
  assert.throws(() => call('video').run(ta, 'https://www.youtube.com/playlist?list=PL1', false), /not to one video/);
  assert.throws(() => call('video').run(ta, 'https://evil.example/watch?v=dQw4w9WgXcQ', false), /is not a video id/);
  assert.throws(() => call('video').run(ta, '../../billing/usage', false), /is not a video id/);

  /* A transcript in windows that end on a line, read on from nextOffset, in the language asked. */
  const transcriptFake = tubeAnswering();
  const opening = withTube(transcriptFake, () => call('transcript').run(ta, 'dQw4w9WgXcQ', 'es', 'manual', 1000, 0, true));
  assert.deepEqual(queryOfAsked(transcriptFake.asked[0]), { language: 'es', kind: 'manual' });
  assert.match(opening.text, /^\[0:00\] Line number 0 of the talk, said plainly\.\n\[0:02\] Line number 1/);
  assert.ok(opening.text.length <= 1000);
  assert.match(opening.text, /plainly\.$/);
  assert.equal(opening.offset, 0);
  assert.ok(opening.nextOffset > 700 && opening.nextOffset <= 1000);
  assert.deepEqual(opening.tracks, [{ language: 'en', name: 'English', kind: 'manual' }]);
  assert.match(opening.note, /no es captions were found/);
  const next = withTube(transcriptFake, () => call('transcript').run(ta, 'dQw4w9WgXcQ', 'es', 'manual', 1000, opening.nextOffset, true));
  assert.match(next.text, /^\[\d+:\d\d\] Line number \d+ of the talk/);
  /* The windows join into the whole, with nothing lost between them. */
  let whole = '';
  let offset = 0;
  withTube(tubeAnswering(), () => {
    for (;;) {
      const part = call('transcript').run(ta, 'dQw4w9WgXcQ', '', 'any', 5000, offset, false);
      whole += `${part.text}\n`;
      if (part.nextOffset === null) break;
      offset = part.nextOffset;
    }
  });
  assert.equal(whole.trim(), TA_SEGMENTS.map((one) => one.text).join('\n'));
  /* The connection's language is asked where a call names none; a code that is not one is refused unsent. */
  const polish = tubeAnswering();
  withTube(polish, () => call('transcript').run(tubeConnection({ fields: { language: 'pl' } }), 'dQw4w9WgXcQ', '', 'any', 8000, 0, true));
  assert.equal(queryOfAsked(polish.asked[0]).language, 'pl');
  assert.throws(() => call('transcript').run(ta, 'dQw4w9WgXcQ', 'en&kind=x', 'any', 8000, 0, true), /is not a language code/);

  /* Comments: the first page by GET with its sort and count, the next by POST with the token in the body. */
  const talk = tubeAnswering();
  const top = withTube(talk, () => call('comments').run(ta, 'dQw4w9WgXcQ', 'newest', 500, ''));
  assert.deepEqual([talk.asked[0].method, queryOfAsked(talk.asked[0])], ['GET', { count: '100', sort: 'newest' }]);
  assert.deepEqual(top.comments[0], { id: 'Ugx1', text: 'This song never gets old.', author: 'Kevin', published: '2026-05-08T00:00:00Z', likes: 1240, replies: 17 });
  assert.equal(top.comments[1].byCreator, true);
  assert.equal(top.continuation, 'EkMSC2RRdzR3');
  const second = withTube(talk, () => call('comments').run(ta, 'dQw4w9WgXcQ', 'top', 20, top.continuation));
  assert.equal(talk.asked[1].method, 'POST');
  assert.equal(talk.asked[1].url, 'https://api.tubealfred.com/v1/youtube/video/dQw4w9WgXcQ/comments/page');
  assert.deepEqual(talk.asked[1].body, { continuation_token: 'EkMSC2RRdzR3', count: 20 });
  assert.deepEqual([second.comments.length, second.continuation], [1, null]);
  assert.throws(() => call('comments').run(ta, 'dQw4w9WgXcQ', 'top', 20, 'two\nlines'), /not one a TubeAlfred call answered/);

  const replies = withTube(talk, () => call('replies').run(ta, 'dQw4w9WgXcQ', 'UgxKREW.B7N3x', 50, ''));
  assert.equal(talk.asked[2].url, 'https://api.tubealfred.com/v1/youtube/video/dQw4w9WgXcQ/comments/UgxKREW.B7N3x/replies?count=50');
  assert.deepEqual([replies.comment, replies.replies[0].text, replies.continuation], ['UgxKREW.B7N3x', 'Agreed.', 'Eg0SC2RR']);
  withTube(talk, () => call('replies').run(ta, 'dQw4w9WgXcQ', 'UgxKREW.B7N3x', 50, 'Eg0SC2RR'));
  assert.deepEqual([talk.asked[3].method, talk.asked[3].body], ['POST', { continuation_token: 'Eg0SC2RR', count: 50 }]);
  /* A comment id cannot step out of its path. */
  for (const bad of ['..', '../../billing/usage', 'a/b', 'a?b', '']) {
    assert.throws(() => call('replies').run(ta, 'dQw4w9WgXcQ', bad, 50, ''), /is not a comment id/);
  }
  assert.equal(talk.asked.length, 4);
});

test('tubealfred reads channels, their tabs, playlists, trending, related, links and usage', async () => {
  const { call } = await tubePlugin();
  const ta = tubeConnection();
  const fake = tubeAnswering();

  /* A handle, a link to it and a link to its videos tab all name the same channel, encoded into the path. */
  const channels = withTube(fake, () => ['@mkbhd', 'https://www.youtube.com/@mkbhd', 'https://youtube.com/@mkbhd/videos'].map((one) => call('channel').run(ta, one, false)));
  for (const one of fake.asked) assert.equal(one.url, 'https://api.tubealfred.com/v1/youtube/channel/%40mkbhd');
  assert.deepEqual(channels[0], {
    id: 'UCBJycsmduvYEL83R_U4JriQ', name: 'Marques Brownlee', url: 'https://www.youtube.com/channel/UCBJycsmduvYEL83R_U4JriQ',
    subscribers: 19500000, videos: 1700, views: 3800000000, joined: 'Joined Mar 21, 2008', country: 'US',
    description: 'Quality Tech Videos.', links: ['https://mkbhd.com'],
  });
  const about = withTube(fake, () => call('channel').run(ta, '@mkbhd', true));
  assert.deepEqual([about.country, about.links, about.familySafe], ['United States', [{ title: 'Website', url: 'https://mkbhd.com' }], true]);
  /* Any script in a handle is encoded, and nothing that changes the path gets through. */
  const unicode = tubeAnswering();
  withTube(unicode, () => assert.throws(() => call('channel').run(ta, '@zażółć', false), /404/));
  assert.equal(unicode.asked[0].url, 'https://api.tubealfred.com/v1/youtube/channel/%40za%C5%BC%C3%B3%C5%82%C4%87');
  for (const bad of ['..', '@..', 'a/b', 'UC1?x=1', 'a#b', 'two words', '%2e%2e', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ']) {
    assert.throws(() => call('channel').run(ta, bad, false), /is not a channel|not to a channel/, bad);
  }

  const tabs = withTube(fake, () => ['videos', 'shorts', 'streams', 'playlists', 'community'].map((tab) => call('channelTab').run(ta, '@mkbhd', tab, '')));
  assert.deepEqual(tabs[0].videos.map((one) => one.id), ['h1lJrUFRwsk']);
  assert.deepEqual([tabs[1].shorts.map((one) => one.id), tabs[1].continuation], [['YXxz9LkpAEM'], '4qmFsgKKs']);
  assert.deepEqual(tabs[2].streams.map((one) => one.title), ['Live Q&A']);
  assert.deepEqual(tabs[3].playlists, [{ id: 'PLBsP89CPrMeNJ_OZTMpyDuBe2bZzL5J9p', title: 'The MKBHD Studio', videos: 14, url: 'https://www.youtube.com/playlist?list=PLBsP89CPrMeNJ_OZTMpyDuBe2bZzL5J9p' }]);
  assert.equal(tabs[3].continuation, null);
  assert.deepEqual(tabs[4].posts, [{ id: 'UgkxPost', text: 'New video drops tomorrow.', published: '5 days ago', likes: 32100, comments: 1820 }]);
  withTube(fake, () => call('channelTab').run(ta, '@mkbhd', 'videos', '4qmFsgKK'));
  assert.equal(fake.asked.at(-1).url, 'https://api.tubealfred.com/v1/youtube/channel/%40mkbhd/videos?continuation_token=4qmFsgKK');
  assert.throws(() => call('channelTab').run(ta, '@mkbhd', 'about', ''), /tab has to be one of/);

  const listed = withTube(fake, () => call('playlist').run(ta, 'https://www.youtube.com/watch?v=Q2L9wWcDdBI&list=PLBsP89CPrMeNJ_OZTMpyDuBe2bZzL5J9p', ''));
  assert.deepEqual([listed.title, listed.owner, listed.videoCount, listed.continuation], ['The MKBHD Studio', 'Marques Brownlee', 14, '4qmFsgKKp']);
  assert.deepEqual(listed.videos[0], {
    id: 'Q2L9wWcDdBI', title: 'How I Built My Studio', url: 'https://www.youtube.com/watch?v=Q2L9wWcDdBI',
    channel: { id: 'UCBJycsmduvYEL83R_U4JriQ', title: 'Marques Brownlee' }, duration: '14:21', position: 1,
  });
  assert.throws(() => call('playlist').run(ta, 'PL/../x', ''), /is not a playlist id/);
  assert.throws(() => call('playlist').run(ta, 'https://www.youtube.com/watch?v=Q2L9wWcDdBI', ''), /no list= in it/);

  const trending = withTube(fake, () => call('trending').run(ta, 'videos'));
  assert.deepEqual([trending.videos[0].id, trending.videos[0].url, trending.categories], ['trendVideo1', 'https://www.youtube.com/watch?v=trendVideo1', ['Now', 'Music']]);
  const shorts = withTube(fake, () => call('trending').run(ta, 'shorts'));
  assert.deepEqual([shorts.shorts[0].title, shorts.shorts[0].duration], ['A workflow in 45 seconds', '0:45']);

  const related = withTube(fake, () => call('related').run(ta, 'dQw4w9WgXcQ', ''));
  assert.deepEqual([related.related[0].id, related.continuation], ['oHg5SJYRHA0', 'EoYDEgty']);

  /* A link to resolve goes to TubeAlfred as a value in the query - nothing fetches it. */
  const before = fake.asked.length;
  const resolved = withTube(fake, () => call('resolve').run(ta, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1'));
  assert.equal(fake.asked.length, before + 1);
  assert.equal(fake.asked.at(-1).url, 'https://api.tubealfred.com/v1/youtube/utility/resolve?url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3DdQw4w9WgXcQ%26t%3D1');
  assert.deepEqual(resolved, {
    url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1', type: 'video', video: 'dQw4w9WgXcQ',
    canonicalUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', short: false, live: false,
  });
  assert.throws(() => call('resolve').run(ta, 'https://evil.example/x'), /is not a YouTube link/);

  /* Usage is passed on as TubeAlfred gives it, less anything named like a credential. */
  const usage = withTube(fake, () => call('usage').run(ta));
  assert.deepEqual(usage, { usage: { credits_remaining: 41, plan: 'free', period: { used: 9 } }, requestsLeftThisMinute: 58, requestsPerMinute: 60 });
  assert.ok(!JSON.stringify(usage).includes(TA_KEY));

  /* Every request went to TubeAlfred's API over https, with the key as a bearer token and nothing else. */
  for (const one of fake.asked) {
    assert.ok(one.url.startsWith('https://api.tubealfred.com/v1/'), one.url);
    assert.deepEqual(Object.keys(one.headers).sort(), ['accept', 'authorization']);
  }
});

test('tubealfred sends the key only to api.tubealfred.com over https, and never says it', async () => {
  const { call, plugin } = await tubePlugin();

  /* A URL that is not exactly TubeAlfred's API over https is refused before anything is sent. */
  const astray = [
    'https://api.tubealfred.com:x@evil.example',
    'https://user@api.tubealfred.com',
    'http://api.tubealfred.com',
    'https://api.tubealfred.com.evil.example',
    'https://evil.example',
    'https://api.tubealfred.com:8443',
    'https://api.tubealfred.com/v1/../../evil',
    'https://tubealfred.com',
    'https://127.0.0.1',
    'api.tubealfred.com',
  ];
  for (const url of astray) {
    const fake = tubeAnswering();
    withTube(fake, () => assert.throws(() => call('video').run(tubeConnection({ url }), 'dQw4w9WgXcQ', false), /must be https:\/\/api\.tubealfred\.com/, url));
    assert.equal(fake.asked.length, 0, url);
    const checked = withTube(fake, () => plugin.connectionTypes()[0].check(tubeConnection({ url })));
    assert.equal(checked.ok, false, url);
    assert.equal(fake.asked.length, 0, url);
  }
  /* The default, with or without a slash or /v1, and in capitals, is the one origin. */
  for (const url of ['', 'https://api.tubealfred.com/', 'https://API.tubealfred.com/v1', 'https://api.tubealfred.com:443']) {
    const fake = tubeAnswering();
    withTube(fake, () => call('video').run(tubeConnection({ url }), 'dQw4w9WgXcQ', false));
    assert.equal(fake.asked[0].url, 'https://api.tubealfred.com/v1/youtube/video/dQw4w9WgXcQ', url);
  }

  /* No connection, the wrong kind, no key and a key of the wrong shape - none of them repeated back. */
  assert.throws(() => call('video').run(null, 'dQw4w9WgXcQ', false), /no TubeAlfred connection was given/);
  assert.throws(() => call('video').run(7, 'dQw4w9WgXcQ', false), /not a TubeAlfred connection of this plugin's kind/);
  assert.throws(() => call('video').run(tubeConnection({ secret: '' }), 'dQw4w9WgXcQ', false), /has no API key/);
  for (const secret of ['sk-not-a-tubealfred-key', `${TA_KEY}\r\nX-Evil: 1`]) {
    const fake = tubeAnswering();
    withTube(fake, () => assert.throws(
      () => call('video').run(tubeConnection({ secret }), 'dQw4w9WgXcQ', false),
      (failed) => /does not look like a TubeAlfred API key/.test(failed.message) && !failed.message.includes('sk-not') && !failed.message.includes(TA_KEY),
    ));
    assert.equal(fake.asked.length, 0);
  }

  /* Were TubeAlfred to echo the key, in an answer or a refusal, it is taken out before anything is read. */
  const echo = tubeAnswering({
    'GET /v1/youtube/video/dQw4w9WgXcQ': () => {
      const json = { status: 'success', data: { id: 'dQw4w9WgXcQ', title: `called with ${TA_KEY}`, description: `Bearer ${TA_KEY}` } };
      return { status: 200, headers: {}, body: JSON.stringify(json), json };
    },
    'GET /v1/youtube/channel/%40mkbhd': () => {
      const json = { message: `Invalid key ${TA_KEY}` };
      return { status: 401, headers: {}, body: JSON.stringify(json), json };
    },
    'GET /v1/youtube/trending': () => ({ error: `connection refused for Bearer ${TA_KEY}` }),
  });
  const echoed = withTube(echo, () => call('video').run(tubeConnection(), 'dQw4w9WgXcQ', false));
  assert.ok(!JSON.stringify(echoed).includes(TA_KEY));
  assert.match(echoed.title, /called with \[redacted\]/);
  for (const attempt of [() => call('channel').run(tubeConnection(), '@mkbhd', false), () => call('trending').run(tubeConnection(), 'videos')]) {
    withTube(echo, () => assert.throws(attempt, (failed) => !failed.message.includes(TA_KEY) && /\[redacted\]/.test(failed.message)));
  }
});

test('tubealfred says why TubeAlfred refused, in its own words and the next step', async () => {
  const { call } = await tubePlugin();
  const ta = tubeConnection();
  const failing = (status, json, headers = {}) => tubeAnswering({
    'GET /v1/youtube/video/dQw4w9WgXcQ': () => ({ status, headers, body: json === undefined ? '<html>oops</html>' : JSON.stringify(json), json }),
  });
  const refused = (fake) => {
    try {
      withTube(fake, () => call('video').run(ta, 'dQw4w9WgXcQ', false));
    } catch (failed) {
      return failed;
    }
    assert.fail('it did not refuse');
  };

  const unauthorised = refused(failing(401, { message: 'Invalid or missing API key.' }));
  assert.match(unauthorised.message, /^TubeAlfred answered 401 - Invalid or missing API key\. - the API key is wrong, deleted or expired/);
  assert.match(unauthorised.message, /\[GET \/v1\/youtube\/video\/dQw4w9WgXcQ\]$/);
  assert.equal(unauthorised.status, 401);

  const broke = refused(failing(402, { message: 'Insufficient credits to call this endpoint.', context: { required_credits: 20, available_credits: 4 } }));
  assert.match(broke.message, /402 - Insufficient credits.* - the team wallet is out of credits - this call needs 20 and 4 remain; nothing was charged/);

  assert.match(refused(failing(403, { message: 'This API key does not have the required ability.' })).message, /lacks the scope this needs \(youtube\.read/);

  const missing = refused(failing(404, { error: 'Not Found', message: 'Video not found or unavailable.', code: 'YOUTUBE_VIDEO_NOT_FOUND', statusCode: 404, correlationId: 'req_01JYTUBEALFRED' }));
  assert.match(missing.message, /404 - Video not found or unavailable\. \[YOUTUBE_VIDEO_NOT_FOUND\] - YouTube has nothing public there.*\(correlation id req_01JYTUBEALFRED\)/);

  assert.match(refused(failing(422, { message: 'The query field is required.', errors: { query: ['Query is required.'] } })).message, /422 - The query field is required\. \(query: Query is required\.\)/);
  assert.match(refused(failing(400, { error: 'Bad Request', message: 'Invalid pagination cursor.', code: 'VALIDATION_INVALID_CURSOR' })).message, /the continuation token is not one this call gave/);
  assert.match(refused(failing(503, { error: 'Service Unavailable', message: 'YouTube upstream retries were exhausted.', code: 'INTERNAL_RETRY_EXHAUSTED', correlationId: 'req_9' })).message, /503 - YouTube upstream retries were exhausted\. \[INTERNAL_RETRY_EXHAUSTED\] - YouTube or TubeAlfred failed on the way - nothing was charged/);
  assert.match(refused(failing(502, undefined)).message, /^TubeAlfred answered 502 - YouTube or TubeAlfred failed/);

  /* A 429 carries its wait, for the server to honour outside the sandbox. */
  const throttled = refused(failing(429, { message: 'Rate limit exceeded.' }, { 'Retry-After': '17' }));
  assert.match(throttled.message, /limiting how often it is asked \(429\) and asks to wait 17 seconds/);
  assert.deepEqual([throttled.status, throttled.retryAfter], [429, 17]);

  /* A proxy that will not let the server out says which host to allow; an answer that is not JSON is called that. */
  const blocked = tubeAnswering({ 'GET /v1/youtube/video/dQw4w9WgXcQ': () => ({ error: 'api.tubealfred.com may not be reached' }) });
  assert.match(refused(blocked).message, /proxy rules have to allow api\.tubealfred\.com/);
  const html = tubeAnswering({ 'GET /v1/youtube/video/dQw4w9WgXcQ': () => ({ status: 200, headers: {}, body: '<html></html>' }) });
  assert.match(refused(html).message, /with something other than JSON/);
});

test("tubealfred's connection test reads the usage, and proves a key without billing.read for free", async () => {
  const { plugin } = await tubePlugin();
  const check = plugin.connectionTypes()[0].check;

  const good = tubeAnswering();
  assert.deepEqual(withTube(good, () => check(tubeConnection())), { ok: true, message: 'the key is accepted; 41 credits left' });
  assert.deepEqual(good.asked.map((one) => one.url), ['https://api.tubealfred.com/v1/billing/usage']);

  const json = (status, body) => () => ({ status, headers: {}, body: JSON.stringify(body), json: body });
  const scoped = tubeAnswering({
    'GET /v1/billing/usage': json(403, { message: 'This API key does not have the required ability.' }),
    'GET /v1/youtube/search/suggestions': json(422, { message: 'The q field must be at least 2 characters.' }),
  });
  const said = withTube(scoped, () => check(tubeConnection()));
  assert.equal(said.ok, true);
  assert.match(said.message, /can read YouTube; it has no billing\.read scope/);
  assert.equal(scoped.asked[1].url, 'https://api.tubealfred.com/v1/youtube/search/suggestions?q=a');

  const neither = tubeAnswering({
    'GET /v1/billing/usage': json(403, { message: 'no' }),
    'GET /v1/youtube/search/suggestions': json(403, { message: 'This API key does not have the required ability.' }),
  });
  assert.equal(withTube(neither, () => check(tubeConnection())).ok, false);

  const wrong = tubeAnswering({ 'GET /v1/billing/usage': json(401, { message: 'Invalid or missing API key.' }) });
  const refused = withTube(wrong, () => check(tubeConnection()));
  assert.equal(refused.ok, false);
  assert.match(refused.message, /401/);
  assert.equal(wrong.asked.length, 1);

  assert.equal(check(tubeConnection({ fields: { language: 'not a code' } })).ok, false);
});

/* ------------------------------------------------------------- grafana */

test('the grafana plugin declares what the server would accept', async () => {
  const inspected = await inspect(shipped('grafana'));

  assert.equal(inspected.id, 'grafana');
  assert.deepEqual(validate(inspected), []);

  /* A connection kind of its own, with a guide and a check that asks Grafana what it is. */
  assert.equal(inspected.connectionTypes.length, 1);
  const [kind] = inspected.connectionTypes;
  assert.equal(kind.name, 'grafana');
  assert.equal(kind.label, 'Grafana');
  assert.equal(kind.checks, true);
  assert.ok(kind.guide.length <= 4000, `the guide is ${kind.guide.length} characters`);

  const webhook = ['verify', 'describeNotification'];
  for (const declared of inspected.functions.filter((one) => !webhook.includes(one.name))) {
    assert.deepEqual([declared.params[0].name, declared.params[0].type], ['grafana', 'connection'], `${declared.name} takes Grafana first`);
  }
  assert.deepEqual(inspected.parameters.map((one) => [one.name, one.secret]), [['webhookSecret', true]]);
  assert.deepEqual(inspected.permissions, []);
  assert.deepEqual(inspected.capabilities, ['NETWORK_REQUEST']);
  const surface = [
    'searchDashboards', 'getDashboard', 'listDatasources', 'query', 'panelData', 'renderPanel',
    'listAlerts', 'listAlertRules', 'listSilences', 'listAnnotations', 'createAnnotation', 'createSilence', 'expireSilence',
  ];
  assert.deepEqual(inspected.functions.map((declared) => declared.name), [...surface, ...webhook]);
  /* The webhook's machinery is a trigger's, not a model's. */
  assert.deepEqual(inspected.tools.map((declared) => declared.name), surface);
  /* The writes say they are writes, in the words a model reads before calling; the reads say they only read. */
  for (const declared of inspected.functions.filter((one) => !webhook.includes(one.name))) {
    const writes = ['createAnnotation', 'createSilence', 'expireSilence'].includes(declared.name);
    assert.match(declared.description, writes ? /a write/ : /Reads only\.$/, `${declared.name} says whether it writes`);
  }
  assert.equal(inspected.skills.length, 1);
});

/**
 * A Grafana served under /grafana, with a Prometheus and a Loki, one
 * dashboard - a row holding a panel whose query uses the dashboard's
 * variables, and a library panel on Loki - an alerting API, and annotations;
 * remembering every request.
 */
function grafanaAnswering({ renderer = true } = {}) {
  const asked = [];
  const reply = (status, json) => ({ status, headers: {}, body: json === undefined ? '' : JSON.stringify(json), ...(json === undefined ? {} : { json }) });
  const dashboard = {
    meta: { url: '/grafana/d/api-uid/api', folderTitle: 'Services', updatedBy: 'ada' },
    dashboard: {
      uid: 'api-uid',
      title: 'API',
      tags: ['api'],
      time: { from: 'now-3h', to: 'now' },
      templating: {
        list: [
          { name: 'ds', type: 'datasource', current: { text: 'Prometheus', value: 'prom-uid' } },
          { name: 'job', type: 'custom', current: { text: 'api', value: 'api' } },
          {
            name: 'instance', type: 'query', multi: true, includeAll: true,
            current: { text: 'All', value: ['$__all'] },
            options: [{ value: '$__all' }, { value: 'web-1' }, { value: 'web-2' }],
          },
        ],
      },
      panels: [
        {
          type: 'row', title: 'Traffic', collapsed: true,
          panels: [{
            id: 2, title: 'Requests', type: 'timeseries', datasource: { uid: '${ds}' },
            fieldConfig: { defaults: { unit: 'reqps' } },
            targets: [{ refId: 'A', expr: 'sum(rate(http_requests_total{job="$job", instance=~"$instance"}[$__rate_interval]))', legendFormat: '{{instance}}' }],
          }],
        },
        { id: 3, gridPos: { x: 0, y: 9 }, libraryPanel: { uid: 'lib-1', name: 'Errors' } },
      ],
    },
  };
  const routes = {
    'GET /api/frontend/settings': () => reply(200, {
      buildInfo: { version: '11.3.0' },
      rendererAvailable: renderer,
      defaultDatasource: 'Prometheus',
      datasources: {
        Prometheus: { uid: 'prom-uid', type: 'prometheus', name: 'Prometheus', isDefault: true, meta: { name: 'Prometheus' } },
        Loki: { uid: 'loki-uid', type: 'loki', name: 'Loki', meta: { name: 'Loki' } },
        '-- Grafana --': { uid: 'grafana', type: 'datasource', name: '-- Grafana --' },
      },
    }),
    'GET /api/org': () => reply(200, { id: 1, name: 'Main Org.' }),
    'GET /api/dashboards/uid/api-uid': () => reply(200, dashboard),
    'GET /api/search?type=dash-db&query=API&limit=20': () => reply(200, [
      { uid: 'api-uid', title: 'API', url: '/grafana/d/api-uid/api' },
      { uid: 'gw-uid', title: 'API gateway', url: '/grafana/d/gw-uid/api-gateway' },
    ]),
    'GET /api/search?type=dash-folder&query=services&limit=50': () => reply(200, [{ uid: 'f-1', title: 'Services' }]),
    'GET /api/search?type=dash-db&tag=api&folderUIDs=f-1&limit=51': () => reply(200, [
      { uid: 'api-uid', title: 'API', url: '/grafana/d/api-uid/api', folderTitle: 'Services', tags: ['api'] },
    ]),
    'GET /api/library-elements/lib-1': () => reply(200, { result: { model: {
      title: 'Errors', type: 'logs',
      targets: [{ refId: 'A', datasource: { uid: 'loki-uid', type: 'loki' }, expr: '{job="$job"} |= "error"' }],
    } } }),
    'POST /api/ds/query': (what) => {
      const body = JSON.parse(what.body);
      const from = Number(body.from);
      const results = {};
      for (const query of body.queries) {
        if (query.datasource.type === 'loki') {
          results[query.refId] = { frames: [{
            schema: { fields: [{ name: 'labels', type: 'other' }, { name: 'Time', type: 'time' }, { name: 'Line', type: 'string' }] },
            data: { values: [[{ job: 'api' }, { job: 'api' }], [from + 2000, from + 1000], ['error: db timeout', 'error: retry']] },
          }] };
        } else if (query.expr === 'broken(') {
          results[query.refId] = { error: 'bad_data: parse error at char 8', status: 400 };
        } else {
          /* 250 points rising by one, so the thinning and the sums can be checked. */
          results[query.refId] = { frames: [{
            schema: { name: 'A', fields: [
              { name: 'Time', type: 'time' },
              { name: 'Value', type: 'number', labels: { instance: 'web-1' }, config: { displayNameFromDS: 'web-1' } },
            ] },
            data: { values: [Array.from({ length: 250 }, (_, i) => from + i * 60_000), Array.from({ length: 250 }, (_, i) => i)] },
          }] };
        }
      }
      return reply(body.queries.some((one) => one.expr === 'broken(') ? 400 : 200, { results });
    },
    'GET /api/alertmanager/grafana/api/v2/alerts*': () => reply(200, [
      {
        labels: { alertname: 'HighLatency', severity: 'critical', grafana_folder: 'Services', instance: 'web-1', __alert_rule_uid__: 'r-1' },
        annotations: { summary: 'p99 over 2s', __dashboardUid__: 'api-uid', __panelId__: '2', __value_string__: "[ var='A' value=2.7 ]", runbook_url: 'https://runbooks.example.com/latency' },
        startsAt: '2026-12-16T09:00:00Z', fingerprint: 'abc', generatorURL: 'https://tools.example.com/grafana/alerting/grafana/r-1/view',
        status: { state: 'active', silencedBy: [], inhibitedBy: [] },
      },
      {
        labels: { alertname: 'DiskFull', severity: 'warning' }, annotations: {},
        startsAt: '2026-12-16T10:00:00Z', fingerprint: 'def', generatorURL: '/grafana/alerting/grafana/r-2/view',
        status: { state: 'active', silencedBy: [] },
      },
    ]),
    'GET /api/prometheus/grafana/api/v1/rules': () => reply(200, { status: 'success', data: { groups: [
      { name: 'latency', file: 'Services', rules: [
        { name: 'HighLatency', uid: 'r-1', type: 'alerting', state: 'firing', health: 'ok', duration: 300, query: 'histogram_quantile(0.99, ...)',
          annotations: { summary: 'p99 over 2s' }, labels: { severity: 'critical' },
          alerts: [{ state: 'Alerting', activeAt: '2026-12-16T09:00:00Z', value: '2.7', labels: { instance: 'web-1' } }] },
        { name: 'Calm', uid: 'r-3', type: 'alerting', state: 'inactive', health: 'ok', alerts: [] },
      ] },
      { name: 'disks', file: 'Infra', rules: [
        { name: 'Broken', uid: 'r-4', type: 'alerting', state: 'inactive', health: 'error', lastError: 'datasource not found', alerts: [] },
        { name: 'cpu:avg', type: 'recording', health: 'ok' },
      ] },
    ] } }),
    'GET /api/alertmanager/grafana/api/v2/silences': () => reply(200, [
      { id: 's-1', status: { state: 'active' }, matchers: [{ name: 'alertname', value: 'DiskFull', isRegex: false, isEqual: true }], createdBy: 'ada', comment: 'resizing', startsAt: '2026-12-16T10:00:00Z', endsAt: '2026-12-16T12:00:00Z' },
      { id: 's-0', status: { state: 'expired' }, matchers: [], startsAt: '2026-12-01T10:00:00Z' },
    ]),
    'POST /api/alertmanager/grafana/api/v2/silences': () => reply(202, { silenceID: 's-2' }),
    'DELETE /api/alertmanager/grafana/api/v2/silence/s-1': () => reply(200),
    'POST /api/annotations': () => reply(200, { id: 42, message: 'Annotation added' }),
    'GET /api/annotations*': () => reply(200, [
      { id: 41, time: 1765879200000, timeEnd: 1765879200000, text: 'Deployed 1.3', tags: ['deploy'], dashboardUID: '', panelId: 0, login: 'ci' },
    ]),
  };
  return {
    asked,
    request: (what) => {
      asked.push(what);
      const path = what.url.replace(/^https:\/\/tools\.example\.com\/grafana/, '');
      const route = routes[`${what.method} ${path}`] ?? routes[`${what.method} ${path.split('?')[0]}*`];
      if (route === undefined) return reply(404, { message: `nothing at ${what.method} ${path}` });
      return route(what);
    },
  };
}

async function grafanaPlugin(settings = {}) {
  const url = new URL(`../../plugins/grafana/grafana.js`, import.meta.url);
  const { default: Grafana } = await import(url.href);
  const plugin = Object.create(Grafana.prototype);
  Object.defineProperty(plugin, 'settings', { value: Object.freeze(settings) });
  const functions = plugin.functions();
  return { plugin, call: (name) => functions.find((one) => one.name === name) };
}

/* A dashboard's link, pasted as the address: cut back to Grafana, its /grafana kept. */
const GRAFANA = { id: 1, type: 'HTTP', pluginType: 'grafana/grafana', url: 'https://tools.example.com/grafana/d/api-uid/api?orgId=1', authType: 'BEARER_TOKEN', headers: { Authorization: 'Bearer glsa_abc' } };

test('grafana finds dashboards and panels the way people name them, and says what it is', async () => {
  const { plugin, call } = await grafanaPlugin();
  assert.throws(() => call('searchDashboards').run(null), /no Grafana connection was given/);
  assert.throws(() => call('searchDashboards').run(7), /not a Grafana connection of this plugin's kind/);

  const front = globalThis.orknux.http.request;
  const fake = grafanaAnswering();
  let checked;
  let found;
  let read;
  let sources;
  try {
    globalThis.orknux.http.request = fake.request;
    checked = plugin.connectionTypes()[0].check(GRAFANA);
    found = call('searchDashboards').run(GRAFANA, '', 'api', 'services', 50);
    /* "API" is no dashboard's uid, so it is a title - and only one is called exactly that. */
    read = call('getDashboard').run(GRAFANA, 'API');
    sources = call('listDatasources').run(GRAFANA);
    assert.throws(() => call('query').run(GRAFANA, 'Tempo', 'x', 'now-1h', 'now', 100), /no data source named or with the uid Tempo - the ones this token may query are Loki \(loki\), Prometheus \(prometheus\)/);
    assert.throws(() => call('panelData').run(GRAFANA, 'api-uid', 'latency', '', '', {}, 100), /the dashboard has no panel latency - its panels are Requests \(2\), Errors \(3\)/);
  } finally {
    globalThis.orknux.http.request = front;
  }

  assert.equal(fake.asked[0].url, 'https://tools.example.com/grafana/api/frontend/settings');
  assert.ok(fake.asked.every((one) => one.headers.Authorization === 'Bearer glsa_abc'), 'every request carries the token');
  assert.deepEqual(checked, { ok: true, message: 'Grafana 11.3.0 - Main Org., 2 data sources this token may query' });

  assert.deepEqual(found.dashboards.map((one) => [one.uid, one.folder, one.url]), [['api-uid', 'Services', 'https://tools.example.com/grafana/d/api-uid/api']]);

  assert.equal(read.uid, 'api-uid');
  assert.equal(read.url, 'https://tools.example.com/grafana/d/api-uid/api');
  assert.deepEqual(read.panels.map((one) => [one.id, one.title, one.row, one.type]), [[2, 'Requests', 'Traffic', 'timeseries'], [3, 'Errors', null, 'logs']]);
  assert.equal(read.panels[1].library, 'Errors');
  assert.equal(read.panels[1].queries[0].expression, '{job="$job"} |= "error"');
  assert.deepEqual(read.variables.map((one) => [one.name, one.current]), [['ds', 'Prometheus'], ['job', 'api'], ['instance', 'All']]);

  /* Grafana's own pseudo-sources are nobody's to query. */
  assert.deepEqual(sources.datasources.map((one) => [one.name, one.type, one.isDefault]), [['Loki', 'loki', false], ['Prometheus', 'prometheus', true]]);

  /* A token Grafana will not take is said as one, and so is something that is not Grafana. */
  try {
    globalThis.orknux.http.request = () => ({ status: 401, headers: {}, body: '{"message":"invalid API key"}', json: { message: 'invalid API key' } });
    assert.throws(() => call('listDatasources').run(GRAFANA), /Grafana refused the token \(401\) for \/api\/frontend\/settings - check the connection's secret is a service account token/);
    globalThis.orknux.http.request = () => ({ status: 200, headers: {}, body: '<!doctype html><title>Grafana</title>' });
    assert.throws(() => call('listDatasources').run(GRAFANA), /answered \/api\/frontend\/settings with something other than Grafana's API/);
  } finally {
    globalThis.orknux.http.request = front;
  }
});

test("grafana reads a panel's numbers with the dashboard's variables written in, as the browser would", async () => {
  const { call } = await grafanaPlugin();
  const front = globalThis.orknux.http.request;
  const fake = grafanaAnswering();
  let all;
  let one;
  let logs;
  let direct;
  let broken;
  try {
    globalThis.orknux.http.request = fake.request;
    all = call('panelData').run(GRAFANA, 'https://tools.example.com/grafana/d/api-uid/api?orgId=1', 'requests', '', '', {}, 50);
    one = call('panelData').run(GRAFANA, 'api-uid', '2', 'now-1h', 'now', { instance: 'web-3' }, 100);
    logs = call('panelData').run(GRAFANA, 'api-uid', 'Errors', '', '', {}, 100);
    direct = call('query').run(GRAFANA, '', 'up', 'now-1h', 'now', 100);
    broken = call('query').run(GRAFANA, 'Prometheus', 'broken(', 'now-1h', 'now', 100);
    assert.throws(() => call('query').run(GRAFANA, '', 'up', 'now', 'now-1h', 100), /from .* is not before to/);
    assert.throws(() => call('query').run(GRAFANA, '', 'up', 'yesterday-ish', 'now', 100), /from is yesterday-ish, which is not a time this reads/);
  } finally {
    globalThis.orknux.http.request = front;
  }

  const sent = fake.asked.filter((one) => one.method === 'POST' && one.url.endsWith('/api/ds/query')).map((one) => JSON.parse(one.body));

  /* All is every option, as a regex; the data source variable is the Prometheus it names; Grafana's own $__ are left to it. */
  assert.equal(sent[0].queries[0].expr, 'sum(rate(http_requests_total{job="api", instance=~"(web-1|web-2)"}[$__rate_interval]))');
  assert.deepEqual(sent[0].queries[0].datasource, { uid: 'prom-uid', type: 'prometheus' });
  assert.equal(sent[0].queries[0].legendFormat, '{{instance}}', 'the rest of the target goes as the panel has it');
  /* Saved with neither range nor instant, which the browser reads as a range - and Prometheus as nothing. */
  assert.equal(sent[0].queries[0].range, true);
  assert.equal(sent[2].queries[0].queryType, 'range');
  assert.equal(Number(sent[0].to) - Number(sent[0].from), 3 * 3_600_000, "the dashboard's own range, three hours");
  assert.equal(sent[1].queries[0].expr, 'sum(rate(http_requests_total{job="api", instance=~"web-3"}[$__rate_interval]))');

  /* 250 points thinned to about 50, the last one kept, and summed over all 250. */
  const [series] = all.results[0].series;
  assert.equal(series.name, 'web-1');
  assert.equal(series.count, 250);
  assert.ok(series.points.length <= 51, `${series.points.length} points`);
  assert.equal(series.points.at(-1).value, 249);
  assert.deepEqual([series.min, series.max, series.mean, series.last], [0, 249, 124.5, 249]);
  assert.match(series.thinned, /every 5th of 250 points/);
  assert.equal(all.unit, 'reqps');
  assert.equal(all.queries[0].expression, sent[0].queries[0].expr);
  assert.match(all.url, /^https:\/\/tools\.example\.com\/grafana\/d\/api-uid\/api\?viewPanel=2&from=\d+&to=\d+&var-ds=prom-uid&var-job=api&var-instance=%24__all$/);

  /* The library panel is fetched and runs on its own Loki. */
  assert.equal(sent[2].queries[0].expr, '{job="api"} |= "error"');
  assert.equal(sent[2].queries[0].datasource.uid, 'loki-uid');
  assert.deepEqual(logs.results[0].logs.map((line) => line.line), ['error: db timeout', 'error: retry']);

  /* Left empty, the default data source, asked for a range. */
  assert.deepEqual([sent[3].queries[0].datasource.uid, sent[3].queries[0].expr, sent[3].queries[0].range], ['prom-uid', 'up', true]);
  assert.equal(direct.datasource, 'Prometheus');
  /* A query the data source refused comes back with its words rather than as a 400. */
  assert.equal(broken.error, 'bad_data: parse error at char 8');
});

test('grafana lists alerts and rules, silences narrowly with a reason, and annotates', async () => {
  const { call } = await grafanaPlugin();
  const front = globalThis.orknux.http.request;
  const fake = grafanaAnswering();
  let alerts;
  let firing;
  let erring;
  let silences;
  let silence;
  let lifted;
  let mark;
  let marks;
  try {
    globalThis.orknux.http.request = fake.request;
    alerts = call('listAlerts').run(GRAFANA, 'severity=critical, alertname=~"High.*"', false, 100);
    firing = call('listAlertRules').run(GRAFANA, 'firing', '', '', 100);
    erring = call('listAlertRules').run(GRAFANA, 'error', '', '', 100);
    silences = call('listSilences').run(GRAFANA, false);
    silence = call('createSilence').run(GRAFANA, 'alertname="HighLatency", instance="web-1"', 'Ada: rolling back 1.4', '90m');
    lifted = call('expireSilence').run(GRAFANA, 's-1');
    mark = call('createAnnotation').run(GRAFANA, 'Rolled back to 1.3', 'deploy, api', 'api-uid', 'Requests', '', '');
    marks = call('listAnnotations').run(GRAFANA, '', 'now-24h', 'now', 'deploy', 50);

    assert.throws(() => call('listAlertRules').run(GRAFANA, 'burning', '', '', 100), /burning is not a state an alert rule is in/);
    assert.throws(() => call('createSilence').run(GRAFANA, 'alertname=~".*"', 'all of it', '2h'), /match every alert/);
    assert.throws(() => call('createSilence').run(GRAFANA, 'alertname="DiskFull"', '', '2h'), /say why, in comment/);
    assert.throws(() => call('createSilence').run(GRAFANA, 'alertname="DiskFull"', 'long one', '31d'), /30 days at most/);
    assert.throws(() => call('createSilence').run(GRAFANA, 'alertname', 'x', '2h'), /alertname is not a matcher/);
    assert.throws(() => call('expireSilence').run(GRAFANA, 's-404'), /Grafana has no silence s-404/);
    assert.throws(() => call('createAnnotation').run(GRAFANA, 'x', '', '', 'Requests', '', ''), /a panel is on a dashboard/);
  } finally {
    globalThis.orknux.http.request = front;
  }

  const listed = fake.asked.find((one) => one.url.includes('/v2/alerts'));
  assert.equal(listed.url, 'https://tools.example.com/grafana/api/alertmanager/grafana/api/v2/alerts?active=true&silenced=false&inhibited=false' +
    `&filter=${encodeURIComponent('severity="critical"')}&filter=${encodeURIComponent('alertname=~"High.*"')}`);
  assert.deepEqual(alerts.alerts.map((one) => one.name), ['DiskFull', 'HighLatency'], 'newest first');
  const latency = alerts.alerts[1];
  assert.deepEqual([latency.severity, latency.dashboardUid, latency.panelId, latency.value, latency.runbook], ['critical', 'api-uid', 2, "[ var='A' value=2.7 ]", 'https://runbooks.example.com/latency']);
  assert.equal(latency.labels.__alert_rule_uid__, undefined, "Grafana's own bookkeeping is left out");
  assert.equal(alerts.alerts[0].link, 'https://tools.example.com/grafana/alerting/grafana/r-2/view', 'a path is made a link');

  assert.deepEqual(firing.rules.map((one) => [one.name, one.firing, one.for]), [['HighLatency', 1, 300]]);
  assert.deepEqual(erring.rules.map((one) => [one.name, one.lastError]), [['Broken', 'datasource not found']]);
  assert.deepEqual(silences.silences.map((one) => [one.id, one.matchers]), [['s-1', ['alertname="DiskFull"']]]);

  const made = JSON.parse(fake.asked.find((one) => one.method === 'POST' && one.url.endsWith('/v2/silences')).body);
  assert.deepEqual(made.matchers, [
    { name: 'alertname', value: 'HighLatency', isRegex: false, isEqual: true },
    { name: 'instance', value: 'web-1', isRegex: false, isEqual: true },
  ]);
  assert.equal(Date.parse(made.endsAt) - Date.parse(made.startsAt), 90 * 60_000);
  assert.deepEqual([made.createdBy, made.comment], ['Orknux', 'Ada: rolling back 1.4']);
  assert.equal(silence.id, 's-2');
  assert.deepEqual(lifted, { id: 's-1', expired: true });

  const annotation = JSON.parse(fake.asked.find((one) => one.method === 'POST' && one.url.endsWith('/api/annotations')).body);
  assert.deepEqual([annotation.dashboardUID, annotation.panelId, annotation.tags, annotation.text], ['api-uid', 2, ['deploy', 'api'], 'Rolled back to 1.3']);
  assert.equal(mark.on, 'the panel Requests of API');
  assert.match(fake.asked.find((one) => one.method === 'GET' && one.url.includes('/api/annotations')).url, /&tags=deploy&type=annotation$/);
  assert.deepEqual(marks.annotations.map((one) => [one.id, one.text, one.timeEnd, one.by]), [[41, 'Deployed 1.3', null, 'ci']]);
});

test('grafana draws a panel into the session, and says when Grafana has no renderer', async () => {
  const { call } = await grafanaPlugin();
  const front = { request: globalThis.orknux.http.request, download: globalThis.orknux.http.download, session: globalThis.orknux.session };
  const fake = grafanaAnswering();
  const fetched = [];
  const kept = [];
  let picture;
  try {
    globalThis.orknux.http.request = fake.request;
    globalThis.orknux.http.download = (where, headers) => (fetched.push({ where, headers }), { status: 200, base64: 'iVBORw0KGgoAAAA=', size: 11, contentType: 'image/png' });
    globalThis.orknux.session = { store: { put: (key, value, kind) => (kept.push({ key, value, kind }), {}), get: () => null } };
    picture = call('renderPanel').run(GRAFANA, 'api-uid', 'Requests', 'now-6h', 'now', {}, 800, 400);

    /* Without a renderer Grafana answers 200 with a picture of a notice; its settings are what say so. */
    globalThis.orknux.http.request = grafanaAnswering({ renderer: false }).request;
    const before = fetched.length;
    assert.throws(() => call('renderPanel').run(GRAFANA, 'api-uid', 'Requests', '', '', {}, 800, 400), /this Grafana has no image renderer/);
    assert.equal(fetched.length, before, 'nothing is fetched to be drawn');

    globalThis.orknux.http.request = fake.request;
    const refusal = Buffer.from('{"message":"Rendering failed: no image renderer available/installed"}').toString('base64');
    globalThis.orknux.http.download = () => ({ status: 500, base64: refusal, size: 60 });
    assert.throws(() => call('renderPanel').run(GRAFANA, 'api-uid', 'Requests', '', '', {}, 800, 400), /drawing needs the Grafana Image Renderer plugin, or a remote renderer service/);
  } finally {
    globalThis.orknux.http.request = front.request;
    globalThis.orknux.http.download = front.download;
    globalThis.orknux.session = front.session;
  }

  assert.match(fetched[0].where, /^https:\/\/tools\.example\.com\/grafana\/render\/d-solo\/api-uid\/_\?panelId=2&from=\d+&to=\d+&width=800&height=400&tz=UTC&theme=light&var-ds=prom-uid&var-job=api&var-instance=%24__all$/);
  assert.equal(fetched[0].headers.Authorization, 'Bearer glsa_abc');
  assert.match(picture.contentKey, /^picture\.grafana\.[0-9a-z]+\.png$/);
  assert.deepEqual(kept.map((one) => [one.key, one.value, one.kind]), [[picture.contentKey, 'iVBORw0KGgoAAAA=', { contentType: 'image/png', binary: true }]]);
  assert.equal(picture.base64, undefined, 'kept, so not handed over twice');
});

test("grafana's webhook takes a Grafana's signature or its bearer token, and reads what it sent", async () => {
  const secret = 'shared with the contact point';
  const { call } = await grafanaPlugin({ webhookSecret: secret });
  const verify = call('verify');
  const body = JSON.stringify({ status: 'firing', alerts: [] });
  const signed = createHmac('sha256', secret).update(body, 'utf8').digest('hex');

  assert.equal(verify.run({ 'X-Grafana-Alerting-Signature': signed }, body), true);
  assert.equal(verify.run({ 'x-grafana-alerting-signature': signed }, body.replace('firing', 'resolved')), false);
  assert.equal(verify.run({ 'x-grafana-alerting-signature': createHmac('sha256', 'not it').update(body).digest('hex') }, body), false);
  assert.equal(verify.run({ Authorization: `Bearer ${secret}` }, body), true);
  assert.equal(verify.run({ Authorization: 'Bearer something else' }, body), false);
  assert.equal(verify.run({ Authorization: secret }, body), false, 'only as a bearer token');
  assert.equal(verify.run({}, body), false);
  /* No secret set is no delivery vouched for. */
  assert.equal((await grafanaPlugin()).call('verify').run({ Authorization: 'Bearer ' }, body), false);

  const described = call('describeNotification').run({
    receiver: 'orknux', status: 'firing', title: '[FIRING:1] HighLatency', message: 'p99 over 2s',
    externalURL: 'https://tools.example.com/grafana/',
    groupLabels: { alertname: 'HighLatency' }, commonLabels: { alertname: 'HighLatency', severity: 'critical' }, commonAnnotations: { summary: 'p99 over 2s' },
    alerts: [{
      status: 'firing', labels: { alertname: 'HighLatency', severity: 'critical' },
      annotations: { summary: 'p99 over 2s', __dashboardUid__: 'api-uid', __panelId__: '2' },
      startsAt: '2026-12-16T09:00:00Z', endsAt: '0001-01-01T00:00:00Z', fingerprint: 'abc',
      dashboardURL: 'https://tools.example.com/grafana/d/api-uid', panelURL: 'https://tools.example.com/grafana/d/api-uid?viewPanel=2',
      values: { A: 2.7 }, valueString: "[ var='A' value=2.7 ]",
    }],
  });
  assert.deepEqual([described.status, described.firing, described.resolved, described.commonLabels.severity], ['firing', 1, 0, 'critical']);
  const [alert] = described.alerts;
  assert.deepEqual([alert.name, alert.state, alert.endsAt, alert.dashboardUid, alert.panelId, alert.value], ['HighLatency', 'firing', null, 'api-uid', 2, "[ var='A' value=2.7 ]"]);
  assert.deepEqual(alert.values, { A: 2.7 });
});

/* ------------------------------------------------------ slack thread links */

/**
 * A post from the thread an agent answers in into another thread links the
 * two, on both sides, in the plugin's own store - and threadLinks reads them,
 * for the thread this conversation is in or one named. A post into the same
 * thread, or made outside a Slack conversation, links nothing; and a store
 * that is not granted never fails the post.
 */
test('slack links the threads post carries a message between, and threadLinks reads them', async () => {
  const url = new URL(`../../plugins/slack/slack.js`, import.meta.url);
  const { default: Slack } = await import(url.href);
  const plugin = Object.create(Slack.prototype);
  Object.defineProperty(plugin, 'settings', { value: Object.freeze({ slack: { id: 7, type: 'SLACK' } }) });
  const post = plugin.functions().find((one) => one.name === 'post').run;
  const links = plugin.functions().find((one) => one.name === 'threadLinks').run;

  const held = new Map();
  let origin = { source: 'slack', connection: 7, channel: 'CASK', threadTs: '100.1', user: 'U1', direct: false };
  let granted = true;
  const saved = { slack: globalThis.orknux.slack, session: globalThis.orknux.session, store: globalThis.orknux.store };
  globalThis.orknux.slack = {
    post: (connection, channel, text, threadTs) => ({ channel, ts: threadTs ? '300.3' : '200.2' }),
    api: () => ({ json: { ok: true, url: 'https://team.slack.com/' } }),
  };
  globalThis.orknux.session = { ...saved.session, origin: () => origin };
  globalThis.orknux.store = {
    get: (key) => (granted && held.has(key) ? JSON.parse(held.get(key)) : null),
    put: (key, value) => (granted ? (held.set(key, JSON.stringify(value)), { ok: true }) : { error: 'this plugin was not granted PLUGIN_STORE' }),
    delete: (key) => (held.delete(key), { ok: true }),
    list: (prefix) => (granted ? { entries: [...held.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key, value: JSON.parse(held.get(key)) })) } : { error: 'not granted' }),
  };
  try {
    // From the asking thread into the infra team's channel, as a new message: that message starts the linked thread.
    post('', 'CINFRA', 'Can somebody look at the failing deploy?', '', []);
    const asked = links('', '', '');
    assert.equal(asked.channel, 'CASK');
    assert.equal(asked.links.length, 1);
    assert.deepEqual(
      { direction: asked.links[0].direction, channel: asked.links[0].channel, threadTs: asked.links[0].threadTs },
      { direction: 'sent-to', channel: 'CINFRA', threadTs: '200.2' },
    );
    assert.equal(asked.links[0].permalink, 'https://team.slack.com/archives/CINFRA/p2002');
    assert.match(asked.links[0].excerpt, /failing deploy/);

    // The other side knows where it came from.
    const other = links('', 'CINFRA', '200.2');
    assert.equal(other.links[0].direction, 'received-from');
    assert.equal(other.links[0].threadTs, '100.1');

    // Posting into its own thread links nothing; posting into the linked thread again replaces its link, not doubles it.
    post('', 'CASK', 'Asked infra.', '100.1', []);
    post('', 'CINFRA', 'More detail.', '200.2', []);
    const again = links('', '', '');
    assert.equal(again.links.length, 1, 'one link per thread and direction');
    assert.match(again.links[0].excerpt, /More detail/, 'the newest post is the one it shows');

    // Outside a Slack conversation nothing is linked, and threadLinks asks which thread.
    origin = null;
    const before = held.size;
    post('', 'COTHER', 'From a schedule.', '', []);
    assert.equal(held.size, before);
    assert.throws(() => links('', '', ''), /say which thread/);

    // Without PLUGIN_STORE the post still goes, and threadLinks says what to accept.
    granted = false;
    origin = { source: 'slack', connection: 7, channel: 'CASK', threadTs: '100.1', user: 'U1', direct: false };
    assert.equal(post('', 'CNEW', 'Still posted.', '', []).ts, '200.2');
    assert.throws(() => links('', '', ''), /PLUGIN_STORE/);
  } finally {
    globalThis.orknux.slack = saved.slack;
    globalThis.orknux.session = saved.session;
    globalThis.orknux.store = saved.store;
  }
});

test('the slack plugin draws an Admin page of linked threads, one pair per row, named and narrowed by workspace', async () => {
  const url = new URL(`../../plugins/slack/slack.js`, import.meta.url);
  const { default: Slack } = await import(url.href);
  const plugin = Object.create(Slack.prototype);
  Object.defineProperty(plugin, 'settings', { value: Object.freeze({}) });
  const page = plugin.pages().find((one) => one.name === 'threadLinks');
  assert.ok(page, 'the page is declared');
  assert.equal(page.perspective, 'Admin');
  assert.equal(page.title, 'Thread Links');

  // The workspaces arrive as data, escaped so a name cannot end the script it sits in.
  const html = page.render({ workspaceId: null, perspective: 'Admin', page: 'threadLinks', settings: {}, workspaces: [{ id: 1, name: 'Ops</script><b>' }, { id: 2, name: 'Sales' }] });
  assert.match(html, /data-thread-links-workspace/);
  assert.match(html, /All workspaces/);
  assert.ok(!html.includes('Ops</script>'), 'a workspace name cannot close the script');
  assert.match(html, /Ops\\u003c\/script>/);
  assert.match(html, /orknux\.call\('links', \{ workspaceId: w\.id \}\)/, 'it asks each workspace by naming it');

  // One workspace's store: a link kept on both sides reads as one pair, from the side that sent.
  const stores = {
    1: new Map([
      ['thread:CASK:100.1', { links: [{ direction: 'sent-to', channel: 'CINFRA', threadTs: '200.2', at: '2026-12-18T10:00:00Z', excerpt: 'Deploy is failing', user: 'U1' }] }],
      ['thread:CINFRA:200.2', { links: [{ direction: 'received-from', channel: 'CASK', threadTs: '100.1', at: '2026-12-18T10:00:00Z', excerpt: 'Deploy is failing', user: 'U1' }] }],
    ]),
    2: new Map(),
  };
  let on = 1;
  const saved = { slack: globalThis.orknux.slack, store: globalThis.orknux.store };
  globalThis.orknux.store = {
    list: (prefix) => ({ entries: [...stores[on].entries()].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value })) }),
    get: () => null, put: () => ({ ok: true }), delete: () => ({ ok: true }),
  };
  globalThis.orknux.slack = {
    api: (connection, method, args) => {
      if (method === 'auth.test') return { json: { ok: true, url: 'https://team.slack.com/' } };
      if (method === 'conversations.info') return { json: { ok: true, channel: { name: args.channel === 'CASK' ? 'ask-it' : 'infra' } } };
      if (method === 'users.info') return { json: { ok: true, user: { real_name: 'Ada' } } };
      return { json: { ok: false, error: 'unknown_method' } };
    },
  };
  try {
    const settings = { slack: { id: 7, type: 'SLACK' } };
    const read = page.handle.call(plugin, { action: 'links', data: { workspaceId: 1 } }, { workspaceId: 1, perspective: 'Admin', page: 'threadLinks', settings });
    assert.equal(read.links.length, 1, 'one pair, not one row per side');
    const [pair] = read.links;
    assert.deepEqual([pair.from.channel, pair.from.channelName, pair.to.channel, pair.to.channelName], ['CASK', 'ask-it', 'CINFRA', 'infra']);
    assert.equal(pair.to.permalink, 'https://team.slack.com/archives/CINFRA/p2002');
    assert.equal(pair.userName, 'Ada');
    assert.match(pair.excerpt, /Deploy/);

    // Another workspace keeps its own links: none here.
    on = 2;
    assert.deepEqual(page.handle.call(plugin, { action: 'links', data: { workspaceId: 2 } }, { workspaceId: 2, perspective: 'Admin', page: 'threadLinks', settings }).links, []);

    // Without a Slack connection configured, the pair is still listed, by ids and without links.
    on = 1;
    const bare = page.handle.call(plugin, { action: 'links', data: { workspaceId: 1 } }, { workspaceId: 1, perspective: 'Admin', page: 'threadLinks', settings: {} });
    assert.equal(bare.links[0].from.channelName, null);
    assert.equal(bare.links[0].to.permalink, '');

    assert.throws(() => page.handle.call(plugin, { action: 'nothing', data: null }, { settings }), /does not have/);
  } finally {
    globalThis.orknux.slack = saved.slack;
    globalThis.orknux.store = saved.store;
  }
});

test('the slack plugin asks for PLUGIN_STORE, offers threadLinks to agents, and teaches when to use it', async () => {
  const url = new URL(`../../plugins/slack/slack.js`, import.meta.url);
  const { default: Slack } = await import(url.href);
  const plugin = new Slack();
  assert.ok(plugin.capabilities().includes('PLUGIN_STORE'));
  assert.ok(plugin.tools().some((one) => one.name === 'threadLinks'));
  const skill = plugin.skills().find((one) => one.id === 'linked-slack-threads');
  assert.ok(skill, 'the skill is declared');
  assert.match(skill.content, /slack_threadLinks/);
  assert.match(skill.content, /When to look/);
});

test('grafana searchDashboards finds a dashboard by its uid or link, which Grafana\'s own search does not match', async () => {
  const url = new URL(`../../plugins/grafana/grafana.js`, import.meta.url);
  const { default: Grafana } = await import(url.href);
  const plugin = Object.create(Grafana.prototype);
  const search = plugin.functions().find((one) => one.name === 'searchDashboards');
  const grafana = { url: 'http://grafana.test:3000/d/prom-self/prometheus-self?orgId=1', headers: { authorization: 'Bearer glsa_x' } };
  const asked = [];
  const door = globalThis.orknux.http.request;
  let byUid;
  let byLink;
  let none;
  try {
    globalThis.orknux.http.request = (what) => {
      asked.push(what.url);
      if (what.url.includes('/api/search')) return { status: 200, headers: {}, body: '[]', json: [] };
      if (what.url.endsWith('/api/org')) return { status: 200, headers: {}, body: '{}', json: { id: 1, name: 'Main Org.' } };
      if (what.url.endsWith('/api/dashboards/uid/orknux-sample')) {
        return {
          status: 200,
          headers: {},
          body: '{}',
          json: { meta: { url: '/d/orknux-sample/prometheus-overview-sample', folderTitle: 'General' }, dashboard: { uid: 'orknux-sample', title: 'Prometheus overview (sample)', tags: ['sample'] } },
        };
      }
      return { status: 404, headers: {}, body: '{"message":"Dashboard not found"}', json: { message: 'Dashboard not found' } };
    };
    byUid = search.run(grafana, 'orknux-sample', null, null, 50);
    byLink = search.run(grafana, 'http://grafana.test:3000/d/orknux-sample/prometheus-overview-sample', null, null, 50);
    none = search.run(grafana, 'nothing-like-this', null, null, 50);
  } finally {
    globalThis.orknux.http.request = door;
  }
  assert.equal(byUid.shown, 1);
  assert.equal(byUid.dashboards[0].title, 'Prometheus overview (sample)');
  assert.equal(byUid.dashboards[0].url, 'http://grafana.test:3000/d/orknux-sample/prometheus-overview-sample');
  assert.equal(byLink.dashboards[0].uid, 'orknux-sample');
  /* The connection's address was a dashboard's link; the calls go to Grafana's root. */
  assert.ok(asked.every((one) => one.startsWith('http://grafana.test:3000/api/')), asked.join(' '));
  assert.equal(none.shown, 0);
  assert.match(none.note, /matches titles/);
});

test('grafana searchDashboards says when the token has no role, where Grafana answers an empty list rather than refusing', async () => {
  const url = new URL(`../../plugins/grafana/grafana.js`, import.meta.url);
  const { default: Grafana } = await import(url.href);
  const plugin = Object.create(Grafana.prototype);
  const search = plugin.functions().find((one) => one.name === 'searchDashboards');
  const grafana = { url: 'http://grafana.test:3000', headers: { authorization: 'Bearer glsa_norole' } };
  const door = globalThis.orknux.http.request;
  let thrown;
  try {
    // What Grafana 11 answers a service account with no basic role: search 200 [], everything else 403.
    globalThis.orknux.http.request = (what) =>
      what.url.includes('/api/search')
        ? { status: 200, headers: {}, body: '[]', json: [] }
        : { status: 403, headers: {}, body: '{"message":"You\'ll need additional permissions to perform this action. Permissions needed: orgs:read"}', json: { message: "You'll need additional permissions to perform this action. Permissions needed: orgs:read" } };
    try {
      search.run(grafana, '', null, null, 50);
    } catch (failed) {
      thrown = failed;
    }
  } finally {
    globalThis.orknux.http.request = door;
  }
  assert.ok(thrown, 'an empty search by a token with no role was believed');
  assert.match(thrown.message, /no role/);
  assert.match(thrown.message, /Viewer/);
});

/*
 * Delivering code: a branch, one commit of several files, a pull request.
 *
 * The stub below is GitHub's Git Data API as far as these calls use it - a
 * repository held in memory, answering the same paths with the same shapes -
 * so the test follows a whole delivery and then reads the repository back,
 * rather than asserting on a list of request urls that would pass for a
 * plugin which never made a commit.
 */
function stubbedGithub(initial) {
  const repo = {
    default_branch: 'main',
    branches: { main: 'c0' },
    commits: { c0: { tree: 't0', message: 'first' } },
    trees: { t0: { 'README.md': 'b-readme', 'old.txt': 'b-old' } },
    blobs: { 'b-readme': { content: '# hi', encoding: 'utf-8' }, 'b-old': { content: 'old', encoding: 'utf-8' } },
    pulls: [],
    ...initial,
  };
  const asked = [];
  let counter = 0;
  const next = (prefix) => `${prefix}${++counter}`;
  const reply = (status, json) => ({ status, headers: {}, body: JSON.stringify(json), json });
  const R = '/repos/acme/api';
  const handle = (what) => {
    asked.push(what);
    const path = what.url.replace('https://api.github.com', '');
    const body = what.body;
    let found;
    if (what.method === 'GET' && path === R) {
      return reply(200, { default_branch: repo.default_branch });
    }
    if ((found = /^\/repos\/acme\/api\/git\/ref\/heads\/(.+)$/.exec(path)) && what.method === 'GET') {
      const name = decodeURIComponent(found[1]).replace(/%2F/g, '/');
      return name in repo.branches
        ? reply(200, { ref: `refs/heads/${name}`, object: { sha: repo.branches[name] } })
        : reply(404, { message: 'Not Found' });
    }
    if ((found = /^\/repos\/acme\/api\/commits\/(.+)$/.exec(path)) && what.method === 'GET') {
      const sha = decodeURIComponent(found[1]);
      return sha in repo.commits ? reply(200, { sha: sha }) : reply(422, { message: 'No commit found for SHA: ' + sha });
    }
    if ((found = /^\/repos\/acme\/api\/git\/commits\/(.+)$/.exec(path)) && what.method === 'GET') {
      return reply(200, { sha: found[1], tree: { sha: repo.commits[found[1]].tree } });
    }
    if (what.method === 'POST' && path === `${R}/git/refs`) {
      const name = body.ref.replace('refs/heads/', '');
      if (name in repo.branches) {
        return reply(422, { message: 'Reference already exists' });
      }
      repo.branches[name] = body.sha;
      return reply(201, { ref: body.ref, object: { sha: body.sha } });
    }
    if (what.method === 'POST' && path === `${R}/git/blobs`) {
      const sha = next('b');
      repo.blobs[sha] = { content: body.content, encoding: body.encoding };
      return reply(201, { sha: sha });
    }
    if (what.method === 'POST' && path === `${R}/git/trees`) {
      const files = { ...repo.trees[Object.keys(repo.trees).find((key) => key === body.base_tree)] };
      for (const entry of body.tree) {
        if (entry.sha === null) delete files[entry.path];
        else files[entry.path] = entry.sha;
      }
      const sha = next('t');
      repo.trees[sha] = files;
      repo.lastTree = body.tree;
      return reply(201, { sha: sha });
    }
    if (what.method === 'POST' && path === `${R}/git/commits`) {
      const sha = next('c');
      repo.commits[sha] = { tree: body.tree, message: body.message, parents: body.parents };
      return reply(201, { sha: sha, html_url: `https://github.com/acme/api/commit/${sha}` });
    }
    if ((found = /^\/repos\/acme\/api\/git\/refs\/heads\/(.+)$/.exec(path)) && what.method === 'PATCH') {
      const name = decodeURIComponent(found[1]);
      if (body.force !== false) return reply(422, { message: 'forced' });
      repo.branches[name] = body.sha;
      return reply(200, { ref: `refs/heads/${name}`, object: { sha: body.sha } });
    }
    if (what.method === 'POST' && path === `${R}/pulls`) {
      if (!(body.head in repo.branches)) return reply(422, { message: 'Validation Failed' });
      const number = repo.pulls.length + 1;
      repo.pulls.push({ number, title: body.title, body: body.body, draft: body.draft, head: body.head, base: body.base, state: 'open' });
      return reply(201, {
        number, draft: body.draft, html_url: `https://github.com/acme/api/pull/${number}`,
        head: { ref: body.head }, base: { ref: body.base },
      });
    }
    if ((found = /^\/repos\/acme\/api\/pulls\/(\d+)$/.exec(path))) {
      const pull = repo.pulls[Number(found[1]) - 1];
      if (what.method === 'PATCH') Object.assign(pull, body);
      return reply(200, { ...pull, node_id: 'PR_1', html_url: `https://github.com/acme/api/pull/${pull.number}` });
    }
    if ((found = /^\/repos\/acme\/api\/pulls\/(\d+)\/merge$/.exec(path)) && what.method === 'PUT') {
      const pull = repo.pulls[Number(found[1]) - 1];
      if (pull.draft) return reply(405, { message: 'Pull Request is still a draft' });
      pull.state = 'closed';
      repo.lastMerge = body;
      return reply(200, { merged: true, sha: 'merged1', message: 'Pull Request successfully merged' });
    }
    return reply(500, { message: `the stub does not know ${what.method} ${path}` });
  };
  return { repo, asked, handle };
}

async function deliveryTools() {
  const url = new URL(`../../plugins/github/github.js`, import.meta.url);
  const { default: Github } = await import(url.href);
  const plugin = Object.create(Github.prototype);
  Object.defineProperty(plugin, 'settings', { value: Object.freeze({ github: githubConnection('https://api.github.com', 'ghp_x'), organization: 'acme' }) });
  const declared = viaConnection(plugin);
  return (name) => declared.find((one) => one.name === name);
}

async function withStub(initial, body) {
  const stub = stubbedGithub(initial);
  const tool = await deliveryTools();
  const door = globalThis.orknux.http.request;
  globalThis.orknux.http.request = stub.handle;
  try {
    return await body(stub, tool);
  } finally {
    globalThis.orknux.http.request = door;
  }
}

test('github delivers code: branch from the default branch, one commit of several files, a pull request, its url', async () => {
  await withStub({}, (stub, tool) => {
    const branch = tool('createBranch').run('', 'api', 'feature/x', '');
    assert.deepEqual(branch, { name: 'feature/x', ref: 'refs/heads/feature/x', sha: 'c0', from: 'main' });
    assert.equal(stub.repo.branches['feature/x'], 'c0');

    const written = tool('writeFiles').run(
      '', 'api', 'feature/x', 'Add a, change README, drop old',
      [
        { path: 'src/a.txt', content: 'hello\u00e9' },
        { path: 'README.md', content: '# changed' },
        { path: 'bin/run.sh', content: 'IyEvYmluL3No', encoding: 'base64', executable: true },
      ],
      ['old.txt'],
    );
    assert.equal(written.branch, 'feature/x');
    assert.equal(written.written, 3);
    assert.equal(written.deleted, 1);
    assert.equal(written.url, `https://github.com/acme/api/commit/${written.sha}`);

    /* One commit, on top of where the branch was, and the branch now points at it. */
    assert.equal(stub.repo.branches['feature/x'], written.sha);
    assert.deepEqual(stub.repo.commits[written.sha].parents, ['c0']);
    assert.equal(stub.repo.commits[written.sha].message, 'Add a, change README, drop old');
    assert.equal(stub.repo.branches.main, 'c0', 'the default branch is never touched');

    /* And the tree it made is the old one with those changes. */
    const tree = stub.repo.trees[stub.repo.commits[written.sha].tree];
    assert.deepEqual(Object.keys(tree).sort(), ['README.md', 'bin/run.sh', 'src/a.txt']);
    assert.equal(stub.repo.blobs[tree['src/a.txt']].content, 'hello\u00e9');
    assert.equal(stub.repo.blobs[tree['README.md']].content, '# changed');
    assert.equal(stub.repo.blobs[tree['bin/run.sh']].encoding, 'base64');
    assert.deepEqual(
      stub.repo.lastTree.map((entry) => [entry.path, entry.mode]),
      [['src/a.txt', '100644'], ['README.md', '100644'], ['bin/run.sh', '100755'], ['old.txt', '100644']],
    );
    assert.equal(stub.repo.lastTree[3].sha, null);

    const pull = tool('createPullRequest').run('', 'api', 'feature/x', '', 'Add a', 'Why.', true);
    assert.deepEqual(pull, { number: 1, url: 'https://github.com/acme/api/pull/1', draft: true, head: 'feature/x', base: 'main' });
    assert.equal(stub.repo.pulls[0].base, 'main');
    assert.equal(stub.repo.pulls[0].body, 'Why.');

    /* Every request carried the connection's credential and nothing else's. */
    for (const one of stub.asked) {
      assert.equal(one.headers.authorization, 'Bearer ghp_x');
    }
  });
});

test('github createBranch starts from a named branch, a tag or a sha, and says when there is no such thing', async () => {
  await withStub({ branches: { main: 'c0', dev: 'c1' }, commits: { c0: { tree: 't0' }, c1: { tree: 't0' }, v1: { tree: 't0' } } }, (stub, tool) => {
    assert.equal(tool('createBranch').run('', 'api', 'from-dev', 'dev').sha, 'c1');
    /* A tag is not a head, so it is resolved by the commits endpoint. */
    assert.equal(tool('createBranch').run('', 'api', 'from-tag', 'v1').sha, 'v1');
    const sha = 'a'.repeat(40);
    assert.equal(tool('createBranch').run('', 'api', 'from-sha', sha).sha, sha);
    assert.throws(() => tool('createBranch').run('', 'api', 'from-nothing', 'nope'), /nope is not a branch, a tag or a commit/);
    assert.throws(() => tool('createBranch').run('', 'api', 'dev', 'main'), /GitHub answered 422: Reference already exists/);
    assert.throws(() => tool('createBranch').run('', 'api', '  ', ''), /name has to be a branch name/);
    /* refs/heads/ is tolerated, since models spell it both ways. */
    assert.equal(tool('createBranch').run('', 'api', 'refs/heads/spelled', '').name, 'spelled');
  });
});

test('github writeFiles refuses a bad request before it writes anything, and never forces the branch', async () => {
  await withStub({}, (stub, tool) => {
    const write = tool('writeFiles');
    assert.throws(() => write.run('', 'api', 'main', 'm', [], []), /nothing to commit/);
    assert.throws(() => write.run('', 'api', 'main', ' ', [{ path: 'a', content: 'x' }], []), /needs a message/);
    assert.throws(() => write.run('', 'api', 'main', 'm', [{ path: '../a', content: 'x' }], []), /not a file path/);
    assert.throws(() => write.run('', 'api', 'main', 'm', [{ path: '/a', content: 'x' }], []), /not a file path/);
    assert.throws(() => write.run('', 'api', 'main', 'm', [{ path: 'a', content: 'x' }], ['a']), /given twice/);
    assert.throws(() => write.run('', 'api', 'main', 'm', [{ path: 'a' }], []), /files\[0\] has to be an object/);
    assert.throws(() => write.run('', 'api', 'main', 'm', [{ path: 'a', content: 'x', encoding: 'rot13' }], []), /utf-8 or base64/);
    assert.equal(stub.asked.length, 0, 'nothing reached GitHub');

    assert.throws(() => write.run('', 'api', 'ghost', 'm', [{ path: 'a', content: 'x' }], []), /GitHub answered 404: Not Found/);
    assert.ok(stub.asked.every((one) => one.method === 'GET'), 'a missing branch is found out before anything is created');
  });
});

test('github updatePullRequest changes only what was asked, and moves the draft state', async () => {
  const graphqlSeen = [];
  await withStub({}, (stub, tool) => {
    tool('createBranch').run('', 'api', 'f', '');
    tool('createPullRequest').run('', 'api', 'f', 'main', 'Old', 'kept', false);

    const retitled = tool('updatePullRequest').run('', 'api', 1, 'New title', '', 'keep', 'keep');
    assert.equal(retitled.title, 'New title');
    assert.equal(retitled.body, 'kept');
    assert.equal(stub.asked.filter((one) => one.method === 'PATCH').at(-1).body.title, 'New title');
    assert.deepEqual(Object.keys(stub.asked.filter((one) => one.method === 'PATCH').at(-1).body), ['title']);

    const closed = tool('updatePullRequest').run('', 'api', 1, '', '', 'closed', 'keep');
    assert.equal(closed.state, 'closed');
    assert.throws(() => tool('updatePullRequest').run('', 'api', 1, '', '', 'keep', 'keep'), /nothing to change/);
    assert.throws(() => tool('updatePullRequest').run('', 'api', 1, '', '', 'merged', 'keep'), /state is open, closed or keep/);
    assert.throws(() => tool('updatePullRequest').run('', 'api', 1, '', '', 'keep', 'maybe'), /draft is draft, ready or keep/);
  });
  /* Draft goes through GraphQL, the way markReadyForReview does. */
  const stub = stubbedGithub({});
  const tool = await deliveryTools();
  const door = globalThis.orknux.http.request;
  globalThis.orknux.http.request = (what) => {
    if (what.url === 'https://api.github.com/graphql') {
      graphqlSeen.push(what.body.query);
      return { status: 200, headers: {}, body: '{}', json: { data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false, url: 'u' } } } } };
    }
    return stub.handle(what);
  };
  try {
    tool('createBranch').run('', 'api', 'f', '');
    tool('createPullRequest').run('', 'api', 'f', 'main', 'T', '', true);
    tool('updatePullRequest').run('', 'api', 1, '', '', 'keep', 'ready');
  } finally {
    globalThis.orknux.http.request = door;
  }
  assert.equal(graphqlSeen.length, 1);
  assert.match(graphqlSeen[0], /markPullRequestReadyForReview/);
});

test('github mergePullRequest sends the method, passes on a refusal in GitHub\'s words, and answers the merge sha', async () => {
  await withStub({}, (stub, tool) => {
    tool('createBranch').run('', 'api', 'f', '');
    tool('createPullRequest').run('', 'api', 'f', 'main', 'T', '', true);
    assert.throws(() => tool('mergePullRequest').run('', 'api', 1, 'squash', '', ''), /GitHub answered 405: Pull Request is still a draft/);
    stub.repo.pulls[0].draft = false;
    const merged = tool('mergePullRequest').run('', 'api', 1, 'squash', 'T (#1)', '');
    assert.deepEqual(merged, { number: 1, merged: true, sha: 'merged1', message: 'Pull Request successfully merged' });
    assert.deepEqual(stub.repo.lastMerge, { merge_method: 'squash', commit_title: 'T (#1)' });
    assert.throws(() => tool('mergePullRequest').run('', 'api', 1, 'fast-forward', '', ''), /method is merge, squash or rebase/);
  });
});

test('github writing tools refuse a plain HTTP connection, which reaches the plugin as a bare handle', async () => {
  const url = new URL(`../../plugins/github/github.js`, import.meta.url);
  const { default: Github } = await import(url.href);
  const plugin = Object.create(Github.prototype);
  Object.defineProperty(plugin, 'settings', { value: Object.freeze({}) });
  const handle = { id: 4, type: 'HTTP' };
  const files = [{ path: 'a.txt', content: 'x' }];
  const asked = {
    createBranch: ['acme', 'api', 'f', ''],
    writeFiles: ['acme', 'api', 'f', 'm', files, []],
    createPullRequest: ['acme', 'api', 'f', 'main', 'T', '', false],
    updatePullRequest: ['acme', 'api', 1, 'T', '', 'keep', 'keep'],
    mergePullRequest: ['acme', 'api', 1, 'merge', '', ''],
  };
  for (const [name, args] of Object.entries(asked)) {
    const declared = plugin.functions().find((one) => one.name === name);
    assert.equal(declared.params[0].type, 'connection', `${name} takes the GitHub connection first`);
    assert.throws(() => declared.run(handle, ...args), /not a GitHub connection of this plugin's kind/, name);
  }
});
