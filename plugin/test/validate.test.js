import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DECORATOR_TARGETS,
  MAX_CONNECTION_GUIDE_CHARS,
  MAX_DECORATORS,
  MAX_OPTIONS,
  MAX_PAGES,
  MAX_PAGE_DESCRIPTION_CHARS,
  MAX_PAGE_TITLE_CHARS,
  PAGE_PERSPECTIVES,
  MAX_TEMPLATES,
  MOST_TEMPLATE_CHARS,
  qualifiedName,
  validate,
  validateActions,
  validateCapabilities,
  validateConnectionTypes,
  validateDecorators,
  validateTemplates,
  validatePages,
  validateFunctions,
  validateParameters,
  validatePermissions,
  validateTools,
} from '../dist/index.js';

/**
 * The rules are the server's, so these tests are written the way the server
 * words them: a declaration that would be accepted produces nothing, and one that
 * would not produces the sentence somebody has to act on.
 */

const teammates = {
  id: 'teammates',
  apiVersion: 1,
  functions: [
    {
      name: 'isTeammate',
      description: 'Whether an email address belongs to a member of this workspace.',
      params: [{ name: 'email', type: 'string' }],
      returnType: 'boolean',
    },
  ],
};

test('a plugin the server would take has nothing wrong with it', () => {
  assert.deepEqual(validate(teammates), []);
});

test('a function is called by the plugin id and its own name', () => {
  assert.equal(qualifiedName('teammates', 'isTeammate'), 'teammates_isTeammate');
});

test('an id that could not prefix a function name is refused', () => {
  const problems = validate({ ...teammates, id: 'team mates' });
  assert.equal(problems.length, 1);
  assert.equal(problems[0].part, 'id');
  assert.match(problems[0].message, /cannot be a plugin id/);
});

test('an API version this package does not know is refused', () => {
  const problems = validate({ ...teammates, apiVersion: 4 });
  assert.equal(problems.length, 1);
  assert.match(problems[0].message, /plugin API version 4, which this server does not know/);
});

test('a name that is not an identifier is refused', () => {
  const problems = validateFunctions([{ name: 'is teammate', params: [], returnType: 'boolean' }]);
  assert.deepEqual(
    problems.map((problem) => problem.message),
    ['"is teammate" is not a usable function name'],
  );
});

test('the same name twice is refused', () => {
  const one = { name: 'same', params: [], returnType: 'boolean' };
  const problems = validateFunctions([one, { ...one }]);
  assert.deepEqual(
    problems.map((problem) => problem.message),
    ['it declares same more than once'],
  );
});

test('a type the server does not have is refused, and named', () => {
  const problems = validateFunctions([{ name: 'greet', params: [], returnType: 'text' }]);
  assert.deepEqual(
    problems.map((problem) => problem.message),
    ['greet returns "text", which is not a type this server has'],
  );
});

test('returning none is refused, because a function has to answer', () => {
  const problems = validateFunctions([{ name: 'post', params: [], returnType: 'none' }]);
  assert.deepEqual(
    problems.map((problem) => problem.message),
    ['post must return something, not none'],
  );
});

test('an object names one workspace, so a plugin may not use it', () => {
  const problems = validateFunctions([
    { name: 'ticket', params: [{ name: 'issue', type: 'object' }], returnType: 'object' },
  ]);
  assert.equal(problems.length, 2);
  for (const problem of problems) assert.match(problem.message, /use map instead/i);
});

test('a parameter declared twice is refused', () => {
  const problems = validateFunctions([
    {
      name: 'compare',
      params: [
        { name: 'left', type: 'string' },
        { name: 'left', type: 'string' },
      ],
      returnType: 'boolean',
    },
  ]);
  assert.deepEqual(
    problems.map((problem) => problem.message),
    ['compare declares left twice'],
  );
});

test('every problem is reported, not only the first', () => {
  const problems = validateFunctions([
    { name: 'one two', params: [{ name: 'a b', type: 'nope' }], returnType: 'nope' },
  ]);
  assert.equal(problems.length, 4);
});

