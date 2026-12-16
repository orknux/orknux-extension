import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { bundle, inspect, NotAPluginError } from '../dist/tooling.js';

/**
 * That everything declared is also read.
 *
 * `inspect` is the read half of the mirror: it loads a built plugin, calls
 * every declaration method, and hands back an `Inspection`. Everything
 * downstream — `validate`, the CLI, the packer, most of these tests — reads
 * that `Inspection` rather than the plugin. So a field `inspect` does not copy
 * is a field that does not exist downstream, however carefully the rule for it
 * was written: the check can never fire on a real plugin, only on a
 * declaration a unit test hand-built.
 *
 * That has now happened five times — `skills`, `objects`, `options`, the pair
 * `required`/`default`, and a parameter's `description` — each landing in the
 * contract, in `validate`, and in a passing test suite, while being dropped on
 * the way in. Each was found by accident. These two tests are what finds the
 * sixth on purpose.
 */

const fixtures = fileURLToPath(new URL('./fixtures/', import.meta.url));
const source = new URL('../src/', import.meta.url);

async function inspected(fixture) {
  const directory = await mkdtemp(join(tmpdir(), 'orknux-mirror-'));
  const outfile = join(directory, 'plugin.js');
  await bundle({ entry: join(fixtures, fixture), outfile });
  return inspect(outfile);
}

test('every optional field a plugin may declare survives being inspected', async () => {
  const seen = await inspected('declaring.js');

  /* A function: its own description, and a parameter carrying all three. */
  const described = seen.functions.find((one) => one.name === 'described');
  assert.equal(described.description, 'A function with a description and an optional parameter.');
  assert.deepEqual(described.params, [
    { name: 'text', type: 'string', description: 'A parameter that says what it holds.' },
    { name: 'limit', type: 'number', required: false, default: 20 },
  ]);

  /* A tool of its own, whose parameters are read by the second reader. */
  const standalone = seen.tools.find((one) => one.name === 'standalone');
  assert.equal(standalone.proxyOf, null);
  assert.deepEqual(standalone.params, [
    { name: 'text', type: 'string', description: 'What to say.' },
    { name: 'loudly', type: 'boolean', required: false, default: false },
  ]);

  /* A proxy, which takes the function's parameters rather than declaring any. */
  const fronted = seen.tools.find((one) => one.proxyOf === 'described');
  assert.deepEqual(fronted.params, described.params);

  /* Plugin parameters: options, secret and connectionType are three fields. */
  const byName = new Map(seen.parameters.map((one) => [one.name, one]));
  assert.deepEqual(byName.get('chosen').options, ['one', 'two']);
  assert.equal(byName.get('token').secret, true);
  assert.equal(byName.get('slack').connectionType, 'SLACK');
  assert.equal(byName.get('chosen').description, 'A parameter that names its values.');

  /* Skills, objects — including a property that points — and libraries. */
  assert.deepEqual(seen.skills, [
    {
      name: 'Doing the thing',
      /* The id a plugin pinned rather than letting the server derive one. */
      id: 'doing-the-thing',
      description: 'What a skill looks like with all three of its fields filled in.',
      /* Trimmed, as every string the loader reads is. */
      content: '# Doing the thing\n\nThere is nothing to do.',
    },
  ]);
  const shape = seen.objects.find((one) => one.name === 'Shape');
  assert.equal(shape.description, 'A shape covering every kind of property, including one that points.');
  assert.deepEqual(shape.properties.at(-1), {
    name: 'nested',
    kind: 'array',
    of: 'Inner',
    description: 'One that points.',
  });
  assert.deepEqual(seen.libraries, ['lib/nothing.js']);

  /* An action: a label, a described array parameter, an optional one, and an output. */
  assert.deepEqual(seen.actions, [
    {
      name: 'described',
      label: 'An action with everything filled in',
      description: 'An action with a description, an optional parameter and declared outputs.',
      parameters: [
        { name: 'commands', type: 'array', description: 'A list, which arrives as one.' },
        { name: 'note', type: 'string', required: false, description: null },
      ],
      outputs: [{ name: 'count', type: 'number', description: 'How many arrived.' }],
    },
  ]);

  /* Decorators: a target each, a description where one was given, and no run - a function does not cross. */
  assert.deepEqual(seen.decorators, [
    {
      name: 'described',
      target: 'sessionEvent',
      description: 'A decorator with its description filled in.',
    },
    { name: 'plain', target: 'sessionEvent', description: null },
  ]);

  /* Templates: the envelope written as the text the server keeps, whichever way it was given. */
  assert.deepEqual(seen.templates, [
    {
      name: 'Described',
      description: 'A template with its description filled in, its envelope an object.',
      envelope: '{"formatVersion":1,"roots":[],"components":[]}',
    },
    { name: 'Plain', description: null, envelope: '{"formatVersion":1,"components":[]}' },
  ]);

  /* Pages: a title and a perspective each, and whether there is a handle - neither function crosses. */
  assert.deepEqual(seen.pages, [
    {
      name: 'described',
      title: 'Described',
      description: 'A page with its description filled in, and a handle.',
      perspective: 'Admin',
      handles: true,
    },
    { name: 'plain', title: 'Plain', description: null, perspective: 'Workspace', handles: false },
  ]);

  /* A kind of host, and a parameter naming it by its bare name. */
  assert.deepEqual(seen.connectionTypes, [
    {
      name: 'server',
      label: 'A server',
      description: 'A kind of host with everything filled in.',
      urlPlaceholder: 'https://server.example.com',
      defaultUrl: 'https://server.example.com',
      /* Trimmed, as the loader keeps it; a check crosses as the fact that there is one. */
      guide: '# Setting one up\n\nPoint it at the server.',
      checks: true,
      clientCertificate: true,
      fields: [{ name: 'tenant', label: 'Tenant', description: 'Whose data.', placeholder: 'acme' }],
    },
    /* A preset of a built-in kind: what it is based on, and what it fills in, as declared. */
    {
      name: 'mail',
      label: "A provider's mail",
      description: null,
      urlPlaceholder: null,
      defaultUrl: null,
      guide: null,
      checks: false,
      clientCertificate: false,
      fields: null,
      basedOn: 'SMTP',
      preset: { url: 'smtp.example.com', smtpPort: 587, smtpSecurity: 'STARTTLS' },
    },
  ]);
  assert.equal(seen.parameters.find((one) => one.name === 'host').connectionType, 'server');
});

