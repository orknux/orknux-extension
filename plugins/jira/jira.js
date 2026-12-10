/*
 * Jira, as a plugin.
 *
 * The other half of the sentence the github plugin starts. A pull request
 * merging is only half of "the work is done"; the other half is a ticket
 * moving, and a workflow that can read one and not write the other is a
 * workflow somebody finishes by hand. So: find issues by JQL, open one whole,
 * comment on it, move it, and raise a new one.
 *
 * A plugin has no network, deliberately and permanently, so every call is made
 * by the *server* on the plugin's behalf, under the NETWORK_REQUEST capability
 * a person accepted, against the Jira the workspace named.
 *
 * ## Cloud or Server, decided by the connection's auth kind
 *
 * The same rule the confluence plugin uses, because it is the same company's
 * two products: a connection authenticating with Basic is Atlassian Cloud, its
 * secret `email:token`; one sending a Bearer token is Server or Data Center,
 * its secret a personal access token. That one choice is also what picks the
 * search endpoint below, which is the one place the two genuinely differ.
 *
 * ## Why v2 everywhere except search
 *
 * Jira's v3 API speaks Atlassian Document Format: a description or a comment
 * is not a string but a tree of nodes, and posting a one-line comment would
 * mean building one. v2 takes and answers plain text, so v2 is what this file
 * uses for reading an issue, commenting, transitioning and creating.
 *
 * Search is the exception, and not by choice. Atlassian **removed**
 * `/rest/api/2/search` and `/rest/api/3/search` from Cloud through the second
 * half of 2025 — they answer 410 now — leaving `POST /rest/api/3/search/jql`,
 * which is bounded: it wants an explicit field list, it pages by a cursor
 * rather than an offset, and it does not answer a total at all. Server and
 * Data Center still have v2 search and still answer a total. So `search` picks
 * its endpoint by the same auth kind, and `total` comes back null on Cloud
 * rather than invented.
 *
 * ## The fields a project adds
 *
 * A project can make fields of its own mandatory on a new issue — "Occurs on:
 * PROD, UAT or DEV", "Kind of work: one of six" — and Jira refuses a create
 * that leaves one out. Those fields are `customfield_10123` on the wire, with
 * a shape per kind: a choice is `{ id }`, a user is `{ accountId }` or
 * `{ name }` by deployment, a list is a list of those. Nobody calling from a
 * workflow, and no model calling from an agent, should have to know any of
 * that.
 *
 * So `form` reads the create metadata for a project and issue type — every
 * field, by name, with the values a choice takes — and `createIssue` takes a
 * `fields` map keyed by those names, resolves each against the same
 * metadata, and builds Jira's shape itself. "Occurs on": "DEV" becomes
 * `customfield_10123: { id: "10201" }`, and a value that is not one of the
 * choices is refused here, with the choices, rather than by Jira with an id.
 *
 * ## Setting one up
 *
 * 1. Load this plugin and accept NETWORK_REQUEST.
 * 2. Add a connection of the kind it declares, Jira, with the site root as its
 *    URL — `https://your-site.atlassian.net` for Cloud, or the base url of a
 *    Server install.
 * 3. For Cloud, authenticate with Basic and `email:token` as the secret — an
 *    API token and whose it is. For Server, a Bearer personal access token.
 * 4. Point the plugin's `jira` parameter at that connection.
 * 5. Set `project` to the key new issues belong to unless a call says
 *    otherwise — optional, and one fewer thing to wire.
 *
 * ## Why a connection and not three settings
 *
 * The address and the credential used to be the plugin's own parameters, so a
 * workspace had exactly one Jira and its token sat on the plugin's page. A
 * connection is where a workspace already keeps hosts: encrypted, checked, one
 * row per site — and a kind of its own keeps the picker to Jira sites rather
 * than every HTTP endpoint there is. Because the kind is this plugin's, the
 * server hands its address and headers across with the handle; nothing but
 * this plugin knows how to speak to it.
 *
 * Licensed under the Apache License, Version 2.0.
 * SPDX-License-Identifier: Apache-2.0
 */

/** The fields a search asks for, because the Cloud endpoint insists on a list. */
const SEARCH_FIELDS = [
  'summary',
  'status',
  'issuetype',
  'priority',
  'assignee',
  'reporter',
  'updated',
  'created',
];

/** A nested field, or null rather than a thrown error on the way down. */
function at(holder, name) {
  if (holder === null || typeof holder !== 'object') {
    return null;
  }
  const held = holder[name];
  return held === undefined ? null : held;
}

/**
 * A field as readable text.
 *
 * v2 answers a description as a string, which is the whole reason this file
 * uses it. Should an instance ever hand back Atlassian Document Format
 * instead, the tree is walked for its text rather than answered as the
 * `[object Object]` a caller would otherwise be shown.
 */
function plainOf(value) {
  if (typeof value === 'string' || value === null || value === undefined) {
    return value ?? null;
  }
  const said = [];
  const walk = (node) => {
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (node === null || typeof node !== 'object') {
      return;
    }
    if (typeof node.text === 'string') {
      said.push(node.text);
    }
    if (node.type === 'paragraph' || node.type === 'heading') {
      said.push('\n');
    }
    walk(node.content);
  };
  walk(value);
  return said.join('').trim();
}

/**
 * The connection the workspace pointed this plugin at, with its address.
 *
 * Only a connection of this plugin's own kind crosses with `url` and
 * `headers`; anything else arrives as a bare handle. So a handle without a url
 * is a connection this plugin cannot use - a plain HTTP one, or a server old
 * enough to hand every connection over as a name only - and saying which is
 * kinder than a request to `undefined/rest/api/...`.
 */
function site(settings) {
  const connection = settings.jira;
  if (connection === undefined || connection === null) {
    throw new Error("the plugin's jira parameter is not set, and every Jira call needs it");
  }
  if (typeof connection.url !== 'string' || connection.url.length === 0) {
    throw new Error(
      "the jira parameter names a connection that is not a Jira connection of this plugin's " +
        'kind, so its address never reached the plugin - point it at a Jira connection, on a server ' +
        'that hands one over',
    );
  }
  return connection;
}

/** The site root, without its trailing slash. */
function root(settings) {
  const url = site(settings).url;
  return url.endsWith('/') ? url.slice(0, -1) : url;
}

/** Whether this is Atlassian Cloud, which is what a connection authenticating with Basic means. */
function isCloud(settings) {
  return site(settings).authType === 'BASIC';
}

/**
 * The headers a call goes out with: json asked for, and whatever the
 * connection says to send - its credential already spelled for its auth kind,
 * so Basic and Bearer are the connection's business, not this.
 */
function headers(settings) {
  return Object.assign({ accept: 'application/json' }, site(settings).headers ?? {});
}

/** One call to Jira, authenticated, answered or thrown. */
function call(settings, asked) {
  const answered = orknux.http.request({
    url: root(settings) + asked.path,
    method: asked.method === undefined ? 'GET' : asked.method,
    headers: headers(settings),
    body: asked.body,
  });
  if (answered.error !== undefined) {
    throw new Error(`could not reach Jira: ${answered.error}`);
  }
  if (answered.status >= 400) {
    /*
     * Jira says why in `errorMessages` for the whole request and in `errors`
     * per field — a rejected create names the field, which is the useful half.
     */
    const messages = at(answered.json, 'errorMessages');
    const fields = at(answered.json, 'errors');
    /*
     * All of them, not the first: a project that insists on two fields says
     * so in one answer, and reporting one of them is a second round trip
     * to learn the other.
     */
    const said = [
      ...(Array.isArray(messages) ? messages : []),
      ...(fields !== null && typeof fields === 'object'
        ? Object.entries(fields).map(([field, why]) => `${field}: ${why}`)
        : []),
    ].filter((one) => typeof one === 'string' && one.length > 0);
    throw new Error(
      `Jira answered ${answered.status}${said.length > 0 ? ': ' + said.join('; ') : ''} for ${asked.path.split('?')[0]}`,
    );
  }
  return answered.json;
}

/** What one of a field's allowed values is called, whichever of Jira's spellings it carries. */
function labelOf(allowed) {
  const said = at(allowed, 'value') ?? at(allowed, 'name') ?? at(allowed, 'key') ?? at(allowed, 'id');
  return said === null ? null : String(said);
}

/** The allowed value a caller meant, by its label or its id, whatever the capitals. */
function allowedNamed(allowedValues, wanted) {
  const asked = String(wanted).trim().toLowerCase();
  return (
    allowedValues.find((one) => (labelOf(one) ?? '').toLowerCase() === asked) ??
    allowedValues.find((one) => String(at(one, 'id') ?? '').toLowerCase() === asked) ??
    null
  );
}

/**
 * The create form for one issue type in one project, read from Jira's create
 * metadata: what the plugin's `form` answers, and what `createIssue` resolves
 * a `fields` map against.
 *
 * Two calls, because that is how the endpoint is shaped: the issue types a
 * project offers, then the fields one of them takes. The type is matched by
 * name whatever the capitals, or by its id for a caller that has one. Cloud
 * answers `issueTypes` and `fields`; Data Center answers `values` for both,
 * so both spellings are read.
 *
 * Each entry keeps Jira's own `schema` and `allowedValues` beside the
 * declared `Field`, because resolving "DEV" to `{ id: "10201" }` needs the
 * ids the shape deliberately leaves out.
 */
function formOf(settings, project, type) {
  const base = `/rest/api/2/issue/createmeta/${encodeURIComponent(project)}/issuetypes`;
  const listed = call(settings, { path: `${base}?maxResults=200` });
  const types = at(listed, 'issueTypes') ?? at(listed, 'values') ?? [];
  const wanted = String(type).trim().toLowerCase();
  const found =
    types.find((one) => String(at(one, 'name') ?? '').toLowerCase() === wanted) ??
    types.find((one) => String(at(one, 'id') ?? '') === wanted) ??
    null;
  if (found === null) {
    const offered = types.map((one) => at(one, 'name')).filter((name) => typeof name === 'string');
    throw new Error(
      `${project} has no issue type "${type}"` + (offered.length > 0 ? `; it has ${offered.join(', ')}` : ''),
    );
  }

  const read = call(settings, {
    path: `${base}/${encodeURIComponent(String(at(found, 'id')))}?maxResults=200`,
  });
  const entries = (at(read, 'fields') ?? at(read, 'values') ?? []).map((one) =>
    entryOf(one, at(one, 'fieldId') ?? at(one, 'key')),
  );
  return { project: project, type: at(found, 'name'), entries: entries };
}

/** One form entry from one of Jira's field metadata objects, under the id it is keyed by. */
function entryOf(one, id) {
  const schema = at(one, 'schema');
  const allowedValues = Array.isArray(at(one, 'allowedValues')) ? at(one, 'allowedValues') : [];
  return {
    schema: schema,
    allowedValues: allowedValues,
    field: {
      id: id,
      name: at(one, 'name'),
      required: at(one, 'required') === true,
      kind: at(schema, 'type'),
      of: at(schema, 'items'),
      allowed: allowedValues.map(labelOf).filter((label) => label !== null),
      hasDefault: at(one, 'hasDefaultValue') === true,
    },
  };
}

/**
 * The edit form of one existing issue: what `updateIssue` resolves its
 * `fields` map against. Jira's edit metadata is a map keyed by field id
 * rather than the list the create metadata is, and it already reflects what
 * this issue, in this status, under this token, can be changed — which is
 * why it is read per issue rather than per project.
 */
function editFormOf(settings, key) {
  const read = call(settings, { path: `/rest/api/2/issue/${encodeURIComponent(key)}/editmeta` });
  const held = at(read, 'fields');
  const entries =
    held !== null && typeof held === 'object' ? Object.entries(held).map(([id, one]) => entryOf(one, id)) : [];
  return { project: String(key).split('-')[0], entries: entries };
}

/** A `fields` map resolved against a form: Jira's shape for each, under the field's id. */
function resolved(settings, form, extra, missing) {
  const fields = {};
  const asked = extra !== null && typeof extra === 'object' ? Object.entries(extra) : [];
  for (const [name, value] of asked) {
    const entry = entryNamed(form, name);
    if (entry === null) {
      throw new Error(missing(name));
    }
    fields[entry.field.id] = valueFor(settings, entry, value, form.project);
  }
  return fields;
}

/**
 * The sprints of a project's boards, as Jira Software's agile API lists them:
 * every scrum board the project is on, each board's sprints in the states
 * asked for, a sprint shared by two boards once. A kanban board has no
 * sprints and answers 400 for them, so a board that refuses is passed over
 * rather than failing the rest.
 */
function sprintsOf(settings, project, states) {
  const boards = [];
  for (let startAt = 0; ; ) {
    const page = call(settings, {
      path: `/rest/agile/1.0/board?projectKeyOrId=${encodeURIComponent(project)}&startAt=${startAt}&maxResults=50`,
    });
    const values = at(page, 'values') ?? [];
    boards.push(...values);
    if (at(page, 'isLast') !== false || values.length === 0) break;
    startAt += values.length;
  }
  const found = new Map();
  for (const board of boards) {
    if (at(board, 'type') === 'kanban') continue;
    for (let startAt = 0; ; ) {
      let page;
      try {
        page = call(settings, {
          path: `/rest/agile/1.0/board/${at(board, 'id')}/sprint?state=${encodeURIComponent(states)}&startAt=${startAt}&maxResults=50`,
        });
      } catch (refused) {
        break;
      }
      const values = at(page, 'values') ?? [];
      for (const sprint of values) {
        const id = String(at(sprint, 'id'));
        if (!found.has(id)) {
          found.set(id, {
            id: id,
            name: at(sprint, 'name'),
            state: at(sprint, 'state'),
            board: at(board, 'name'),
            startDate: at(sprint, 'startDate'),
            endDate: at(sprint, 'endDate'),
            goal: at(sprint, 'goal') === '' ? null : at(sprint, 'goal'),
          });
        }
      }
      if (at(page, 'isLast') !== false || values.length === 0) break;
      startAt += values.length;
    }
  }
  return [...found.values()];
}

/**
 * The open sprint a person means by its name: exactly, whatever the capitals
 * and the quotes around it, or else the one name that contains it. A closed
 * sprint takes no issues, so only active and future ones are looked through,
 * and a name that matches none - or more than one - is refused with the names
 * there are.
 */