test('a tool may share its name with a function, which is what a proxy defaults to', () => {
  const problems = validate({
    ...teammates,
    tools: [
      {
        name: 'isTeammate',
        params: [{ name: 'email', type: 'string' }],
        returnType: 'boolean',
        proxyOf: 'isTeammate',
      },
    ],
  });
  assert.deepEqual(problems, []);
});

test('a tool proxying a function the plugin does not declare is refused', () => {
  const problems = validateTools(
    [{ name: 'missing', params: [], returnType: 'boolean', proxyOf: 'missing' }],
    teammates.functions,
  );
  assert.deepEqual(
    problems.map((problem) => problem.message),
    ['tools() proxies "missing", which functions() does not declare'],
  );
});

test('a tool has to answer a model, so none and object are refused by name', () => {
  const problems = validateTools([{ name: 'post', params: [], returnType: 'none' }]);
  assert.deepEqual(
    problems.map((problem) => problem.message),
    [
      'the tool post returns none; a tool answers a model, so it has to return one of ' +
        'string, number, boolean, map, array',
    ],
  );
});

test('the same tool twice is refused', () => {
  const one = { name: 'same', params: [], returnType: 'boolean' };
  const problems = validateTools([one, { ...one }]);
  assert.deepEqual(
    problems.map((problem) => problem.message),
    ['it declares the tool same more than once'],
  );
});

test('a tool name that is not an identifier is refused', () => {
  const problems = validateTools([{ name: 'read message', params: [], returnType: 'map' }]);
  assert.deepEqual(
    problems.map((problem) => problem.message),
    ['"read message" is not a usable tool name'],
  );
});

test("a tool's parameters are held to the functions' rules, in the tool's name", () => {
  const problems = validateTools([
    {
      name: 'compare',
      params: [
        { name: 'left', type: 'string' },
        { name: 'left', type: 'nope' },
      ],
      returnType: 'boolean',
    },
  ]);
  assert.deepEqual(
    problems.map((problem) => problem.message),
    [
      'the tool compare declares left twice',
      'the tool compare\'s left is a "nope", which is not a type this server has',
    ],
  );
});

test('a function and a tool may each take a connection, which is how one plugin reaches several hosts', () => {
  const takes = [{ name: 'prometheus', type: 'connection' }, { name: 'promql', type: 'string' }];
  assert.deepEqual(validateFunctions([{ name: 'query', params: takes, returnType: 'map' }]), []);
  assert.deepEqual(validateTools([{ name: 'query', params: takes, returnType: 'map' }]), []);
});

test('a connection argument has no default, because a default would name one workspace’s row', () => {
  const problems = validateFunctions([
    { name: 'query', params: [{ name: 'prometheus', type: 'connection', default: 7 }], returnType: 'map' },
  ]);
  assert.deepEqual(
    problems.map((problem) => problem.message),
    ["query's prometheus is a connection and its default is not one"],
  );
});

test('a function may not return a connection, stricter than the server', () => {
  const problems = validateFunctions([{ name: 'pick', params: [], returnType: 'connection' }]);
  assert.deepEqual(
    problems.map((problem) => problem.message),
    ['pick returns "connection", which is not a type this server has'],
  );
});

test('a plugin declaring the rest of the contract has nothing wrong with it either', () => {
  const problems = validate({
    ...teammates,
    parameters: [
      { name: 'webhookSecret', type: 'string', required: true, secret: true },
      { name: 'slack', type: 'connection', connectionType: 'SLACK', required: false },
    ],
    permissions: ['TEXT_ENCODING'],
    capabilities: ['SLACK_READ_THREAD'],
  });
  assert.deepEqual(problems, []);
});

test('a parameter of a type a variable cannot hold is refused, with the list', () => {
  const problems = validateParameters([{ name: 'shape', type: 'map' }]);
  assert.deepEqual(
    problems.map((problem) => problem.message),
    [
      'the parameter shape is a "map". A parameter is either typed in, points at one of the ' +
        "workspace's variables, or names one of the workspace's connections, so it has to be " +
        'one of string, number, boolean, connection.',
    ],
  );
});

