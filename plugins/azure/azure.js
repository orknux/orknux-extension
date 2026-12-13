/*
 * Azure - the subscriptions one service principal can see, read from a
 * workflow or by an agent: what is there (subscriptions, resource groups,
 * resources, Resource Graph's KQL over all of them), whether it is running
 * (virtual machines and their power state, App Services and Function Apps,
 * storage accounts), how it behaves (Azure Monitor metrics), what was done to
 * it (the Activity Log) and what it costs (Cost Management) - and, behind a
 * switch on the connection, the few things somebody on call does about it:
 * start, stop, restart or deallocate a VM, restart an App Service, create or
 * delete a resource group, set tags, and a raw ARM request for the rest.
 *
 * ## Why the REST calls are written by hand
 *
 * The rule in orknux-server is to use a vendor's SDK rather than hand-roll its
 * protocol, and this file is the exception that rule names: a plugin is
 * JavaScript run in GraalJS with no host access, no module loader, no sockets
 * and no Node, and it reaches the network only through `orknux.http`, the
 * door the server hands it under NETWORK_REQUEST and the installation's proxy
 * rules. `@azure/identity` and `@azure/arm-*` assume Node's HTTP stack and
 * cannot run here, so the two things they would do are done below in the
 * narrowest form that works: the OAuth2 client-credentials grant against
 * Microsoft Entra ID, and Azure Resource Manager's REST API, each call with an
 * explicit `api-version` pinned in API_VERSIONS.
 *
 * ## What it will not do
 *
 * Nothing that changes Azure runs unless the connection says changes are
 * allowed - the `allowChanges` field, empty by default - on top of whatever
 * the agent was granted. A workflow calls a plugin function without any agent
 * grant, so the connection is the one switch that holds for both doors.
 * `armRequest` with GET is a read and is not held by it; any other method is.
 *
 * The client secret goes to the token endpoint and nowhere else, and the
 * token it buys goes only to the connection's own ARM host: a `nextLink` or a
 * path naming any other host is refused rather than followed with the token.
 *
 * Licensed under the Apache License, Version 2.0.
 * SPDX-License-Identifier: Apache-2.0
 */

/* ---------------------------------------------------------------- small */

/** A nested field, or null rather than a thrown error on the way down. */
function at(holder, name) {
  if (holder === null || typeof holder !== 'object') return null;
  const held = holder[name];
  return held === undefined ? null : held;
}

/** A path of fields, each step through `at`. */
function dig(holder, ...names) {
  return names.reduce((held, name) => at(held, name), holder);
}

/** Text a caller gave, trimmed, or the empty string. */
function given(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

/** A count a caller gave, held to something sensible. */
function capped(limit, otherwise, most) {
  const asked = Math.trunc(Number(limit));
  return Number.isFinite(asked) && asked > 0 ? Math.min(asked, most) : otherwise;
}

/** Text held to a length, saying where it was cut. */
function clipped(text, most) {
  const held = String(text ?? '');
  return held.length <= most ? held : `${held.slice(0, most)}… (${held.length - most} more characters)`;
}

/** A header, whatever capitals the server handed it over in. */
function headerOf(headers, name) {
  if (headers === null || typeof headers !== 'object') return null;
  const wanted = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === wanted) {
      const value = headers[key];
      return Array.isArray(value) ? String(value[0] ?? '') : String(value ?? '');
    }
  }
  return null;
}

/** The body as JSON, from wherever the answer carried it. */
function jsonOf(answered) {
  if (answered.json !== undefined && answered.json !== null) return answered.json;
  try {
    return JSON.parse(answered.body ?? '');
  } catch {
    return null;
  }
}

const GUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** Every list is capped, and so is how many pages are read to fill it. */
const MOST_ROWS = 1000;
const MOST_PAGES = 50;

/**
 * The api-version each surface is called with - pinned, because ARM refuses a
 * request without one and a version left to float is a shape that changes
 * under the code reading it. All are GA versions current in 2026.
 */
const API_VERSIONS = {
  subscriptions: '2022-12-01',
  resources: '2021-04-01',
  compute: '2024-07-01',
  web: '2023-12-01',
  storage: '2023-05-01',
  metrics: '2018-01-01',
  activityLog: '2015-04-01',
  resourceGraph: '2022-10-01',
  costs: '2023-03-01',
};

/* ------------------------------------------------------- the connection */

/**
 * Where each cloud signs in, by its ARM host. A connection to a sovereign
 * cloud gives that cloud's ARM address as its URL and the authority follows;
 * the `authorityHost` field overrides it for anything not listed.
 */
const AUTHORITIES = {
  'management.azure.com': 'https://login.microsoftonline.com',
  'management.usgovcloudapi.net': 'https://login.microsoftonline.us',
  'management.chinacloudapi.cn': 'https://login.chinacloudapi.cn',
};

const DEFAULT_ARM = 'https://management.azure.com';

/**
 * The connection a call named, checked for what signing in takes.
 *
 * Only a connection of this plugin's own kind crosses with `url`, `secret`
 * and `fields`; anything else arrives as a bare handle, so saying which it was
 * is kinder than a token request to `undefined`.
 */