test('no field is declared in the contract that inspect has no line for', async () => {
  /*
   * The textual half, and deliberately crude: it asks only whether the field's
   * name appears in the reader at all. It is the cheap net under the test
   * above, and it catches a different thing — a field added to the contract
   * with no fixture written for it, which the round trip by definition cannot
   * see.
   *
   * Its limit is worth stating rather than discovering: a name another shape
   * already uses is invisible to it. Of the six fields that have gone missing,
   * this would have caught `skills`, `objects`, `options` and `default`, and
   * not `required` or `description` — both of which `DeclaredParameter` was
   * already using when `DeclaredParam` grew them. Those are the round trip's.
   *
   * A false positive here is a field named in `validate.ts` that genuinely has
   * nothing to read — add it to `ignored` with the reason, rather than
   * loosening the match.
   */
  const declares = await readFile(new URL('validate.ts', source), 'utf8');
  const reads = await readFile(new URL('inspect.ts', source), 'utf8');

  const ignored = new Set([
    /* Not a field of its own: the loader resolves a proxy's params from the
     * function it fronts, and `properties`/`params` are read as arrays. */
  ]);

  const shapes = [...declares.matchAll(/export interface (Declared\w+) \{([\s\S]*?)\n\}/g)];
  assert.ok(shapes.length >= 7, `expected the Declared* interfaces, found ${shapes.length}`);

  const missing = [];
  for (const [, shape, body] of shapes) {
    for (const [, field] of body.matchAll(/^ {2}(\w+)\??:/gm)) {
      if (ignored.has(field)) continue;
      if (new RegExp(`['"]${field}['"]|\\b${field}:`).test(reads)) continue;
      missing.push(`${shape}.${field}`);
    }
  }

  assert.deepEqual(
    missing,
    [],
    `inspect.ts has no line for: ${missing.join(', ')} — a declared field nothing reads is inert`,
  );
});