test('a connection has to say which kind, and the kinds are named', () => {
  const problems = validateParameters([{ name: 'slack', type: 'connection' }]);
  assert.deepEqual(
    problems.map((problem) => problem.message),
    [
      'the parameter slack is a connection but does not say which kind. ' +
        'It has to name one of SLACK, SMTP, HTTP.',
    ],
  );
});

test('a connection cannot be a secret, because it holds none', () => {
  const problems = validateParameters([
    { name: 'slack', type: 'connection', connectionType: 'SLACK', secret: true },
  ]);
  assert.equal(problems.length, 1);
  assert.match(problems[0].message, /cannot be a secret/);
});

test('a connection kind on something that is not a connection is refused', () => {
  const problems = validateParameters([
    { name: 'token', type: 'string', connectionType: 'SLACK' },
  ]);
  assert.deepEqual(
    problems.map((problem) => problem.message),
    ['the parameter token names a connection kind but is a "string".'],
  );
});

test('the same parameter twice is refused', () => {
  const one = { name: 'token', type: 'string' };
  const problems = validateParameters([one, { ...one }]);
  assert.deepEqual(
    problems.map((problem) => problem.message),
    ['it declares the parameter token more than once'],
  );
});

test('a permission this server cannot grant is refused, and the grants are named', () => {
  const problems = validatePermissions(['FILESYSTEM']);
  assert.deepEqual(
    problems.map((problem) => problem.message),
    [
      'This plugin asks for "FILESYSTEM", which is not something this server can grant. ' +
        'It grants CONSOLE, INTL, TEXT_ENCODING, PERFORMANCE, TEMPORAL.',
    ],
  );
});

test('a permission is a precise request, so its case is not forgiven', () => {
  const problems = validatePermissions(['intl']);
  assert.equal(problems.length, 1);
  assert.match(problems[0].message, /asks for "intl"/);
});

test('a capability this server does not have is refused', () => {
  const problems = validateCapabilities(['SLACK_DELETE_MESSAGE']);
  assert.deepEqual(
    problems.map((problem) => problem.message),
    [
      'This server has no capability called "SLACK_DELETE_MESSAGE". ' +
        'A plugin may only ask for the ones it has.',
    ],
  );
});

test('a capability is matched the way the server matches one: trimmed, any case', () => {
  assert.deepEqual(validateCapabilities([' slack_read_thread ']), []);
});

/*
 * Options on a parameter: what turns a text box into a picker.
 *
 * The rules are about what a picker can be — something to choose from, each
 * row distinct, short enough to read rather than search — and about the two
 * kinds that are not chosen from a list of values at all.
 */
test('a parameter may name the values it takes', () => {
  assert.deepEqual(
    validateParameters([{ name: 'backend', type: 'string', options: ['tavily', 'brave'] }]),
    [],
  );
});

test('an empty set is not a choice', () => {
  const problems = validateParameters([{ name: 'backend', type: 'string', options: [] }]);
  assert.match(problems[0].message, /non-empty array/);
});

test('the same option twice is a picker with one row drawn twice', () => {
  const problems = validateParameters([
    { name: 'backend', type: 'string', options: ['brave', 'brave'] },
  ]);
  assert.match(problems[0].message, /more than once/);
});

test('a secret cannot be one of a set somebody can read', () => {
  const problems = validateParameters([
    { name: 'token', type: 'string', secret: true, options: ['a', 'b'] },
  ]);
  assert.match(problems[0].message, /it is a secret/);
});

test('and a connection already has its own picker', () => {
  const problems = validateParameters([
    { name: 'slack', type: 'connection', connectionType: 'SLACK', options: ['a', 'b'] },
  ]);
  assert.match(problems[0].message, /it is a connection/);
});

test('the bound is the server’s', () => {
  const many = Array.from({ length: MAX_OPTIONS + 1 }, (_unused, at) => `option-${at}`);
  const problems = validateParameters([{ name: 'backend', type: 'string', options: many }]);
  assert.match(problems[0].message, new RegExp(`at most ${MAX_OPTIONS}`));
});