function sprintNamed(settings, project, name) {
  if (typeof project !== 'string' || project.length === 0) {
    throw new Error(`there is no project to look for the sprint "${name}" in; pass its id instead`);
  }
  const wanted = name.replace(/^["'„“”]+|["'„“”]+$/g, '').trim().toLowerCase();
  const open = sprintsOf(settings, project, 'active,future');
  const exact = open.filter((one) => String(one.name ?? '').trim().toLowerCase() === wanted);
  const matched = exact.length > 0 ? exact : open.filter((one) => String(one.name ?? '').toLowerCase().includes(wanted));
  if (matched.length === 1) {
    return matched[0];
  }
  const names = (matched.length > 1 ? matched : open).map((one) => `${one.name} (${one.id}, ${one.board})`);
  if (matched.length > 1) {
    throw new Error(`more than one sprint in ${project} is called "${name}": ${names.join(', ')}; pass the id`);
  }
  throw new Error(
    `${project} has no active or future sprint called "${name}"` +
      (names.length > 0 ? `; it has ${names.join(', ')}` : ', and no open sprint at all on its boards'),
  );
}

/** The project a call is about: what was passed, or the configured one. */
function projectOr(settings, project) {
  if (typeof project === 'string' && project.trim().length > 0) {
    return project.trim();
  }
  const fallback = settings.project;
  if (typeof fallback === 'string' && fallback.trim().length > 0) {
    return fallback.trim();
  }
  throw new Error('no project was passed and no default project is configured');
}

/** The issue type a call is about: what was passed, or a Task. */
function typeOr(type) {
  return typeof type === 'string' && type.trim().length > 0 ? type.trim() : 'Task';
}

/** The form entry a `fields` key names: a field id as Jira spells it, or a name whatever the capitals. */
function entryNamed(form, key) {
  const asked = String(key).trim().toLowerCase();
  return (
    form.entries.find((one) => String(one.field.id ?? '').toLowerCase() === asked) ??
    form.entries.find((one) => String(one.field.name ?? '').toLowerCase() === asked) ??
    null
  );
}

/** A calendar date as `YYYY-MM-DD`, from a Date read in UTC. */
function dayOf(date) {
  return date.toISOString().slice(0, 10);
}

/**
 * The week before this one, Monday to Sunday: what "last week" means when
 * a timesheet is being checked, and the range `timeLogged` takes when it is
 * given none.
 */
function previousWeek(now) {
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const sinceMonday = (today.getUTCDay() + 6) % 7;
  const monday = new Date(today.getTime() - (sinceMonday + 7) * 86400000);
  const sunday = new Date(monday.getTime() + 6 * 86400000);
  return { from: dayOf(monday), to: dayOf(sunday) };
}

/** A date argument checked to be one, or the fallback where it was left empty. */
function dateOr(given, fallback, what) {
  const said = typeof given === 'string' ? given.trim() : '';
  if (said.length === 0) {
    return fallback;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(said) || Number.isNaN(Date.parse(`${said}T00:00:00Z`))) {
    throw new Error(`${what} should be a date as YYYY-MM-DD, not "${given}"`);
  }
  return said;
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/**
 * Every issue a JQL query finds, walked page by page.
 *
 * `search` answers one page because that is what a caller browsing wants;
 * a timesheet wants all of them, and there are rarely many. Cloud pages by
 * a token and Server by an offset, and both stop at a cap that no one
 * person's week comes near.
 */
function everyIssue(settings, jql, fields) {
  const found = [];
  let token = null;
  for (let page = 0; page < 10; page++) {
    const answered = isCloud(settings)
      ? call(settings, {
          method: 'POST',
          path: '/rest/api/3/search/jql',
          body: { jql: jql, maxResults: 100, fields: fields, ...(token !== null ? { nextPageToken: token } : {}) },
        })
      : call(settings, {
          path: `/rest/api/2/search?jql=${encodeURIComponent(jql)}&maxResults=100&startAt=${found.length}&fields=${fields.join(',')}`,
        });
    const held = at(answered, 'issues') ?? [];
    found.push(...held);
    if (isCloud(settings)) {
      token = at(answered, 'nextPageToken');
      if (typeof token !== 'string' || held.length === 0) {
        break;
      }
    } else if (held.length === 0 || found.length >= (at(answered, 'total') ?? 0)) {
      break;
    }
  }
  return found;
}

/** Whether a worklog's author is the user asked about, by whichever id this deployment names users by. */
function loggedBy(settings, worklog, user) {
  const author = at(worklog, 'author');
  return isCloud(settings)
    ? at(author, 'accountId') === user.accountId
    : at(author, 'name') === user.name || at(author, 'key') === user.name;
}

/** A user as Jira wants one on the wire: by account id on Cloud, by username on Server. */
function userNamed(settings, one) {
  return isCloud(settings) ? { accountId: at(one, 'accountId') } : { name: at(one, 'name') };
}

/**
 * A user as Jira wants one, from what a person said.
 *
 * "me" is whoever the token is — asked of Jira, because an agent does not
 * know its own account id and should not have to. Anything else is looked
 * up the way the site's own picker does it: a display name, a username or
 * an email, matched by Jira's user search. One hit is the answer; several
 * are refused with their names unless one of them is exactly what was
 * said; none falls through to the value as given, for a caller who passed
 * an id. An object goes through untouched.
 */
function userOf(settings, given) {
  if (given !== null && typeof given === 'object') {
    return given;
  }
  const said = String(given).trim();
  if (/^(me|myself)$/i.test(said)) {
    return userNamed(settings, call(settings, { path: '/rest/api/2/myself' }));
  }

  /* Cloud searches by `query`; Server by `username`, which matches name and email too. */
  const by = isCloud(settings) ? 'query' : 'username';
  const found = call(settings, { path: `/rest/api/2/user/search?${by}=${encodeURIComponent(said)}&maxResults=10` });
  const hits = Array.isArray(found) ? found : [];
  if (hits.length === 1) {
    return userNamed(settings, hits[0]);
  }
  if (hits.length > 1) {
    const wanted = said.toLowerCase();
    const exact = hits.filter((one) =>
      [at(one, 'displayName'), at(one, 'name'), at(one, 'emailAddress')].some(
        (spelling) => typeof spelling === 'string' && spelling.toLowerCase() === wanted,
      ),
    );
    if (exact.length === 1) {
      return userNamed(settings, exact[0]);
    }
    throw new Error(
      `"${said}" names ${hits.length} users: ${hits.map((one) => at(one, 'displayName')).join(', ')}`,
    );
  }
  return isCloud(settings) ? { accountId: said } : { name: said };
}

/**
 * One field's value as Jira takes it, built from what a caller said.
 *
 * The rule is the field's own schema. A choice — an option, a priority, a
 * component, anything the form lists values for — is matched by label and
 * sent as `{ id }`, and a label that matches nothing is refused with the
 * labels that would have. A list takes a list, or one string with commas in
 * it, and resolves each item the same way. A number is checked to be one.
 * A user is named the way this deployment names users. Everything else —
 * text, dates — goes as it was said.
 *
 * An object goes through untouched whatever the field, so a caller who
 * knows Jira's shape for something this does not cover can still say it.
 */
function valueFor(settings, entry, given, project) {
  const { schema, allowedValues, field } = entry;
  if (given !== null && typeof given === 'object' && !Array.isArray(given)) {
    return given;
  }
  const choice = (one) => {
    if (one !== null && typeof one === 'object') {
      return one;
    }
    const matched = allowedNamed(allowedValues, one);
    if (matched === null) {
      throw new Error(`"${one}" is not one of ${field.name}'s values: ${field.allowed.join(', ')}`);
    }
    return { id: String(at(matched, 'id')) };
  };

  /*
   * The Sprint field is the exception to its own schema. Jira describes it as
   * a list of strings, and refuses a list or a string: setting it takes the
   * one sprint's id as a number ("Number value expected as the Sprint id").
   * Read off the schema it was, 4886 went out as ["4886"].
   *
   * Nobody says a sprint's number, though: they say "do dobierania", and
   * nothing a model reads of an issue carries the id. So a name is looked up
   * on the project's boards, and a link with ?sprint=4886 in it is read.
   */
  if (String(at(schema, 'custom') ?? '').endsWith(':gh-sprint')) {
    const one = Array.isArray(given) ? given[0] : given;
    const said = String(one ?? '').trim();
    if (one === undefined || one === null || said === '') {
      throw new Error(`${field.name} takes a sprint, by its name or its id, and nothing was given`);
    }
    if (/^\d+$/.test(said)) {
      return Number(said);
    }
    const linked = /[?&]sprint=(\d+)/.exec(said);
    if (linked !== null) {
      return Number(linked[1]);
    }
    return Number(sprintNamed(settings, project, said).id);
  }

  const kind = at(schema, 'type');
  if (kind === 'array') {
    const items = Array.isArray(given)
      ? given
      : String(given).split(',').map((one) => one.trim()).filter((one) => one.length > 0);
    const of = at(schema, 'items');
    if (of === 'user') {
      return items.map((one) => userOf(settings, one));
    }
    if (allowedValues.length > 0) {
      return items.map(choice);
    }
    return of === 'string' ? items.map(String) : items;
  }
  if (kind === 'number') {
    const number = Number(given);
    if (Number.isNaN(number)) {
      throw new Error(`${field.name} takes a number, and "${given}" is not one`);
    }
    return number;
  }
  if (kind === 'user') {
    return userOf(settings, given);
  }
  if (allowedValues.length > 0) {
    return choice(given);
  }
  return given;
}

/** One issue as the declared `Issue` shape — see objects(). */
function listed(issue, site) {
  const fields = at(issue, 'fields');
  return {
    key: at(issue, 'key'),
    summary: at(fields, 'summary'),
    status: at(at(fields, 'status'), 'name'),
    type: at(at(fields, 'issuetype'), 'name'),
    priority: at(at(fields, 'priority'), 'name'),
    assignee: at(at(fields, 'assignee'), 'displayName'),
    reporter: at(at(fields, 'reporter'), 'displayName'),
    created: at(fields, 'created'),
    updated: at(fields, 'updated'),
    url: `${site}/browse/${at(issue, 'key')}`,
    /*
     * The three a search does not ask Jira for, present and empty rather than
     * missing: `Issue` is one shape, and a caller reading `labels` should get
     * a list either way instead of finding out which call it came from.
     */
    description: plainOf(at(fields, 'description')),
    labels: at(fields, 'labels') ?? [],
    resolution: at(at(fields, 'resolution'), 'name'),
    links: (at(fields, 'issuelinks') ?? []).map(linked).filter((one) => one !== null),
    attachments: attachmentsOf(fields),
    ...commentsOn(fields, site, at(issue, 'key')),
  };
}

/** The newest few comments an opened issue carries, and how many it has; empty and null from a search. */
function commentsOn(fields, site, key) {
  const held = at(fields, 'comment');
  if (held === null || typeof held !== 'object') {
    return { comments: [], commentCount: null };
  }
  const all = at(held, 'comments');
  const listed = newestFirst((Array.isArray(all) ? all : []).map((one) => commentOf(one, site, key)));
  const total = at(held, 'total');
  return { comments: listed.slice(0, COMMENTS_ON_OPEN), commentCount: typeof total === 'number' ? total : listed.length };
}

/**
 * One issue link, read from this issue's side of it.
 *
 * Jira stores a link once and shows it from both ends: on the issue it goes
 * out from, the other end is `outwardIssue` and the verb is the type's
 * `outward` ("blocks"); on the issue it comes in to, the other end is
 * `inwardIssue` and the verb is `inward` ("is blocked by"). So the sentence
 * `this <relation> <other>` reads right from whichever issue was opened.
 */
function linked(one) {
  const type = at(one, 'type');
  const outward = at(one, 'outwardIssue');
  const other = outward ?? at(one, 'inwardIssue');
  if (other === null) {
    return null;
  }
  return {
    type: at(type, 'name'),
    relation: outward !== null ? at(type, 'outward') : at(type, 'inward'),
    key: at(other, 'key'),
    summary: at(at(other, 'fields'), 'summary'),
    status: at(at(at(other, 'fields'), 'status'), 'name'),
  };
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** The one or two bytes a padded final base64 quartet carries. */
function bytesOfQuartet(quartet) {
  const sextets = [...quartet].map((one) => (one === '=' ? 0 : ALPHABET.indexOf(one)));
  if (sextets.some((one) => one < 0)) {
    throw new Error('the file is not base64');
  }
  const word = (sextets[0] << 18) | (sextets[1] << 12) | (sextets[2] << 6) | sextets[3];
  const all = [(word >> 16) & 0xff, (word >> 8) & 0xff, word & 0xff];
  return all.slice(0, 3 - (/=+$/.exec(quartet)?.[0].length ?? 0));
}

/** A few bytes as base64 - the seam between a file and what follows it. */
function base64OfBytes(bytes) {
  let out = '';
  for (let at = 0; at < bytes.length; at += 3) {
    const left = bytes.length - at;
    const word = (bytes[at] << 16) | ((bytes[at + 1] ?? 0) << 8) | (bytes[at + 2] ?? 0);
    out += ALPHABET[(word >> 18) & 63] + ALPHABET[(word >> 12) & 63];
    out += left > 1 ? ALPHABET[(word >> 6) & 63] : '=';
    out += left > 2 ? ALPHABET[word & 63] : '=';
  }
  return out;
}

/**
 * A multipart form carrying one file, as the base64 of its bytes.
 *
 * Built here because nothing else can: Jira takes attachments only as
 * multipart/form-data, and the server's door sends one body of bytes and
 * nothing more shaped than that. Assembled without decoding the file, which
 * at a few megabytes would spend the sandbox's statement budget a byte at a
 * time: base64 of a concatenation is the concatenation of base64s wherever
 * every piece but the last is a multiple of three bytes long. The head is made
 * one by lengthening its boundary; the file is what it is, so its last one or
 * two odd bytes are decoded and re-encoded together with the tail.
 */
function multipartOf(filename, contentType, base64) {
  const file = base64.replace(/\s+/g, '');
  if (file.length === 0 || file.length % 4 !== 0) {
    throw new Error('there are no bytes to attach, or they are not base64');
  }
  const quoted = filename.replace(/["\r\n\\]/g, '_');

  let boundary = 'orknux' + String(Date.now());
  let head = null;
  for (let tries = 0; head === null; tries += 1) {
    if (tries === 3) throw new Error('could not encode the form');
    if (tries > 0) boundary += 'x';
    const encoded = orknux.encoding.encodeBase64(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${quoted}"\r\n` +
        `Content-Type: ${contentType}\r\n\r\n`,
    );
    if (encoded.error !== undefined) throw new Error(`could not encode the form: ${encoded.error}`);
    if (!encoded.base64.endsWith('=')) head = encoded.base64;
  }

  const tail = [...`\r\n--${boundary}--\r\n`].map((one) => one.charCodeAt(0));
  const padded = file.endsWith('=');
  const body = padded ? file.slice(0, -4) : file;
  const seam = padded ? [...bytesOfQuartet(file.slice(-4)), ...tail] : tail;

  return { boundary: boundary, base64: head + body + base64OfBytes(seam) };
}

/** What a filename's extension says the bytes are, where nothing else said. */
function contentTypeOf(filename) {
  const known = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    svg: 'image/svg+xml',
    pdf: 'application/pdf',
    txt: 'text/plain',
    md: 'text/markdown',
    csv: 'text/csv',
    json: 'application/json',
    puml: 'text/plain',
  };
  const extension = /\.([A-Za-z0-9]+)$/.exec(filename)?.[1].toLowerCase();
  return known[extension] ?? 'application/octet-stream';
}

/** One file onto an issue, answered as Jira lists it. */
function attached(settings, key, filename, contentType, base64) {
  const named = typeof key === 'string' ? key.trim() : '';
  const called = typeof filename === 'string' ? filename.trim() : '';
  if (named.length === 0) {
    throw new Error('there is no issue key to attach to');
  }
  if (called.length === 0) {
    throw new Error('an attachment needs a filename, whose extension says what it is');
  }

  const form = multipartOf(called, contentType ?? contentTypeOf(called), base64);
  const path = `/rest/api/2/issue/${encodeURIComponent(named)}/attachments`;
  const answered = orknux.http.request({
    url: root(settings) + path,
    method: 'POST',
    // Jira refuses an attachment without it, as a request forged from another site.
    headers: Object.assign(headers(settings), {
      'X-Atlassian-Token': 'no-check',
      'content-type': `multipart/form-data; boundary=${form.boundary}`,
    }),
    bodyBase64: form.base64,
  });
  if (answered.error !== undefined) {
    throw new Error(`could not reach Jira: ${answered.error}`);
  }
  if (answered.status >= 400) {
    const messages = at(answered.json, 'errorMessages');
    const said = Array.isArray(messages) ? messages.filter((one) => typeof one === 'string') : [];
    throw new Error(`Jira answered ${answered.status}${said.length > 0 ? ': ' + said.join('; ') : ''} for ${path}`);
  }

  const first = Array.isArray(answered.json) ? answered.json[0] : null;
  return {
    id: at(first, 'id'),
    filename: at(first, 'filename') ?? called,
    size: at(first, 'size'),
    url: at(first, 'content'),
    issue: `${root(settings)}/browse/${named}`,
  };
}

/**
 * The base64 of what a session keeps under a key: bytes as they are, text
 * encoded - which is how a diagram's picture and its source both attach.
 */
function heldUnder(contentKey) {
  const held = orknux.session.store.get(contentKey);
  if (typeof held !== 'string' || held.length === 0) {
    throw new Error(
      `nothing is kept under ${contentKey} in this session: make the file again and pass the key ` +
        'that answer carried. A key is only good for the session it was made in.',
    );
  }
  const kind = typeof orknux.session.store.kind === 'function' ? orknux.session.store.kind(contentKey) : null;
  if (kind !== null && kind !== undefined && kind.binary === false) {
    const encoded = orknux.encoding.encodeBase64(held);
    if (encoded.error !== undefined) throw new Error(`could not encode ${contentKey}: ${encoded.error}`);
    return { base64: encoded.base64, contentType: kind.contentType ?? null };
  }
  return { base64: held, contentType: kind?.contentType ?? null };
}

/** How many of the newest comments openIssue carries; jira_comments reads the rest. */
const COMMENTS_ON_OPEN = 10;

/** One comment as `IssueComment` - wiki markup on Server, a document on Cloud, both as text. */
function commentOf(one, site, key) {
  const id = at(one, 'id');
  return {
    id: id,
    author: at(at(one, 'author'), 'displayName'),
    created: at(one, 'created'),
    updated: at(one, 'updated'),
    text: plainOf(at(one, 'body')),
    url: `${site}/browse/${key}?focusedCommentId=${id}`,
  };
}

/** Newest first, whatever order Jira handed them in. */
function newestFirst(comments) {
  return [...comments].sort((a, b) => String(b.created ?? '').localeCompare(String(a.created ?? '')));
}

/**
 * A page of an issue's comments, newest first.
 *
 * Newest first because the latest word is what an agent picking up a ticket
 * needs, and a thread of three hundred comments is read from its end. Jira is
 * asked to order them (`-created`, which Cloud and Server both take) and they
 * are sorted again here, so a Jira that ignores the parameter still answers
 * in the order promised.
 */
function commentsPage(settings, key, limit, startAt) {
  const named = typeof key === 'string' ? key.trim() : '';
  if (named.length === 0) {
    throw new Error('there is no issue key to read comments from');
  }
  const most = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 100) : 20;
  const from = Number.isFinite(startAt) && startAt > 0 ? Math.floor(startAt) : 0;
  const read = call(settings, {
    path: `/rest/api/2/issue/${encodeURIComponent(named)}/comment?startAt=${from}&maxResults=${most}&orderBy=-created`,
  });
  const site = root(settings);
  const held = at(read, 'comments');
  const comments = newestFirst((Array.isArray(held) ? held : []).map((one) => commentOf(one, site, named)));
  const total = at(read, 'total');
  const next = from + comments.length;
  return {
    key: named,
    total: typeof total === 'number' ? total : comments.length,
    comments: comments,
    nextStartAt: typeof total === 'number' && next < total && comments.length > 0 ? next : null,
  };
}

/** What counts as text when an attachment is read: answered as itself rather than only as a key. */
function isTextual(contentType) {
  const kind = String(contentType ?? '').split(';')[0].trim().toLowerCase();
  return (
    kind.startsWith('text/') ||
    /^application\/(json|xml|yaml|x-yaml|csv|javascript|x-sh|sql)$/.test(kind) ||
    kind.endsWith('+json') ||
    kind.endsWith('+xml')
  );
}

/** How much of a text attachment an answer carries; the whole of it stays under the key. */
const TEXT_READ = 50000;

/** The issue's attachments as `Attachment`s - what `fields.attachment` holds. */
function attachmentsOf(fields) {
  const held = at(fields, 'attachment');
  return (Array.isArray(held) ? held : []).map((one) => ({
    id: at(one, 'id'),
    filename: at(one, 'filename'),
    mimeType: at(one, 'mimeType'),
    size: at(one, 'size'),
    created: at(one, 'created'),
    author: at(at(one, 'author'), 'displayName'),
  }));
}

/**
 * One attachment off an issue, kept in the session under a key.
 *
 * Asked for by the issue and by its id or filename, because the filename is
 * what a comment shows it by (`!flow.png!`) and so what a person names. Two
 * files of one name - an upload repeated - answer the newest, which is the one
 * a comment's picture shows. The key is what any tool that uploads or looks at
 * a file takes, so reading a log off one ticket and attaching it to another,
 * or a screenshot to `picture_view`, never means the bytes being typed out.
 * Text comes back as itself as well, since a log or a CSV is read to be read.
 */
function readAttachment(settings, key, wanted) {
  const named = typeof key === 'string' ? key.trim() : '';
  const asked = typeof wanted === 'string' ? wanted.trim() : String(wanted ?? '').trim();
  if (named.length === 0) {
    throw new Error('there is no issue key to read an attachment from');
  }
  if (asked.length === 0) {
    throw new Error('say which attachment: its id or its filename, as jira_openIssue lists them');
  }

  const issue = call(settings, { path: `/rest/api/2/issue/${encodeURIComponent(named)}?fields=attachment` });
  const files = at(at(issue, 'fields'), 'attachment');
  const all = Array.isArray(files) ? files : [];
  const byId = all.filter((one) => String(at(one, 'id')) === asked);
  const byName = all
    .filter((one) => String(at(one, 'filename') ?? '').toLowerCase() === asked.toLowerCase())
    .sort((a, b) => String(at(b, 'created') ?? '').localeCompare(String(at(a, 'created') ?? '')));
  const file = byId[0] ?? byName[0] ?? null;
  if (file === null) {
    const there = all.map((one) => at(one, 'filename')).filter((one) => typeof one === 'string');
    throw new Error(
      `${named} has no attachment ${asked}: ` +
        (there.length > 0 ? `it has ${there.join(', ')}` : 'it has no attachments at all'),
    );
  }

  const content = at(file, 'content');
  if (typeof content !== 'string' || content.length === 0) {
    throw new Error(`Jira gave no address for the content of ${at(file, 'filename')}`);
  }
  // Any type: the content address answers the file itself, and a json-only accept is refused on some.
  const fetched = orknux.http.download(content, Object.assign(headers(settings), { accept: '*/*' }));
  if (fetched.error !== undefined) {
    throw new Error(`could not read ${at(file, 'filename')} from Jira: ${fetched.error}`);
  }
  if (fetched.status >= 400) {
    throw new Error(`Jira answered ${fetched.status} for the content of ${at(file, 'filename')}`);
  }

  const contentType = at(file, 'mimeType') ?? fetched.contentType ?? contentTypeOf(String(at(file, 'filename') ?? ''));
  let text = null;
  if (isTextual(contentType)) {
    const decoded = orknux.encoding.decodeBase64(fetched.base64);
    if (decoded.error === undefined) text = decoded.text;
  }

  const storeKey = `jira.attachment.${String(at(file, 'id')).replace(/[^A-Za-z0-9]/g, '')}`;
  const kept =
    text !== null
      ? orknux.session.store.put(storeKey, text, { contentType: contentType, binary: false })
      : orknux.session.store.put(storeKey, fetched.base64, { contentType: contentType, binary: true });
  if (kept.error !== undefined && !/no session store here/.test(String(kept.error))) {
    throw new Error(
      `read ${at(file, 'filename')}, but could not keep it in this session: ${kept.error}. ` +
        'An administrator can raise Session Value Size under Admin -> Settings.',
    );
  }

  return {
    id: at(file, 'id'),
    filename: at(file, 'filename'),
    mimeType: contentType,
    size: fetched.size,
    contentKey: kept.error === undefined ? storeKey : '',
    text: text === null ? null : text.slice(0, TEXT_READ),
    truncated: text !== null && text.length > TEXT_READ,
    // Only where there was nowhere to keep it - an MCP call has no session - and so they are all there is.
    base64: kept.error !== undefined && text === null ? fetched.base64 : null,
    issue: `${root(settings)}/browse/${named}`,
  };
}

export default class Jira extends OrknuxPlugin {

  id() {
    return 'jira';
  }

  apiVersion() {
    return 1;
  }

  parameters() {
    return [
      new OrknuxParameter({
        name: 'jira',
        description:
          'Which Jira to ask: a Jira connection, which carries its address and auth - ' +
          'Basic with email:token for Cloud, a Bearer personal access token for Server.',
        type: 'connection',
        connectionType: 'jira',
        required: true,
      }),
      new OrknuxParameter({
        name: 'project',
        description:
          'The project key a new issue belongs to when a call does not name one — PROJ. ' +
          'Optional, and one fewer thing to wire.',
        type: 'string',
        required: false,
      }),
    ];
  }

  /*
   * The kind of host this plugin talks to, so a workspace can hold several
   * Jira sites by name rather than one url on the plugin's page.
   */
  connectionTypes() {
    return [
      {
        name: 'jira',
        label: 'Jira',
        description:
          'A Jira site - Cloud with Basic auth and email:token as the secret, or Server and Data Center ' +
          'with a Bearer personal access token.',
        urlPlaceholder: 'https://your-site.atlassian.net',
      },
    ];
  }

  permissions() {
    // None. The credential arrives already spelled as a header, so there is
    // nothing left here to encode.
    return [];
  }

  capabilities() {
    // The widest capability there is, asked for because this plugin is about
    // exactly one outside service: every request goes to the connection's url.
    return ['NETWORK_REQUEST'];
  }

  /*
   * The shapes this plugin's answers actually have.
   *
   * `map` was the old answer and it is a weak one: it says a structure came
   * back and nothing about what is in it, so every caller reads the code — or
   * guesses — to find out that `status` is a string and `labels` is a list.
   * Declared here, the shape travels with the plugin and arrives in a
   * workspace as `jira_Issue`, and a workflow can be built against it.
   *
   * `Issue` carries the fields `search` answers for each hit; `openIssue`
   * answers the same shape with `description`, `labels` and `resolution`
   * filled in, which are null in a search rather than absent. One shape for
   * both, because two that differ by three fields is two things to keep right.
   */
  objects() {
    return [
      new OrknuxObject({
        name: 'Search',
        description: 'What a JQL search came to.',
        properties: [
          {
            name: 'total',
            kind: 'number',
            description: 'How many the whole search holds. Null on Cloud, which no longer says.',
          },
          { name: 'issues', kind: 'array', of: 'Issue', description: 'Capped by limit.' },
        ],
      }),

      new OrknuxObject({
        name: 'Comment',
        description: 'A comment that was added to an issue.',
        properties: [
          { name: 'id', kind: 'string', description: 'What Jira calls it.' },
          { name: 'url', kind: 'string', description: 'A link that opens the issue at this comment.' },
        ],
      }),

      new OrknuxObject({
        name: 'IssueComment',
        description: 'One comment on an issue, as somebody wrote it.',
        properties: [
          { name: 'id', kind: 'string', description: 'What Jira calls it.' },
          { name: 'author', kind: 'string', description: 'Display name of whoever wrote it.' },
          { name: 'created', kind: 'string', description: 'ISO 8601, when it was written.' },
          { name: 'updated', kind: 'string', description: 'ISO 8601, when it was last edited.' },
          { name: 'text', kind: 'string', description: 'What it says: wiki markup on Server, plain text on Cloud.' },
          { name: 'url', kind: 'string', description: 'A link that opens the issue at this comment.' },
        ],
      }),

      new OrknuxObject({
        name: 'Comments',
        description: "A page of an issue's comments, newest first.",
        properties: [
          { name: 'key', kind: 'string', description: 'The issue they are on.' },
          { name: 'total', kind: 'number', description: 'How many comments the issue has in all.' },
          { name: 'comments', kind: 'array', of: 'IssueComment', description: 'This page, newest first.' },
          {
            name: 'nextStartAt',
            kind: 'number',
            description: 'Pass it as startAt for the next, older page; null when this page reached the oldest.',
          },
        ],
      }),

      new OrknuxObject({
        name: 'Attached',
        description: 'A file that was attached to an issue.',
        properties: [
          { name: 'id', kind: 'string', description: 'What Jira calls it.' },
          { name: 'filename', kind: 'string', description: 'Its name on the issue, which a comment shows it by.' },
          { name: 'size', kind: 'number', description: 'In bytes.' },
          { name: 'url', kind: 'string', description: 'Where its content is, for somebody signed in to Jira.' },
          { name: 'issue', kind: 'string', description: 'The link for a person to open the issue.' },
        ],
      }),

      new OrknuxObject({
        name: 'Attachment',
        description: 'A file on an issue, as openIssue lists it.',
        properties: [
          { name: 'id', kind: 'string', description: 'What Jira calls it; readAttachment takes it.' },
          { name: 'filename', kind: 'string', description: 'Its name on the issue; readAttachment takes this too.' },
          { name: 'mimeType', kind: 'string', description: 'What Jira says it is.' },
          { name: 'size', kind: 'number', description: 'In bytes.' },
          { name: 'created', kind: 'string', description: 'ISO 8601, when it was attached.' },
          { name: 'author', kind: 'string', description: 'Display name of whoever attached it.' },
        ],
      }),

      new OrknuxObject({
        name: 'AttachmentContent',
        description: 'One attachment read off an issue: kept under a key, and its text where it is text.',
        properties: [
          { name: 'id', kind: 'string', description: 'What Jira calls it.' },
          { name: 'filename', kind: 'string', description: 'Its name on the issue.' },
          { name: 'mimeType', kind: 'string', description: 'What it is.' },
          { name: 'size', kind: 'number', description: 'In bytes.' },
          {
            name: 'contentKey',
            kind: 'string',
            description: 'Where the session keeps it: what any tool that attaches, uploads or looks at a file takes. Empty outside a session.',
          },
          { name: 'text', kind: 'string', description: 'The content, for a text file - a log, a CSV, JSON. Null for anything else.' },
          { name: 'truncated', kind: 'boolean', description: 'Whether text was cut short; the whole file is still under contentKey.' },
          {
            name: 'base64',
            kind: 'string',
            description: 'The bytes, only where there was no session to keep them in and the file is not text. Null otherwise.',
          },
          { name: 'issue', kind: 'string', description: 'The link for a person to open the issue.' },
        ],
      }),

      new OrknuxObject({
        name: 'Moved',
        description: 'An issue after it was transitioned.',
        properties: [
          { name: 'key', kind: 'string', description: 'The issue that moved.' },
          { name: 'status', kind: 'string', description: 'Where it ended up.' },
          { name: 'url', kind: 'string', description: 'The link for a person to open.' },
        ],
      }),

      new OrknuxObject({
        name: 'Assigned',
        description: 'Who an issue is assigned to now.',
        properties: [
          { name: 'key', kind: 'string', description: 'The issue that was assigned.' },
          { name: 'assignee', kind: 'string', description: 'Who has it now, by display name where Jira says it, or null where nobody does.' },
          { name: 'url', kind: 'string', description: 'The link for a person to open.' },
        ],
      }),

      new OrknuxObject({
        name: 'Raised',
        description: 'An issue that was just created.',
        properties: [
          { name: 'key', kind: 'string', description: 'PROJ-123, which every other call takes.' },
          { name: 'url', kind: 'string', description: 'The link for a person to open.' },
        ],
      }),

      new OrknuxObject({
        name: 'Link',
        description: 'One issue linked to this one, read from this one\'s side.',
        properties: [
          { name: 'type', kind: 'string', description: 'The link type\'s name: Blocks, Dependency, Relates…' },
          {
            name: 'relation',
            kind: 'string',
            description: 'The verb from this issue\'s side, so "this <relation> <key>" reads right: blocks, is blocked by, depends on.',
          },
          { name: 'key', kind: 'string', description: 'The issue at the other end.' },
          { name: 'summary', kind: 'string', description: 'Its title.' },
          { name: 'status', kind: 'string', description: 'Where it sits in its workflow.' },
        ],
      }),

      new OrknuxObject({
        name: 'Worklog',
        description: 'One entry of time logged on an issue.',
        properties: [
          { name: 'key', kind: 'string', description: 'The issue it was logged on.' },
          { name: 'summary', kind: 'string', description: 'That issue\'s title.' },
          { name: 'hours', kind: 'number', description: 'How long, in hours, to two decimals.' },
          { name: 'started', kind: 'string', description: 'When the work started, as Jira gives it.' },
          { name: 'comment', kind: 'string', description: 'What was said about it, or null.' },
        ],
      }),

      new OrknuxObject({
        name: 'LoggedDay',
        description: 'One calendar day of somebody\'s time, present even when nothing was logged.',
        properties: [
          { name: 'date', kind: 'string', description: 'YYYY-MM-DD.' },
          { name: 'weekday', kind: 'string', description: 'Monday… Sunday, so a weekend is not read as a gap.' },
          { name: 'hours', kind: 'number', description: 'Everything logged that day, in hours. 0 where nothing was.' },
          { name: 'entries', kind: 'array', of: 'Worklog', description: 'What made up those hours.' },
        ],
      }),

      new OrknuxObject({
        name: 'TimeLogged',
        description: 'What one person logged over a range of days, day by day.',
        properties: [
          { name: 'user', kind: 'string', description: 'Who, as they were asked about.' },
          { name: 'from', kind: 'string', description: 'The first day, YYYY-MM-DD.' },
          { name: 'to', kind: 'string', description: 'The last day, inclusive.' },
          { name: 'hours', kind: 'number', description: 'The whole range, in hours.' },
          {
            name: 'days',
            kind: 'array',
            of: 'LoggedDay',
            description: 'Every day from first to last, in order, weekends included - a day with nothing says 0.',
          },
        ],
      }),

      new OrknuxObject({
        name: 'Person',
        description: 'One Jira user, as a group lists them.',
        properties: [
          { name: 'id', kind: 'string', description: 'What timeLogged and a user field take: the account id on Cloud, the username on Server.' },
          { name: 'name', kind: 'string', description: 'Their display name.' },
          { name: 'email', kind: 'string', description: 'Their email, where Jira shows it.' },
          { name: 'active', kind: 'boolean', description: 'Whether the account is still active.' },
        ],
      }),

      new OrknuxObject({
        name: 'UserInfo',
        description: 'One Jira user, as their profile has them.',
        properties: [
          { name: 'id', kind: 'string', description: 'What timeLogged and a user field take: the account id on Cloud, the username on Server.' },
          { name: 'username', kind: 'string', description: 'The login name on Server and Data Center, what a [~mention] takes. Null on Cloud, which has none.' },
          { name: 'name', kind: 'string', description: 'Their display name.' },
          { name: 'email', kind: 'string', description: 'Their email, where Jira shows it - Cloud hides it unless their privacy settings allow.' },
          { name: 'active', kind: 'boolean', description: 'Whether the account is still active.' },
          { name: 'timeZone', kind: 'string', description: 'Their time zone, as Jira has it: Europe/Warsaw.' },
          { name: 'locale', kind: 'string', description: 'Their language: pl_PL, en_US.' },
          { name: 'accountType', kind: 'string', description: 'On Cloud: atlassian for a person, app for a bot, customer for a service desk customer. Null on Server.' },
          { name: 'groups', kind: 'array', of: 'string', description: 'The groups they are in, by name - what groupMembers takes. Empty where the connection may not see them.' },
          { name: 'roles', kind: 'array', of: 'string', description: 'Their application access: Jira Software, Jira Service Management…' },
          { name: 'url', kind: 'string', description: 'Their profile, for a person to open.' },
        ],
      }),

      new OrknuxObject({
        name: 'Members',
        description: 'Who is in a Jira group.',
        properties: [
          { name: 'group', kind: 'string', description: 'The group asked about.' },
          { name: 'people', kind: 'array', of: 'Person', description: 'Its members.' },
        ],
      }),

      new OrknuxObject({
        name: 'Linked',
        description: 'Two issues after a link was made between them.',
        properties: [
          { name: 'from', kind: 'string', description: 'The issue the link goes out from.' },
          { name: 'relation', kind: 'string', description: 'The verb, as Jira spells it: "depends on", "blocks".' },
          { name: 'to', kind: 'string', description: 'The issue it points at.' },
          { name: 'url', kind: 'string', description: 'The link for a person to open, on the from side.' },
        ],
      }),

      new OrknuxObject({
        name: 'Sprint',
        description: 'One sprint on one of a project\'s boards.',
        properties: [
          { name: 'id', kind: 'string', description: 'What Jira calls it; the Sprint field takes it, as it takes the name.' },
          { name: 'name', kind: 'string', description: 'What people call it.' },
          { name: 'state', kind: 'string', description: 'active, future or closed.' },
          { name: 'board', kind: 'string', description: 'The board it is on.' },
          { name: 'startDate', kind: 'string', description: 'ISO 8601, or null for one not started.' },
          { name: 'endDate', kind: 'string', description: 'ISO 8601, or null for one not started.' },
          { name: 'goal', kind: 'string', description: 'What it is for, or null.' },
        ],
      }),

      new OrknuxObject({
        name: 'Sprints',
        description: 'A project\'s sprints, as its boards list them.',
        properties: [
          { name: 'project', kind: 'string', description: 'The project they were read for.' },
          { name: 'sprints', kind: 'array', of: 'Sprint', description: 'Active first as Jira lists them, then future.' },
        ],
      }),

      new OrknuxObject({
        name: 'Ranked',
        description: 'Where an issue now sits in its board\'s order.',
        properties: [
          { name: 'key', kind: 'string', description: 'The issue that moved.' },
          { name: 'before', kind: 'string', description: 'The issue it now sits directly above, or null.' },
          { name: 'after', kind: 'string', description: 'The issue it now sits directly below, or null.' },
          { name: 'url', kind: 'string', description: 'The link for a person to open.' },
        ],
      }),

      new OrknuxObject({
        name: 'Updated',
        description: 'An issue after some of its fields were changed.',
        properties: [
          { name: 'key', kind: 'string', description: 'The issue that changed.' },
          { name: 'changed', kind: 'array', of: 'string', description: 'The fields that were set, by name.' },
          { name: 'url', kind: 'string', description: 'The link for a person to open.' },
        ],
      }),

      new OrknuxObject({
        name: 'Field',
        description: 'One field on the form a new issue in a project fills in.',
        properties: [
          { name: 'id', kind: 'string', description: 'What Jira calls it on the wire: summary, or customfield_10123.' },
          { name: 'name', kind: 'string', description: 'What people call it, and what createIssue\'s fields map takes.' },
          { name: 'required', kind: 'boolean', description: 'Whether a create without it is refused.' },
          {
            name: 'kind',
            kind: 'string',
            description: 'Jira\'s type: string, number, option, array, user, date, datetime, priority…',
          },
          { name: 'of', kind: 'string', description: 'What an array holds - option, string, user, component. Null otherwise.' },
          {
            name: 'allowed',
            kind: 'array',
            of: 'string',
            description: 'The values a choice takes, by label. Empty where the field is free text.',
          },
          { name: 'hasDefault', kind: 'boolean', description: 'Whether Jira fills it in when nobody does.' },
        ],
      }),

      new OrknuxObject({
        name: 'Form',
        description: 'What a new issue of one type in one project has to say, and may say.',
        properties: [
          { name: 'project', kind: 'string', description: 'The project key asked about.' },
          { name: 'type', kind: 'string', description: 'The issue type, as Jira spells it.' },
          {
            name: 'required',
            kind: 'array',
            of: 'string',
            description: 'The names of the fields a create must fill in - the short answer.',
          },
          { name: 'fields', kind: 'array', of: 'Field', description: 'Every field on the form, required or not.' },
        ],
      }),

      new OrknuxObject({
        name: 'Issue',
        description: 'One Jira issue, as this plugin answers it.',
        properties: [
          { name: 'key', kind: 'string', description: 'PROJ-123, which every other call takes.' },
          { name: 'summary', kind: 'string', description: 'The one-line title.' },
          { name: 'description', kind: 'string', description: 'The body, as text. Null from a search.' },
          { name: 'status', kind: 'string', description: 'Where it sits in its workflow — "In Progress".' },
          { name: 'type', kind: 'string', description: 'Task, Bug, Story.' },
          { name: 'priority', kind: 'string', description: 'Null where the project does not use them.' },
          { name: 'assignee', kind: 'string', description: 'Display name, or null where nobody holds it.' },
          { name: 'reporter', kind: 'string', description: 'Display name of whoever raised it.' },
          { name: 'labels', kind: 'array', of: 'string', description: 'Empty from a search.' },
          { name: 'resolution', kind: 'string', description: 'Why it closed, or null while it is open.' },
          {
            name: 'links',
            kind: 'array',
            of: 'Link',
            description: 'What this issue is linked to - blocks, depends on, relates to. Empty from a search.',
          },
          {
            name: 'attachments',
            kind: 'array',
            of: 'Attachment',
            description: 'The files on it - jira_readAttachment reads one by its id or filename. Empty from a search.',
          },
          {
            name: 'comments',
            kind: 'array',
            of: 'IssueComment',
            description: 'The newest ten comments, newest first; jira_comments reads the rest. Empty from a search.',
          },
          { name: 'commentCount', kind: 'number', description: 'How many comments it has in all. Null from a search.' },
          { name: 'created', kind: 'string', description: 'ISO 8601, as Jira gives it.' },
          { name: 'updated', kind: 'string', description: 'ISO 8601. What "recently touched" is read off.' },
          { name: 'url', kind: 'string', description: 'The browse link, for a person to open.' },
        ],
      }),
    ];
  }

  /*
   * One page per decision an agent makes before or between calls, rather than
   * one page for everything: a model asked to fix a ticket's formatting should
   * not have to read the timesheet loop to find it. The pages do not name one
   * another, so each repeats what it needs - the formatting essentials appear
   * again where an issue is raised, on purpose.
   *
   * Every text this plugin sends goes through REST v2 - comments, descriptions,
   * field updates - and v2 takes Jira wiki markup on Cloud and on Server alike,
   * so wiki markup is what the formatting page teaches. Not ADF, which only v3
   * speaks, and not markdown, which nothing here converts.
   */
  skills() {
    return [
      new OrknuxSkill({
        /*
         * The id this page had when it was the only one, when it was derived
         * from its old name. Kept, because a workspace may have marked it
         * Always or a graph may load it by that id; the name moved to what
         * the page is about now.
         */
        id: 'finding-and-moving-jira-issues',
        name: 'Finding Jira issues with JQL',
        description:
          'How to write a JQL search that finds what you meant, and what an empty answer usually means.',
        content: `# Finding Jira issues with JQL

\`jira_search\` takes JQL and answers up to \`limit\` issues (25 unless given,
100 at most):

    jira_search {"jql": "project = PROJ AND resolution = Unresolved ORDER BY updated DESC", "limit": 50}

## An empty result is usually a bad query

JQL does not fail on a query that means nothing useful - it returns nothing.
"No issues found" and "I asked the wrong question" look identical from here.

Before believing an empty answer, widen it: drop the narrowest clause and
search again. If \`project = PROJ AND status = "In Review" AND assignee = x\` is
empty, try it without the assignee. If that is empty too, search
\`project = PROJ ORDER BY updated DESC\` and read what the statuses on this board
are actually called. They are rarely what you assumed.

A field, project or status Jira does not know is refused, and the refusal
says which - read it rather than retrying. What quietly matches nothing is a
value that exists but is not what you meant: a status another board uses, a
label spelled differently, a person named where Cloud wants an account id, a
text search for words the reporter did not use.

## Fields worth knowing

| field | example |
|---|---|
| project | \`project = PROJ\`, \`project in (PROJ, OPS)\` |
| issuetype | \`issuetype = Bug\`, \`issuetype in (Story, Task)\` |
| status | \`status = "In Progress"\` - per workflow, see below |
| statusCategory | \`statusCategory != Done\` - the same three on every board |
| resolution | \`resolution = Unresolved\` - "still open", whatever the board |
| assignee, reporter | \`assignee = currentUser()\`, \`assignee is EMPTY\` |
| priority | \`priority in (Highest, High)\` |
| labels, component | \`labels = urgent\`, \`component = Checkout\` |
| fixVersion | \`fixVersion = "2.4.0"\`, \`fixVersion in unreleasedVersions()\` |
| sprint | \`sprint in openSprints()\` |
| created, updated, resolved, due | \`created >= -7d\`, \`due < now()\` |
| text, summary, comment | \`text ~ "connection timeout"\` |
| parent / "Epic Link" | \`parent = PROJ-100\` (Cloud), \`"Epic Link" = PROJ-100\` (Server) |
| a custom field | \`"Occurs on" = DEV\` or \`cf[10123] = DEV\` |

## Operators

- \`=\`, \`!=\`, \`in (...)\`, \`not in (...)\` - exact values.
- \`~\`, \`!~\` - text search. \`summary ~ "timeout"\` finds the word in a sentence;
  \`summary = "timeout"\` wants the whole summary to be that word.
- \`is EMPTY\`, \`is not EMPTY\` - the field has no value.
- \`>\`, \`>=\`, \`<\`, \`<=\` - dates, numbers, and ordered fields like priority.
- \`was\`, \`was in\`, \`changed\` - history:
  \`status changed to Done after -1w\`,
  \`status was "In Progress" during ("2026-09-01", "2026-09-30")\`,
  \`assignee changed by currentUser() after startOfWeek()\`.

## Functions

- \`currentUser()\` - whoever the connection signs in as.
- \`membersOf("team-checkout")\` - everyone in a group: \`assignee in membersOf("team-checkout")\`.
- \`openSprints()\`, \`closedSprints()\`, \`futureSprints()\` - with \`sprint in\`.
- \`now()\`, \`startOfDay()\`, \`endOfDay()\`, \`startOfWeek()\`, \`startOfMonth()\` -
  each takes an offset: \`created >= startOfDay(-1)\` is since yesterday began,
  \`resolved >= startOfWeek(-1w) AND resolved < startOfWeek()\` is last week.
- \`linkedIssues("PROJ-123")\` - \`issue in linkedIssues("PROJ-123")\`.
- \`unreleasedVersions()\`, \`releasedVersions()\` - with \`fixVersion in\`.

## Things that catch people out

- **Quote anything with a space or a reserved word.** \`status = In Review\` is
  a syntax error; \`status = "In Review"\` is not. Double quotes, always.
- **\`!=\` drops the empty ones.** \`assignee != alice\` leaves out every
  unassigned issue, and \`labels != wontfix\` every issue with no labels. Say
  \`(assignee != alice OR assignee is EMPTY)\` when you mean them too.
- **Relative dates take \`w\`, \`d\`, \`h\` and \`m\`** - \`-2w\`, \`-7d\`, \`-4h\`. Lowercase
  m is minutes, not months, and that one bites. For a month, use a function:
  \`created >= startOfMonth(-1)\`.
- **\`ORDER BY\` goes last**, after every clause: \`ORDER BY priority DESC, updated DESC\`.
- **\`AND\` binds before \`OR\`.** Bracket an \`OR\` whenever it sits beside an \`AND\`.
- **Status names are per workflow.** "Done" on one board is "Closed" on the
  next. For "open" use \`resolution = Unresolved\` or \`statusCategory != Done\`,
  which mean the same thing on every board.
- **On Cloud, a person is an account id, not a name.** \`assignee = "Alice Smith"\`
  matches nothing there. Use \`currentUser()\`, \`membersOf(...)\`, or the \`id\`
  \`jira_groupMembers\` answers. Server takes the username.

## Reading what came back

A search answers key, summary, status, type, priority, assignee, reporter,
created, updated and a url per issue - not the description, labels or links.
Open the ones that matter with \`jira_openIssue\` before saying what they are
about. \`total\` is the whole count on Server and null on Cloud, which no longer
tells anybody: on Cloud say "at least N", never a number you did not get.

## Before moving one

Read it first, move it by name, and say why in a comment.
\`jira_transition\` takes a status or transition name, and a name not available
from where the issue stands is refused with the list of the ones that are -
pick from that list rather than trying synonyms.`,
      }),

      new OrknuxSkill({
        id: 'jira-formatting',
        name: 'Writing Jira text that renders',
        description:
          'Jira wiki markup for comments and descriptions - headings, lists, code, links, mentions, tables, panels - and the markdown habits that break it.',
        content: `# Writing Jira text that renders

Every text this plugin sends - \`jira_comment\`'s \`text\`, \`jira_createIssue\`'s
\`description\`, a text field through \`jira_updateIssue\` - goes to Jira as
**wiki markup**. That is true on Cloud and on Server alike. It is not markdown,
and nothing on the way converts markdown for you: \`**bold**\`, backticks
around code and \`[text](url)\` arrive with their punctuation showing.

## The essentials

| you want | write | not |
|---|---|---|
| bold | \`*bold*\` | \`**bold**\` |
| italic | \`_italic_\` | \`*italic*\` |
| strikethrough | \`-struck-\` | \`~~struck~~\` |
| inline code | \`{{getUser()}}\` | a backtick pair |
| heading | \`h2. Steps\` at the start of a line | \`## Steps\` |
| bullet | \`* item\`, nested \`** item\` | \`  - item\` indented |
| numbered | \`# step\`, nested \`## step\` | \`1. step\` |
| another issue | \`PROJ-123\`, as it is | a link around it |
| quote | \`bq. one line\`, or \`{quote}...{quote}\` | \`> quoted\` |
| rule | \`----\` on its own line | \`***\` |

A link is \`[the runbook|https://wiki/x]\` - text, a pipe, the address - never
\`[the runbook](https://wiki/x)\`. A bare address is linked by itself.

**\`#\` at the start of a line is a numbered list**, not a heading. A markdown
\`# Summary\` arrives as "1. Summary". Headings are \`h1.\` to \`h6.\` followed by
a space; \`h3.\` is the right size inside a comment.

Leave a blank line between a paragraph and a list or a heading, and before
and after a code block.

## Code and logs

    {code:java}
    if (user == null) throw new IllegalStateException("no user");
    {code}

\`{code}\` with no language is fine. For a log, a stack trace or anything that
must stay exactly as it is, use \`{noformat}...{noformat}\` - nothing inside is
read as markup.

**Anything with braces goes in one of the two.** Jira reads \`{word}\` as a
macro, so a JSON body or a template placeholder typed straight into a sentence
can swallow the rest of the comment. The same for \`[\` - a bracket pair is a
link.

## Tables

    ||Service||Status||Since||
    |checkout|failing|09:40|
    |search|ok| |

Header cells use \`||\`, body cells \`|\`. One row per line, no separator row,
and an empty cell needs a space. Keep them small - a table of two columns
reads better as a list.

## Panels

    {panel:title=Root cause}
    The cache key ignored the currency.
    {panel}

    {info}Deployed to UAT, not yet to PROD.{info}
    {warning}Do not re-run the migration.{warning}

\`{note}\` and \`{tip}\` exist too. Use one panel to make one thing stand out;
a comment that is all panels has nothing standing out.

## Mentions

A mention notifies the person. It is \`[~username]\` on Server and Data Center
and \`[~accountid:5b10ac8d82e05b22cc7d4ef5]\` on Cloud (a site under
\`atlassian.net\`). A display name in brackets is not a mention. The \`id\`
\`jira_groupMembers\` answers is exactly what goes after the tilde - a username
on Server, an account id on Cloud, where it goes after \`accountid:\`.

Mention somebody only when they need to act. A mention is an email.

## Attachments

After \`jira_attach\` has put a file on the issue, \`!flow.png!\` shows a
picture inline and \`[^report.pdf]\` links to an attached file, by its
filename, on Server and Data Center. The file is in the issue's attachments
either way.

The other way, \`jira_readAttachment\` reads a file already on an issue - by
the id or filename \`jira_openIssue\` lists under \`attachments\` - and answers
a \`contentKey\`. Hand that key on, to attach it elsewhere or to look at a
picture; never copy the bytes.

## Escaping

A character that would be read as markup is written with a backslash before
it: \`\\*\` for a literal asterisk, \`\\[\` for a bracket, \`\\{\` for a brace.
Hyphens and asterisks inside words (\`re-run\`, \`a*b\`) are safe; the trouble is
a pair around a word, like \`-v-\` or \`*nix*\`.

## A comment, written properly

    jira_comment {"key": "PROJ-123", "text": "h3. What I found\\n\\nThe 500 comes from the payment client timing out after *5 s*.\\n\\n* Reproduced on UAT with a gift card\\n* Not on PROD - the timeout there is 30 s\\n\\n{noformat}\\nPaymentTimeoutException: no answer in 5000 ms\\n{noformat}\\n\\nFix is in [the pull request|https://github.com/acme/shop/pull/412]."}

## When markup shows literally

A Server project can have a field set to the plain text renderer, and then
every \`*\` shows as typed. If somebody says your text arrived full of
asterisks and brackets although it was wiki markup, that is why: write plain
sentences in that project and do not try to fix it with more markup.`,
      }),

      new OrknuxSkill({
        id: 'jira-raising-an-issue',
        name: 'Raising a Jira issue somebody can act on',
        description:
          'What to check before creating an issue, how a bug, a story and a task are each written, and the fields a project asks for.',
        content: `# Raising a Jira issue somebody can act on

## Search first

\`jira_createIssue\` will happily make a second copy of a bug that is already
open, and a duplicate is worse than no ticket: it splits the discussion and
somebody has to close it by hand. Look for the words the reporter would use:

    jira_search {"jql": "project = PROJ AND resolution = Unresolved AND text ~ \\"gift card checkout\\" ORDER BY updated DESC"}

If one exists, comment on it with what is new instead of raising another.

## The summary

One line, under about eighty characters, saying what is wrong or what is
wanted, where. Specific enough to be found by search a month from now.

- Good: "Checkout returns 500 when the cart holds a gift card"
- Bad: "Bug in checkout", "Error", "Fix the issue Alice mentioned"

No "Bug:" prefix - the type already says it - and no issue key or date.

## The description, by type

Write it in Jira wiki markup, not markdown: \`h3.\` for a heading, \`*\` and
\`#\` at the start of a line for bullets and numbered steps, \`*bold*\`,
\`{code}...{code}\` or \`{noformat}...{noformat}\` around logs and anything with
braces, \`[text|url]\` for a link. Markdown arrives with its punctuation showing,
and \`# Heading\` becomes a numbered list.

**A bug** is something that worked, or should have, and does not:

    h3. Steps to reproduce
    # Add a gift card to the cart
    # Pay with a saved card
    h3. Expected
    The order is placed.
    h3. Actual
    A 500, and the cart is emptied.
    h3. Environment
    UAT, build 2.4.0-rc2. Happens every time.
    {noformat}
    PaymentTimeoutException: no answer in 5000 ms
    {noformat}

What happened, what was expected, how to see it, where - in that order. Say how
often, and who is affected, when you know; leave out what you do not.

**A story** is a change somebody wants, written from where they stand:

    As a returning customer I want my saved cards offered at checkout,
    so that I do not type a card number twice.
    h3. Acceptance criteria
    * Saved cards are listed above the card form, newest first
    * A card past its expiry date is not offered
    * Choosing one fills nothing in the form
    h3. Out of scope
    Adding a card from the account page.

Acceptance criteria are what a tester checks, one per line, each one true or
false. "Works well" is not one.

**A task** is work with no user-facing behaviour of its own: what to do, why
now, and what done looks like - "Rotate the payment gateway key before 1
November; done when the old key is revoked and checkout still passes on UAT."

## The fields a project insists on

A project can make fields of its own mandatory, and a create that leaves one
out is refused, naming it. Do not guess at values. \`jira_form\` answers the
whole form - every field by name, which are required, and the values each
choice takes:

    jira_form {"project": "PROJ", "type": "Bug"}

Then pass them in \`fields\`, keyed by name and valued by label, the way the
form spells them:

    jira_createIssue {"project": "PROJ", "type": "Bug", "summary": "Checkout returns 500 when the cart holds a gift card", "description": "h3. Steps to reproduce\\n# ...", "fields": {"Priority": "High", "Component/s": "Checkout", "Labels": ["payments", "gift-cards"]}}

- **Priority**: what the person said, or the project's middle value. Do not
  raise it to get attention; a board where everything is High has no High.
- **Labels** are free text, so a typo is a new label. Reuse the spelling that
  is already there - \`labels = payments\` in a search shows whether it is.
- **Components, versions, priority** are choices: a label that is not one is
  refused with the ones that are.
- **Assignee**: leave it empty unless asked. "me" is the connection's own
  account; a name, username or email is looked up.
- **Parent or epic** is a field like the rest - "Parent" on Cloud, usually
  "Epic Link" on Server. \`jira_form\` says which this project has.

## After it exists

- **Link it** to what it depends on, blocks or duplicates:
  \`jira_link {"from": "PROJ-130", "relation": "is blocked by", "to": "PROJ-98"}\`.
  The relation is a verb as a person says it, matched against this Jira's link
  types; one it does not have is refused with the ones it does.
- **Attach the evidence** - a screenshot, a log file - with \`jira_attach\`
  rather than pasting kilobytes into the description.
- **Something forgotten** is \`jira_updateIssue\` on the issue, not a second
  issue: \`{"key": "PROJ-130", "fields": {"Team": "Checkout"}}\`. Setting a list
  field replaces it, so read the labels with \`jira_openIssue\` first and send
  the old ones with the new.
- **Answer with the key and the url** the create returned, so the person can
  open it.`,
      }),

      new OrknuxSkill({
        id: 'jira-moving-an-issue',
        name: 'Moving a Jira issue through its workflow',
        description:
          'What to check before changing an issue\'s status, how transitions are named, and what to do when a move is refused.',
        content: `# Moving a Jira issue through its workflow

## Read it first

    jira_openIssue {"key": "PROJ-123"}

The summary is not the ticket. The status says where it is, the assignee
whether somebody is already on it, the resolution whether it is already closed,
and the description what "done" was supposed to mean. Moving an issue on the
summary alone is how a ticket somebody else is halfway through ends up Done.

## Move it by name

    jira_transition {"key": "PROJ-123", "to": "In Progress"}

\`to\` is the status you want it to land in, or the transition's own name
("Start Progress", "Resolve Issue") - either matches, whatever the capitals.
There is no id to find and none to guess: ids are numbers out of somebody's
workflow configuration, and this tool reads the moves available right now and
picks the one you named.

Which moves exist depends on **where the issue is now**. A board may forbid
"To Do" straight to "Done". A name that is not available is refused with the
list of the ones that are:

    PROJ-123 cannot be moved to Done from where it is: it takes Start Progress, Won't Do

Pick from that list. Do not try synonyms one by one - every attempt is a
call, and "Closed", "Complete" and "Resolved" are different statuses on
different boards. If the target is further along, move one step at a time:
each call answers the status the issue ended in, and the next refusal lists
the next moves.

## When a move needs a field

A transition can have a screen with fields of its own - a resolution, a fix
version, a time spent - and Jira refuses a move that leaves a required one
out, naming it. This tool sends the move and nothing else, so:

1. If the field is one the issue can be edited to have - Fix Version/s,
   Assignee, a team - set it first with \`jira_updateIssue\`, then move again.
2. If it is **Resolution**, it usually cannot be edited at all: Jira sets it
   on the transition. If \`jira_updateIssue\` refuses it, stop and tell the
   person which move needs which field. Do not reach for a different
   transition that happens to land in a similar status to get around it.

## Resolution is what "closed" means

An issue is closed when it has a resolution, not when its status sounds
final. Most boards set Fixed, Done or Won't Do on the way into the last
column. After moving one to its end, \`jira_openIssue\` shows the resolution;
if it is still null while the status says Done, mention it - searches for open
work will keep finding that issue.

Reopening clears the resolution on most boards; choose the transition the
refusal lists ("Reopen", "Back to In Progress") rather than another one that
lands there.

## Say why

Comment when you move something, in the same breath:

    jira_comment {"key": "PROJ-123", "text": "Moved to In Review: fix is in [the pull request|https://github.com/acme/shop/pull/412]."}

A status change with no comment is a mystery to whoever sees it in their
morning filter. Jira comments are wiki markup - \`[text|url]\` for a link, not
markdown.

## Whose move it is

Move issues you were asked to move, or ones the work you just did finished.
Moving somebody else's ticket to Done, or back to To Do, because it looked
stale is a decision for a person - say what you see and leave the move to them.`,
      }),

      new OrknuxSkill({
        id: 'jira-triage',
        name: 'Triaging a Jira backlog',
        description:
          'Going through many issues at once - finding the untriaged ones, spotting duplicates, setting priority and owners - without making a mess at scale.',
        content: `# Triaging a Jira backlog

Triage is the same few calls made many times, so a mistake is made many times
too. Look before changing anything, and change in one pass.

## 1. Find what needs it

Untriaged usually means open and missing a priority, an owner or a component:

    jira_search {"jql": "project = PROJ AND resolution = Unresolved AND (assignee is EMPTY OR component is EMPTY) AND created >= -30d ORDER BY created ASC", "limit": 50}

Adjust to what the person called untriaged - a "Needs triage" status, a
\`triage\` label, nothing in a sprint (\`sprint is EMPTY\`). An empty answer is
more often a wrong status name than an empty backlog; drop a clause and look.

## 2. Read each one

A search does not answer descriptions, labels or links. \`jira_openIssue\`
each issue before deciding anything about it - the summary of a bug is often
not the bug.

## 3. Look for duplicates

For each, search a few distinctive words from it among the open issues:

    jira_search {"jql": "project = PROJ AND resolution = Unresolved AND text ~ \\"gift card 500\\" AND key != PROJ-140"}

Two issues are duplicates when fixing one would close the other, not when
they share a word. When they are, link the newer to the older and say so:

    jira_link {"from": "PROJ-140", "relation": "duplicates", "to": "PROJ-98"}

Closing the duplicate is a move like any other - only if the person asked for
it, and with a comment naming the one it duplicates.

## 4. Propose before changing many

Past a handful of issues, show the plan first - a short list of key, what you
would set, and why - and change after the person agrees. Fifty updates made on
a wrong reading of "urgent" are fifty updates somebody reverts by hand.

## 5. Set what was agreed

    jira_updateIssue {"key": "PROJ-140", "fields": {"Priority": "High", "Component/s": "Checkout", "Assignee": "alice@acme.com"}}

- Field names and values are the ones the issue's own form has; a wrong one
  is refused with the right ones, so one guess costs one call.
- Setting Labels or Component/s **replaces** them. Send the existing values
  with the new one, read off \`jira_openIssue\`.
- An issue missing what is needed to triage it gets a comment asking the one
  specific question - "Which build did this happen on?" - not a generic request
  for more information.

## 6. Report

Say what changed, grouped: how many were prioritised, assigned, linked as
duplicates, asked a question - with the keys. List the ones you left alone and
why. "Everything else needed nothing" is a sentence, not a list of keys.`,
      }),

      new OrknuxSkill({
        id: 'jira-timesheets',
        name: 'Checking a team\'s timesheets in Jira',
        description:
          'Whether everybody in a team logged their hours, from Jira\'s work log - who is short, on which days.',
        content: `# Checking a team's timesheets in Jira

\`jira_timeLogged\` answers one person's logged time day by day.
\`jira_groupMembers\` lists who is in a Jira group, so a team is one call and a
check is a loop:

    jira_groupMembers {"group": "team-checkout"}
    jira_timeLogged {"user": "5b10ac8d82e05b22cc7d4ef5"}
    jira_timeLogged {"user": "me", "from": "2026-09-14", "to": "2026-09-20"}

Left out, \`from\` and \`to\` are last week, Monday to Sunday, which is what "did
everyone log last week" means. Dates are YYYY-MM-DD and inclusive.

1. \`jira_groupMembers\` for the team, then \`jira_timeLogged\` with each
   person's \`id\`.
2. Read \`days\`: every date is there, weekends included, and \`weekday\` says
   which is which. A weekday with fewer hours than the team expects is a gap; a
   Saturday with 0 is not. Ask what the team expects a day if nobody said -
   eight and seven and a half are both common.
3. Say who is short and on which days, with the hours they did log. Do not list
   the people who are fine one by one - "everyone else is complete" is the
   sentence.

A gap is not an accusation: a day of 0 may be leave Jira knows nothing about.
Say "nothing logged", not "did not work".

Time is read from Jira's own work log. Where Tempo or another timesheet app is
in use, its entries appear here too, but its approval state does not.`,
      }),
    ];
  }

  /* The agents' surface: all of it. Reading a ticket and moving it are the same job. */
  tools() {
    return [
      new OrknuxFunctionTool({ function: 'search' }),
      new OrknuxFunctionTool({ function: 'openIssue' }),
      new OrknuxFunctionTool({ function: 'comment' }),
      new OrknuxFunctionTool({ function: 'comments' }),
      /*
       * Not its function, for the reason Slack's uploadBinary is not: a model
       * copying kilobytes of base64 into an argument gets one character wrong
       * and the call is rejected, so the tool takes the key and nothing else.
       */
      new OrknuxTool({
        name: 'attach',
        description:
          'Attaches a file to an issue - a rendered diagram, a PDF, a screenshot, a log. The preferred ' +
          'way to attach anything: the bytes are named, never typed. Pass the short contentKey the tool ' +
          'that made the file answered beside it - or, calling over MCP with a file on your own machine, ' +
          'upload its bytes as they are to the MCP server\'s files address (curl --data-binary @report.pdf; ' +
          'the server\'s instructions say where) and pass the contentKey that answers - and a filename ' +
          'whose extension says what they are (flow.png, flow.puml). Answers the attachment and the ' +
          'issue\'s link. On Jira Server a comment shows an attached picture where it says !flow.png! ' +
          'by its filename.',
        params: [
          { name: 'key', type: 'string' },
          { name: 'filename', type: 'string' },
          { name: 'contentKey', type: 'string' },
        ],
        returnType: 'Attached',
        run: (key, filename, contentKey) => {
          if (typeof contentKey !== 'string' || contentKey.length === 0) {
            throw new Error('attach takes a contentKey, not bytes: make the file first and pass the key that answer carried');
          }
          const held = heldUnder(contentKey);
          return attached(this.settings, key, filename, held.contentType, held.base64);
        },
      }),
      /*
       * The fallback, for a caller that holds a file and has no way to upload
       * it: the content itself, as base64. Second, and said to be second,
       * because what attach's key avoids is exactly this - a model writing the
       * bytes out one character at a time, and one wrong character is a
       * refused call or a broken file.
       */
      new OrknuxTool({
        name: 'attachBase64',
        description:
          'Attaches a file to an issue from its content written out as base64. Only when the file ' +
          'cannot be uploaded: prefer jira_attach, which takes a contentKey - from the tool that made ' +
          'the file, or over MCP from uploading its bytes - and never needs the content typed. Pass ' +
          'the key (PROJ-123), a filename whose extension says what the bytes are (notes.txt), the ' +
          'base64, and contentType where the extension does not say it. Answers the attachment and ' +
          'the issue\'s link.',
        params: [
          { name: 'key', type: 'string' },
          { name: 'filename', type: 'string' },
          { name: 'base64', type: 'string' },
          { name: 'contentType', type: 'string', required: false, default: '' },
        ],
        returnType: 'Attached',
        run: (key, filename, base64, contentType) =>
          attached(
            this.settings,
            key,
            filename,
            typeof contentType === 'string' && contentType.trim().length > 0 ? contentType.trim() : null,
            typeof base64 === 'string' ? base64 : '',
          ),
      }),
      new OrknuxTool({
        name: 'readAttachment',
        description:
          'Reads one file attached to an issue - a log, a screenshot, a PDF. Pass the key (PROJ-123) and ' +
          'the attachment\'s id or filename, as jira_openIssue lists them under attachments; of two with ' +
          'one filename the newest is read. Answers the file\'s contentKey, which any tool that attaches, ' +
          'uploads or looks at a file takes - never copy the bytes - and, for a text file, its text.',
        params: [
          { name: 'key', type: 'string' },
          { name: 'attachment', type: 'string' },
        ],
        returnType: 'AttachmentContent',
        run: (key, attachment) => readAttachment(this.settings, key, attachment),
      }),
      new OrknuxFunctionTool({ function: 'transition' }),
      new OrknuxFunctionTool({ function: 'assign' }),
      new OrknuxFunctionTool({ function: 'form' }),
      new OrknuxFunctionTool({ function: 'createIssue' }),
      new OrknuxFunctionTool({ function: 'updateIssue' }),
      new OrknuxFunctionTool({ function: 'link' }),
      new OrknuxFunctionTool({ function: 'rank' }),
      new OrknuxFunctionTool({ function: 'sprints' }),
      new OrknuxFunctionTool({ function: 'groupMembers' }),
      new OrknuxFunctionTool({ function: 'userInfo' }),
      new OrknuxFunctionTool({ function: 'timeLogged' }),
    ];
  }

  functions() {
    return [
      new OrknuxFunction({
        name: 'search',
        description:
          'Finds issues by JQL, which is Jira\'s own query language: project = PROJ AND status = ' +
          '"In Progress", assignee = currentUser() ORDER BY updated DESC, labels = urgent AND ' +
          'created >= -7d. Answers the issues - key, summary, status, type, priority, assignee, ' +
          'reporter, updated and a url each - and how many the whole search holds, which Jira Cloud ' +
          'no longer tells anybody and so comes back null there. limit caps the issues, 25 if not given.',
        params: [
          { name: 'jql', type: 'string' },
          { name: 'limit', type: 'number', required: false, default: 25 },
        ],
        returnType: 'Search',
        run: (jql, limit) => {
          const asked = typeof jql === 'string' ? jql.trim() : '';
          if (asked.length === 0) {
            throw new Error('there is no JQL to search with');
          }
          const capped = Math.min(Math.max(limit, 1), 100);
          const site = root(this.settings);

          /*
           * The one place Cloud and Server genuinely part. The Cloud endpoint
           * is a POST, wants the fields named, and answers no total; the
           * Server one is the GET that has always been there.
           */
          const found = isCloud(this.settings)
            ? call(this.settings, {
                method: 'POST',
                path: '/rest/api/3/search/jql',
                body: { jql: asked, maxResults: capped, fields: SEARCH_FIELDS },
              })
            : call(this.settings, {
                path:
                  `/rest/api/2/search?jql=${encodeURIComponent(asked)}` +
                  `&maxResults=${capped}&fields=${SEARCH_FIELDS.join(',')}`,
              });

          return {
            total: at(found, 'total'),
            issues: (at(found, 'issues') ?? []).map((one) => listed(one, site)),
          };
        },
      }),

      new OrknuxFunction({
        name: 'openIssue',
        description:
          'Opens one issue whole by its key (PROJ-123): summary, description, status, type, ' +
          'priority, assignee, reporter, labels, resolution, created, updated, a url, its attachments ' +
          'and its newest ten comments. The description comes back as text. Read this before commenting on or moving an issue, ' +
          'rather than acting on the summary alone.',
        params: [{ name: 'key', type: 'string' }],
        /* The shape declared above, not a map — see objects(). */
        returnType: 'Issue',
        run: (key) => {
          const named = typeof key === 'string' ? key.trim() : '';
          if (named.length === 0) {
            throw new Error('there is no issue key to open');
          }
          const site = root(this.settings);
          const issue = call(this.settings, {
            path: `/rest/api/2/issue/${encodeURIComponent(named)}`,
          });
          const fields = at(issue, 'fields');
          /*
           * The same shape a search answers — `listed` already reads the three
           * fields a search leaves empty, and here they are actually there.
           */
          return listed(issue, site);
        },
      }),

      new OrknuxFunction({
        name: 'comment',
        description:
          'Adds a comment to an issue. Pass the key (PROJ-123) and what to say, in Jira wiki ' +
          'markup rather than markdown - *bold*, h3. for a heading, {code}...{code}, [text|url] - ' +
          'because markdown arrives with its punctuation showing. Answers the comment\'s id and a url to it.',
        params: [
          { name: 'key', type: 'string' },
          { name: 'text', type: 'string' },
        ],
        returnType: 'Comment',
        run: (key, text) => {
          const named = typeof key === 'string' ? key.trim() : '';
          const said = typeof text === 'string' ? text.trim() : '';
          if (named.length === 0) {
            throw new Error('there is no issue key to comment on');
          }
          if (said.length === 0) {
            throw new Error('there is no comment to add');
          }
          const made = call(this.settings, {
            method: 'POST',
            path: `/rest/api/2/issue/${encodeURIComponent(named)}/comment`,
            body: { body: said },
          });
          return {
            id: at(made, 'id'),
            url: `${root(this.settings)}/browse/${named}?focusedCommentId=${at(made, 'id')}`,
          };
        },
      }),

      new OrknuxFunction({
        name: 'comments',
        description:
          'Reads the comments on an issue, newest first: who wrote each, when, what it says and a link ' +
          'to it. jira_openIssue already carries the newest ten; this is for the rest of a long thread. ' +
          'limit is the page size, 20 if not given and 100 at most; startAt is the nextStartAt the ' +
          'previous page answered, to read further back.',
        params: [
          { name: 'key', type: 'string' },
          { name: 'limit', type: 'number', required: false, default: 20 },
          { name: 'startAt', type: 'number', required: false, default: 0 },
        ],
        returnType: 'Comments',
        run: (key, limit, startAt) => commentsPage(this.settings, key, limit, startAt),
      }),

      new OrknuxFunction({
        name: 'attach',
        description:
          'Attaches a file to an issue. Pass the key (PROJ-123), a filename whose extension says what ' +
          'the bytes are (flow.png), and either a contentKey a tool answered in this session or the ' +
          'bytes as base64 - the key wins where both are given. Answers the attachment and the ' +
          'issue\'s link.',
        params: [
          { name: 'key', type: 'string' },
          { name: 'filename', type: 'string' },
          { name: 'base64', type: 'string', required: false, default: '' },
          { name: 'contentKey', type: 'string', required: false, default: '' },
        ],
        returnType: 'Attached',
        run: (key, filename, base64, contentKey) => {
          if (typeof contentKey === 'string' && contentKey.length > 0) {
            const held = heldUnder(contentKey);
            return attached(this.settings, key, filename, held.contentType, held.base64);
          }
          return attached(this.settings, key, filename, null, typeof base64 === 'string' ? base64 : '');
        },
      }),

      new OrknuxFunction({
        name: 'transition',
        description:
          'Moves an issue to another status - what dragging its card to a new column does. Pass the ' +
          'key (PROJ-123) and the status or transition by name ("In Progress", "Done"), matched ' +
          'whatever the capitals. Which moves are possible depends on where the issue is in its ' +
          'workflow, so a name that is not available now is refused with the list of the ones that ' +
          'are. Answers the status it ended in.',
        params: [
          { name: 'key', type: 'string' },
          { name: 'to', type: 'string' },
        ],
        returnType: 'Moved',
        run: (key, to) => {
          const named = typeof key === 'string' ? key.trim() : '';
          const wanted = typeof to === 'string' ? to.trim().toLowerCase() : '';
          if (named.length === 0) {
            throw new Error('there is no issue key to move');
          }
          if (wanted.length === 0) {
            throw new Error('there is no status to move the issue to');
          }

          /*
           * Asked for by name rather than by id, because an id is a number out
           * of somebody's workflow configuration that nobody knows — and the
           * available moves depend on where the issue currently is, so the
           * list has to be read now rather than assumed.
           */
          const offered = at(
            call(this.settings, { path: `/rest/api/2/issue/${encodeURIComponent(named)}/transitions` }),
            'transitions',
          ) ?? [];
          const found = offered.find((one) => {
            const move = String(at(one, 'name') ?? '').toLowerCase();
            const lands = String(at(at(one, 'to'), 'name') ?? '').toLowerCase();
            return move === wanted || lands === wanted;
          });
          if (found === undefined) {
            const names = offered.map((one) => at(one, 'name')).filter((one) => typeof one === 'string');
            throw new Error(
              names.length === 0
                ? `${named} cannot be moved anywhere from where it is`
                : `${named} cannot be moved to ${to} from where it is: it takes ${names.join(', ')}`,
            );
          }

          call(this.settings, {
            method: 'POST',
            path: `/rest/api/2/issue/${encodeURIComponent(named)}/transitions`,
            body: { transition: { id: at(found, 'id') } },
          });
          return {
            key: named,
            status: at(at(found, 'to'), 'name') ?? at(found, 'name'),
            url: `${root(this.settings)}/browse/${named}`,
          };
        },
      }),

      new OrknuxFunction({
        name: 'assign',
        description:
          'Assigns an issue - to yourself unless told otherwise, which is what "take it" or "assign ' +
          'it to me" means. Pass the key (PROJ-123), and user only to give it to somebody else: a ' +
          'display name, username or email, matched the way the site\'s own picker matches them, or ' +
          '"none" to leave it unassigned. Answers who has it now.',
        params: [
          { name: 'key', type: 'string' },
          { name: 'user', type: 'string', required: false, default: 'me' },
        ],
        returnType: 'Assigned',
        run: (key, user) => {
          const named = typeof key === 'string' ? key.trim() : '';
          if (named.length === 0) {
            throw new Error('there is no issue key to assign');
          }
          const said = typeof user === 'string' && user.trim().length > 0 ? user.trim() : 'me';
          const cloud = isCloud(this.settings);

          /*
           * Yourself is whoever the connection's token is, asked of Jira, and
           * kept whole so the answer can say the name rather than an id.
           */
          let assignee;
          let shown;
          if (/^(none|nobody|unassigned)$/i.test(said)) {
            assignee = cloud ? { accountId: null } : { name: null };
            shown = null;
          } else if (/^(me|myself|self)$/i.test(said)) {
            const me = call(this.settings, { path: '/rest/api/2/myself' });
            assignee = userNamed(this.settings, me);
            shown = at(me, 'displayName') ?? at(me, 'name') ?? at(me, 'accountId');
          } else {
            assignee = userOf(this.settings, said);
            shown = said;
          }

          call(this.settings, {
            method: 'PUT',
            path: `/rest/api/2/issue/${encodeURIComponent(named)}/assignee`,
            body: assignee,
          });
          return { key: named, assignee: shown, url: `${root(this.settings)}/browse/${named}` };
        },
      }),

      new OrknuxFunction({
        name: 'form',
        description:
          'What a new issue in a project has to say: every field on its create form by name, which ' +
          'are required, and the values each choice takes. Pass the project key (PROJ) - or an empty ' +
          'project for the configured one - and the issue type by name ("Task", "Bug", "Story"). Read ' +
          'it when a create was refused for a missing field, or before creating in a project you do ' +
          'not know; createIssue takes the answers in its fields map, keyed by these names.',
        params: [
          { name: 'project', type: 'string' },
          { name: 'type', type: 'string' },
        ],
        returnType: 'Form',
        run: (project, type) => {
          const read = formOf(this.settings, projectOr(this.settings, project), typeOr(type));
          const fields = read.entries.map((one) => one.field);
          return {
            project: read.project,
            type: read.type,
            required: fields.filter((one) => one.required).map((one) => one.name),
            fields: fields,
          };
        },
      }),

      new OrknuxFunction({
        name: 'createIssue',
        description:
          'Raises a new issue. Pass the project key (PROJ) - or an empty project for the configured ' +
          'one - the issue type by name ("Task", "Bug", "Story"), a one-line summary, and the ' +
          'description in Jira wiki markup, not markdown. fields carries anything else the project asks for, keyed by ' +
          'field name as form lists it and valued by label - {"Occurs on": "DEV", "Priority": "High"}; ' +
          'a list takes a list or a comma-separated string; {"Sprint": "Sprint 12"} puts it in a sprint by name. ' +
          'Answers the new issue\'s key and a url. ' +
          'Search first: raising a duplicate of something already open is worse than not raising it.',
        params: [
          { name: 'project', type: 'string' },
          { name: 'type', type: 'string' },
          { name: 'summary', type: 'string' },
          { name: 'description', type: 'string' },
          { name: 'fields', type: 'map', required: false, default: {} },
        ],
        returnType: 'Raised',
        run: (project, type, summary, description, extra) => {
          const said = typeof summary === 'string' ? summary.trim() : '';
          if (said.length === 0) {
            throw new Error('a new issue needs a summary');
          }
          const where = projectOr(this.settings, project);
          const kind = typeOr(type);

          /*
           * The project's own fields first, resolved against its form, so
           * that "Occurs on": "DEV" leaves here as customfield_10123: { id }.
           * The form is only read when there is something to resolve: a
           * create that says nothing extra stays one request.
           */
          const asked = extra !== null && typeof extra === 'object' && Object.keys(extra).length > 0;
          const fields = asked
            ? resolved(this.settings, formOf(this.settings, where, kind), extra, (name) =>
                `the ${where} ${kind} form has no field "${name}"; form("${where}", "${kind}") lists what it has`,
              )
            : {};

          fields.project = { key: where };
          fields.issuetype = { name: kind };
          fields.summary = said;
          if (typeof description === 'string' && description.trim().length > 0) {
            fields.description = description;
          }

          const made = call(this.settings, {
            method: 'POST',
            path: '/rest/api/2/issue',
            body: { fields: fields },
          });
          return {
            key: at(made, 'key'),
            url: `${root(this.settings)}/browse/${at(made, 'key')}`,
          };
        },
      }),

      new OrknuxFunction({
        name: 'updateIssue',
        description:
          'Sets fields on an existing issue. Pass the key (PROJ-123) and a map of what to set, keyed ' +
          'by field name and valued by label, the way createIssue\'s fields is - {"Team": "Checkout", ' +
          '"Priority": "High", "Labels": "a, b"}; a list takes a list or a comma-separated string, and ' +
          'Sprint takes the sprint\'s name or id. ' +
          'Answers the key, the names that were set, and a url. For moving an issue between statuses ' +
          'use transition; for adding to the conversation use comment.',
        params: [
          { name: 'key', type: 'string' },
          { name: 'fields', type: 'map' },
        ],
        returnType: 'Updated',
        run: (key, extra) => {
          const which = typeof key === 'string' ? key.trim() : '';
          if (which.length === 0) {
            throw new Error('no issue key to update');
          }
          if (extra === null || typeof extra !== 'object' || Object.keys(extra).length === 0) {
            throw new Error('nothing to set: fields is empty');
          }

          /*
           * Resolved against this issue's own edit form rather than the
           * project's create form, because what can be edited depends on
           * the issue, its status and the token — and the names the
           * refusal offers are then the ones that would actually work.
           */
          const form = editFormOf(this.settings, which);
          const fields = resolved(this.settings, form, extra, (name) => {
            const offered = form.entries.map((one) => one.field.name).filter((one) => typeof one === 'string');
            return `${which} has no editable field "${name}"; it has ${offered.join(', ')}`;
          });
          call(this.settings, {
            method: 'PUT',
            path: `/rest/api/2/issue/${encodeURIComponent(which)}`,
            body: { fields: fields },
          });
          return {
            key: which,
            changed: Object.keys(fields).map((id) => form.entries.find((one) => one.field.id === id).field.name),
            url: `${root(this.settings)}/browse/${which}`,
          };
        },
      }),

      new OrknuxFunction({
        name: 'link',
        description:
          'Links two issues. Pass the issue the link goes out from (PROJ-123), the relation as a ' +
          'person says it - "depends on", "blocks", "relates to", "duplicates", "is blocked by" - ' +
          'and the issue it points at. The relation is matched against this Jira\'s link types ' +
          'whatever the capitals, and a verb it does not have is refused with the ones it does. ' +
          'Direction is the verb\'s: link(A, "depends on", B) and link(B, "is depended on by", A) ' +
          'make the same link. Answers from, relation and to as Jira spells them.',
        params: [
          { name: 'from', type: 'string' },
          { name: 'relation', type: 'string' },
          { name: 'to', type: 'string' },
        ],
        returnType: 'Linked',
        run: (from, relation, to) => {
          const source = typeof from === 'string' ? from.trim() : '';
          const target = typeof to === 'string' ? to.trim() : '';
          const wanted = typeof relation === 'string' ? relation.trim().toLowerCase() : '';
          if (source.length === 0 || target.length === 0) {
            throw new Error('a link needs two issue keys');
          }
          if (wanted.length === 0) {
            throw new Error('a link needs a relation: "depends on", "blocks", "relates to"');
          }
          if (source.toLowerCase() === target.toLowerCase()) {
            throw new Error(`${source} cannot be linked to itself`);
          }

          /*
           * A link type is a name and two verbs, one per direction: Blocks is
           * "blocks" outward and "is blocked by" inward. The verb the caller
           * said picks both the type and which end `from` is, so the body
           * below is built from Jira's own vocabulary rather than the
           * caller's. Read now rather than assumed, because every Jira has
           * its own set and the names are somebody's configuration.
           */
          const types = at(call(this.settings, { path: '/rest/api/2/issueLinkType' }), 'issueLinkTypes') ?? [];
          const spelled = (one, side) => String(at(one, side) ?? '').toLowerCase();
          let found = types.find((one) => spelled(one, 'outward') === wanted);
          let outward = true;
          if (found === undefined) {
            found = types.find((one) => spelled(one, 'inward') === wanted);
            outward = false;
          }
          if (found === undefined) {
            found = types.find((one) => spelled(one, 'name') === wanted);
            outward = true;
          }
          if (found === undefined) {
            const verbs = types.flatMap((one) => [at(one, 'outward'), at(one, 'inward')]).filter((one) => typeof one === 'string');
            throw new Error(
              verbs.length === 0
                ? 'this Jira has no issue link types'
                : `this Jira has no "${relation}" link; it has ${verbs.join(', ')}`,
            );
          }

          /*
           * Which issue the outward verb belongs to: `from` for an outward
           * verb, `to` for an inward one ("A is blocked by B" is "B blocks A").
           *
           * And then the body names them the other way round, because Jira's
           * create call does: the issue sent as `inwardIssue` is the one the
           * outward verb is said of, the reverse of how a link reads back on
           * an opened issue. Sent the way the read suggests, link(OKO-4447,
           * "split from", OKO-4044) made OKO-4447 "split to" OKO-4044, and
           * nothing the agent held could put it right.
           */
          const [saying, saidOf] = outward ? [source, target] : [target, source];
          call(this.settings, {
            method: 'POST',
            path: '/rest/api/2/issueLink',
            body: {
              type: { name: at(found, 'name') },
              inwardIssue: { key: saying },
              outwardIssue: { key: saidOf },
            },
          });
          return {
            from: source,
            relation: outward ? at(found, 'outward') : at(found, 'inward'),
            to: target,
            url: `${root(this.settings)}/browse/${source}`,
          };
        },
      }),

      new OrknuxFunction({
        name: 'sprints',
        description:
          'The sprints on a project\'s boards: active and future ones by default, or closed too with ' +
          'state = "active,future,closed". Each with its id, name, state, board and dates. To put an issue ' +
          'in a sprint, set its Sprint field with createIssue or updateIssue - by the sprint\'s name or id.',
        params: [
          { name: 'project', type: 'string', required: false, default: '' },
          { name: 'state', type: 'string', required: false, default: 'active,future' },
        ],
        returnType: 'Sprints',
        run: (project, state) => {
          const states = typeof state === 'string' && state.trim().length > 0 ? state.replace(/\s+/g, '') : 'active,future';
          const where = projectOr(this.settings, project);
          return { project: where, sprints: sprintsOf(this.settings, where, states) };
        },
      }),

      new OrknuxFunction({
        name: 'rank',
        description:
          'Moves an issue up or down its board\'s order - what dragging its card does in a backlog or ' +
          'a sprint. Pass the issue (PROJ-123) and one of: before, the issue it should sit directly ' +
          'above; after, the issue it should sit directly below; or topOf, a JQL whose first issue in ' +
          'rank order it should go above - sprint = "Sprint 12" puts it at the top of that sprint, ' +
          'project = PROJ AND sprint is EMPTY at the top of the backlog. Answers where it ended up.',
        params: [
          { name: 'key', type: 'string' },
          { name: 'before', type: 'string', required: false, default: '' },
          { name: 'after', type: 'string', required: false, default: '' },
          { name: 'topOf', type: 'string', required: false, default: '' },
        ],
        returnType: 'Ranked',
        run: (key, before, after, topOf) => {
          const named = typeof key === 'string' ? key.trim() : '';
          const above = typeof before === 'string' ? before.trim() : '';
          const below = typeof after === 'string' ? after.trim() : '';
          const query = typeof topOf === 'string' ? topOf.trim() : '';
          if (named.length === 0) {
            throw new Error('there is no issue key to rank');
          }
          const given = [above, below, query].filter((one) => one.length > 0).length;
          if (given !== 1) {
            throw new Error(
              'rank takes exactly one of before (the issue to sit above), after (the issue to sit below) ' +
                'or topOf (a JQL to go to the top of)',
            );
          }

          /*
           * The top of a list is "above whatever is first in it", which is
           * the only way Jira's rank can be asked for: there is no "top", only
           * before and after another issue. The issue itself is left out of
           * the search, so asking twice is not asking it to go above itself,
           * and the caller's own ORDER BY is dropped for the rank's.
           */
          let target = above;
          if (query.length > 0) {
            const jql = `(${query.replace(/\s+ORDER\s+BY\s+.*$/i, '')}) AND key != ${named} ORDER BY Rank ASC`;
            const found = isCloud(this.settings)
              ? call(this.settings, { method: 'POST', path: '/rest/api/3/search/jql', body: { jql, maxResults: 1, fields: ['summary'] } })
              : call(this.settings, { path: `/rest/api/2/search?jql=${encodeURIComponent(jql)}&maxResults=1&fields=summary` });
            const first = (at(found, 'issues') ?? [])[0];
            if (first === undefined) {
              throw new Error(`nothing else matches ${query}, so there is nothing to go above; ${named} is already at the top of it`);
            }
            target = String(at(first, 'key'));
          }
          if (target.toLowerCase() === named.toLowerCase() || below.toLowerCase() === named.toLowerCase()) {
            throw new Error(`${named} cannot be ranked against itself`);
          }

          /*
           * Jira Software's own API, the same on Cloud and Server. It answers
           * 204 when the move is made and 207 when it is not, with the reason
           * per issue - a 207 is a refusal, not a success, and is read as one.
           */
          const answered = call(this.settings, {
            method: 'PUT',
            path: '/rest/agile/1.0/issue/rank',
            body: target.length > 0 ? { issues: [named], rankBeforeIssue: target } : { issues: [named], rankAfterIssue: below },
          });
          const refused = (at(answered, 'entries') ?? []).flatMap((one) =>
            Number(at(one, 'status')) >= 400 ? at(one, 'errors') ?? [`answered ${at(one, 'status')}`] : [],
          );
          if (refused.length > 0) {
            throw new Error(`Jira did not rank ${named}: ${refused.join('; ')}`);
          }
          return {
            key: named,
            before: target.length > 0 ? target : null,
            after: below.length > 0 ? below : null,
            url: `${root(this.settings)}/browse/${named}`,
          };
        },
      }),

      new OrknuxFunction({
        name: 'groupMembers',
        description:
          'Who is in a Jira group, by the group\'s name - the way a team is usually kept in Jira. ' +
          'Answers each member\'s id (what timeLogged and a user field take), display name, email ' +
          'and whether the account is active.',
        params: [{ name: 'group', type: 'string' }],
        returnType: 'Members',
        run: (group) => {
          const named = typeof group === 'string' ? group.trim() : '';
          if (named.length === 0) {
            throw new Error('no group to list');
          }
          /* Both deployments still take the name here; Cloud also takes a groupId, which nobody knows. */
          const answered = call(this.settings, {
            path: `/rest/api/2/group/member?groupname=${encodeURIComponent(named)}&maxResults=200&includeInactiveUsers=false`,
          });
          return {
            group: named,
            people: (at(answered, 'values') ?? []).map((one) => ({
              id: isCloud(this.settings) ? at(one, 'accountId') : at(one, 'name'),
              name: at(one, 'displayName'),
              email: at(one, 'emailAddress'),
              active: at(one, 'active') !== false,
            })),
          };
        },
      }),

      new OrknuxFunction({
        name: 'userInfo',
        description:
          'Who a Jira user is: their id (what timeLogged and a user field take), display name, ' +
          'username on Server, email where Jira shows it, whether they are active, their time zone ' +
          'and language, the groups they are in, their application access, and a link to their ' +
          'profile. Pass "me" for whoever the connection signs in as, or a display name, a ' +
          'username, an email or an id; a name that matches several people is refused with ' +
          'their names, to pick one.',
        params: [{ name: 'user', type: 'string' }],
        returnType: 'UserInfo',
        run: (user) => {
          const who = typeof user === 'string' ? user.trim() : '';
          if (who.length === 0) {
            throw new Error('no user to look up');
          }
          const cloud = isCloud(this.settings);
          const named = userOf(this.settings, who);
          const by = cloud ? `accountId=${encodeURIComponent(named.accountId)}` : `username=${encodeURIComponent(named.name)}`;
          let found;
          try {
            found = call(this.settings, { path: `/rest/api/2/user?${by}&expand=groups,applicationRoles` });
          } catch (thrown) {
            /*
             * A name the search did not know falls through to "as given", which
             * is right for an id and wrong for a typo - and Jira's 404 says only
             * that the id does not exist, so it is said for what was asked.
             */
            if (/Jira answered 404/.test(thrown.message)) {
              throw new Error(`no Jira user matches "${who}" - by name, username, email or id`);
            }
            throw thrown;
          }
          const items = (field) => {
            const held = at(at(found, field) ?? {}, 'items');
            return Array.isArray(held) ? held.map((one) => at(one, 'name')).filter((one) => typeof one === 'string') : [];
          };
          const id = cloud ? at(found, 'accountId') : at(found, 'name');
          return {
            id: id,
            username: cloud ? null : at(found, 'name'),
            name: at(found, 'displayName'),
            email: at(found, 'emailAddress') ?? null,
            active: at(found, 'active') !== false,
            timeZone: at(found, 'timeZone') ?? null,
            locale: at(found, 'locale') ?? null,
            accountType: cloud ? at(found, 'accountType') ?? null : null,
            groups: items('groups'),
            roles: items('applicationRoles'),
            url: cloud
              ? `${root(this.settings)}/jira/people/${encodeURIComponent(id)}`
              : `${root(this.settings)}/secure/ViewProfile.jspa?name=${encodeURIComponent(id)}`,
          };
        },
      }),

      new OrknuxFunction({
        name: 'timeLogged',
        description:
          'What one person logged in Jira\'s work log, day by day. Pass the user - "me", a display ' +
          'name, a username, an email or an id - and a first and last date as YYYY-MM-DD, inclusive; ' +
          'both empty means last week, Monday to Sunday. Answers the total hours and every day in ' +
          'the range, weekends included, each with its weekday, its hours (0 where nothing was ' +
          'logged) and the entries behind them. For "did they log all their hours", compare each ' +
          'weekday\'s hours against what the team expects.',
        params: [
          { name: 'user', type: 'string' },
          { name: 'from', type: 'string', required: false, default: '' },
          { name: 'to', type: 'string', required: false, default: '' },
        ],
        returnType: 'TimeLogged',
        run: (user, from, to) => {
          const who = typeof user === 'string' ? user.trim() : '';
          if (who.length === 0) {
            throw new Error('no user to read time for');
          }
          const week = previousWeek(new Date());
          const first = dateOr(from, week.from, 'from');
          const last = dateOr(to, week.to, 'to');
          if (first > last) {
            throw new Error(`from (${first}) is after to (${last})`);
          }

          /*
           * Two steps, because that is how Jira keeps it: JQL finds the
           * issues somebody logged on in the range, then each issue's work
           * log is read and only their entries in the range are kept -
           * other people log on the same issues, and the JQL match is by
           * issue, not by entry.
           */
          const resolved = userOf(this.settings, who);
          const id = isCloud(this.settings) ? resolved.accountId : resolved.name;
          const jql =
            `worklogAuthor = "${String(id).replace(/"/g, '\\"')}" AND worklogDate >= "${first}" AND worklogDate <= "${last}"`;
          const issues = everyIssue(this.settings, jql, ['summary']);

          const byDay = new Map();
          for (const issue of issues) {
            const key = at(issue, 'key');
            const logged = call(this.settings, {
              path: `/rest/api/2/issue/${encodeURIComponent(key)}/worklog?startAt=0&maxResults=5000`,
            });
            for (const one of at(logged, 'worklogs') ?? []) {
              const started = at(one, 'started');
              /* The date is the first ten characters: Jira spells started with the logger's own offset. */
              const day = typeof started === 'string' ? started.slice(0, 10) : null;
              if (day === null || day < first || day > last || !loggedBy(this.settings, one, resolved)) {
                continue;
              }
              const seconds = at(one, 'timeSpentSeconds') ?? 0;
              const entries = byDay.get(day) ?? [];
              entries.push({
                key: key,
                summary: at(at(issue, 'fields'), 'summary'),
                hours: Math.round((seconds / 3600) * 100) / 100,
                started: started,
                comment: plainOf(at(one, 'comment')) || null,
                seconds: seconds,
              });
              byDay.set(day, entries);
            }
          }

          /* Every day in the range, in order, so a gap is a day with 0 rather than a day that is missing. */
          const days = [];
          let total = 0;
          for (let at_ = new Date(`${first}T00:00:00Z`); dayOf(at_) <= last; at_ = new Date(at_.getTime() + 86400000)) {
            const date = dayOf(at_);
            const entries = (byDay.get(date) ?? []).sort((a, b) => (a.started < b.started ? -1 : 1));
            const seconds = entries.reduce((sum, one) => sum + one.seconds, 0);
            total += seconds;
            days.push({
              date: date,
              weekday: WEEKDAYS[at_.getUTCDay()],
              hours: Math.round((seconds / 3600) * 100) / 100,
              entries: entries.map(({ seconds: _, ...entry }) => entry),
            });
          }
          return { user: who, from: first, to: last, hours: Math.round((total / 3600) * 100) / 100, days: days };
        },
      }),
      /*
       * A condition rather than a tool, which is why tools() does not front
       * it: what it answers is a yes or a no for a workflow to branch on -
       * "was the bot mentioned in this comment" - and an agent reading a
       * comment can see a mention for itself.
       */
      new OrknuxFunction({
        name: 'isMentioned',
        description:
          'Whether a Jira text - a comment, a description - mentions a user. Jira writes a mention ' +
          'as [~username] on Server and Data Center and as [~accountid:...] on Cloud, and this reads ' +
          'both. The user is "me", a display name, a username, an email or an id; left empty it is ' +
          'the account the Jira connection signs in as, so a condition can ask whether the bot was ' +
          'mentioned.',
        params: [
          { name: 'text', type: 'string' },
          { name: 'user', type: 'string', required: false, default: '' },
        ],
        returnType: 'boolean',
        run: (text, user) => {
          if (typeof text !== 'string' || text.indexOf('[~') === -1) {
            return false;
          }
          const named = typeof user === 'string' ? user.trim() : '';
          /*
           * Looked up rather than compared with what was said, because a
           * mention carries the username or the account id and a person says
           * a display name. A lookup that fails throws: "could not tell" is
           * not "not mentioned", and a condition that quietly answered no the
           * day a token expired would stop a workflow with nobody told.
           */
          const who = userOf(this.settings, named === '' ? 'me' : named);
          const id = isCloud(this.settings) ? at(who, 'accountId') : at(who, 'name');
          if (typeof id !== 'string' || id === '') {
            throw new Error(`could not tell who ${named === '' ? 'this connection signs in as' : named} is in Jira`);
          }
          const wanted = id.toLowerCase();
          /* Every [~...] in the text; an account id may be written with or without its prefix. */
          const found = text.match(/\[~([^\]]+)\]/g) ?? [];
          return found.some((mention) => {
            const said = mention.slice(2, -1).trim().toLowerCase();
            return said === wanted || said === `accountid:${wanted}`;
          });
        },
      }),
    ];
  }
}