/*
 * A decorator is judged at the read, where the loader judges it - the count,
 * a name, a target this server draws and a run - so each refusal is put
 * through `inspect` here in the loader's own sentence.
 */
async function decorating(body) {
  const directory = await mkdtemp(join(tmpdir(), 'orknux-decorating-'));
  const file = join(directory, 'plugin.js');
  await writeFile(
    file,
    `export default class Decorating extends OrknuxPlugin {
       id() { return 'decorating'; }
       apiVersion() { return 1; }
       decorators() { ${body} }
     }`,
  );
  return file;
}

async function refusedWith(body, reason) {
  await assert.rejects(() => decorating(body).then(inspect), (failure) => {
    assert.ok(failure instanceof NotAPluginError);
    assert.equal(failure.message, `That file is not a usable plugin: ${reason}`);
    return true;
  });
}

test('a plugin without decorators() declares none', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'orknux-decorating-'));
  const file = join(directory, 'plugin.js');
  await writeFile(
    file,
    `export default class Bare extends OrknuxPlugin { id() { return 'bare'; } apiVersion() { return 1; } }`,
  );
  assert.deepEqual((await inspect(file)).decorators, []);
});

test('decorators() is refused at the read in the loader\'s words', async () => {
  const run = 'run: (items) => items.map(() => null)';
  await refusedWith('return {};', 'decorators() did not answer with an array');
  await refusedWith(
    `return Array.from({ length: 21 }, (_, at) => ({ name: 'd' + at, target: 'sessionEvent', ${run} }));`,
    'decorators() declared more than 20 decorators',
  );
  await refusedWith(`return [{ target: 'sessionEvent', ${run} }];`, 'a decorator has no name');
  await refusedWith(`return [{ name: 'named', ${run} }];`, 'the decorator named does not say what it decorates');
  await refusedWith(
    `return [{ name: 'named', target: 'workflow', ${run} }];`,
    'the decorator named decorates workflow, which is nothing this server draws; it decorates sessionEvent',
  );
  await refusedWith(
    `return [{ name: 'named', target: 'sessionEvent' }];`,
    'the decorator named has no run function; it is what the decorator does',
  );
});

/*
 * A template is judged at the read too - the count, a name, an envelope, and
 * that it can be written as JSON within the limit - in the loader's sentence.
 */
async function templating(body) {
  const directory = await mkdtemp(join(tmpdir(), 'orknux-templating-'));
  const file = join(directory, 'plugin.js');
  await writeFile(
    file,
    `export default class Templating extends OrknuxPlugin {
       id() { return 'templating'; }
       apiVersion() { return 1; }
       templates() { ${body} }
     }`,
  );
  return file;
}

async function templateRefusedWith(body, reason) {
  await assert.rejects(() => templating(body).then(inspect), (failure) => {
    assert.ok(failure instanceof NotAPluginError);
    assert.equal(failure.message, `That file is not a usable plugin: ${reason}`);
    return true;
  });
}

test('a plugin without templates() brings none', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'orknux-templating-'));
  const file = join(directory, 'plugin.js');
  await writeFile(
    file,
    `export default class Bare extends OrknuxPlugin { id() { return 'bare'; } apiVersion() { return 1; } }`,
  );
  assert.deepEqual((await inspect(file)).templates, []);
});