/*
 * `required` and `default` on a function's parameter, which the server takes
 * now — these tests used to assert the refusal that stood in for it.
 *
 * What they pin is the pair of mistakes worth catching where the plugin is
 * written: a default of the wrong type, which otherwise shows up only on the
 * call that leaves the argument out, and an optional parameter before a
 * required one, which is a signature nothing downstream can read because the
 * arguments are positional.
 */

test('a function parameter may be left out, with a default', () => {
  assert.deepEqual(
    validateFunctions([
      {
        name: 'search',
        params: [
          { name: 'query', type: 'string' },
          { name: 'limit', type: 'number', default: 20 },
        ],
        returnType: 'map',
      },
    ]),
    [],
  );
});

test('a default that is not the parameter’s type is refused', () => {
  const problems = validateFunctions([
    { name: 'search', params: [{ name: 'limit', type: 'number', default: 'twenty' }], returnType: 'map' },
  ]);
  assert.match(problems[0].message, /is a number and its default is not one/);
});

test('a default that can never apply is refused rather than ignored', () => {
  const problems = validateFunctions([
    {
      name: 'search',
      params: [{ name: 'limit', type: 'number', default: 20, required: true }],
      returnType: 'map',
    },
  ]);
  assert.match(problems[0].message, /can never apply/);
});

test('the ones that may be left out come last, because arguments are positional', () => {
  const problems = validateFunctions([
    {
      name: 'search',
      params: [
        { name: 'limit', type: 'number', default: 20 },
        { name: 'query', type: 'string' },
      ],
      returnType: 'map',
    },
  ]);
  assert.match(problems[0].message, /Arguments are positional/);
});