function azureOf(connection) {
  if (connection === undefined || connection === null || connection === '') {
    throw new Error('no Azure connection was given, and every Azure call needs one');
  }
  if (typeof connection !== 'object' || typeof connection.url !== 'string') {
    throw new Error(
      "the azure argument names a connection that is not an Azure connection of this plugin's kind, " +
        'so its credentials never reached the plugin - pass an Azure connection',
    );
  }
  const fields = connection.fields ?? {};
  const tenant = given(fields.tenantId);
  const client = given(fields.clientId);
  if (tenant.length === 0) throw new Error("the Azure connection has no tenant id - set Tenant ID on the connection to the directory's id (a GUID) or its domain");
  if (!GUID.test(tenant) && !/^[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(tenant)) {
    throw new Error(`the Azure connection's tenant id ${tenant} is neither a GUID nor a domain such as contoso.onmicrosoft.com`);
  }
  if (client.length === 0) throw new Error("the Azure connection has no client id - set Client ID on the connection to the app registration's application (client) id");
  if (!GUID.test(client)) throw new Error(`the Azure connection's client id ${client} is not a GUID - it is the app registration's Application (client) ID`);
  if (typeof connection.secret !== 'string' || connection.secret.length === 0) {
    throw new Error("the Azure connection has no client secret - store the service principal's secret as the connection's secret");
  }
  return connection;
}

/**
 * ARM's root for this connection, without a trailing slash - refused unless it
 * is https to a plain host, because the bearer token goes wherever it points.
 */
function armRoot(connection) {
  const url = given(connection.url).replace(/\/+$/, '');
  const root = url.length === 0 ? DEFAULT_ARM : url;
  const origin = originOf(root);
  if (origin === null || origin.scheme !== 'https') {
    throw new Error(`the Azure connection's URL ${root} should be an https address with a plain host, as https://management.azure.com`);
  }
  return root;
}

/**
 * An address's scheme, host and port, or null where its authority is anything
 * but a plain host name and an optional port. There is no URL class in the
 * sandbox, and reading less strictly than the server's HTTP client is how a
 * token leaks: `https://management.azure.com:x@evil.example/` reads as the ARM
 * host up to its first colon, while the client sends it to evil.example with
 * `management.azure.com:x` as its user. So userinfo, IP literals, percent
 * escapes and anything else unusual are refused rather than interpreted.
 */
function originOf(address) {
  const found = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)/.exec(String(address));
  if (found === null) return null;
  const parts = /^([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*)(?::(\d{1,5}))?$/.exec(found[2]);
  if (parts === null) return null;
  const scheme = found[1].toLowerCase();
  const port = parts[2] !== undefined ? Number(parts[2]) : scheme === 'https' ? 443 : scheme === 'http' ? 80 : null;
  return { scheme, host: parts[1].toLowerCase(), port };
}

/** The scheme and authority of an address as written, for saying where something would have gone. */
function originText(address) {
  const found = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*/.exec(String(address));
  return found === null ? String(address) : found[0];
}

/** Whether an address is https to exactly this connection's ARM host and port - the only place its token may go. */
function onArm(connection, address) {
  const root = originOf(armRoot(connection));
  const there = originOf(address);
  return there !== null && there.scheme === 'https' && there.host === root.host && there.port === root.port;
}

/** Where this connection signs in. */
function authorityOf(connection) {
  const said = given(dig(connection, 'fields', 'authorityHost')).replace(/\/+$/, '');
  if (said.length > 0) {
    if (!/^https:\/\/[^\s/]+$/i.test(said)) throw new Error(`the Azure connection's authority host ${said} should be an https address with no path, as https://login.microsoftonline.com`);
    return said;
  }
  const known = AUTHORITIES[originOf(armRoot(connection)).host];
  if (known === undefined) {
    throw new Error(
      `${armRoot(connection)} is not an ARM address this plugin knows the sign-in for - set Authority host on the connection ` +
        "to that cloud's Entra ID address, or leave the URL as https://management.azure.com",
    );
  }
  return known;
}

/** Whether changes may be made through this connection. */
function changesAllowed(connection) {
  return ['yes', 'true', 'on', '1'].includes(given(dig(connection, 'fields', 'allowChanges')).toLowerCase());
}

/** Refuses a change before anything is sent, saying where the switch is. */
function mayChange(connection, what) {
  if (!changesAllowed(connection)) {
    throw new Error(
      `${what} changes Azure, and this Azure connection does not allow changes - nothing was sent. ` +
        'Whoever administers the connection sets its "Changes allowed" field to yes to let changing calls through it.',
    );
  }
}

/* ------------------------------------------------------------ signing in */

/**
 * Tokens held for the rest of this call. A plugin's sandbox is made fresh for
 * each call, so this saves a token request per ARM request within one call -
 * a listing that pages ten times signs in once - and cannot outlive it: there
 * is nowhere a plugin may keep a credential between calls that a model could
 * not read, so it keeps none.
 */
const TOKENS = new Map();

/** What Entra ID's AADSTS codes mean for whoever set the connection up. */
const SIGN_IN_HINTS = {
  AADSTS7000215: 'the client secret is wrong - store the secret\'s Value, not its Secret ID',
  AADSTS7000222: 'the client secret has expired - make a new one under the app registration\'s Certificates & secrets',
  AADSTS700016: 'no application with that client id exists in that tenant - check Client ID and Tenant ID belong together',
  AADSTS90002: 'there is no such tenant - check Tenant ID',
  AADSTS900023: 'the tenant id is not a valid one - check Tenant ID',
  AADSTS500011: 'the ARM resource was not found in that tenant - check the connection URL is the cloud\'s ARM address',
  AADSTS7000112: 'the application is disabled',
  AADSTS53003: 'a Conditional Access policy blocked the sign-in',
};

/** A bearer token for this connection's ARM, from the cache or Entra ID. */
function tokenFor(connection) {
  const authority = authorityOf(connection);
  const tenant = given(connection.fields.tenantId);
  const client = given(connection.fields.clientId);
  const scope = `${armRoot(connection)}/.default`;
  const key = `${authority}|${tenant}|${client}|${scope}`;
  const held = TOKENS.get(key);
  if (held !== undefined && Date.now() < held.until) return held.token;

  const form = [
    ['grant_type', 'client_credentials'],
    ['client_id', client],
    ['client_secret', connection.secret],
    ['scope', scope],
  ]
    .map(([name, value]) => `${name}=${encodeURIComponent(value)}`)
    .join('&');
  const where = `${authority}/${encodeURIComponent(tenant)}/oauth2/v2.0/token`;
  const answered = orknux.http.request({
    url: where,
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: form,
  });
  if (answered.error !== undefined) {
    throw new Error(`could not reach Entra ID at ${authority} to sign in: ${answered.error} - the installation's proxy rules have to allow it as well as ARM`);
  }
  const json = jsonOf(answered);
  if (answered.status === 429) throw throttled(answered, 'Entra ID');
  if (answered.status >= 400 || typeof at(json, 'access_token') !== 'string') {
    const code = String(at(json, 'error_codes') !== null ? `AADSTS${at(json, 'error_codes')[0]}` : '');
    const said = String(at(json, 'error_description') ?? at(json, 'error') ?? '').split(/\r?\n/)[0].replace(/\s*Trace ID:.*$/, '');
    const hint = SIGN_IN_HINTS[code];
    throw new Error(
      `Entra ID refused to sign the service principal in (${answered.status})` +
        (hint === undefined ? '' : `: ${hint}`) +
        (said.length > 0 ? ` - it said: ${clipped(said, 400)}` : ''),
    );
  }
  const lasts = Number(at(json, 'expires_in') ?? 3600);
  // Five minutes short of the expiry, so a token is never sent in its last seconds.
  const until = Date.now() + Math.max(60, (Number.isFinite(lasts) ? lasts : 3600) - 300) * 1000;
  TOKENS.set(key, { token: at(json, 'access_token'), until });
  return at(json, 'access_token');
}

/* ------------------------------------------------------------------ ARM */

/**
 * A 429 said as one, with how long Azure asked to be left alone.
 *
 * The sandbox has no way to wait - a plugin call has a wall clock, and a sleep
 * inside it spends that clock - so the call fails here, and the server, which
 * reads the same Retry-After off the response on its way through the door,
 * waits outside the sandbox and calls again where the wait is short enough.
 */
function throttled(answered, who) {
  const after = headerOf(answered.headers, 'retry-after');
  const seconds = after !== null && /^\d+$/.test(after.trim()) ? Number(after.trim()) : null;
  return Object.assign(
    new Error(
      `${who} is throttling these requests (429)` +
        (seconds !== null ? ` and asks to wait ${seconds} seconds before the next` : after !== null ? ` until ${after}` : '') +
        ' - nothing was changed by the refused request; ask again after that',
    ),
    { status: 429, retryAfter: seconds },
  );
}

/** What ARM's error codes mean for whoever reads the failure. */
const ARM_HINTS = {
  AuthorizationFailed:
    'the service principal has no role that allows this here - Reader is enough to read, Contributor (or a narrower role) is needed to change',
  LinkedAuthorizationFailed: 'the service principal may change this resource but not one it refers to',
  SubscriptionNotFound: 'the service principal cannot see that subscription - listSubscriptions says which it can',
  InvalidSubscriptionId: 'that is not a subscription id - listSubscriptions says which there are',
  ResourceGroupNotFound: 'listResourceGroups says which groups there are',
  ResourceNotFound: 'check the name and the resource group - listResources finds it',
  MissingSubscriptionRegistration: 'the subscription has not registered that resource provider',
  InvalidAuthenticationToken: 'the token was not accepted for this cloud - check the connection URL is the cloud\'s ARM address',
  ExpiredAuthenticationToken: 'the token expired - call again',
  ScopeLocked: 'a lock on the resource or its group forbids this change',
  Conflict: 'the resource is busy with another operation - wait and ask again',
  OperationNotAllowed: 'Azure does not allow this operation in the resource\'s current state',
};

/** Why ARM refused a request, readably. */
function armRefusal(answered, method, path) {
  const json = jsonOf(answered);
  const error = at(json, 'error') ?? json;
  const code = given(at(error, 'code'));
  const message = given(at(error, 'message'));
  const details = Array.isArray(at(error, 'details'))
    ? at(error, 'details')
        .slice(0, 3)
        .map((one) => `${given(at(one, 'code'))}${given(at(one, 'message')).length > 0 ? `: ${given(at(one, 'message'))}` : ''}`)
        .filter((one) => one.length > 0)
    : [];
  const text = String(answered.body ?? '').trim();
  const said =
    message.length > 0
      ? `${code.length > 0 ? `${code}: ` : ''}${clipped(message, 600)}`
      : text.length > 0 && !text.startsWith('<')
        ? clipped(text, 300)
        : '';
  const hint = ARM_HINTS[code];
  return Object.assign(
    new Error(
      `Azure answered ${answered.status}${said.length > 0 ? ` - ${said}` : ''}` +
        (details.length > 0 ? ` (${details.join('; ')})` : '') +
        (hint === undefined ? '' : ` - ${hint}`) +
        ` [${method} ${path}]`,
    ),
    { status: answered.status, code: code.length > 0 ? code : null },
  );
}

/**
 * The address a request goes to: a path on the connection's ARM with the
 * api-version and query added, or an address ARM handed back - a nextLink, an
 * operation to poll - which must be on that same host, because the token
 * goes with it.
 */
function addressOf(connection, asked) {
  const root = armRoot(connection);
  if (/^https?:\/\//i.test(asked.path)) {
    if (!onArm(connection, asked.path)) {
      throw new Error(`${originText(asked.path)} is not this connection's ARM host (${originText(root)}), so the token is not sent there`);
    }
    return asked.path;
  }
  const query = Object.assign({}, asked.apiVersion === undefined ? {} : { 'api-version': asked.apiVersion }, asked.query ?? {});
  const parts = Object.keys(query)
    .filter((key) => given(query[key]).length > 0)
    .map((key) => `${encodeURIComponent(key).replace(/^%24/, '$')}=${encodeURIComponent(String(query[key]))}`);
  return `${root}${asked.path}${parts.length === 0 ? '' : (asked.path.includes('?') ? '&' : '?') + parts.join('&')}`;
}

/**
 * One request to ARM, answered as `{status, json, headers}` or thrown in words.
 *
 * `allow` names statuses that are answers rather than failures - a 404 where
 * the question was whether something exists.
 */
function arm(connection, asked) {
  const method = asked.method ?? 'GET';
  const where = addressOf(connection, asked);
  const token = tokenFor(connection);
  const answered = orknux.http.request({
    url: where,
    method,
    headers: Object.assign(
      { authorization: `Bearer ${token}`, accept: 'application/json' },
      asked.body === undefined ? {} : { 'content-type': 'application/json' },
    ),
    ...(asked.body === undefined ? {} : { body: asked.body }),
  });
  const path = where.replace(/^https?:\/\/[^/]+/i, '').split('?')[0];
  if (answered.error !== undefined) {
    throw new Error(`could not reach Azure at ${originText(where)}: ${answered.error} - the installation's proxy rules have to allow it`);
  }
  if (answered.status === 429) throw throttled(answered, 'Azure Resource Manager');
  if (answered.status >= 400 && !(asked.allow ?? []).includes(answered.status)) {
    throw armRefusal(answered, method, path);
  }
  return { status: answered.status, json: jsonOf(answered), headers: answered.headers ?? {} };
}

/**
 * Every item of an ARM list, following `nextLink` until `most` are held or
 * MOST_PAGES were read - and saying which, so a cut list is never read as all.
 */
function paged(connection, first, most) {
  const items = [];
  let next = null;
  let pages = 0;
  let answered = arm(connection, first);
  for (;;) {
    pages += 1;
    const value = at(answered.json, 'value');
    if (Array.isArray(value)) items.push(...value);
    next = given(at(answered.json, 'nextLink'));
    if (next.length === 0 || items.length >= most || pages >= MOST_PAGES) break;
    answered = arm(connection, { method: first.method, path: next, body: first.body });
  }
  return { items: items.slice(0, most), cut: items.length > most || next.length > 0 };
}

/** What a list answers beside its rows: whether it was cut, and a sentence saying so. */
function cutNote(cut, shown, what, how) {
  return cut ? { cut: true, note: `only the first ${shown} ${what} are listed - ${how}` } : { cut: false };
}

/* --------------------------------------------------------- ids and names */

/**
 * The subscription a call meant: the one given, by id or by display name, or
 * the connection's default.
 */
function subscriptionOf(connection, wanted) {
  const asked = given(wanted).replace(/^\/?subscriptions\//i, '');
  const chosen = asked.length > 0 ? asked : given(dig(connection, 'fields', 'subscriptionId'));
  if (chosen.length === 0) {
    throw new Error('which subscription? pass its id or name, or set a default subscription on the Azure connection - listSubscriptions says which there are');
  }
  if (GUID.test(chosen)) return chosen.toLowerCase();
  const all = paged(connection, { path: '/subscriptions', apiVersion: API_VERSIONS.subscriptions }, MOST_ROWS).items;
  const found = all.filter((one) => given(at(one, 'displayName')).toLowerCase() === chosen.toLowerCase());
  if (found.length === 1) return given(at(found[0], 'subscriptionId'));
  if (found.length > 1) throw new Error(`more than one subscription is named ${chosen} - pass its id: ${found.map((one) => at(one, 'subscriptionId')).join(', ')}`);
  throw new Error(
    `the service principal sees no subscription named ${chosen} - the ones it sees are ${all.map((one) => `${at(one, 'displayName')} (${at(one, 'subscriptionId')})`).join(', ') || 'none'}`,
  );
}

/** A resource group's name, checked against what Azure allows in one. */
function groupNameOf(value, required) {
  const name = given(value);
  if (name.length === 0) {
    if (required) throw new Error('which resource group? pass its name - listResourceGroups says which there are');
    return '';
  }
  if (!/^[-\w.()]{1,90}$/u.test(name) || name.endsWith('.')) {
    throw new Error(`${name} is not a resource group name - up to 90 letters, digits, underscores, hyphens, periods and parentheses, not ending in a period`);
  }
  return name;
}

/** A plain resource name to put in a path: no slashes, nothing that would step out of it. */
function plainNameOf(value, what) {
  const name = given(value);
  if (name.length === 0) throw new Error(`which ${what}? pass its name`);
  if (/[/?#\\]/.test(name) || name === '.' || name === '..') throw new Error(`${name} is not a ${what} name`);
  return name;
}

/**
 * A full resource id, as ARM spells one: starting at /subscriptions or
 * /providers, with no query, fragment or step back in it.
 */
function resourceIdOf(value) {
  let id = given(value);
  if (id.length === 0) throw new Error('which resource? pass its full id, as /subscriptions/<id>/resourceGroups/<group>/providers/<namespace>/<type>/<name>');
  if (!id.startsWith('/')) id = `/${id}`;
  id = id.replace(/\/+$/, '');
  if (!/^\/(subscriptions|providers)\//i.test(id)) {
    throw new Error(`${id} is not a resource id - one starts /subscriptions/<id>/... (listResources and queryResourceGraph answer ids)`);
  }
  if (/[?#\\]/.test(id) || id.split('/').some((part) => part === '.' || part === '..')) {
    throw new Error(`${id} is not a resource id`);
  }
  return id;
}

/** What a resource id says about where it is. */
function partsOf(id) {
  const steps = id.split('/').slice(1);
  const after = (name) => {
    const index = steps.findIndex((step) => step.toLowerCase() === name);
    return index >= 0 && index + 1 < steps.length ? steps[index + 1] : null;
  };
  const provider = steps.map((step) => step.toLowerCase()).lastIndexOf('providers');
  let namespace = null;
  let type = null;
  let name = null;
  if (provider >= 0 && provider + 1 < steps.length) {
    namespace = steps[provider + 1];
    const rest = steps.slice(provider + 2);
    const types = rest.filter((_, index) => index % 2 === 0);
    type = types.length > 0 ? types.join('/') : null;
    name = rest.length >= 2 && rest.length % 2 === 0 ? rest[rest.length - 1] : null;
  }
  return { subscription: after('subscriptions'), resourceGroup: after('resourcegroups'), namespace, type, name };
}

/** Tags written `name` or `name=value`, as a filter. */
function tagFilterOf(value) {
  const said = given(value);
  if (said.length === 0) return null;
  const split = said.indexOf('=');
  const name = (split < 0 ? said : said.slice(0, split)).trim();
  const tagValue = split < 0 ? null : said.slice(split + 1).trim();
  if (name.length === 0) throw new Error(`${said} is not a tag filter - write it as name or name=value`);
  return { name, value: tagValue };
}

/** An OData string literal: single quotes doubled. */
function literal(text) {
  return `'${String(text).replace(/'/g, "''")}'`;
}

/** Whether a resource's tags carry the filter. */
function tagged(tags, filter) {
  if (filter === null) return true;
  const held = tags ?? {};
  const key = Object.keys(held).find((one) => one.toLowerCase() === filter.name.toLowerCase());
  if (key === undefined) return false;
  return filter.value === null || String(held[key]).toLowerCase() === filter.value.toLowerCase();
}

/** Tags given as a map of strings. */
function tagsOf(value, what) {
  if (value === undefined || value === null || value === '') return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error(`${what} is a map of tag names to values, as {"env": "prod"}`);
  const tags = {};
  for (const key of Object.keys(value)) {
    const name = key.trim();
    if (name.length === 0 || name.length > 512 || /[<>%&\\?/]/.test(name)) throw new Error(`${key} is not a tag name Azure takes - up to 512 characters, none of < > % & \\ ? /`);
    const said = value[key] === null || value[key] === undefined ? '' : String(value[key]);
    if (said.length > 256) throw new Error(`the value of tag ${name} is longer than the 256 characters Azure takes`);
    tags[name] = said;
  }
  if (Object.keys(tags).length > 50) throw new Error('Azure takes at most 50 tags on one resource');
  return tags;
}

/* ------------------------------------------------------------- the reads */

function subscriptionsListed(azure) {
  const connection = azureOf(azure);
  const listed = paged(connection, { path: '/subscriptions', apiVersion: API_VERSIONS.subscriptions }, MOST_ROWS);
  const fallback = given(dig(connection, 'fields', 'subscriptionId')).toLowerCase();
  const subscriptions = listed.items
    .map((one) => ({
      id: at(one, 'subscriptionId'),
      name: at(one, 'displayName'),
      state: at(one, 'state'),
      tenantId: at(one, 'tenantId'),
      isDefault: String(at(one, 'subscriptionId') ?? '').toLowerCase() === fallback,
    }))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
  return {
    subscriptions,
    total: subscriptions.length,
    defaultSubscription: fallback.length > 0 ? fallback : null,
    ...(subscriptions.length === 0
      ? { note: 'the service principal can see no subscription - give it a role (Reader at least) on one, as the connection guide says' }
      : {}),
  };
}

function groupsListed(azure, subscription, tag, limit) {
  const connection = azureOf(azure);
  const id = subscriptionOf(connection, subscription);
  const filter = tagFilterOf(tag);
  const most = capped(limit, 200, MOST_ROWS);
  const listed = paged(
    connection,
    {
      path: `/subscriptions/${id}/resourcegroups`,
      apiVersion: API_VERSIONS.resources,
      query: filter === null ? {} : { $filter: `tagName eq ${literal(filter.name)}${filter.value === null ? '' : ` and tagValue eq ${literal(filter.value)}`}` },
    },
    most,
  );
  const groups = listed.items.map((one) => ({
    name: at(one, 'name'),
    location: at(one, 'location'),
    provisioningState: dig(one, 'properties', 'provisioningState'),
    managedBy: at(one, 'managedBy'),
    tags: at(one, 'tags') ?? {},
    id: at(one, 'id'),
  }));
  return { subscription: id, groups, shown: groups.length, ...cutNote(listed.cut, groups.length, 'resource groups', 'narrow by tag, or raise limit') };
}

function resourcesListed(azure, subscription, resourceGroup, type, tag, limit) {
  const connection = azureOf(azure);
  const id = subscriptionOf(connection, subscription);
  const group = groupNameOf(resourceGroup, false);
  const kind = given(type);
  if (kind.length > 0 && !/^[A-Za-z0-9.]+\/[A-Za-z0-9/]+$/.test(kind)) {
    throw new Error(`${kind} is not a resource type - write it as namespace/type, as Microsoft.Compute/virtualMachines`);
  }
  const filter = tagFilterOf(tag);
  const most = capped(limit, 200, MOST_ROWS);
  /*
   * ARM will not combine a tag filter with any other, so the type is asked of
   * ARM and the tag is checked here when both are given.
   */
  const odata =
    kind.length > 0
      ? `resourceType eq ${literal(kind)}`
      : filter !== null
        ? `tagName eq ${literal(filter.name)}${filter.value === null ? '' : ` and tagValue eq ${literal(filter.value)}`}`
        : '';
  const scope = group.length > 0 ? `/subscriptions/${id}/resourceGroups/${encodeURIComponent(group)}` : `/subscriptions/${id}`;
  const listed = paged(
    connection,
    { path: `${scope}/resources`, apiVersion: API_VERSIONS.resources, query: odata.length > 0 ? { $filter: odata } : {} },
    kind.length > 0 && filter !== null ? MOST_ROWS : most,
  );
  const resources = listed.items
    .filter((one) => kind.length === 0 || tagged(at(one, 'tags'), filter))
    .slice(0, most)
    .map((one) => ({
      name: at(one, 'name'),
      type: at(one, 'type'),
      resourceGroup: partsOf(String(at(one, 'id') ?? '')).resourceGroup,
      location: at(one, 'location'),
      kind: at(one, 'kind'),
      sku: dig(one, 'sku', 'name'),
      tags: at(one, 'tags') ?? {},
      id: at(one, 'id'),
    }));
  return {
    subscription: id,
    resourceGroup: group.length > 0 ? group : null,
    resources,
    shown: resources.length,
    ...cutNote(listed.cut, resources.length, 'resources', 'narrow by resource group, type or tag, raise limit, or count with queryResourceGraph'),
  };
}

/**
 * The api-version to read a resource with, asked of its provider: the newest
 * that is not a preview, since ARM refuses a GET whose version the type does
 * not serve and no single version serves every type.
 */
function apiVersionFor(connection, id) {
  const parts = partsOf(id);
  if (parts.namespace === null || parts.type === null) {
    // A subscription or a resource group, which are ARM's own.
    return parts.resourceGroup !== null ? API_VERSIONS.resources : API_VERSIONS.subscriptions;
  }
  const where = parts.subscription !== null
    ? `/subscriptions/${parts.subscription}/providers/${encodeURIComponent(parts.namespace)}`
    : `/providers/${encodeURIComponent(parts.namespace)}`;
  const provider = arm(connection, { path: where, apiVersion: API_VERSIONS.resources }).json;
  const entry = (at(provider, 'resourceTypes') ?? []).find(
    (one) => given(at(one, 'resourceType')).toLowerCase() === parts.type.toLowerCase(),
  );
  if (entry === undefined) {
    throw new Error(`${parts.namespace} has no resource type ${parts.type} - check the id, or pass apiVersion`);
  }
  const versions = (at(entry, 'apiVersions') ?? []).map(String).sort().reverse();
  const stable = versions.find((one) => !/preview/i.test(one)) ?? versions[0];
  if (stable === undefined) throw new Error(`${parts.namespace}/${parts.type} lists no api-version - pass apiVersion`);
  return stable;
}

function resourceRead(azure, resourceId, apiVersion) {
  const connection = azureOf(azure);
  const id = resourceIdOf(resourceId);
  const version = given(apiVersion).length > 0 ? given(apiVersion) : apiVersionFor(connection, id);
  if (!/^\d{4}-\d{2}-\d{2}(-[A-Za-z]+)?$/.test(version)) throw new Error(`${version} is not an api-version - they look like 2024-07-01`);
  const read = arm(connection, { path: id, apiVersion: version }).json;
  return { apiVersion: version, resource: read };
}

/** A VM's power state and provisioning state, out of its instance view's statuses. */
function statesOf(statuses) {
  const codes = (statuses ?? []).map((one) => given(at(one, 'code')));
  const power = codes.find((code) => code.startsWith('PowerState/'));
  const provisioning = codes.find((code) => code.startsWith('ProvisioningState/'));
  return {
    powerState: power === undefined ? null : power.slice('PowerState/'.length),
    provisioningState: provisioning === undefined ? null : provisioning.slice('ProvisioningState/'.length),
  };
}

function vmsListed(azure, subscription, resourceGroup, limit) {
  const connection = azureOf(azure);
  const id = subscriptionOf(connection, subscription);
  const group = groupNameOf(resourceGroup, false);
  const most = capped(limit, 200, MOST_ROWS);
  /*
   * Subscription-wide, statusOnly answers each VM's instance view statuses
   * with it. One group's List takes no such switch: its $expand=instanceView
   * is allowed only beside a $filter, which names a scale set, so a group's
   * VMs are listed bare and each one's instance view asked for after.
   */
  const listed = paged(
    connection,
    group.length > 0
      ? { path: `/subscriptions/${id}/resourceGroups/${encodeURIComponent(group)}/providers/Microsoft.Compute/virtualMachines`, apiVersion: API_VERSIONS.compute }
      : { path: `/subscriptions/${id}/providers/Microsoft.Compute/virtualMachines`, apiVersion: API_VERSIONS.compute, query: { statusOnly: 'true' } },
    most,
  );
  const machines = listed.items.map((one) => {
    const statuses = group.length > 0
      ? at(arm(connection, { path: `${at(one, 'id')}/instanceView`, apiVersion: API_VERSIONS.compute }).json, 'statuses')
      : dig(one, 'properties', 'instanceView', 'statuses');
    const states = statesOf(statuses);
    return {
      name: at(one, 'name'),
      resourceGroup: partsOf(String(at(one, 'id') ?? '')).resourceGroup,
      location: at(one, 'location'),
      size: dig(one, 'properties', 'hardwareProfile', 'vmSize'),
      os: dig(one, 'properties', 'storageProfile', 'osDisk', 'osType'),
      powerState: states.powerState,
      provisioningState: states.provisioningState ?? dig(one, 'properties', 'provisioningState'),
      zones: at(one, 'zones') ?? [],
      tags: at(one, 'tags') ?? {},
      id: at(one, 'id'),
    };
  });
  const running = machines.filter((one) => one.powerState === 'running').length;
  return {
    subscription: id,
    resourceGroup: group.length > 0 ? group : null,
    machines,
    shown: machines.length,
    running,
    ...cutNote(listed.cut, machines.length, 'virtual machines', 'narrow by resource group, or raise limit'),
  };
}

/**
 * The resource a call means, of one type: a full id, or a name - with its
 * group, or found by listing the subscription when the group is left out.
 */
function located(connection, value, resourceGroup, subscription, provider, what) {
  const said = given(value);
  if (said.startsWith('/')) {
    const id = resourceIdOf(said);
    const parts = partsOf(id);
    if (`${parts.namespace}/${parts.type}`.toLowerCase() !== provider.toLowerCase()) {
      throw new Error(`${id} is not a ${what} - it is a ${parts.namespace}/${parts.type}`);
    }
    return { id, name: parts.name, resourceGroup: parts.resourceGroup, subscription: parts.subscription };
  }
  const name = plainNameOf(said, what);
  const sub = subscriptionOf(connection, subscription);
  let group = groupNameOf(resourceGroup, false);
  if (group.length === 0) {
    const found = paged(
      connection,
      /*
       * Narrowed by name on ARM's side, so a subscription holding more than a
       * page cap of these still finds the one asked for. substringof with
       * resourceType is a combination the Resources List documents; an exact
       * name eq beside it is not, so the exact match is made here.
       */
      { path: `/subscriptions/${sub}/resources`, apiVersion: API_VERSIONS.resources, query: { $filter: `substringof(${literal(name)}, name) and resourceType eq ${literal(provider)}` } },
      MOST_ROWS,
    ).items.filter((one) => given(at(one, 'name')).toLowerCase() === name.toLowerCase());
    if (found.length === 0) throw new Error(`there is no ${what} named ${name} in subscription ${sub}`);
    if (found.length > 1) {
      throw new Error(`more than one ${what} is named ${name} - pass resourceGroup, one of ${found.map((one) => partsOf(String(at(one, 'id'))).resourceGroup).join(', ')}`);
    }
    group = partsOf(String(at(found[0], 'id'))).resourceGroup;
  }
  return {
    id: `/subscriptions/${sub}/resourceGroups/${encodeURIComponent(group)}/providers/${provider}/${encodeURIComponent(name)}`,
    name,
    resourceGroup: group,
    subscription: sub,
  };
}

function vmStatus(azure, vm, resourceGroup, subscription) {
  const connection = azureOf(azure);
  const where = located(connection, vm, resourceGroup, subscription, 'Microsoft.Compute/virtualMachines', 'virtual machine');
  const view = arm(connection, { path: `${where.id}/instanceView`, apiVersion: API_VERSIONS.compute }).json;
  const statuses = (at(view, 'statuses') ?? []).map((one) => ({
    code: at(one, 'code'),
    level: at(one, 'level'),
    displayStatus: at(one, 'displayStatus'),
    message: at(one, 'message') === null ? null : clipped(at(one, 'message'), 500),
    time: at(one, 'time'),
  }));
  const states = statesOf(at(view, 'statuses'));
  return {
    name: where.name,
    resourceGroup: where.resourceGroup,
    id: where.id,
    powerState: states.powerState,
    provisioningState: states.provisioningState,
    computerName: at(view, 'computerName'),
    osName: at(view, 'osName'),
    osVersion: at(view, 'osVersion'),
    hyperVGeneration: at(view, 'hyperVGeneration'),
    statuses,
    vmAgent: at(view, 'vmAgent') === null ? null : {
      version: dig(view, 'vmAgent', 'vmAgentVersion'),
      statuses: (dig(view, 'vmAgent', 'statuses') ?? []).map((one) => at(one, 'displayStatus')),
    },
    disks: (at(view, 'disks') ?? []).map((one) => ({ name: at(one, 'name'), statuses: (at(one, 'statuses') ?? []).map((s) => at(s, 'displayStatus')) })),
    extensions: (at(view, 'extensions') ?? []).map((one) => ({
      name: at(one, 'name'),
      type: at(one, 'type'),
      statuses: (at(one, 'statuses') ?? []).map((s) => at(s, 'displayStatus')),
    })),
    maintenance: at(view, 'maintenanceRedeployStatus'),
  };
}

function webAppsListed(azure, subscription, resourceGroup, kind, limit) {
  const connection = azureOf(azure);
  const id = subscriptionOf(connection, subscription);
  const group = groupNameOf(resourceGroup, false);
  const wanted = given(kind).toLowerCase();
  if (!['', 'web', 'function', 'functions'].includes(wanted)) throw new Error(`${kind} is not a kind this takes - it takes web, function, or nothing for both`);
  const most = capped(limit, 200, MOST_ROWS);
  const scope = group.length > 0 ? `/subscriptions/${id}/resourceGroups/${encodeURIComponent(group)}` : `/subscriptions/${id}`;
  const listed = paged(connection, { path: `${scope}/providers/Microsoft.Web/sites`, apiVersion: API_VERSIONS.web }, wanted.length > 0 ? MOST_ROWS : most);
  const apps = listed.items
    .map((one) => {
      const kinds = given(at(one, 'kind')).toLowerCase();
      return {
        name: at(one, 'name'),
        resourceGroup: dig(one, 'properties', 'resourceGroup') ?? partsOf(String(at(one, 'id') ?? '')).resourceGroup,
        kind: at(one, 'kind'),
        isFunctionApp: kinds.includes('functionapp'),
        state: dig(one, 'properties', 'state'),
        availability: dig(one, 'properties', 'availabilityState'),
        defaultHostName: dig(one, 'properties', 'defaultHostName'),
        hostNames: dig(one, 'properties', 'enabledHostNames') ?? [],
        location: at(one, 'location'),
        plan: partsOf(String(dig(one, 'properties', 'serverFarmId') ?? '')).name,
        httpsOnly: dig(one, 'properties', 'httpsOnly'),
        tags: at(one, 'tags') ?? {},
        id: at(one, 'id'),
      };
    })
    .filter((one) => wanted === '' || (wanted === 'web' ? !one.isFunctionApp : one.isFunctionApp))
    .slice(0, most);
  return {
    subscription: id,
    resourceGroup: group.length > 0 ? group : null,
    apps,
    shown: apps.length,
    stopped: apps.filter((one) => given(one.state).toLowerCase() !== 'running').length,
    ...cutNote(listed.cut, apps.length, 'apps', 'narrow by resource group, or raise limit'),
  };
}

function storageListed(azure, subscription, resourceGroup, limit) {
  const connection = azureOf(azure);
  const id = subscriptionOf(connection, subscription);
  const group = groupNameOf(resourceGroup, false);
  const most = capped(limit, 200, MOST_ROWS);
  const scope = group.length > 0 ? `/subscriptions/${id}/resourceGroups/${encodeURIComponent(group)}` : `/subscriptions/${id}`;
  const listed = paged(connection, { path: `${scope}/providers/Microsoft.Storage/storageAccounts`, apiVersion: API_VERSIONS.storage }, most);
  const accounts = listed.items.map((one) => ({
    name: at(one, 'name'),
    resourceGroup: partsOf(String(at(one, 'id') ?? '')).resourceGroup,
    location: at(one, 'location'),
    kind: at(one, 'kind'),
    sku: dig(one, 'sku', 'name'),
    accessTier: dig(one, 'properties', 'accessTier'),
    provisioningState: dig(one, 'properties', 'provisioningState'),
    httpsOnly: dig(one, 'properties', 'supportsHttpsTrafficOnly'),
    minimumTlsVersion: dig(one, 'properties', 'minimumTlsVersion'),
    allowBlobPublicAccess: dig(one, 'properties', 'allowBlobPublicAccess'),
    publicNetworkAccess: dig(one, 'properties', 'publicNetworkAccess'),
    allowSharedKeyAccess: dig(one, 'properties', 'allowSharedKeyAccess'),
    primaryEndpoints: dig(one, 'properties', 'primaryEndpoints') ?? {},
    tags: at(one, 'tags') ?? {},
    id: at(one, 'id'),
  }));
  return {
    subscription: id,
    resourceGroup: group.length > 0 ? group : null,
    accounts,
    shown: accounts.length,
    ...cutNote(listed.cut, accounts.length, 'storage accounts', 'narrow by resource group, or raise limit'),
  };
}

/* -------------------------------------------------------------- metrics */

/** An ISO 8601 duration in milliseconds, or null where it is not one: PT1H, P1D, P7DT12H, PT30M. */
function durationOf(text) {
  const found = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i.exec(text);
  if (found === null || text.toUpperCase() === 'P' || text.toUpperCase().endsWith('T')) return null;
  const [, weeks, days, hours, minutes, seconds] = found.map((one) => Number(one ?? 0));
  return ((((weeks * 7 + days) * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000;
}

/** The ISO instant without milliseconds, as Azure's filters like it. */
function instant(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** A timespan as start/end: a duration back from now (PT1H), or two instants given. */
function timespanOf(value) {
  const said = given(value).length === 0 ? 'PT1H' : given(value);
  if (said.includes('/')) {
    const [from, to] = said.split('/');
    if (!Number.isFinite(Date.parse(from)) || !Number.isFinite(Date.parse(to))) {
      throw new Error(`${said} is not a timespan - give a duration back from now (PT1H, P1D) or two ISO instants as start/end`);
    }
    return `${instant(Date.parse(from))}/${instant(Date.parse(to))}`;
  }
  const length = durationOf(said);
  if (length === null || length <= 0) throw new Error(`${said} is not a timespan - give a duration back from now (PT1H, P1D, P7D) or two ISO instants as start/end`);
  if (length > 93 * 24 * 3600 * 1000) throw new Error('Azure Monitor keeps platform metrics for 93 days - ask for less than that');
  const now = Date.now();
  return `${instant(now - length)}/${instant(now)}`;
}

const AGGREGATIONS = ['Average', 'Total', 'Maximum', 'Minimum', 'Count'];

function metricsRead(azure, resourceId, metrics, timespan, interval, aggregation) {
  const connection = azureOf(azure);
  const id = resourceIdOf(resourceId);
  const names = given(metrics);
  if (names.length === 0) {
    const defined = arm(connection, { path: `${id}/providers/Microsoft.Insights/metricDefinitions`, apiVersion: API_VERSIONS.metrics }).json;
    const definitions = (at(defined, 'value') ?? []).map((one) => ({
      name: dig(one, 'name', 'value'),
      displayName: dig(one, 'name', 'localizedValue'),
      unit: at(one, 'unit'),
      primaryAggregation: at(one, 'primaryAggregationType'),
      aggregations: at(one, 'supportedAggregationTypes') ?? [],
      dimensions: (at(one, 'dimensions') ?? []).map((d) => at(d, 'value')),
      grains: (at(one, 'metricAvailabilities') ?? []).map((a) => at(a, 'timeGrain')),
    }));
    return {
      resourceId: id,
      definitions,
      note: 'no metrics were named, so these are the ones this resource has - call again with metrics set to one or more names, comma separated',
    };
  }
  const how = AGGREGATIONS.find((one) => one.toLowerCase() === (given(aggregation) || 'Average').toLowerCase());
  if (how === undefined) throw new Error(`${aggregation} is not an aggregation - it is one of ${AGGREGATIONS.join(', ')}`);
  const grain = given(interval).length === 0 ? 'PT5M' : given(interval).toUpperCase();
  if (grain !== 'FULL' && durationOf(grain) === null) throw new Error(`${interval} is not an interval - PT1M, PT5M, PT15M, PT30M, PT1H, PT6H, PT12H or P1D`);
  const span = timespanOf(timespan);
  const read = arm(connection, {
    path: `${id}/providers/Microsoft.Insights/metrics`,
    apiVersion: API_VERSIONS.metrics,
    query: { metricnames: names.split(',').map((one) => one.trim()).filter((one) => one.length > 0).join(','), timespan: span, interval: grain, aggregation: how },
  }).json;
  const field = how.toLowerCase();
  const series = [];
  for (const metric of at(read, 'value') ?? []) {
    for (const line of at(metric, 'timeseries') ?? []) {
      const points = (at(line, 'data') ?? [])
        .filter((point) => typeof at(point, field) === 'number')
        .map((point) => ({ time: at(point, 'timeStamp'), value: at(point, field) }));
      const values = points.map((point) => point.value);
      series.push({
        metric: dig(metric, 'name', 'value'),
        unit: at(metric, 'unit'),
        dimensions: Object.fromEntries((at(line, 'metadatavalues') ?? []).map((m) => [dig(m, 'name', 'value'), at(m, 'value')])),
        points: points.slice(-500),
        summary: values.length === 0 ? null : {
          min: Math.min(...values),
          max: Math.max(...values),
          average: values.reduce((sum, one) => sum + one, 0) / values.length,
          last: values[values.length - 1],
          count: values.length,
        },
      });
    }
  }
  return {
    resourceId: id,
    timespan: at(read, 'timespan') ?? span,
    interval: at(read, 'interval') ?? grain,
    aggregation: how,
    series,
    ...(series.every((one) => one.points.length === 0) ? { note: 'no data points in that timespan - the resource may have been idle or stopped' } : {}),
  };
}

/* ---------------------------------------------------------- activity log */

function activityRead(azure, subscription, resourceGroup, resourceId, hours, failuresOnly, limit) {
  const connection = azureOf(azure);
  const resource = given(resourceId).length > 0 ? resourceIdOf(resourceId) : '';
  const id = subscriptionOf(connection, resource.length > 0 && given(subscription).length === 0 ? partsOf(resource).subscription : subscription);
  const group = groupNameOf(resourceGroup, false);
  const back = capped(hours, 24, 90 * 24);
  const most = capped(limit, 100, MOST_ROWS);
  const now = Date.now();
  const filter =
    `eventTimestamp ge ${literal(instant(now - back * 3600 * 1000))} and eventTimestamp le ${literal(instant(now))}` +
    (resource.length > 0 ? ` and resourceUri eq ${literal(resource)}` : group.length > 0 ? ` and resourceGroupName eq ${literal(group)}` : '');
  const listed = paged(
    connection,
    { path: `/subscriptions/${id}/providers/Microsoft.Insights/eventtypes/management/values`, apiVersion: API_VERSIONS.activityLog, query: { $filter: filter } },
    failuresOnly === true ? MOST_ROWS : most,
  );
  const events = listed.items
    .map((one) => ({
      time: at(one, 'eventTimestamp'),
      operation: dig(one, 'operationName', 'localizedValue') ?? dig(one, 'operationName', 'value'),
      status: dig(one, 'status', 'value'),
      subStatus: dig(one, 'subStatus', 'localizedValue') || null,
      level: at(one, 'level'),
      caller: at(one, 'caller'),
      category: dig(one, 'category', 'value'),
      resourceGroup: at(one, 'resourceGroupName'),
      resourceId: at(one, 'resourceId'),
      message: dig(one, 'properties', 'statusMessage') === null ? null : clipped(dig(one, 'properties', 'statusMessage'), 600),
      correlationId: at(one, 'correlationId'),
    }))
    .filter((one) => failuresOnly !== true || ['failed', 'error'].includes(given(one.status).toLowerCase()) || ['error', 'critical'].includes(given(one.level).toLowerCase()))
    .sort((a, b) => String(b.time).localeCompare(String(a.time)))
    .slice(0, most);
  return {
    subscription: id,
    hours: back,
    events,
    shown: events.length,
    ...cutNote(listed.cut, events.length, 'events', 'narrow by resource group or resource, shorten hours, or raise limit'),
  };
}

/* -------------------------------------------------------- resource graph */

function graphQueried(azure, query, subscriptions, limit) {
  const connection = azureOf(azure);
  const kql = given(query);
  if (kql.length === 0) throw new Error('no query was given - write one in KQL, as: Resources | where type =~ "microsoft.compute/virtualmachines" | project name, location');
  const most = capped(limit, 100, MOST_ROWS);
  const said = given(subscriptions);
  let scope;
  if (said === '*') {
    scope = null;
  } else if (said.length > 0) {
    scope = said.split(',').map((one) => subscriptionOf(connection, one.trim())).filter((one) => one.length > 0);
  } else {
    const fallback = given(dig(connection, 'fields', 'subscriptionId'));
    scope = fallback.length > 0 ? [subscriptionOf(connection, fallback)] : null;
  }
  const rows = [];
  let token = null;
  let total = null;
  let pages = 0;
  let truncated = false;
  do {
    const answered = arm(connection, {
      method: 'POST',
      path: '/providers/Microsoft.ResourceGraph/resources',
      apiVersion: API_VERSIONS.resourceGraph,
      body: {
        ...(scope === null ? {} : { subscriptions: scope }),
        query: kql,
        options: { $top: Math.min(1000, most - rows.length), resultFormat: 'objectArray', ...(token === null ? {} : { $skipToken: token }) },
      },
    }).json;
    const data = at(answered, 'data');
    if (Array.isArray(data)) rows.push(...data);
    total = at(answered, 'totalRecords') ?? total;
    truncated = truncated || String(at(answered, 'resultTruncated') ?? '').toLowerCase() === 'true';
    token = given(at(answered, '$skipToken')) || null;
    pages += 1;
  } while (token !== null && rows.length < most && pages < MOST_PAGES);
  const kept = rows.slice(0, most);
  const cut = token !== null || rows.length > most || truncated;
  return {
    subscriptions: scope ?? 'every subscription the service principal sees',
    rows: kept,
    count: kept.length,
    totalRecords: total,
    ...cutNote(cut, kept.length, 'rows', 'summarize or filter in the query, or raise limit (1000 at most)'),
  };
}

/* ---------------------------------------------------------------- costs */

const TIMEFRAMES = ['MonthToDate', 'BillingMonthToDate', 'TheLastMonth', 'TheLastBillingMonth', 'WeekToDate', 'Custom'];
const COST_GROUPS = ['ResourceGroupName', 'ServiceName', 'ResourceType', 'ResourceLocation', 'MeterCategory', 'ResourceId', 'SubscriptionName'];

function costsQueried(azure, scope, timeframe, from, to, groupBy, granularity, costType) {
  const connection = azureOf(azure);
  const said = given(scope);
  let where;
  if (said.startsWith('/')) {
    where = resourceIdOf(said);
    const parts = partsOf(where);
    if (parts.subscription === null || parts.namespace !== null) throw new Error(`${where} is not a scope costs are asked of - give a subscription or a resource group`);
  } else {
    where = `/subscriptions/${subscriptionOf(connection, said)}`;
  }
  const frame = TIMEFRAMES.find((one) => one.toLowerCase() === (given(timeframe) || 'MonthToDate').toLowerCase());
  if (frame === undefined) throw new Error(`${timeframe} is not a timeframe - it is one of ${TIMEFRAMES.join(', ')}`);
  const day = /^\d{4}-\d{2}-\d{2}$/;
  if (frame === 'Custom' && (!day.test(given(from)) || !day.test(given(to)))) throw new Error('a Custom timeframe needs from and to, each as YYYY-MM-DD');
  const grain = given(granularity).toLowerCase() === 'daily' ? 'Daily' : given(granularity).length === 0 || given(granularity).toLowerCase() === 'none' ? 'None' : null;
  if (grain === null) throw new Error(`${granularity} is not a granularity - None for one total per group, or Daily`);
  const type = given(costType).length === 0 ? 'ActualCost' : given(costType).toLowerCase() === 'amortizedcost' ? 'AmortizedCost' : given(costType).toLowerCase() === 'actualcost' ? 'ActualCost' : null;
  if (type === null) throw new Error(`${costType} is not a cost type - ActualCost or AmortizedCost`);
  const group = given(groupBy);
  let grouping = [];
  if (group.length > 0) {
    if (/^tag:/i.test(group)) {
      grouping = [{ type: 'TagKey', name: group.slice(4).trim() }];
    } else {
      const dimension = COST_GROUPS.find((one) => one.toLowerCase() === group.toLowerCase());
      if (dimension === undefined) throw new Error(`${groupBy} is not a grouping - it is one of ${COST_GROUPS.join(', ')}, or tag:<name>`);
      grouping = [{ type: 'Dimension', name: dimension }];
    }
  }
  const body = {
    type,
    timeframe: frame,
    ...(frame === 'Custom' ? { timePeriod: { from: `${given(from)}T00:00:00Z`, to: `${given(to)}T23:59:59Z` } } : {}),
    dataset: {
      granularity: grain,
      aggregation: { totalCost: { name: 'Cost', function: 'Sum' } },
      ...(grouping.length > 0 ? { grouping } : {}),
    },
  };
  const rows = [];
  let columns = [];
  let answered = arm(connection, { method: 'POST', path: `${where}/providers/Microsoft.CostManagement/query`, apiVersion: API_VERSIONS.costs, body });
  let pages = 0;
  let next = '';
  for (;;) {
    pages += 1;
    const properties = at(answered.json, 'properties');
    if (columns.length === 0) columns = (at(properties, 'columns') ?? []).map((one) => ({ name: String(at(one, 'name')), type: at(one, 'type') }));
    for (const row of at(properties, 'rows') ?? []) {
      rows.push(Object.fromEntries(columns.map((column, index) => [column.name, Array.isArray(row) ? row[index] ?? null : null])));
    }
    next = given(at(properties, 'nextLink'));
    if (next.length === 0 || rows.length >= MOST_ROWS || pages >= MOST_PAGES) break;
    answered = arm(connection, { method: 'POST', path: next, body });
  }
  const costColumn = columns.find((one) => /cost/i.test(one.name) && one.type === 'Number');
  const currency = rows.length > 0 ? rows[0].Currency ?? rows[0].BillingCurrency ?? null : null;
  const total = costColumn === undefined ? null : Math.round(rows.reduce((sum, row) => sum + (Number(row[costColumn.name]) || 0), 0) * 100) / 100;
  const sorted = costColumn === undefined || grain === 'Daily' ? rows : rows.slice().sort((a, b) => (Number(b[costColumn.name]) || 0) - (Number(a[costColumn.name]) || 0));
  return {
    scope: where,
    timeframe: frame,
    costType: type,
    total,
    currency,
    rows: sorted.slice(0, MOST_ROWS),
    shown: Math.min(sorted.length, MOST_ROWS),
    ...cutNote(next.length > 0 || rows.length > MOST_ROWS, Math.min(sorted.length, MOST_ROWS), 'rows', 'group more coarsely or shorten the timeframe'),
  };
}

/* ------------------------------------------------------------ the writes */

/** What an asynchronous ARM operation answers: accepted, and where to ask how it went. */
function acceptedOf(answered) {
  const operation = headerOf(answered.headers, 'azure-asyncoperation') ?? headerOf(answered.headers, 'location');
  return {
    status: answered.status,
    accepted: answered.status === 202 || answered.status === 201 || answered.status === 200 || answered.status === 204,
    ...(operation === null ? {} : { operation }),
  };
}

const VM_ACTIONS = {
  start: { verb: 'start', says: 'started', name: 'startVirtualMachine' },
  powerOff: { verb: 'powerOff', says: 'stopped (powered off, still allocated and still billed for compute)', name: 'stopVirtualMachine' },
  restart: { verb: 'restart', says: 'restarted', name: 'restartVirtualMachine' },
  deallocate: { verb: 'deallocate', says: 'deallocated (stopped and its compute released, no longer billed for it)', name: 'deallocateVirtualMachine' },
};

function vmActed(action, azure, vm, resourceGroup, subscription) {
  const connection = azureOf(azure);
  const doing = VM_ACTIONS[action];
  mayChange(connection, doing.name);
  const where = located(connection, vm, resourceGroup, subscription, 'Microsoft.Compute/virtualMachines', 'virtual machine');
  const before = statesOf(at(arm(connection, { path: `${where.id}/instanceView`, apiVersion: API_VERSIONS.compute }).json, 'statuses')).powerState;
  const answered = arm(connection, { method: 'POST', path: `${where.id}/${doing.verb}`, apiVersion: API_VERSIONS.compute });
  return {
    name: where.name,
    resourceGroup: where.resourceGroup,
    id: where.id,
    action: doing.verb,
    powerStateBefore: before,
    ...acceptedOf(answered),
    note: `Azure accepted the request; the machine is being ${doing.says}. It takes a minute or more - getVirtualMachineStatus says when powerState has changed.`,
  };
}

function webAppRestarted(azure, app, resourceGroup, subscription, soft) {
  const connection = azureOf(azure);
  mayChange(connection, 'restartWebApp');
  const where = located(connection, app, resourceGroup, subscription, 'Microsoft.Web/sites', 'web app');
  const answered = arm(connection, {
    method: 'POST',
    path: `${where.id}/restart`,
    apiVersion: API_VERSIONS.web,
    query: { softRestart: soft === true ? 'true' : 'false' },
  });
  return {
    name: where.name,
    resourceGroup: where.resourceGroup,
    id: where.id,
    soft: soft === true,
    ...acceptedOf(answered),
    note: soft === true
      ? 'Azure accepted a soft restart: the app configuration was reapplied and the worker process recycled.'
      : 'Azure accepted the restart: every instance of the app is restarting, and requests may fail for a short while.',
  };
}

function groupCreated(azure, name, location, tags, subscription) {
  const connection = azureOf(azure);
  mayChange(connection, 'createResourceGroup');
  const group = groupNameOf(name, true);
  const region = given(location).toLowerCase().replace(/\s+/g, '');
  if (!/^[a-z0-9]+$/.test(region)) throw new Error(`${location} is not a region name - write it as Azure spells it, as westeurope or eastus2`);
  const labels = tagsOf(tags, 'tags');
  const id = subscriptionOf(connection, subscription);
  const path = `/subscriptions/${id}/resourcegroups/${encodeURIComponent(group)}`;
  /*
   * PUT on a group that exists updates it - its tags replaced, its location
   * refused - so asking first keeps "create" from quietly meaning "change".
   */
  const there = arm(connection, { path, apiVersion: API_VERSIONS.resources, allow: [404] });
  if (there.status !== 404) {
    throw new Error(`a resource group named ${group} already exists in ${at(there.json, 'location')} - nothing was changed`);
  }
  const made = arm(connection, { method: 'PUT', path, apiVersion: API_VERSIONS.resources, body: { location: region, tags: labels } }).json;
  return {
    subscription: id,
    name: at(made, 'name') ?? group,
    location: at(made, 'location') ?? region,
    provisioningState: dig(made, 'properties', 'provisioningState'),
    tags: at(made, 'tags') ?? labels,
    id: at(made, 'id'),
  };
}

function groupDeleted(azure, name, confirmName, subscription) {
  const connection = azureOf(azure);
  mayChange(connection, 'deleteResourceGroup');
  const group = groupNameOf(name, true);
  if (given(confirmName) !== group) {
    throw new Error(`deleting a resource group deletes everything in it, so confirmName has to repeat its name exactly - it was ${JSON.stringify(given(confirmName))}, not ${group}. Nothing was deleted.`);
  }
  const id = subscriptionOf(connection, subscription);
  const path = `/subscriptions/${id}/resourcegroups/${encodeURIComponent(group)}`;
  const there = arm(connection, { path, apiVersion: API_VERSIONS.resources, allow: [404] });
  if (there.status === 404) throw new Error(`there is no resource group named ${group} in subscription ${id} - nothing was deleted`);
  const inside = paged(connection, { path: `${path}/resources`, apiVersion: API_VERSIONS.resources }, MOST_ROWS);
  const answered = arm(connection, { method: 'DELETE', path, apiVersion: API_VERSIONS.resources });
  return {
    subscription: id,
    name: group,
    location: at(there.json, 'location'),
    resourcesDeleted: inside.items.length,
    resources: inside.items.slice(0, 50).map((one) => `${at(one, 'type')}/${at(one, 'name')}`),
    ...acceptedOf(answered),
    note: `Azure accepted the deletion of ${group} and the ${inside.items.length}${inside.cut ? ' or more' : ''} resources in it. It runs for minutes; listResourceGroups stops listing it when it is done.`,
  };
}

function tagsSet(azure, resourceId, tags, mode) {
  const connection = azureOf(azure);
  mayChange(connection, 'setTags');
  const id = resourceIdOf(resourceId);
  const how = { merge: 'Merge', replace: 'Replace', delete: 'Delete' }[given(mode).toLowerCase() || 'merge'];
  if (how === undefined) throw new Error(`${mode} is not a mode - merge adds and overwrites the tags given, replace makes them the only tags, delete removes the ones given`);
  const labels = tagsOf(tags, 'tags');
  if (how !== 'Replace' && Object.keys(labels).length === 0) throw new Error('no tags were given');
  const answered = arm(connection, {
    method: 'PATCH',
    path: `${id}/providers/Microsoft.Resources/tags/default`,
    apiVersion: API_VERSIONS.resources,
    body: { operation: how, properties: { tags: labels } },
  }).json;
  return { resourceId: id, mode: how.toLowerCase(), tags: dig(answered, 'properties', 'tags') ?? {} };
}

const METHODS = ['GET', 'PUT', 'PATCH', 'POST', 'DELETE', 'HEAD'];

function armRequested(azure, method, path, apiVersion, body) {
  const connection = azureOf(azure);
  const verb = given(method).toUpperCase() || 'GET';
  if (!METHODS.includes(verb)) throw new Error(`${method} is not a method - it is one of ${METHODS.join(', ')}`);
  if (verb !== 'GET' && verb !== 'HEAD') mayChange(connection, `armRequest with ${verb}`);
  const said = given(path);
  if (said.length === 0) throw new Error('which path? pass an ARM path as /subscriptions/<id>/resourceGroups/<group>/providers/..., or a nextLink or operation address ARM answered');
  let where;
  let version;
  if (/^https?:\/\//i.test(said)) {
    where = said;
    version = undefined;
  } else {
    const [bare, query] = said.split('?');
    resourceIdOf(bare);
    if (/(^|&)api-version=/i.test(query ?? '')) {
      where = said.startsWith('/') ? said : `/${said}`;
      version = undefined;
    } else {
      version = given(apiVersion);
      if (!/^\d{4}-\d{2}-\d{2}(-[A-Za-z]+)?$/.test(version)) throw new Error('apiVersion is needed, as 2024-07-01 - the provider\'s REST reference says which versions a type serves');
      where = said.startsWith('/') ? said : `/${said}`;
    }
  }
  if (body !== null && body !== undefined && (typeof body !== 'object' || Array.isArray(body))) {
    throw new Error('body is a JSON object, as ARM takes one');
  }
  const held = body ?? {};
  // PUT and PATCH always carry a body, if only {}; a POST action carries one only where something was given.
  const sends = verb === 'PUT' || verb === 'PATCH' || (verb === 'POST' && Object.keys(held).length > 0);
  const answered = arm(connection, {
    method: verb,
    path: where,
    apiVersion: version,
    ...(sends ? { body: held } : {}),
    allow: [404],
  });
  const json = answered.json;
  return {
    method: verb,
    status: answered.status,
    body: json,
    ...(given(at(json, 'nextLink')).length > 0 ? { nextLink: at(json, 'nextLink') } : {}),
    ...(answered.status === 202 || answered.status === 201 ? acceptedOf(answered) : {}),
    ...(answered.status === 404 ? { note: 'nothing is at that path - check the path and the api-version' } : {}),
  };
}

/* ------------------------------------------------------ the declarations */

const CONNECTION = {
  name: 'azure',
  type: 'connection',
  description: 'Which Azure to ask: an Azure connection, which carries the service principal and its default subscription.',
};

const SUBSCRIPTION = {
  name: 'subscription',
  type: 'string',
  required: false,
  default: '',
  description: "A subscription's id or name; left empty, the connection's default subscription.",
};

const GROUP = { name: 'resourceGroup', type: 'string', required: false, default: '', description: 'A resource group, by name; left empty, the whole subscription.' };

const LIMIT = (most) => ({ name: 'limit', type: 'number', required: false, default: most, description: `At most this many rows, ${most} unless given, 1000 at most.` });

const VM = { name: 'vm', type: 'string', description: "The virtual machine: its name, or its full resource id." };

const VM_GROUP = {
  name: 'resourceGroup',
  type: 'string',
  required: false,
  default: '',
  description: "The VM's resource group; left empty, the VM is found by name in the subscription.",
};

const GUIDE = `
A **service principal** - an app registration with a client secret - is what
this signs in as, with OAuth2 client credentials against Microsoft Entra ID,
and every call goes to Azure Resource Manager with the token that buys.

**URL** is ARM's address: \`https://management.azure.com\` for the public cloud,
which is the default. For a sovereign cloud give its ARM address instead -
\`https://management.usgovcloudapi.net\` or \`https://management.chinacloudapi.cn\`
- and the sign-in address follows; **Authority host** overrides it for any
other cloud.

**Authentication** is *API key*, with the client secret's **Value** as the
secret (not its Secret ID). It goes to Entra ID's token endpoint and nowhere
else.

**Tenant ID** and **Client ID** are the directory (tenant) id and the
application (client) id. **Default subscription** is used wherever a call
names none.

Make one with the Azure CLI, reading only:

\`\`\`
az ad sp create-for-rbac --name orknux-reader --role Reader --scopes /subscriptions/<subscription-id>
\`\`\`

It answers \`appId\` (Client ID), \`password\` (the secret) and \`tenant\`
(Tenant ID). Costs also need **Cost Management Reader**. For the calls that
change things, give it **Contributor** (or something narrower) where it may
change them, *and* set **Changes allowed** to \`yes\` here - empty, every
changing call is refused before anything is sent, whatever the agent was
granted.

The installation's proxy rules must allow both \`login.microsoftonline.com\`
and \`management.azure.com\` (or the sovereign cloud's two). Testing the
connection signs in and lists the subscriptions the principal can see.
`.trim();

const AZURE_SKILL = `# Finding things out in Azure

Read before you change anything, and ask the widest question first.

1. **Which subscription.** \`azure_listSubscriptions\` says which the service
   principal sees and which is the connection's default. Every other call
   takes \`subscription\` by id or name, or uses that default.
2. **Inventory questions go to Resource Graph.** "How many VMs per region",
   "which storage accounts allow public blob access", "everything tagged
   env=prod" are one KQL query across every subscription, not a page of
   listings:

       azure_queryResourceGraph {"azure": 4, "query": "Resources | where type =~ 'microsoft.storage/storageaccounts' | where properties.allowBlobPublicAccess == true | project name, resourceGroup, subscriptionId", "subscriptions": "*"}

   Tables: \`Resources\`, \`ResourceContainers\` (subscriptions, groups),
   \`HealthResources\`, \`AdvisorResources\`. Type names compare with \`=~\`,
   because they come back lowercased.
3. **Whether something is running.** \`azure_listVirtualMachines\` answers each
   VM's \`powerState\`: running, stopped (still billed), deallocated (not
   billed). \`azure_getVirtualMachineStatus\` answers why one is not well: its
   statuses, the VM agent, disks and extensions. \`azure_listWebApps\` answers
   App Services and Function Apps with their state.
4. **How it behaved.** \`azure_getMetrics\` with no metric names lists the
   resource's metrics; then ask for one, as "Percentage CPU" over "PT6H".
5. **What was done to it.** \`azure_getActivityLog\` for a resource or group:
   who changed what, and which operations failed (\`"failuresOnly": true\`).
6. **What it costs.** \`azure_queryCosts\` month to date, grouped by
   ResourceGroupName or ServiceName. Cost data lags by up to a day.

## Before changing anything

The changing calls - starting, stopping, restarting or deallocating a VM,
restarting a web app, creating or deleting a resource group, setting tags and
\`azure_armRequest\` with anything but GET - act on running systems and on bills.
Say what you found and what you are about to do, and do it only when the person
asked for it or your instructions allow it. They are refused while the
connection does not allow changes; say so rather than looking for a way round.

- Stopping a VM (\`stopVirtualMachine\`) keeps it allocated and billed;
  deallocating releases it, and its dynamic public IP with it.
- Deleting a resource group deletes everything in it and cannot be undone;
  \`confirmName\` has to repeat the group's name.
- \`azure_armRequest\` reaches the whole ARM API. A POST to \`listKeys\` or
  \`listSecrets\` hands back credentials; do not ask for them unless that is
  exactly what was asked.

After a change, check it took: the status call again, or the Activity Log.
`;

export default class Azure extends OrknuxPlugin {
  id() {
    return 'azure';
  }

  apiVersion() {
    return 1;
  }

  connectionTypes() {
    return [
      {
        name: 'azure',
        label: 'Azure',
        description: 'Microsoft Azure, through Azure Resource Manager, signed in as a service principal.',
        urlPlaceholder: DEFAULT_ARM,
        defaultUrl: DEFAULT_ARM,
        guide: GUIDE,
        fields: [
          { name: 'tenantId', label: 'Tenant ID', description: 'The directory (tenant) id - a GUID - or its domain, as contoso.onmicrosoft.com.', placeholder: '00000000-0000-0000-0000-000000000000' },
          { name: 'clientId', label: 'Client ID', description: "The app registration's application (client) id, which az ad sp create-for-rbac answers as appId.", placeholder: '00000000-0000-0000-0000-000000000000' },
          { name: 'subscriptionId', label: 'Default subscription', description: 'The subscription id used wherever a call names none. Optional.', placeholder: '00000000-0000-0000-0000-000000000000' },
          { name: 'allowChanges', label: 'Changes allowed', description: 'yes lets the calls that change Azure run through this connection - VM power, restarts, resource groups, tags, ARM writes. Empty, they are refused.', placeholder: 'no' },
          { name: 'authorityHost', label: 'Authority host', description: "Where to sign in, for a cloud the URL does not imply. Optional: the public, US Government and China clouds' are known.", placeholder: 'https://login.microsoftonline.com' },
        ],
        /*
         * Testing a connection signs in and lists subscriptions, so a secret
         * that works but a principal with no role reads as exactly that.
         */
        check: (connection) => {
          const listed = subscriptionsListed(connection);
          const fallback = given(dig(connection, 'fields', 'subscriptionId')).toLowerCase();
          if (fallback.length > 0 && !listed.subscriptions.some((one) => String(one.id).toLowerCase() === fallback)) {
            return { ok: false, message: `signed in, but the default subscription ${fallback} is not one the service principal can see - give it a role there or change the default` };
          }
          if (listed.total === 0) return { ok: true, message: 'signed in, but the service principal can see no subscription yet - give it Reader on one' };
          const named = listed.subscriptions.find((one) => one.isDefault);
          return {
            ok: true,
            message:
              `signed in - ${listed.total} subscription${listed.total === 1 ? '' : 's'} visible` +
              (named === undefined ? '' : `, default ${named.name}`) +
              (changesAllowed(connection) ? '; changes allowed' : '; read only'),
          };
        },
      },
    ];
  }

  permissions() {
    return [];
  }

  capabilities() {
    // Every request goes to Entra ID's token endpoint or to the connection's ARM.
    return ['NETWORK_REQUEST'];
  }

  skills() {
    return [
      new OrknuxSkill({
        id: 'azure-finding-things-out',
        name: 'Finding things out in Azure, and changing them carefully',
        description:
          'Which Azure call answers which question - Resource Graph for inventory, the status, metrics, Activity Log and costs calls for the rest - and what to check before starting, stopping or deleting anything.',
        content: AZURE_SKILL,
      }),
    ];
  }

  /* The agents' surface: every call, fronted, so each is granted to an agent on its own. */
  tools() {
    return this.functions().map((declared) => new OrknuxFunctionTool({ function: declared.name }));
  }

  functions() {
    return [
      new OrknuxFunction({
        name: 'listSubscriptions',
        description:
          'Lists the Azure subscriptions the service principal can see: id, name, state (Enabled, Disabled, ' +
          "Warned) and tenant, and which is the connection's default. The first thing to ask; every other " +
          'call takes a subscription by the id or name this answers. Reads only.',
        params: [CONNECTION],
        returnType: 'map',
        run: (azure) => subscriptionsListed(azure),
      }),

      new OrknuxFunction({
        name: 'listResourceGroups',
        description:
          "Lists a subscription's resource groups: name, location, provisioning state, tags and id. tag narrows " +
          'to groups carrying a tag, written name or name=value. limit caps it, 200 unless given; cut and note ' +
          'say when there were more. Reads only.',
        params: [CONNECTION, SUBSCRIPTION, { name: 'tag', type: 'string', required: false, default: '' }, LIMIT(200)],
        returnType: 'map',
        run: (azure, subscription, tag, limit) => groupsListed(azure, subscription, tag, limit),
      }),

      new OrknuxFunction({
        name: 'listResources',
        description:
          'Lists resources in a subscription or one resource group: name, type, resource group, location, kind, ' +
          'sku, tags and the full id other calls take. type narrows to one resource type, written ' +
          'namespace/type (Microsoft.Compute/virtualMachines, Microsoft.Sql/servers). tag narrows to a tag, ' +
          'name or name=value. limit caps it, 200 unless given. For counting or anything across subscriptions, ' +
          'queryResourceGraph is better. Reads only.',
        params: [
          CONNECTION,
          SUBSCRIPTION,
          GROUP,
          { name: 'type', type: 'string', required: false, default: '' },
          { name: 'tag', type: 'string', required: false, default: '' },
          LIMIT(200),
        ],
        returnType: 'map',
        run: (azure, subscription, resourceGroup, type, tag, limit) => resourcesListed(azure, subscription, resourceGroup, type, tag, limit),
      }),

      new OrknuxFunction({
        name: 'getResource',
        description:
          'Reads one resource by its full id (/subscriptions/<id>/resourceGroups/<group>/providers/<namespace>/' +
          '<type>/<name>) and answers it as ARM does: properties, sku, tags, location, identity. apiVersion is ' +
          "found from the resource provider when left empty. A resource's keys and secrets are not part of it - " +
          'ARM serves those only through list actions. Reads only.',
        params: [
          CONNECTION,
          { name: 'resourceId', type: 'string', description: 'The full resource id, as listResources or queryResourceGraph answer it.' },
          { name: 'apiVersion', type: 'string', required: false, default: '' },
        ],
        returnType: 'map',
        run: (azure, resourceId, apiVersion) => resourceRead(azure, resourceId, apiVersion),
      }),

      new OrknuxFunction({
        name: 'listVirtualMachines',
        description:
          'Lists virtual machines with their power state - running, stopped (powered off but still allocated ' +
          'and billed), deallocated, starting, stopping - provisioning state, size, OS, location, zones, tags ' +
          'and id, and how many are running. resourceGroup narrows to one group. limit caps it, 200 unless ' +
          'given. Reads only.',
        params: [CONNECTION, SUBSCRIPTION, GROUP, LIMIT(200)],
        returnType: 'map',
        run: (azure, subscription, resourceGroup, limit) => vmsListed(azure, subscription, resourceGroup, limit),
      }),

      new OrknuxFunction({
        name: 'getVirtualMachineStatus',
        description:
          "Reads a virtual machine's instance view - why it is or is not well: power and provisioning state, " +
          'every status with its message, the VM agent version and status, each disk and extension status, ' +
          'the guest OS name and version. vm is its name or full id; resourceGroup may be left out and the VM ' +
          'is found by name. Reads only.',
        params: [CONNECTION, VM, VM_GROUP, SUBSCRIPTION],
        returnType: 'map',
        run: (azure, vm, resourceGroup, subscription) => vmStatus(azure, vm, resourceGroup, subscription),
      }),

      new OrknuxFunction({
        name: 'listWebApps',
        description:
          'Lists App Service web apps and Function Apps: name, resource group, kind, whether it is a Function ' +
          'App, state (Running, Stopped), default host name and custom host names, plan, httpsOnly, tags and ' +
          'id. kind narrows to web or function. limit caps it, 200 unless given. Reads only.',
        params: [CONNECTION, SUBSCRIPTION, GROUP, { name: 'kind', type: 'string', required: false, default: '' }, LIMIT(200)],
        returnType: 'map',
        run: (azure, subscription, resourceGroup, kind, limit) => webAppsListed(azure, subscription, resourceGroup, kind, limit),
      }),

      new OrknuxFunction({
        name: 'listStorageAccounts',
        description:
          'Lists storage accounts: name, resource group, location, kind, sku, access tier, and the settings an ' +
          'audit asks about - httpsOnly, minimumTlsVersion, allowBlobPublicAccess, publicNetworkAccess, ' +
          'allowSharedKeyAccess - with their endpoints. Never their keys. limit caps it, 200 unless given. Reads only.',
        params: [CONNECTION, SUBSCRIPTION, GROUP, LIMIT(200)],
        returnType: 'map',
        run: (azure, subscription, resourceGroup, limit) => storageListed(azure, subscription, resourceGroup, limit),
      }),

      new OrknuxFunction({
        name: 'getMetrics',
        description:
          "Reads Azure Monitor platform metrics for one resource. With metrics left empty it lists the resource's " +
          'metrics: name, unit, aggregations, dimensions. With metrics given - names comma separated, exactly as ' +
          'listed, as "Percentage CPU" or "Requests,Http5xx" - it answers each series as time/value points ' +
          '(the last 500) with min, max, average and last. timespan is a duration back from now (PT1H unless ' +
          'given, P1D, P7D; 93 days at most) or start/end ISO instants. interval is the grain, PT5M unless given ' +
          '(PT1M, PT15M, PT1H, P1D). aggregation is Average unless given, or Total, Maximum, Minimum, Count. Reads only.',
        params: [
          CONNECTION,
          { name: 'resourceId', type: 'string', description: 'The full resource id.' },
          { name: 'metrics', type: 'string', required: false, default: '' },
          { name: 'timespan', type: 'string', required: false, default: 'PT1H' },
          { name: 'interval', type: 'string', required: false, default: 'PT5M' },
          { name: 'aggregation', type: 'string', required: false, default: 'Average' },
        ],
        returnType: 'map',
        run: (azure, resourceId, metrics, timespan, interval, aggregation) => metricsRead(azure, resourceId, metrics, timespan, interval, aggregation),
      }),

      new OrknuxFunction({
        name: 'getActivityLog',
        description:
          "Reads a subscription's Activity Log, newest first: what was done to which resource, by whom " +
          '(caller), with what status (Started, Succeeded, Failed) and the failure message. resourceGroup ' +
          'or resourceId narrows it; resourceId wins where both are given. hours is how far back, 24 unless ' +
          'given, 2160 (90 days) at most. failuresOnly keeps the failed operations and errors. limit caps it, ' +
          '100 unless given. Reads only.',
        params: [
          CONNECTION,
          SUBSCRIPTION,
          GROUP,
          { name: 'resourceId', type: 'string', required: false, default: '' },
          { name: 'hours', type: 'number', required: false, default: 24 },
          { name: 'failuresOnly', type: 'boolean', required: false, default: false },
          LIMIT(100),
        ],
        returnType: 'map',
        run: (azure, subscription, resourceGroup, resourceId, hours, failuresOnly, limit) =>
          activityRead(azure, subscription, resourceGroup, resourceId, hours, failuresOnly, limit),
      }),

      new OrknuxFunction({
        name: 'queryResourceGraph',
        description:
          'Runs an Azure Resource Graph query - KQL over every resource the service principal can see - and ' +
          'answers the rows as objects, with count and totalRecords. The best call for inventory: counting, ' +
          'grouping, finding by property across subscriptions. Tables: Resources, ResourceContainers ' +
          '(subscriptions and resource groups), HealthResources, AdvisorResources. Types are lowercase, so ' +
          "compare with =~: Resources | where type =~ 'microsoft.compute/virtualmachines' | summarize count() " +
          "by location. subscriptions is ids or names comma separated, * for all; left empty, the connection's " +
          'default, or all where it has none. limit caps the rows, 100 unless given, 1000 at most. Reads only.',
        params: [
          CONNECTION,
          { name: 'query', type: 'string', description: 'The KQL query.' },
          { name: 'subscriptions', type: 'string', required: false, default: '' },
          LIMIT(100),
        ],
        returnType: 'map',
        run: (azure, query, subscriptions, limit) => graphQueried(azure, query, subscriptions, limit),
      }),

      new OrknuxFunction({
        name: 'queryCosts',
        description:
          'Asks Cost Management what a subscription or resource group cost, as rows with the total and ' +
          "currency, the most expensive first. scope is a subscription id or name, or a resource group's full " +
          "id (/subscriptions/<id>/resourceGroups/<name>); left empty, the connection's default subscription. " +
          'timeframe is MonthToDate unless given, or TheLastMonth, WeekToDate, BillingMonthToDate, ' +
          'TheLastBillingMonth, Custom - which needs from and to as YYYY-MM-DD. groupBy is ResourceGroupName, ' +
          'ServiceName, ResourceType, ResourceLocation, MeterCategory, ResourceId, SubscriptionName or ' +
          'tag:<name>; left empty, one total. granularity is None or Daily. costType is ActualCost or ' +
          'AmortizedCost. Needs Cost Management Reader. Cost data lags by up to a day. Reads only.',
        params: [
          CONNECTION,
          { name: 'scope', type: 'string', required: false, default: '' },
          { name: 'timeframe', type: 'string', required: false, default: 'MonthToDate' },
          { name: 'from', type: 'string', required: false, default: '' },
          { name: 'to', type: 'string', required: false, default: '' },
          { name: 'groupBy', type: 'string', required: false, default: '' },
          { name: 'granularity', type: 'string', required: false, default: 'None' },
          { name: 'costType', type: 'string', required: false, default: 'ActualCost' },
        ],
        returnType: 'map',
        run: (azure, scope, timeframe, from, to, groupBy, granularity, costType) =>
          costsQueried(azure, scope, timeframe, from, to, groupBy, granularity, costType),
      }),

      new OrknuxFunction({
        name: 'startVirtualMachine',
        description:
          'Starts a virtual machine - a change, which the connection must allow. vm is its name or full id; ' +
          "resourceGroup may be left out. Answers the power state it had and that Azure accepted the start; " +
          'getVirtualMachineStatus says when it is running.',
        params: [CONNECTION, VM, VM_GROUP, SUBSCRIPTION],
        returnType: 'map',
        run: (azure, vm, resourceGroup, subscription) => vmActed('start', azure, vm, resourceGroup, subscription),
      }),

      new OrknuxFunction({
        name: 'stopVirtualMachine',
        description:
          'Powers a virtual machine off - a change, which the connection must allow. It stays allocated and ' +
          'is still billed for compute; deallocateVirtualMachine is the one that stops the bill. vm is its ' +
          'name or full id; resourceGroup may be left out.',
        params: [CONNECTION, VM, VM_GROUP, SUBSCRIPTION],
        returnType: 'map',
        run: (azure, vm, resourceGroup, subscription) => vmActed('powerOff', azure, vm, resourceGroup, subscription),
      }),

      new OrknuxFunction({
        name: 'restartVirtualMachine',
        description:
          'Restarts a running virtual machine - a change, which the connection must allow; whatever runs on it ' +
          'is interrupted. vm is its name or full id; resourceGroup may be left out.',
        params: [CONNECTION, VM, VM_GROUP, SUBSCRIPTION],
        returnType: 'map',
        run: (azure, vm, resourceGroup, subscription) => vmActed('restart', azure, vm, resourceGroup, subscription),
      }),

      new OrknuxFunction({
        name: 'deallocateVirtualMachine',
        description:
          'Stops a virtual machine and releases its compute, so it is no longer billed for it - a change, ' +
          'which the connection must allow. Its temporary disk is lost and a dynamic public IP is released. ' +
          'vm is its name or full id; resourceGroup may be left out.',
        params: [CONNECTION, VM, VM_GROUP, SUBSCRIPTION],
        returnType: 'map',
        run: (azure, vm, resourceGroup, subscription) => vmActed('deallocate', azure, vm, resourceGroup, subscription),
      }),

      new OrknuxFunction({
        name: 'restartWebApp',
        description:
          'Restarts an App Service web app or Function App - a change, which the connection must allow. app ' +
          'is its name or full id; resourceGroup may be left out. soft recycles the worker process and ' +
          'reapplies configuration rather than restarting every instance.',
        params: [
          CONNECTION,
          { name: 'app', type: 'string', description: 'The app: its name, or its full resource id.' },
          { name: 'resourceGroup', type: 'string', required: false, default: '', description: "The app's resource group; left empty, the app is found by name." },
          SUBSCRIPTION,
          { name: 'soft', type: 'boolean', required: false, default: false },
        ],
        returnType: 'map',
        run: (azure, app, resourceGroup, subscription, soft) => webAppRestarted(azure, app, resourceGroup, subscription, soft),
      }),

      new OrknuxFunction({
        name: 'createResourceGroup',
        description:
          'Creates a resource group - a change, which the connection must allow. location is a region as Azure ' +
          'spells it (westeurope, eastus2). tags is a map of names to values. Refused, with nothing changed, ' +
          'where a group of that name already exists.',
        params: [
          CONNECTION,
          { name: 'name', type: 'string' },
          { name: 'location', type: 'string' },
          { name: 'tags', type: 'map', required: false, default: {} },
          SUBSCRIPTION,
        ],
        returnType: 'map',
        run: (azure, name, location, tags, subscription) => groupCreated(azure, name, location, tags, subscription),
      }),

      new OrknuxFunction({
        name: 'deleteResourceGroup',
        description:
          'Deletes a resource group AND EVERY RESOURCE IN IT, for good - a destructive change, which the ' +
          'connection must allow. confirmName must repeat the name exactly. Answers how many resources were in ' +
          'it and names them. Do this only when a person asked for exactly this group to be deleted.',
        params: [
          CONNECTION,
          { name: 'name', type: 'string' },
          { name: 'confirmName', type: 'string', description: 'The same name again; anything else refuses the deletion.' },
          SUBSCRIPTION,
        ],
        returnType: 'map',
        run: (azure, name, confirmName, subscription) => groupDeleted(azure, name, confirmName, subscription),
      }),

      new OrknuxFunction({
        name: 'setTags',
        description:
          'Sets tags on a resource, resource group or subscription by its full id - a change, which the ' +
          'connection must allow. tags is a map of names to values. mode is merge unless given (add the tags ' +
          'given, overwriting those names), replace (make these the only tags; an empty map removes all) or ' +
          'delete (remove the tags given). Answers the tags it has afterwards.',
        params: [
          CONNECTION,
          { name: 'resourceId', type: 'string', description: 'The full id of what to tag.' },
          { name: 'tags', type: 'map' },
          { name: 'mode', type: 'string', required: false, default: 'merge' },
        ],
        returnType: 'map',
        run: (azure, resourceId, tags, mode) => tagsSet(azure, resourceId, tags, mode),
      }),

      new OrknuxFunction({
        name: 'armRequest',
        description:
          'DANGEROUS: sends any request to Azure Resource Manager - for what no other call covers. With GET it ' +
          'only reads; with PUT, PATCH, POST or DELETE it can create, change or delete anything the service ' +
          'principal may, including reading keys and secrets through list actions, and is refused unless the ' +
          'connection allows changes. path is an ARM path (/subscriptions/<id>/resourceGroups/<group>/providers/' +
          '...) or a nextLink or operation address ARM answered; apiVersion is required for a path, as ' +
          '2024-07-01. body is the JSON to send. Answers status and body as ARM gave them, and the nextLink or ' +
          'operation to follow.',
        params: [
          CONNECTION,
          { name: 'method', type: 'string', description: 'GET, PUT, PATCH, POST, DELETE or HEAD.' },
          { name: 'path', type: 'string' },
          { name: 'apiVersion', type: 'string', required: false, default: '' },
          { name: 'body', type: 'map', required: false, default: {} },
        ],
        returnType: 'map',
        run: (azure, method, path, apiVersion, body) => armRequested(azure, method, path, apiVersion, body),
      }),
    ];
  }
}