test('templates() is refused at the read in the loader\'s words', async () => {
  const envelope = "envelope: { formatVersion: 1, components: [] }";
  await templateRefusedWith('return {};', 'templates() did not answer with an array');
  await templateRefusedWith(
    `return Array.from({ length: 11 }, (_, at) => ({ name: 't' + at, ${envelope} }));`,
    'templates() declared more than 10 templates',
  );
  await templateRefusedWith(`return [{ ${envelope} }];`, 'a template has no name');
  await templateRefusedWith(
    `return [{ name: 'Empty' }];`,
    'the template Empty has no envelope; it is the export the template makes',
  );
  await templateRefusedWith(
    `const looped = { formatVersion: 1 }; looped.self = looped; return [{ name: 'Looped', envelope: looped }];`,
    'the template Looped has an envelope that cannot be written as JSON',
  );
  await templateRefusedWith(
    `return [{ name: 'Unwritable', envelope: () => 1 }];`,
    'the template Unwritable has an envelope that cannot be written as JSON',
  );
  await templateRefusedWith(
    `return [{ name: 'Huge', envelope: 'x'.repeat(200001) }];`,
    'the template Huge is 200001 characters, and a template is at most 200000',
  );
});

/*
 * A page is judged at the read too - the count, a name, a title, a perspective
 * the interface has and a render - in the loader's sentence.
 */
async function paging(body) {
  const directory = await mkdtemp(join(tmpdir(), 'orknux-paging-'));
  const file = join(directory, 'plugin.js');
  await writeFile(
    file,
    `export default class Paging extends OrknuxPlugin {
       id() { return 'paging'; }
       apiVersion() { return 1; }
       pages() { ${body} }
     }`,
  );
  return file;
}

async function pageRefusedWith(body, reason) {
  await assert.rejects(() => paging(body).then(inspect), (failure) => {
    assert.ok(failure instanceof NotAPluginError);
    assert.equal(failure.message, `That file is not a usable plugin: ${reason}`);
    return true;
  });
}

test('a plugin without pages() brings none', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'orknux-paging-'));
  const file = join(directory, 'plugin.js');
  /* Not even through the base class: a plugin written before pages existed is read the same. */
  await writeFile(
    file,
    `const Base = OrknuxPlugin;
     class Bare extends Base { id() { return 'bare'; } apiVersion() { return 1; } }
     Object.defineProperty(Bare.prototype, 'pages', { value: undefined });
     export default Bare;`,
  );
  assert.deepEqual((await inspect(file)).pages, []);
});

test('pages() is refused at the read in the loader\'s words', async () => {
  const render = "render: () => '<p>hi</p>'";
  await pageRefusedWith('return {};', 'pages() did not answer with an array');
  await pageRefusedWith(
    `return Array.from({ length: 11 }, (_, at) => ({ name: 'p' + at, title: 'P', perspective: 'Flow', ${render} }));`,
    'pages() declared more than 10 pages',
  );
  await pageRefusedWith(`return [{ title: 'T', perspective: 'Flow', ${render} }];`, 'a page has no name');
  await pageRefusedWith(`return [{ name: 'named', perspective: 'Flow', ${render} }];`, 'the page named has no title');
  await pageRefusedWith(
    `return [{ name: 'named', title: 'T', ${render} }];`,
    'the page named does not say which perspective lists it',
  );
  await pageRefusedWith(
    `return [{ name: 'named', title: 'T', perspective: 'admin', ${render} }];`,
    'the page named is listed under admin, which is no part of the interface; ' +
      'it is one of AI, Chat, Design, Explore, Flow, Workspace, Admin',
  );
  await pageRefusedWith(
    `return [{ name: 'named', title: 'T', perspective: 'Flow' }];`,
    'the page named has no render function; it is what the page shows',
  );
  await pageRefusedWith(
    `return [{ name: 'named', title: 'T', perspective: 'Flow', ${render}, handle: 'answer' }];`,
    'the page named has a handle that is not a function',
  );
});