test('and a tool is held to the same rules, named as the tool', () => {
  const problems = validateTools(
    [{ name: 'look', params: [{ name: 'limit', type: 'number', default: 'twenty' }], returnType: 'map' }],
    [],
  );
  assert.ok(problems.some((problem) => /the tool look's limit/.test(problem.message)));
});

test('null is a default for anything, because it is what "nothing" was', () => {
  assert.deepEqual(
    validateFunctions([
      { name: 'search', params: [{ name: 'limit', type: 'number', default: null }], returnType: 'map' },
    ]),
    [],
  );
});

test('a parameter declaring neither is still fine, which is every one shipped', () => {
  assert.deepEqual(
    validateFunctions([{ name: 'search', params: [{ name: 'limit', type: 'number' }], returnType: 'map' }]),
    [],
  );
});

/*
 * The fourth surface. An action's inputs are wired from what a run carries, so
 * they may be arrays and objects where a plugin's own parameters may not - and
 * the rules are the upload's, from `PluginDeclarations.validatedActions`.
 */
test('an action the server would take has nothing wrong with it', () => {
  assert.deepEqual(
    validateActions([
      {
        name: 'respond',
        label: 'Reply in the thread',
        parameters: [
          { name: 'commands', type: 'array' },
          { name: 'channel', type: 'string' },
          { name: 'threadTs', type: 'string', required: false },
          { name: 'extra', type: 'object' },
        ],
        outputs: [{ name: 'ts', type: 'string' }],
      },
    ]),
    [],
  );
});

test('an action needs a usable name and a label', () => {
  const problems = validateActions([
    { name: 'reply now', label: 'Reply', parameters: [], outputs: [] },
    { name: 'respond', label: '  ', parameters: [], outputs: [] },
  ]);
  assert.deepEqual(
    problems.map((one) => one.message),
    ['"reply now" is not a usable action name', 'the action respond has no label'],
  );
});

test("an action's parameters and outputs are held to the action type list, named by side", () => {
  const problems = validateActions([
    {
      name: 'respond',
      label: 'Reply',
      parameters: [
        { name: 'channel', type: 'string' },
        { name: 'channel', type: 'string' },
        { name: 'slack', type: 'connection' },
      ],
      outputs: [{ name: 'ts', type: 'none' }],
    },
  ]);
  assert.deepEqual(
    problems.map((one) => one.message),
    [
      'the action respond declares the parameter channel twice',
      'the action respond\'s slack is a "connection", and a parameter is one of string, number, boolean, array, object, map',
      'the action respond\'s ts is a "none", and an output is one of string, number, boolean, array, object, map',
    ],
  );
});

/*
 * A kind of host a plugin declares, and the one thing it changes elsewhere: a
 * connection parameter may name it, by the bare name, beside the core kinds.
 * The rules are the upload's, from `PluginDeclarations.validatedConnectionTypes`
 * and `validatedParameters`.
 */
test('a connection parameter may name a kind of host its own plugin declares', () => {
  const problems = validate({
    id: 'prometheus',
    apiVersion: 1,
    functions: [],
    connectionTypes: [{ name: 'prometheus', label: 'Prometheus' }],
    parameters: [{ name: 'prometheus', type: 'connection', connectionType: 'prometheus' }],
  });
  assert.deepEqual(problems, []);
});

test('and not one it does not, which is named among the kinds it could have been', () => {
  const problems = validateParameters(
    [{ name: 'server', type: 'connection', connectionType: 'grafana' }],
    [{ name: 'prometheus', label: 'Prometheus' }],
  );
  assert.deepEqual(problems.map((one) => one.message), [
    'the parameter server is a connection but does not say which kind. ' +
      'It has to name one of SLACK, SMTP, HTTP, prometheus.',
  ]);
});

/*
 * A preset of a built-in kind: Gmail's server filled into an SMTP connection.
 * The rules are the upload's, from `PluginDeclarations.presetOf`.
 */
test('a preset of SMTP or IMAP with its server filled in is accepted', () => {
  assert.deepEqual(
    validateConnectionTypes([
      { name: 'gmail_smtp', label: 'Gmail (send)', basedOn: 'SMTP', preset: { url: 'smtp.gmail.com', smtpPort: 587, smtpSecurity: 'STARTTLS' } },
      { name: 'gmail_imap', label: 'Gmail (inbox)', basedOn: 'imap', preset: { url: 'imap.gmail.com', smtpPort: 993, smtpSecurity: 'tls', mailFolder: '[Gmail]/All Mail' } },
      { name: 'bare', label: 'Bare', basedOn: 'SMTP' },
    ]),
    [],
  );
});

test('a preset of a kind that takes none, or holding what its kind has not got, is refused in the upload\'s words', () => {
  const problems = validateConnectionTypes([
    { name: 'hook', label: 'Hook', basedOn: 'HTTP' },
    { name: 'a', label: 'A', basedOn: 'SMTP', preset: { url: 'smtp.gmail.com', secret: 'hunter2' } },
    { name: 'b', label: 'B', basedOn: 'SMTP', preset: { smtpUsername: 'me@gmail.com' } },
    { name: 'c', label: 'C', basedOn: 'SMTP', preset: { smtpSecurity: 'SSL', smtpPort: 70000 } },
    { name: 'd', label: 'D', preset: { url: 'smtp.gmail.com' } },
    { name: 'e', label: 'E', basedOn: 'SMTP', defaultUrl: 'https://x.example', fields: [{ name: 'f', label: 'F' }] },
    { name: 'f', label: 'F', basedOn: 'SMTP', preset: { url: 'smtp gmail com' } },
  ]);
  assert.deepEqual(problems.map((one) => one.message), [
    'the connection type hook is based on HTTP, and a preset can be based on SMTP or IMAP',
    'the connection type a presets secret, and a preset may not hold a credential: the password is typed by whoever adds the connection',
    'the connection type b presets smtpUsername, which is not a field of SMTP a preset may fill in; it may fill in url, smtpPort, smtpSecurity',
    'the connection type c presets smtpSecurity to SSL, and it is one of NONE, STARTTLS, TLS',
    'the connection type c presets smtpPort to 70000, which is not a port',
    'the connection type d has a preset but no basedOn, so there is no kind of connection to fill it into',
    'the connection type e is a preset of SMTP, which has no defaultUrl, fields; those belong to a kind of HTTP host',
    'the connection type f presets url to something that is not usable: smtp gmail com',
  ]);
});

test('a parameter names the built-in kind a preset makes, not the preset', () => {
  const problems = validateParameters(
    [{ name: 'gmail', type: 'connection', connectionType: 'gmail_smtp' }],
    [{ name: 'gmail_smtp', label: 'Gmail (send)', basedOn: 'SMTP' }],
  );
  assert.deepEqual(problems.map((one) => one.message), [
    'the parameter gmail is a connection but does not say which kind. It has to name one of SLACK, SMTP, HTTP.',
  ]);
});

test('a kind of host needs a usable name, declared once, and a label', () => {
  const problems = validateConnectionTypes([
    { name: 'a server', label: 'Server' },
    { name: 'prometheus', label: 'Prometheus' },
    { name: 'prometheus', label: '  ' },
  ]);
  assert.deepEqual(problems.map((one) => one.message), [
    '"a server" is not a usable connection type name',
    'it declares the connection type prometheus more than once',
    'the connection type prometheus has no label',
  ]);
});

test('a kind of host may bring a guide of a page and a check, and no more than that', () => {
  assert.deepEqual(
    validateConnectionTypes([
      { name: 'anki', label: 'Anki', guide: '# Setting it up', checks: true },
      { name: 'quiet', label: 'Quiet', guide: '   ' },
    ]),
    [],
  );
  const problems = validateConnectionTypes([
    { name: 'long', label: 'Long', guide: 'x'.repeat(MAX_CONNECTION_GUIDE_CHARS + 1) },
    { name: 'checked', label: 'Checked', check: 'version' },
  ]);
  assert.deepEqual(problems.map((one) => one.message), [
    `the connection type long has a guide of ${MAX_CONNECTION_GUIDE_CHARS + 1} characters, and a guide is at most ${MAX_CONNECTION_GUIDE_CHARS}`,
    'the connection type checked has a check that is not a function',
  ]);
});

test('a default address is an http or https URL', () => {
  assert.deepEqual(validateConnectionTypes([{ name: 'anki', label: 'Anki', defaultUrl: 'http://localhost:8765' }]), []);
  const problems = validateConnectionTypes([{ name: 'odd', label: 'Odd', defaultUrl: 'localhost:8765' }]);
  assert.deepEqual(problems.map((one) => one.message), [
    'the connection type odd has a default address that is not an http or https URL: localhost:8765',
  ]);
});

test('the same action twice is refused', () => {
  const problems = validateActions([
    { name: 'respond', label: 'Reply', parameters: [], outputs: [] },
    { name: 'respond', label: 'Reply again', parameters: [], outputs: [] },
  ]);
  assert.deepEqual(problems.map((one) => one.message), ['it declares the action respond more than once']);
});

/*
 * The fifth surface. A decorator is judged by name and target only - its run
 * never reaches a declaration - and the words are the server's, from the read
 * in `PluginRunner` and `PluginDeclarations.validatedDecorators`.
 */
test('a decorator the server would take has nothing wrong with it', () => {
  assert.deepEqual(DECORATOR_TARGETS, ['sessionEvent']);
  assert.deepEqual(
    validateDecorators([
      { name: 'slackUserNames', target: 'sessionEvent', description: 'Names a member.' },
      { name: '$plain_2', target: 'sessionEvent' },
    ]),
    [],
  );
  /* And through the whole: a plugin declaring one is a plugin the server takes. */
  assert.deepEqual(
    validate({
      id: 'slack',
      apiVersion: 1,
      functions: [],
      decorators: [{ name: 'slackUserNames', target: 'sessionEvent' }],
    }),
    [],
  );
});

test('a decorator needs a usable name, declared once', () => {
  const problems = validateDecorators([
    { name: '  ', target: 'sessionEvent' },
    { name: 'user names', target: 'sessionEvent' },
    { name: '9lives', target: 'sessionEvent' },
    { name: 'named', target: 'sessionEvent' },
    { name: 'named', target: 'sessionEvent' },
  ]);
  assert.deepEqual(problems.map((one) => one.message), [
    'a decorator has no name',
    '"user names" is not a usable decorator name',
    '"9lives" is not a usable decorator name',
    'it declares the decorator named more than once',
  ]);
  assert.ok(problems.every((one) => one.part === 'decorators'));
});

test('a decorator says what it decorates, and it is something the server draws', () => {
  const problems = validateDecorators([
    { name: 'silent' },
    { name: 'wide', target: 'workflow' },
  ]);
  assert.deepEqual(problems.map((one) => one.message), [
    'the decorator silent does not say what it decorates',
    'the decorator wide decorates workflow, which is nothing this server draws; it decorates sessionEvent',
  ]);
});

test('more decorators than the server keeps is refused as a whole', () => {
  const many = Array.from({ length: MAX_DECORATORS + 1 }, (_, at) => ({ name: `d${at}`, target: 'sessionEvent' }));
  assert.equal(MAX_DECORATORS, 20);
  assert.deepEqual(validateDecorators(many).map((one) => one.message), [
    'decorators() declared more than 20 decorators',
  ]);
  assert.deepEqual(validateDecorators(many.slice(0, MAX_DECORATORS)), []);
});

/*
 * The sixth surface. A template is judged by name and by the envelope's text -
 * what is inside it is the server's importer's - and the words are the
 * server's, from the read in `PluginRunner` and `PluginTemplates.validated`.
 */
const envelope = '{"formatVersion":1,"roots":[],"components":[]}';

test('a template the server would take has nothing wrong with it', () => {
  assert.deepEqual(
    validateTemplates([
      { name: 'Answer a mention', description: 'A mention, answered.', envelope },
      { name: 'x'.repeat(120), envelope },
    ]),
    [],
  );
  assert.deepEqual(
    validate({ id: 'slack', apiVersion: 1, functions: [], templates: [{ name: 'Answer a mention', envelope }] }),
    [],
  );
});

test('a template needs a name of 1 to 120 characters, declared once ignoring case', () => {
  const problems = validateTemplates([
    { name: '  ', envelope },
    { name: 'x'.repeat(121), envelope },
    { name: 'Answer', envelope },
    { name: 'answer', envelope },
  ]);
  assert.deepEqual(problems.map((one) => one.message), [
    'a template has no name',
    `"${'x'.repeat(121)}" is not a usable template name; one is 1 to 120 characters`,
    'it declares the template answer more than once',
  ]);
  assert.ok(problems.every((one) => one.part === 'templates'));
});

test('a template needs an envelope within the limit, that is a JSON object', () => {
  const problems = validateTemplates([
    { name: 'Empty' },
    { name: 'Huge', envelope: 'x'.repeat(MOST_TEMPLATE_CHARS + 1) },
    { name: 'Broken', envelope: '{"formatVersion":' },
    { name: 'Listed', envelope: '[]' },
  ]);
  assert.deepEqual(problems.map((one) => one.message), [
    'the template Empty has no envelope; it is the export the template makes',
    'the template Huge is 200001 characters, and a template is at most 200000',
    'the template Broken cannot be used: its envelope is not a JSON object',
    'the template Listed cannot be used: its envelope is not a JSON object',
  ]);
});

test('more templates than the server keeps is refused as a whole', () => {
  const many = Array.from({ length: MAX_TEMPLATES + 1 }, (_, at) => ({ name: `t${at}`, envelope }));
  assert.equal(MAX_TEMPLATES, 10);
  assert.equal(MOST_TEMPLATE_CHARS, 200_000);
  assert.deepEqual(validateTemplates(many).map((one) => one.message), [
    'templates() declared more than 10 templates',
  ]);
  assert.deepEqual(validateTemplates(many.slice(0, MAX_TEMPLATES)), []);
});

/*
 * The seventh surface. A page is judged by its name, title, description and
 * perspective, and by its two functions where it carries them - as written -
 * or by `handles` where it was inspected.
 */
const render = () => '<p>hi</p>';

test('a page the server would take has nothing wrong with it', () => {
  assert.deepEqual(PAGE_PERSPECTIVES, ['AI', 'Chat', 'Design', 'Explore', 'Flow', 'Workspace', 'Admin']);
  assert.deepEqual(
    validatePages([
      {
        name: 'teamsPackage',
        title: 'Teams',
        description: 'The app package to upload to Teams.',
        perspective: 'Admin',
        render,
        handle: () => null,
      },
      { name: 'x'.repeat(64), title: 't'.repeat(MAX_PAGE_TITLE_CHARS), perspective: 'AI', render },
      { name: 'P_2', title: 'P', description: 'd'.repeat(MAX_PAGE_DESCRIPTION_CHARS), perspective: 'Flow', render },
      /* As inspected: no functions, and whether there was a handle. */
      { name: 'inspected', title: 'Inspected', description: null, perspective: 'Chat', handles: false },
    ]),
    [],
  );
  assert.deepEqual(
    validate({
      id: 'teams',
      apiVersion: 1,
      functions: [],
      pages: [{ name: 'teamsPackage', title: 'Teams', perspective: 'Admin', render }],
    }),
    [],
  );
});

test('a page needs a usable name, declared once', () => {
  const problems = validatePages([
    { name: '  ', title: 'T', perspective: 'Flow', render },
    { name: 'two words', title: 'T', perspective: 'Flow', render },
    { name: '_leading', title: 'T', perspective: 'Flow', render },
    { name: '$dollar', title: 'T', perspective: 'Flow', render },
    { name: 'x'.repeat(65), title: 'T', perspective: 'Flow', render },
    { name: 'named', title: 'T', perspective: 'Flow', render },
    { name: 'named', title: 'T', perspective: 'Flow', render },
  ]);
  const rule = 'one is a letter, then up to 63 letters, digits or underscores';
  assert.deepEqual(problems.map((one) => one.message), [
    'a page has no name',
    `"two words" is not a usable page name; ${rule}`,
    `"_leading" is not a usable page name; ${rule}`,
    `"$dollar" is not a usable page name; ${rule}`,
    `"${'x'.repeat(65)}" is not a usable page name; ${rule}`,
    'it declares the page named more than once',
  ]);
  assert.ok(problems.every((one) => one.part === 'pages'));
});

test('a page has a title and a description within their limits, under a perspective the server has', () => {
  const problems = validatePages([
    { name: 'untitled', title: '  ', perspective: 'Flow', render },
    { name: 'long', title: 't'.repeat(MAX_PAGE_TITLE_CHARS + 1), perspective: 'Flow', render },
    { name: 'wordy', title: 'W', description: 'd'.repeat(MAX_PAGE_DESCRIPTION_CHARS + 1), perspective: 'Flow', render },
    { name: 'nowhere', title: 'N', render },
    { name: 'lower', title: 'L', perspective: 'admin', render },
  ]);
  assert.deepEqual(problems.map((one) => one.message), [
    'the page untitled has no title',
    'the page long has a title of 61 characters, and a title is at most 60',
    'the page wordy has a description of 301 characters, and a description is at most 300',
    'the page nowhere does not say which perspective lists it',
    'the page lower is listed under admin, which is no part of the interface; ' +
      'it is one of AI, Chat, Design, Explore, Flow, Workspace, Admin',
  ]);
});

test('a page renders with a function, and handles with one or not at all', () => {
  const problems = validatePages([
    { name: 'blank', title: 'B', perspective: 'Flow' },
    { name: 'written', title: 'W', perspective: 'Flow', render: '<p>hi</p>' },
    { name: 'odd', title: 'O', perspective: 'Flow', render, handle: 'answer' },
  ]);
  assert.deepEqual(problems.map((one) => one.message), [
    'the page blank has no render function; it is what the page shows',
    'the page written has no render function; it is what the page shows',
    'the page odd has a handle that is not a function',
  ]);
});

test('more pages than the server keeps is refused as a whole', () => {
  const many = Array.from({ length: MAX_PAGES + 1 }, (_, at) => ({ name: `p${at}`, title: 'P', perspective: 'Flow', render }));
  assert.equal(MAX_PAGES, 10);
  assert.deepEqual(validatePages(many).map((one) => one.message), ['pages() declared more than 10 pages']);
  assert.deepEqual(validatePages(many.slice(0, MAX_PAGES)), []);
});
