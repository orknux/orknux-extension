/*
 * Figma, as a plugin - for an agent working from a design.
 *
 * What it reads is what somebody building or reviewing a screen asks of a
 * Figma file: what is in it (its pages and their top-level frames, compactly),
 * what one frame is made of (its layers with their sizes, colours, text, fonts
 * and auto layout, to a depth), what it looks like (frames exported as
 * pictures, kept in the session where a model can look at them), what the
 * design system offers (components, styles and variables), what changed (the
 * version history) and what people said about it (comments). And, behind a
 * switch on the connection, the one thing Figma's REST API lets a client say
 * back: a comment, a reply, and taking its own comment away.
 *
 * ## What it cannot do
 *
 * Figma's REST API does not edit design content - no layer, frame, text or
 * style can be created or changed through it; that is the Plugin API's, which
 * runs inside the Figma editor. So nothing here pretends to, and a tool that
 * claimed to would be a model told it can do something it cannot.
 *
 * ## Why the REST calls are written by hand
 *
 * A plugin is JavaScript run in GraalJS with no host access, no module loader
 * and no Node, and it reaches the network only through `orknux.http`, under
 * NETWORK_REQUEST and the installation's proxy rules. Figma publishes no SDK
 * for its REST API beyond types, so the calls are made directly.
 *
 * ## Where the token goes
 *
 * The personal access token is the connection's secret and is sent as
 * `X-Figma-Token` to the connection's own host and nowhere else: a pagination
 * address naming another host is refused rather than followed with it, and an
 * exported picture is fetched from the address Figma rendered it to without
 * the token at all - those are pre-signed and need none.
 *
 * ## What it will not do unless allowed
 *
 * Posting, replying to and deleting comments run only where the connection's
 * "Changes allowed" field says yes - on top of whatever the agent was granted,
 * because a workflow calls a plugin function without any agent grant, so the
 * connection is the one switch that holds for both doors.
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

/**
 * An address's scheme, host and port, or null where its authority is anything
 * but a plain host name and an optional port. There is no URL class in the
 * sandbox, and reading less strictly than the server's HTTP client is how a
 * token leaks: `https://api.figma.com:x@evil.example/` reads as Figma's host
 * up to its first colon, while the client sends it to evil.example with
 * `api.figma.com:x` as its user. So userinfo, IP literals, percent escapes and
 * anything else unusual are refused rather than interpreted.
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

/** The host part of an address as written, lowercased, for saying where something would have gone. */
function hostOf(address) {
  const found = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#]*)/.exec(String(address));
  return found === null ? '' : found[1].toLowerCase();
}

/** Whether an address is https to exactly the host and port of `root` - the only place a token may go. */
function sameOrigin(address, root) {
  const there = originOf(address);
  const home = originOf(root);
  return there !== null && home !== null && there.scheme === 'https' && there.host === home.host && there.port === home.port;
}

/** A number rounded to two places, or null where it is not one. */
function rounded(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 100) / 100 : null;
}

/** Every list is capped, and so is how many pages are read to fill it. */
const MOST_ROWS = 500;
const MOST_PAGES = 20;

/** How many layers one answer describes, however deep it was asked to go. */
const MOST_NODES = 600;

/** The most a raw node answer may be, as JSON text, before it is refused for a smaller question. */
const MOST_RAW_CHARS = 150000;

/** How many exported pictures one call fetches and keeps. */
const MOST_PICTURES = 6;

const DEFAULT_API = 'https://api.figma.com';

/* ------------------------------------------------------- the connection */

/**
 * The connection a call named, checked for what calling Figma takes.
 *
 * Only a connection of this plugin's own kind crosses with `url`, `secret`
 * and `fields`; anything else arrives as a bare handle, so saying which it was
 * is kinder than a request with no token.
 */
function figmaOf(connection) {
  if (connection === undefined || connection === null || connection === '') {
    throw new Error('no Figma connection was given, and every Figma call needs one');
  }
  if (typeof connection !== 'object' || typeof connection.url !== 'string') {
    throw new Error(
      "the figma argument names a connection that is not a Figma connection of this plugin's kind, " +
        'so its token never reached the plugin - pass a Figma connection',
    );
  }
  if (typeof connection.secret !== 'string' || connection.secret.trim().length === 0) {
    throw new Error("the Figma connection has no token - store a personal access token as the connection's secret");
  }
  return connection;
}

/** Figma's API root for this connection, without a trailing slash. */
function apiRoot(connection) {
  const url = given(connection.url).replace(/\/+$/, '').replace(/\/v1$/i, '');
  const root = url.length === 0 ? DEFAULT_API : url;
  const origin = originOf(root);
  if (origin === null || origin.scheme !== 'https') {
    throw new Error(`the Figma connection's URL ${root} should be an https address with a plain host, as https://api.figma.com`);
  }
  return root;
}

/** Whether changes may be made through this connection. */
function changesAllowed(connection) {
  return ['yes', 'true', 'on', '1'].includes(given(dig(connection, 'fields', 'allowChanges')).toLowerCase());
}

/** Refuses a change before anything is sent, saying where the switch is. */
function mayChange(connection, what) {
  if (!changesAllowed(connection)) {
    throw new Error(
      `${what} changes Figma, and this Figma connection does not allow changes - nothing was sent. ` +
        'Whoever administers the connection sets its "Changes allowed" field to yes to let changing calls through it.',
    );
  }
}

/* ---------------------------------------------------------------- Figma */

/**
 * A 429 said as one, with how long Figma asked to be left alone.
 *
 * The sandbox has no way to wait - a plugin call has a wall clock, and a sleep
 * inside it spends that clock - so the call fails here, and the server, which
 * reads the same Retry-After off the response on its way through the door,
 * waits outside the sandbox and calls again where the wait is short enough.
 */
function throttled(answered) {
  const after = headerOf(answered.headers, 'retry-after');
  const seconds = after !== null && /^\d+$/.test(after.trim()) ? Number(after.trim()) : null;
  const tier = headerOf(answered.headers, 'x-figma-plan-tier');
  const kind = headerOf(answered.headers, 'x-figma-rate-limit-type');
  return Object.assign(
    new Error(
      'Figma is throttling these requests (429)' +
        (seconds !== null ? ` and asks to wait ${seconds} seconds before the next` : after !== null ? ` until ${after}` : '') +
        (kind === 'low'
          ? " - the token's owner has a View or Collab seat, which Figma allows far fewer requests than a full seat"
          : '') +
        (tier !== null && tier.length > 0 ? ` (plan: ${tier})` : '') +
        ' - nothing was changed by the refused request; ask again after that',
    ),
    { status: 429, retryAfter: seconds },
  );
}

/**
 * Why Figma refused a request, readably. Figma says it two ways - `{status,
 * err}` and `{error: true, status, message}` - and a 403 means either a token
 * it does not accept or one without the scope or the access a call needs.
 */
function refusal(answered, method, path, about) {
  const json = jsonOf(answered);
  const said = given(at(json, 'err') ?? at(json, 'message') ?? (typeof at(json, 'error') === 'string' ? at(json, 'error') : ''));
  const text = String(answered.body ?? '').trim();
  const words = said.length > 0 ? clipped(said, 500) : text.length > 0 && !text.startsWith('<') ? clipped(text, 300) : '';
  let hint = '';
  if (answered.status === 403 && /invalid token|token expired|expired/i.test(words)) {
    hint = 'the token is wrong, expired or revoked - make a new one under Settings, Security, Personal access tokens in Figma';
  } else if (answered.status === 403) {
    hint =
      `the token may lack the ${about.scope} scope, or its owner cannot open this` +
      (about.forbidden === undefined ? '' : ` - ${about.forbidden}`);
  } else if (answered.status === 404) {
    hint = about.missing ?? 'nothing is there that the token can see - check the key or id';
  } else if (answered.status === 400 && about.invalid !== undefined) {
    hint = about.invalid;
  }
  return Object.assign(
    new Error(`Figma answered ${answered.status}${words.length > 0 ? ` - ${words}` : ''}${hint.length > 0 ? ` - ${hint}` : ''} [${method} ${path}]`),
    { status: answered.status },
  );
}

/**
 * One request to Figma, answered as `{status, json, headers}` or thrown in words.
 *
 * `about.scope` names the scope a call needs, so a 403 can say which; `allow`
 * names statuses that are answers rather than failures.
 */
function fig(connection, asked, about = { scope: 'file_content:read' }) {
  const method = asked.method ?? 'GET';
  const root = apiRoot(connection);
  let where;
  if (/^https?:\/\//i.test(asked.path)) {
    if (!sameOrigin(asked.path, root)) {
      throw new Error(`${hostOf(asked.path)} is not this connection's Figma host (${hostOf(root)}) over https, so the token is not sent there`);
    }
    where = asked.path;
  } else {
    const query = asked.query ?? {};
    const parts = Object.keys(query)
      .filter((key) => query[key] !== null && query[key] !== undefined && String(query[key]).length > 0)
      .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(String(query[key])).replace(/%2C/g, ',').replace(/%3A/g, ':')}`);
    where = `${root}${asked.path}${parts.length === 0 ? '' : `?${parts.join('&')}`}`;
  }
  const answered = orknux.http.request({
    url: where,
    method,
    headers: Object.assign(
      { 'X-Figma-Token': connection.secret.trim(), accept: 'application/json' },
      asked.body === undefined ? {} : { 'content-type': 'application/json' },
    ),
    ...(asked.body === undefined ? {} : { body: asked.body }),
  });
  const path = where.replace(/^https?:\/\/[^/]+/i, '').split('?')[0];
  if (answered.error !== undefined) {
    throw new Error(`could not reach Figma at ${hostOf(where)}: ${answered.error} - the installation's proxy rules have to allow it`);
  }
  if (answered.status === 429) throw throttled(answered);
  if (answered.status >= 400 && !(asked.allow ?? []).includes(answered.status)) {
    throw refusal(answered, method, path, about);
  }
  return { status: answered.status, json: jsonOf(answered), headers: answered.headers ?? {} };
}

/* ------------------------------------------------------- keys, ids, links */

/** What a Figma link says about which file, node, project or team it shows. */
function linkOf(text) {
  const said = given(text);
  if (!/^(https?:\/\/)?([\w-]+\.)?figma\.com\//i.test(said)) return null;
  const path = said.replace(/^(https?:\/\/)?([\w-]+\.)?figma\.com/i, '').split(/[?#]/)[0];
  const query = said.includes('?') ? said.slice(said.indexOf('?') + 1).split('#')[0] : '';
  const parameters = {};
  for (const pair of query.split('&')) {
    const split = pair.indexOf('=');
    if (split <= 0) continue;
    try {
      parameters[decodeURIComponent(pair.slice(0, split))] = decodeURIComponent(pair.slice(split + 1).replace(/\+/g, ' '));
    } catch {
      parameters[pair.slice(0, split)] = pair.slice(split + 1);
    }
  }
  /* A branch is a file of its own, under the main file's address. */
  const branch = /\/(?:file|design|proto|board|slides|deck|make|site|buzz)\/[A-Za-z0-9]+\/branch\/([A-Za-z0-9]+)/i.exec(path);
  const file = /\/(?:file|design|proto|board|slides|deck|make|site|buzz)\/([A-Za-z0-9]+)/i.exec(path);
  const project = /\/project\/(\d+)/i.exec(path);
  const team = /\/team\/(\d+)/i.exec(path);
  return {
    file: branch !== null ? branch[1] : file !== null ? file[1] : null,
    node: given(parameters['node-id']).length > 0 ? nodeIdOf(parameters['node-id']) : null,
    project: project === null ? null : project[1],
    team: team === null ? null : team[1],
  };
}

/** A file's key: given as one, or read off a Figma link. */
function fileKeyOf(value) {
  const said = given(value);
  if (said.length === 0) throw new Error('which file? pass its key or a Figma link to it, as https://www.figma.com/design/<key>/<name>');
  const link = linkOf(said);
  if (link !== null) {
    if (link.file === null) throw new Error(`${said} is a Figma link, but not to a file - open the file and copy its link`);
    return link.file;
  }
  if (!/^[A-Za-z0-9]{6,64}$/.test(said)) {
    throw new Error(`${said} is not a file key - it is the part of a file's link after /design/ or /file/, or pass the link itself`);
  }
  return said;
}

/**
 * A node id as Figma's API spells it: `1:2`, or `I1:2;3:4` for a layer inside
 * an instance. A link spells the colon as a hyphen (`node-id=1-2`) and some
 * copies escape it, so both are taken.
 */
function nodeIdOf(value) {
  let said = given(value);
  try {
    said = decodeURIComponent(said);
  } catch {
    /* Left as it was given. */
  }
  const link = linkOf(said);
  if (link !== null) {
    if (link.node === null) throw new Error(`${said} is a Figma link with no node-id in it - right-click the layer and copy its link`);
    return link.node;
  }
  const id = said.replace(/-/g, ':');
  if (!/^I?\d+:\d+(;\d+:\d+)*$/.test(id)) {
    throw new Error(`${said} is not a node id - it looks like 1:2 (or 1-2, as a link writes it)`);
  }
  return id;
}

/**
 * The file and the nodes a call means. `ids` may be ids or links, comma
 * separated; left empty, a link given as `file` brings its own node-id.
 */
function nodesOf(file, ids) {
  const key = fileKeyOf(file);
  const said = given(ids);
  let nodes;
  if (said.length > 0) {
    nodes = said.split(/[,\s]+/).filter((one) => one.length > 0).map(nodeIdOf);
  } else {
    const link = linkOf(file);
    nodes = link !== null && link.node !== null ? [link.node] : [];
  }
  const unique = Array.from(new Set(nodes));
  return { key, nodes: unique };
}

/** A team's id: given, read off a link, or the connection's default. */
function teamOf(connection, value) {
  const said = given(value);
  const link = linkOf(said);
  const chosen = link !== null ? given(link.team) : said.length > 0 ? said : given(dig(connection, 'fields', 'teamId'));
  if (chosen.length === 0) {
    throw new Error(
      "which team? pass its id - the number after /team/ in the link to the team's page in Figma - or set a default team on the Figma connection",
    );
  }
  if (!/^\d+$/.test(chosen)) throw new Error(`${chosen} is not a team id - it is the number after /team/ in the team page's link`);
  return chosen;
}

/** A project's id: given, or read off a link. */
function projectOf(value) {
  const said = given(value);
  const link = linkOf(said);
  const chosen = link !== null ? given(link.project) : said;
  if (chosen.length === 0) throw new Error('which project? pass its id or its link - listProjects says which there are');
  if (!/^\d+$/.test(chosen)) throw new Error(`${chosen} is not a project id - it is the number after /project/ in the project's link`);
  return chosen;
}

/** The link that opens a file, at a node where one is given. */
function fileLink(key, node) {
  return `https://www.figma.com/design/${key}${node ? `?node-id=${encodeURIComponent(String(node).replace(/:/g, '-'))}` : ''}`;
}

/* ------------------------------------------------------------ the shapes */

/** A colour as #rrggbb, with its alpha where it is not opaque. */
function hexOf(colour, opacity) {
  if (colour === null || typeof colour !== 'object') return null;
  const channel = (value) => Math.round(Math.max(0, Math.min(1, Number(value) || 0)) * 255).toString(16).padStart(2, '0');
  const alpha = (typeof at(colour, 'a') === 'number' ? colour.a : 1) * (typeof opacity === 'number' ? opacity : 1);
  return `#${channel(colour.r)}${channel(colour.g)}${channel(colour.b)}${alpha < 0.999 ? channel(alpha) : ''}`;
}

/** A paint, said in a word or a colour: a solid as its hex, anything else as its kind. */
function paintOf(paint) {
  if (at(paint, 'visible') === false) return null;
  const type = given(at(paint, 'type'));
  if (type === 'SOLID') return hexOf(at(paint, 'color'), at(paint, 'opacity'));
  if (type.startsWith('GRADIENT_')) {
    const stops = (at(paint, 'gradientStops') ?? []).map((stop) => hexOf(at(stop, 'color'))).filter((one) => one !== null);
    return `${type.slice('GRADIENT_'.length).toLowerCase()} gradient ${stops.join(' → ')}`;
  }
  if (type === 'IMAGE') return `image (${given(at(paint, 'scaleMode')).toLowerCase() || 'fill'})`;
  return type.toLowerCase() || null;
}

function paintsOf(paints) {
  if (!Array.isArray(paints)) return [];
  return paints.map(paintOf).filter((one) => one !== null);
}

/** A layer's box, from where Figma puts it on the canvas. */
function boxOf(node) {
  const box = at(node, 'absoluteBoundingBox');
  if (box === null) return null;
  return { x: rounded(at(box, 'x')), y: rounded(at(box, 'y')), width: rounded(at(box, 'width')), height: rounded(at(box, 'height')) };
}

/** What a text layer's type looks like. */
function fontOf(style) {
  if (style === null) return null;
  const font = {
    family: at(style, 'fontFamily'),
    size: at(style, 'fontSize'),
    weight: at(style, 'fontWeight'),
  };
  if (at(style, 'italic') === true) font.italic = true;
  if (typeof at(style, 'lineHeightPx') === 'number') font.lineHeight = rounded(style.lineHeightPx);
  if (typeof at(style, 'letterSpacing') === 'number' && style.letterSpacing !== 0) font.letterSpacing = rounded(style.letterSpacing);
  if (at(style, 'textAlignHorizontal') !== null && style.textAlignHorizontal !== 'LEFT') font.align = String(style.textAlignHorizontal).toLowerCase();
  if (at(style, 'textCase') !== null && style.textCase !== 'ORIGINAL') font.case = String(style.textCase).toLowerCase();
  if (at(style, 'textDecoration') !== null && style.textDecoration !== 'NONE') font.decoration = String(style.textDecoration).toLowerCase();
  return font;
}

/** A frame's auto layout, where it has one: what a developer turns into flex. */
function layoutOf(node) {
  const mode = given(at(node, 'layoutMode'));
  if (mode.length === 0 || mode === 'NONE') return null;
  const layout = {
    direction: mode === 'HORIZONTAL' ? 'row' : mode === 'VERTICAL' ? 'column' : mode.toLowerCase(),
    gap: at(node, 'itemSpacing') ?? 0,
    padding: [at(node, 'paddingTop') ?? 0, at(node, 'paddingRight') ?? 0, at(node, 'paddingBottom') ?? 0, at(node, 'paddingLeft') ?? 0],
    justify: given(at(node, 'primaryAxisAlignItems')).toLowerCase() || 'min',
    align: given(at(node, 'counterAxisAlignItems')).toLowerCase() || 'min',
  };
  if (at(node, 'layoutWrap') === 'WRAP') layout.wrap = true;
  if (at(node, 'primaryAxisSizingMode') !== null) layout.mainSizing = String(node.primaryAxisSizingMode).toLowerCase();
  if (at(node, 'counterAxisSizingMode') !== null) layout.crossSizing = String(node.counterAxisSizingMode).toLowerCase();
  return layout;
}

/**
 * One layer, said compactly: what a person reading the design would note -
 * kind, name, size, colours, text and type, auto layout, corner radius,
 * effects, which component an instance is of and which styles it uses - and
 * its children to the depth left, within the budget one answer has.
 */
function nodeOf(node, depth, budget, names) {
  budget.left -= 1;
  const out = { id: at(node, 'id'), name: at(node, 'name'), type: at(node, 'type') };
  if (at(node, 'visible') === false) out.hidden = true;
  const box = boxOf(node);
  if (box !== null) out.box = box;
  const fills = paintsOf(at(node, 'fills'));
  if (fills.length > 0) out.fills = fills;
  const strokes = paintsOf(at(node, 'strokes'));
  if (strokes.length > 0) {
    out.strokes = strokes;
    if (typeof at(node, 'strokeWeight') === 'number') out.strokeWeight = rounded(node.strokeWeight);
  }
  if (typeof at(node, 'cornerRadius') === 'number' && node.cornerRadius !== 0) out.cornerRadius = rounded(node.cornerRadius);
  else if (Array.isArray(at(node, 'rectangleCornerRadii'))) out.cornerRadius = node.rectangleCornerRadii.map(rounded);
  if (typeof at(node, 'opacity') === 'number' && node.opacity < 1) out.opacity = rounded(node.opacity);
  const effects = (at(node, 'effects') ?? []).filter((one) => at(one, 'visible') !== false);
  if (effects.length > 0) {
    out.effects = effects.map((one) => {
      const kind = given(at(one, 'type')).toLowerCase();
      const offset = at(one, 'offset');
      return kind.includes('shadow')
        ? `${kind} ${rounded(at(offset, 'x')) ?? 0} ${rounded(at(offset, 'y')) ?? 0} ${rounded(at(one, 'radius')) ?? 0} ${hexOf(at(one, 'color')) ?? ''}`.trim()
        : `${kind} ${rounded(at(one, 'radius')) ?? 0}`;
    });
  }
  const layout = layoutOf(node);
  if (layout !== null) out.layout = layout;
  if (at(node, 'layoutSizingHorizontal') !== null || at(node, 'layoutSizingVertical') !== null) {
    out.sizing = [given(at(node, 'layoutSizingHorizontal')).toLowerCase() || null, given(at(node, 'layoutSizingVertical')).toLowerCase() || null];
  }
  if (at(node, 'type') === 'TEXT') {
    out.text = clipped(at(node, 'characters'), 1000);
    const font = fontOf(at(node, 'style'));
    if (font !== null) out.font = font;
  }
  if (at(node, 'componentId') !== null) {
    out.componentId = node.componentId;
    const component = at(names.components, node.componentId);
    if (component !== null) out.component = at(component, 'name');
  }
  const properties = at(node, 'componentProperties');
  if (properties !== null && typeof properties === 'object') {
    out.properties = Object.fromEntries(Object.keys(properties).map((name) => [name.replace(/#[^#]*$/, ''), dig(properties, name, 'value')]));
  }
  const styles = at(node, 'styles');
  if (styles !== null && typeof styles === 'object' && Object.keys(styles).length > 0) {
    out.styles = Object.fromEntries(Object.keys(styles).map((use) => [use, given(dig(names.styles, styles[use], 'name')) || styles[use]]));
  }
  const children = at(node, 'children');
  if (Array.isArray(children) && children.length > 0) {
    if (depth <= 0) {
      out.childCount = children.length;
    } else {
      const kept = [];
      for (const child of children) {
        if (budget.left <= 0) {
          budget.cut = true;
          break;
        }
        kept.push(nodeOf(child, depth - 1, budget, names));
      }
      out.children = kept;
      if (kept.length < children.length) out.childCount = children.length;
    }
  }
  return out;
}

/** The components and styles a file answer named, by id, so a layer can say which it uses. */
function namesOf(json) {
  return { components: at(json, 'components') ?? {}, styles: at(json, 'styles') ?? {} };
}

/** Who did something, said by their handle. */
function personOf(user) {
  return user === null ? null : given(at(user, 'handle')) || given(at(user, 'email')) || null;
}

/* ------------------------------------------------------------- the reads */

function meRead(connection) {
  const me = fig(connection, { path: '/v1/me' }, { scope: 'current_user:read' }).json;
  return { id: at(me, 'id'), handle: at(me, 'handle'), email: at(me, 'email') };
}

function fileRead(figma, file, depth, version) {
  const connection = figmaOf(figma);
  const key = fileKeyOf(file);
  const deep = Math.trunc(Number(depth));
  const asked = Number.isFinite(deep) && deep > 0 ? Math.min(deep, 12) : 0;
  const about = { scope: 'file_content:read', missing: `there is no file ${key} the token's owner can open - check the key, or share the file with them` };
  const json = fig(connection, { path: `/v1/files/${key}`, query: { depth: asked > 0 ? asked : 2, version: given(version) } }, about).json;
  const pages = (dig(json, 'document', 'children') ?? []).filter((one) => one !== null && typeof one === 'object');
  const head = {
    key,
    name: at(json, 'name'),
    editorType: at(json, 'editorType'),
    lastModified: at(json, 'lastModified'),
    version: at(json, 'version'),
    role: at(json, 'role'),
    thumbnailUrl: at(json, 'thumbnailUrl'),
    link: fileLink(key),
    components: Object.keys(at(json, 'components') ?? {}).length,
    componentSets: Object.keys(at(json, 'componentSets') ?? {}).length,
    styles: Object.keys(at(json, 'styles') ?? {}).length,
  };
  if (asked > 0) {
    const budget = { left: MOST_NODES, cut: false };
    const names = namesOf(json);
    const tree = [];
    for (const page of pages) {
      if (budget.left <= 0) {
        budget.cut = true;
        break;
      }
      tree.push(nodeOf(page, asked - 1, budget, names));
    }
    return {
      ...head,
      depth: asked,
      pages: tree,
      ...(budget.cut ? { cut: true, note: `only the first ${MOST_NODES} layers are described - ask getNodes for one frame instead, or lower depth` } : { cut: false }),
    };
  }
  const MOST_FRAMES = 100;
  return {
    ...head,
    pages: pages.map((page) => {
      const top = (at(page, 'children') ?? []).filter((one) => one !== null && typeof one === 'object');
      return {
        id: at(page, 'id'),
        name: at(page, 'name'),
        frames: top.slice(0, MOST_FRAMES).map((one) => {
          const box = boxOf(one);
          return {
            id: at(one, 'id'),
            name: at(one, 'name'),
            type: at(one, 'type'),
            ...(box === null ? {} : { width: box.width, height: box.height }),
            ...(at(one, 'visible') === false ? { hidden: true } : {}),
          };
        }),
        frameCount: top.length,
        ...(top.length > MOST_FRAMES ? { cut: true } : {}),
      };
    }),
    note: 'pages and their top-level layers only - getNodes describes a frame layer by layer, and exportImages shows what it looks like',
  };
}

const DETAILS = ['compact', 'full'];

function nodesRead(figma, file, ids, depth, detail) {
  const connection = figmaOf(figma);
  const { key, nodes } = nodesOf(file, ids);
  if (nodes.length === 0) throw new Error('which layers? pass ids as 1:2,3:4, or a link with node-id in it - getFile lists the frames');
  if (nodes.length > 50) throw new Error(`${nodes.length} ids is more than one call reads - ask for 50 at most`);
  const how = given(detail).toLowerCase() || 'compact';
  if (!DETAILS.includes(how)) throw new Error(`${detail} is not a detail - compact (the default) or full, Figma's own JSON`);
  const deep = Math.trunc(Number(depth));
  const asked = Number.isFinite(deep) && deep >= 0 ? Math.min(deep, 20) : 2;
  const json = fig(
    connection,
    { path: `/v1/files/${key}/nodes`, query: { ids: nodes.join(','), depth: asked + 1 } },
    { scope: 'file_content:read', missing: `there is no file ${key} the token's owner can open`, invalid: 'check the ids are layers of this file, as getFile lists them' },
  ).json;
  const found = at(json, 'nodes') ?? {};
  const missing = nodes.filter((id) => at(found, id) === null || dig(found, id, 'document') === null);
  if (how === 'full') {
    const raw = Object.fromEntries(nodes.filter((id) => !missing.includes(id)).map((id) => [id, dig(found, id, 'document')]));
    const size = JSON.stringify(raw).length;
    if (size > MOST_RAW_CHARS) {
      throw new Error(
        `Figma's JSON for that is ${size} characters, more than one answer carries (${MOST_RAW_CHARS}) - lower depth, ask for fewer or deeper ids, or ask for compact`,
      );
    }
    return { key, file: at(json, 'name'), depth: asked, nodes: raw, ...(missing.length > 0 ? { missing } : {}) };
  }
  const budget = { left: MOST_NODES, cut: false };
  const described = [];
  for (const id of nodes) {
    if (missing.includes(id)) continue;
    if (budget.left <= 0) {
      budget.cut = true;
      break;
    }
    const held = at(found, id);
    described.push({ ...nodeOf(at(held, 'document'), asked, budget, namesOf(held)), link: fileLink(key, id) });
  }
  return {
    key,
    file: at(json, 'name'),
    depth: asked,
    nodes: described,
    ...(missing.length > 0 ? { missing, missingNote: `${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not a layer of this file` } : {}),
    ...(budget.cut ? { cut: true, note: `only the first ${MOST_NODES} layers are described - ask for a child by its id, or lower depth` } : { cut: false }),
  };
}

const NODE_TYPES = [
  'CANVAS', 'FRAME', 'GROUP', 'SECTION', 'COMPONENT', 'COMPONENT_SET', 'INSTANCE', 'TEXT', 'RECTANGLE', 'ELLIPSE',
  'VECTOR', 'LINE', 'STAR', 'REGULAR_POLYGON', 'BOOLEAN_OPERATION', 'SLICE', 'STICKY', 'SHAPE_WITH_TEXT',
  'CONNECTOR', 'TABLE', 'WIDGET', 'EMBED', 'LINK_UNFURL',
];

function nodesFound(figma, file, text, type, page, depth, limit) {
  const connection = figmaOf(figma);
  const key = fileKeyOf(file);
  const words = given(text).toLowerCase();
  const kind = given(type).toUpperCase();
  if (words.length === 0 && kind.length === 0) throw new Error('find what? pass text to look for in layer names and text, or a type, or both');
  if (kind.length > 0 && !NODE_TYPES.includes(kind)) throw new Error(`${type} is not a layer type - it is one of ${NODE_TYPES.join(', ')}`);
  const deep = capped(depth, 6, 30);
  const most = capped(limit, 50, MOST_ROWS);
  const where = given(page);
  let roots;
  let name;
  if (where.length > 0) {
    const pageId = /^\d+:\d+$/.test(where.replace(/-/g, ':')) ? where.replace(/-/g, ':') : null;
    let id = pageId;
    if (id === null) {
      const outline = fig(connection, { path: `/v1/files/${key}`, query: { depth: 1 } }, { scope: 'file_content:read', missing: `there is no file ${key} the token's owner can open` }).json;
      const pages = dig(outline, 'document', 'children') ?? [];
      const match = pages.find((one) => given(at(one, 'name')).toLowerCase() === where.toLowerCase());
      if (match === undefined) throw new Error(`the file has no page named ${where} - its pages are ${pages.map((one) => at(one, 'name')).join(', ')}`);
      id = at(match, 'id');
    }
    const json = fig(connection, { path: `/v1/files/${key}/nodes`, query: { ids: id, depth: deep } }, { scope: 'file_content:read' }).json;
    name = at(json, 'name');
    const held = dig(json, 'nodes', id, 'document');
    if (held === null) throw new Error(`${where} is not a page of this file`);
    roots = [held];
  } else {
    const json = fig(connection, { path: `/v1/files/${key}`, query: { depth: deep } }, { scope: 'file_content:read', missing: `there is no file ${key} the token's owner can open` }).json;
    name = at(json, 'name');
    roots = dig(json, 'document', 'children') ?? [];
  }
  const matches = [];
  let more = false;
  let seen = 0;
  const walk = (node, pageName, path) => {
    seen += 1;
    const label = given(at(node, 'name'));
    const content = at(node, 'type') === 'TEXT' ? given(at(node, 'characters')) : '';
    const hit =
      (kind.length === 0 || at(node, 'type') === kind) &&
      (words.length === 0 || label.toLowerCase().includes(words) || content.toLowerCase().includes(words));
    if (hit && at(node, 'type') !== 'CANVAS') {
      if (matches.length >= most) {
        more = true;
        return;
      }
      const box = boxOf(node);
      matches.push({
        id: at(node, 'id'),
        name: label,
        type: at(node, 'type'),
        page: pageName,
        path: path.join(' / '),
        ...(content.length > 0 ? { text: clipped(content, 200) } : {}),
        ...(box === null ? {} : { width: box.width, height: box.height }),
        link: fileLink(key, at(node, 'id')),
      });
    }
    for (const child of at(node, 'children') ?? []) {
      if (more) return;
      walk(child, pageName, at(node, 'type') === 'CANVAS' ? [] : [...path, label]);
    }
  };
  for (const root of roots) walk(root, at(root, 'name'), []);
  return {
    key,
    file: name,
    depth: deep,
    matches,
    shown: matches.length,
    searched: seen,
    ...(more ? { cut: true, note: `only the first ${most} matches are listed - narrow by type or page, or raise limit` } : { cut: false }),
    ...(matches.length === 0 ? { hint: `nothing matched in the top ${deep} levels - a deeper layer needs a larger depth, or a page to look in` } : {}),
  };
}

const FORMATS = ['png', 'jpg', 'svg', 'pdf'];
const TYPES = { png: 'image/png', jpg: 'image/jpeg', svg: 'image/svg+xml', pdf: 'application/pdf' };

/** A short, stable hash of some text, for a store key that stays a key. */
function hashOf(text) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36);
}

/**
 * One rendered layer fetched from where Figma put it and kept in the session's
 * store, under the key a model looks at a picture by and any tool that
 * attaches or uploads a file takes. Answers the key, or why there is none.
 */
function keep(address, key, id, format, scale) {
  /* The address is pre-signed; the token is not sent there. */
  const fetched = orknux.http.download(address);
  if (fetched.error !== undefined) {
    return { reason: `could not fetch the picture Figma rendered: ${fetched.error} - the proxy rules have to allow ${hostOf(address)}` };
  }
  if (fetched.status >= 400) return { reason: `the picture's address answered ${fetched.status} - export it again` };
  const type = TYPES[format];
  const store = `${format === 'png' || format === 'jpg' ? 'picture' : 'file'}.figma.${hashOf(`${key}|${id}|${scale}`)}.${format}`;
  let kept;
  if (format === 'svg') {
    const text = orknux.encoding.decodeBase64(fetched.base64);
    kept = text.error === undefined
      ? orknux.session.store.put(store, text.text, { contentType: type, binary: false })
      : orknux.session.store.put(store, fetched.base64, { contentType: type, binary: true });
  } else {
    kept = orknux.session.store.put(store, fetched.base64, { contentType: type, binary: true });
  }
  if (kept.error !== undefined) {
    return { reason: String(kept.error), base64: fetched.base64, bytes: fetched.size };
  }
  return { contentKey: store, bytes: fetched.size };
}

function imagesExported(figma, file, ids, format, scale, keepPictures) {
  const connection = figmaOf(figma);
  const { key, nodes } = nodesOf(file, ids);
  if (nodes.length === 0) throw new Error('which layers? pass ids as 1:2,3:4, or a link with node-id in it - getFile lists the frames');
  if (nodes.length > 50) throw new Error(`${nodes.length} ids is more than one export takes - ask for 50 at most`);
  const kind = given(format).toLowerCase().replace(/^jpeg$/, 'jpg') || 'png';
  if (!FORMATS.includes(kind)) throw new Error(`${format} is not a format Figma exports - png, jpg, svg or pdf`);
  const size = Number(scale);
  const factor = Number.isFinite(size) && size > 0 ? Math.min(Math.max(size, 0.01), 4) : 1;
  const json = fig(
    connection,
    { path: `/v1/images/${key}`, query: { ids: nodes.join(','), format: kind, ...(kind === 'svg' || kind === 'pdf' ? {} : { scale: factor }) } },
    {
      scope: 'file_content:read',
      missing: `there is no file ${key} the token's owner can open`,
      invalid: 'check the ids are layers of this file; a very large frame at a high scale is refused - lower scale',
    },
  ).json;
  if (given(at(json, 'err')).length > 0) throw new Error(`Figma could not render that: ${at(json, 'err')}`);
  const images = at(json, 'images') ?? {};
  const wanted = keepPictures !== false;
  let fetched = 0;
  let storeless = null;
  const exported = nodes.map((id) => {
    const address = at(images, id);
    if (typeof address !== 'string' || address.length === 0) {
      return { id, url: null, reason: 'Figma rendered nothing for it - it is hidden, empty, or not a layer of this file' };
    }
    const one = { id, url: address, link: fileLink(key, id) };
    if (!wanted) return one;
    if (storeless !== null) return { ...one, reason: storeless };
    if (fetched >= MOST_PICTURES) return { ...one, reason: `not fetched: one call keeps at most ${MOST_PICTURES} - export the rest on their own` };
    fetched += 1;
    const kept = keep(address, key, id, kind, factor);
    if (kept.contentKey !== undefined) return { ...one, contentKey: kept.contentKey, bytes: kept.bytes };
    /*
     * Outside a session there is nowhere to keep it, so the bytes go back - a
     * workflow step hands them on. Inside one, a store that refused is said,
     * because an agent handed a wall of base64 instead can do nothing with it.
     */
    if (/no session store here/.test(kept.reason) && kept.base64 !== undefined) {
      storeless = kept.reason;
      return { ...one, base64: kept.base64, bytes: kept.bytes, contentType: TYPES[kind] };
    }
    return { ...one, reason: kept.reason };
  });
  const keys = exported.filter((one) => one.contentKey !== undefined);
  return {
    key,
    format: kind,
    ...(kind === 'svg' || kind === 'pdf' ? {} : { scale: factor }),
    images: exported,
    note:
      (keys.length > 0
        ? kind === 'png' || kind === 'jpg'
          ? 'each picture is kept under its contentKey - picture_view shows it to you, and any tool that attaches or uploads a file takes the key. '
          : 'each file is kept under its contentKey, for any tool that attaches or uploads a file. '
        : '') + "Figma's own addresses expire after 30 days.",
  };
}

function projectsListed(figma, team) {
  const connection = figmaOf(figma);
  const id = teamOf(connection, team);
  const json = fig(connection, { path: `/v1/teams/${id}/projects` }, {
    scope: 'projects:read',
    missing: `there is no team ${id} the token's owner belongs to`,
    forbidden: 'the projects endpoint needs a token with projects:read, which Figma grants only to private OAuth apps and some plans',
  }).json;
  const projects = (at(json, 'projects') ?? []).map((one) => ({ id: String(at(one, 'id')), name: at(one, 'name') }));
  return { team: id, name: at(json, 'name'), projects, total: projects.length };
}

function projectFilesListed(figma, project) {
  const connection = figmaOf(figma);
  const id = projectOf(project);
  const json = fig(connection, { path: `/v1/projects/${id}/files` }, { scope: 'projects:read', missing: `there is no project ${id} the token's owner can see` }).json;
  const files = (at(json, 'files') ?? [])
    .map((one) => ({ key: at(one, 'key'), name: at(one, 'name'), lastModified: at(one, 'last_modified'), thumbnailUrl: at(one, 'thumbnail_url'), link: fileLink(at(one, 'key')) }))
    .sort((a, b) => String(b.lastModified).localeCompare(String(a.lastModified)));
  return { project: id, name: at(json, 'name'), files, total: files.length };
}

function versionsListed(figma, file, limit) {
  const connection = figmaOf(figma);
  const key = fileKeyOf(file);
  const most = capped(limit, 30, MOST_ROWS);
  const about = { scope: 'file_versions:read', missing: `there is no file ${key} the token's owner can open` };
  const rows = [];
  let answered = fig(connection, { path: `/v1/files/${key}/versions`, query: { page_size: Math.min(most, 50) } }, about).json;
  let pages = 1;
  let next = '';
  for (;;) {
    rows.push(...(at(answered, 'versions') ?? []));
    next = given(dig(answered, 'pagination', 'next_page'));
    if (next.length === 0 || rows.length >= most || pages >= MOST_PAGES) break;
    answered = fig(connection, { path: next }, about).json;
    pages += 1;
  }
  const versions = rows.slice(0, most).map((one) => ({
    id: at(one, 'id'),
    created: at(one, 'created_at'),
    label: at(one, 'label') || null,
    description: at(one, 'description') ? clipped(at(one, 'description'), 1000) : null,
    author: personOf(at(one, 'user')),
  }));
  return {
    key,
    versions,
    shown: versions.length,
    ...(rows.length > most || next.length > 0 ? { cut: true, note: `only the newest ${versions.length} versions are listed - raise limit for more` } : { cut: false }),
    hint: 'getFile with version set to an id reads the file as it was then',
  };
}

/** Every comment on a file, as Figma answers them, with the message as markdown. */
function commentsOf(connection, key) {
  return (
    at(
      fig(connection, { path: `/v1/files/${key}/comments`, query: { as_md: 'true' } }, { scope: 'file_comments:read', missing: `there is no file ${key} the token's owner can open` }).json,
      'comments',
    ) ?? []
  );
}

/** A comment said compactly. */
function commentOf(key, one) {
  const node = dig(one, 'client_meta', 'node_id');
  return {
    id: String(at(one, 'id')),
    author: personOf(at(one, 'user')),
    created: at(one, 'created_at'),
    message: clipped(at(one, 'message'), 2000),
    ...(node !== null ? { node, link: fileLink(key, node) } : {}),
  };
}

function commentsListed(figma, file, includeResolved, limit) {
  const connection = figmaOf(figma);
  const key = fileKeyOf(file);
  const most = capped(limit, 50, MOST_ROWS);
  const all = commentsOf(connection, key);
  const replies = new Map();
  for (const one of all) {
    const parent = given(at(one, 'parent_id'));
    if (parent.length === 0) continue;
    if (!replies.has(parent)) replies.set(parent, []);
    replies.get(parent).push(one);
  }
  const roots = all
    .filter((one) => given(at(one, 'parent_id')).length === 0)
    .filter((one) => includeResolved === true || at(one, 'resolved_at') === null)
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  const threads = roots.slice(0, most).map((one) => ({
    ...commentOf(key, one),
    resolved: at(one, 'resolved_at'),
    replies: (replies.get(String(at(one, 'id'))) ?? [])
      .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
      .map((reply) => commentOf(key, reply)),
  }));
  const open = all.filter((one) => given(at(one, 'parent_id')).length === 0 && at(one, 'resolved_at') === null).length;
  return {
    key,
    threads,
    shown: threads.length,
    open,
    ...(roots.length > most ? { cut: true, note: `only the newest ${most} threads are listed - raise limit for more` } : { cut: false }),
  };
}

/** A component or component set, from a file's or a team's library listing. */
function componentOf(one) {
  const frame = at(one, 'containing_frame');
  return {
    name: at(one, 'name'),
    key: at(one, 'key'),
    nodeId: at(one, 'node_id'),
    file: at(one, 'file_key'),
    description: given(at(one, 'description')).length > 0 ? clipped(at(one, 'description'), 400) : null,
    page: at(frame, 'pageName'),
    frame: at(frame, 'name'),
    ...(at(frame, 'containingComponentSet') !== null ? { set: dig(frame, 'containingComponentSet', 'name') } : {}),
    updated: at(one, 'updated_at'),
  };
}

function styleOf(one) {
  return {
    name: at(one, 'name'),
    type: at(one, 'style_type'),
    key: at(one, 'key'),
    nodeId: at(one, 'node_id'),
    file: at(one, 'file_key'),
    description: given(at(one, 'description')).length > 0 ? clipped(at(one, 'description'), 400) : null,
    updated: at(one, 'updated_at'),
  };
}

/**
 * A library's components, component sets or styles - of one file, or of a
 * team's published library, paged by cursor to `most`.
 */
function libraryListed(connection, file, team, what, most) {
  const about = { scope: 'library_content:read', missing: 'no file or team the token can see by that key or id' };
  if (given(file).length > 0) {
    const key = fileKeyOf(file);
    const json = fig(connection, { path: `/v1/files/${key}/${what}` }, { ...about, scope: 'library_content:read' }).json;
    const items = dig(json, 'meta', what) ?? [];
    return { from: { file: key }, items, cut: false };
  }
  const id = teamOf(connection, team);
  const items = [];
  let after = '';
  let pages = 0;
  for (;;) {
    const json = fig(connection, { path: `/v1/teams/${id}/${what}`, query: { page_size: Math.min(most, 1000), after } }, { ...about, scope: 'team_library_content:read' }).json;
    items.push(...(dig(json, 'meta', what) ?? []));
    after = given(dig(json, 'meta', 'cursor', 'after'));
    pages += 1;
    if (after.length === 0 || after === '0' || items.length >= most || pages >= MOST_PAGES) break;
  }
  return { from: { team: id }, items, cut: items.length > most || (after.length > 0 && after !== '0') };
}

function componentsListed(figma, file, team, search, sets, limit) {
  const connection = figmaOf(figma);
  const most = capped(limit, 100, MOST_ROWS);
  const words = given(search).toLowerCase();
  const kind = sets === true ? 'component_sets' : 'components';
  const listed = libraryListed(connection, file, team, kind, words.length > 0 ? MOST_ROWS : most);
  const all = listed.items.map(componentOf).filter((one) => words.length === 0 || `${one.name} ${one.set ?? ''} ${one.description ?? ''}`.toLowerCase().includes(words));
  const shown = all.slice(0, most).sort((a, b) => String(a.name).localeCompare(String(b.name)));
  return {
    ...listed.from,
    kind: sets === true ? 'component sets' : 'components',
    components: shown,
    shown: shown.length,
    ...(listed.cut || all.length > most ? { cut: true, note: `only the first ${shown.length} are listed - narrow with search, or raise limit` } : { cut: false }),
    ...(shown.length === 0 && listed.from.file !== undefined
      ? { hint: 'a file lists here only what it has published to a library - getFile counts the components a file holds, and findNodes finds them by type COMPONENT' }
      : {}),
  };
}

const STYLE_TYPES = ['FILL', 'TEXT', 'EFFECT', 'GRID'];

function stylesListed(figma, file, team, type, limit) {
  const connection = figmaOf(figma);
  const most = capped(limit, 200, MOST_ROWS);
  const kind = given(type).toUpperCase();
  if (kind.length > 0 && !STYLE_TYPES.includes(kind)) throw new Error(`${type} is not a style type - FILL, TEXT, EFFECT or GRID`);
  const listed = libraryListed(connection, file, team, 'styles', kind.length > 0 ? MOST_ROWS : most);
  const all = listed.items.map(styleOf).filter((one) => kind.length === 0 || one.type === kind);
  const shown = all.slice(0, most).sort((a, b) => `${a.type} ${a.name}`.localeCompare(`${b.type} ${b.name}`));
  return {
    ...listed.from,
    styles: shown,
    shown: shown.length,
    ...(listed.cut || all.length > most ? { cut: true, note: `only the first ${shown.length} are listed - narrow by type, or raise limit` } : { cut: false }),
    ...(shown.length === 0 && listed.from.file !== undefined
      ? { hint: "a file lists here only the styles it has published to a library - getNodes names the styles a layer uses, and getVariables reads the file's variables" }
      : {}),
  };
}

function variablesRead(figma, file, collection, limit) {
  const connection = figmaOf(figma);
  const key = fileKeyOf(file);
  const most = capped(limit, 300, 2000);
  const answered = fig(
    connection,
    { path: `/v1/files/${key}/variables/local`, allow: [403] },
    { scope: 'file_variables:read', missing: `there is no file ${key} the token's owner can open` },
  );
  if (answered.status === 403) {
    const said = given(at(answered.json, 'message') ?? at(answered.json, 'err'));
    /* A token Figma does not accept is that, whatever the plan. */
    if (/invalid token|expired/i.test(said)) {
      throw refusal({ ...answered, body: JSON.stringify(answered.json) }, 'GET', `/v1/files/${key}/variables/local`, { scope: 'file_variables:read' });
    }
    throw Object.assign(
      new Error(
        `Figma would not hand over this file's variables (403${said.length > 0 ? `: ${clipped(said, 300)}` : ''}). ` +
          "Figma's REST API serves variables only to full members of an Enterprise organization, with a token carrying " +
          'the file_variables:read scope - on any other plan they cannot be read this way. listStyles and getNodes still say which colours and type a design uses.',
      ),
      { status: 403 },
    );
  }
  const meta = at(answered.json, 'meta') ?? {};
  const variables = at(meta, 'variables') ?? {};
  const collections = at(meta, 'variableCollections') ?? {};
  const wanted = given(collection).toLowerCase();
  const valueOf = (value) => {
    if (value === null || typeof value !== 'object') return value;
    if (at(value, 'type') === 'VARIABLE_ALIAS') return `→ ${given(dig(variables, value.id, 'name')) || value.id}`;
    if (typeof at(value, 'r') === 'number') return hexOf(value);
    return value;
  };
  let left = most;
  const out = [];
  for (const id of Object.keys(collections)) {
    const held = collections[id];
    if (wanted.length > 0 && given(at(held, 'name')).toLowerCase() !== wanted && id.toLowerCase() !== wanted) continue;
    const modes = (at(held, 'modes') ?? []).map((mode) => ({ id: at(mode, 'modeId'), name: at(mode, 'name') }));
    const ids = (at(held, 'variableIds') ?? []).filter((one) => at(variables, one) !== null);
    const listed = ids.slice(0, Math.max(0, left)).map((one) => {
      const variable = variables[one];
      const values = at(variable, 'valuesByMode') ?? {};
      return {
        name: at(variable, 'name'),
        type: at(variable, 'resolvedType'),
        values: Object.fromEntries(modes.map((mode) => [mode.name, valueOf(at(values, mode.id))])),
        ...(given(at(variable, 'description')).length > 0 ? { description: clipped(variable.description, 300) } : {}),
        ...(dig(variable, 'codeSyntax', 'WEB') !== null ? { css: variable.codeSyntax.WEB } : {}),
      };
    });
    left -= listed.length;
    out.push({
      id,
      name: at(held, 'name'),
      modes: modes.map((mode) => mode.name),
      defaultMode: given((modes.find((mode) => mode.id === at(held, 'defaultModeId')) ?? {}).name) || null,
      ...(at(held, 'remote') === true ? { remote: true } : {}),
      variables: listed,
      total: ids.length,
    });
  }
  if (wanted.length > 0 && out.length === 0) {
    throw new Error(`the file has no variable collection named ${collection} - it has ${Object.keys(collections).map((id) => at(collections[id], 'name')).join(', ') || 'none'}`);
  }
  const shown = out.reduce((sum, one) => sum + one.variables.length, 0);
  const total = out.reduce((sum, one) => sum + one.total, 0);
  return {
    key,
    collections: out,
    shown,
    ...(shown < total ? { cut: true, note: `only the first ${shown} of ${total} variables are listed - ask for one collection, or raise limit` } : { cut: false }),
  };
}

/* ------------------------------------------------------------ the writes */

function commentPosted(figma, file, message, node, x, y) {
  const connection = figmaOf(figma);
  mayChange(connection, 'postComment');
  const key = fileKeyOf(file);
  const text = given(message);
  if (text.length === 0) throw new Error('no message was given - say what the comment says');
  const link = linkOf(file);
  const pinned = given(node).length > 0 ? nodeIdOf(node) : link !== null ? link.node : null;
  const dx = Number(x);
  const dy = Number(y);
  const offset = { x: Number.isFinite(dx) ? dx : 0, y: Number.isFinite(dy) ? dy : 0 };
  const body = { message: text, ...(pinned !== null ? { client_meta: { node_id: pinned, node_offset: offset } } : {}) };
  if (pinned === null && (offset.x !== 0 || offset.y !== 0)) body.client_meta = offset;
  const made = fig(connection, { method: 'POST', path: `/v1/files/${key}/comments`, body }, {
    scope: 'file_comments:write',
    missing: `there is no file ${key} the token's owner can open`,
    invalid: 'check the node id is a layer of this file',
  }).json;
  return { key, posted: commentOf(key, made), ...(pinned === null ? { note: 'posted on the file as a whole, not pinned to a layer' } : {}) };
}

function commentReplied(figma, file, commentId, message) {
  const connection = figmaOf(figma);
  mayChange(connection, 'replyToComment');
  const key = fileKeyOf(file);
  const text = given(message);
  if (text.length === 0) throw new Error('no message was given - say what the reply says');
  const id = given(commentId);
  if (!/^\d+$/.test(id)) throw new Error(`${commentId} is not a comment id - listComments answers them`);
  /* Figma takes a reply only to a thread's first comment, so a reply to a reply goes to its thread. */
  const all = commentsOf(connection, key);
  const target = all.find((one) => String(at(one, 'id')) === id);
  if (target === undefined) throw new Error(`the file has no comment ${id} - listComments says which there are`);
  const root = given(at(target, 'parent_id')) || id;
  const made = fig(connection, { method: 'POST', path: `/v1/files/${key}/comments`, body: { message: text, comment_id: root } }, {
    scope: 'file_comments:write',
    missing: `there is no file ${key} the token's owner can open`,
  }).json;
  return { key, thread: root, posted: commentOf(key, made) };
}

function commentDeleted(figma, file, commentId) {
  const connection = figmaOf(figma);
  mayChange(connection, 'deleteComment');
  const key = fileKeyOf(file);
  const id = given(commentId);
  if (!/^\d+$/.test(id)) throw new Error(`${commentId} is not a comment id - listComments answers them`);
  const all = commentsOf(connection, key);
  const target = all.find((one) => String(at(one, 'id')) === id);
  if (target === undefined) throw new Error(`the file has no comment ${id} - nothing was deleted`);
  const me = meRead(connection);
  if (String(dig(target, 'user', 'id')) !== String(me.id)) {
    throw new Error(`comment ${id} is ${personOf(at(target, 'user')) ?? 'somebody else'}'s, and Figma lets a token delete only its own owner's comments - nothing was deleted`);
  }
  fig(connection, { method: 'DELETE', path: `/v1/files/${key}/comments/${id}` }, { scope: 'file_comments:write', missing: `comment ${id} is already gone` });
  return { key, deleted: id, message: clipped(at(target, 'message'), 300) };
}

/* ------------------------------------------------------ the declarations */

const CONNECTION = {
  name: 'figma',
  type: 'connection',
  description: 'Which Figma to ask: a Figma connection, which carries the personal access token.',
};

const FILE = {
  name: 'file',
  type: 'string',
  description: "The file: its key, or a Figma link to it (https://www.figma.com/design/<key>/...). A link's node-id is read too.",
};

const IDS = (description) => ({ name: 'ids', type: 'string', required: false, default: '', description });

const LIMIT = (most, cap) => ({ name: 'limit', type: 'number', required: false, default: most, description: `At most this many, ${most} unless given, ${cap} at most.` });

const TEAM = {
  name: 'team',
  type: 'string',
  required: false,
  default: '',
  description: "A team's id, or a link to the team's page; left empty, the connection's default team.",
};

const GUIDE = `
A **personal access token** is what this calls Figma with, sent as
\`X-Figma-Token\` to the connection's URL and nowhere else.

Make one in Figma: the account menu, **Settings**, **Security**, **Personal
access tokens**, **Generate new token**. Give it an expiry and these scopes:

- **file_content:read** - files, layers and exported pictures
- **file_metadata:read**, **file_versions:read** - a file's history
- **file_comments:read** - comments; **file_comments:write** to post them
- **library_content:read**, **team_library_content:read** - components and styles
- **projects:read** - a team's projects and their files, where offered
- **file_variables:read** - variables, Enterprise plans only
- **current_user:read** - testing the connection

**URL** is \`https://api.figma.com\`, the default. **Authentication** is *API
key*, with the token as the secret.

**Default team** is the number after \`/team/\` in the link to a team's page,
used wherever a call names none. **Changes allowed** set to \`yes\` lets
posting, replying to and deleting comments through this connection; empty,
they are refused before anything is sent.

The installation's proxy rules must allow \`api.figma.com\`, and
\`figma-alpha-api.s3.us-west-2.amazonaws.com\` for exported pictures. Testing
the connection asks Figma whose token it is.
`.trim();

const FIGMA_SKILL = `# Working from a Figma design

Figma's REST API reads a design and comments on it. It cannot change a layer,
a frame, a style or a word of text - nothing here edits the design, so do not
offer to; say what should change and, where allowed, leave it as a comment.

1. **Start from the link.** Every call takes a file as its key or as the link
   somebody pasted, and a link's \`node-id\` names the layer:

       figma_getNodes {"figma": 3, "file": "https://www.figma.com/design/AbC123/App?node-id=12-34", "depth": 3}

2. **Overview before detail.** \`figma_getFile\` answers the pages and their
   top-level frames, and nothing deeper - a whole file's tree is far too
   large to read. Then \`figma_getNodes\` on one frame, a depth of 2 to 4,
   says what it is made of: sizes, colours as hex, text with its font,
   auto layout (direction, gap, padding - what a developer writes as flex),
   corner radius, effects, which component an instance is and which styles a
   layer uses. \`figma_findNodes\` finds a layer by name, text or type.
3. **Look at it.** \`figma_exportImages\` renders frames as PNG and keeps each
   under a \`contentKey\`; \`picture_view\` with that key shows it to you. Look
   before describing a screen or comparing it with an implementation - a
   layer list is not what the design looks like. A scale of 1 is enough to
   read; 2 for detail.
4. **The design system.** \`figma_listComponents\` and \`figma_listStyles\` read a
   file's or a team's published library; \`figma_getVariables\` reads a file's
   variables with their value in every mode - on an Enterprise plan only, and
   it says so otherwise.
5. **What changed and what was said.** \`figma_listVersions\` is the history;
   \`figma_getFile\` with a \`version\` id reads the file as it was.
   \`figma_listComments\` answers the open threads with their replies and the
   layer each is pinned to.

## Commenting

Posting, replying and deleting are refused unless the connection allows
changes - say so rather than looking for a way round. Read the thread before
replying; pin a new comment to the layer it is about (\`node\`), and keep it to
what a designer can act on. A comment is posted as the token's owner, and only
their own comments can be deleted.
`;

export default class Figma extends OrknuxPlugin {
  id() {
    return 'figma';
  }

  apiVersion() {
    return 1;
  }

  connectionTypes() {
    return [
      {
        name: 'figma',
        label: 'Figma',
        description: "Figma's REST API, with a personal access token: files, layers, exported pictures, libraries, versions and comments.",
        urlPlaceholder: DEFAULT_API,
        defaultUrl: DEFAULT_API,
        guide: GUIDE,
        fields: [
          {
            name: 'teamId',
            label: 'Default team',
            description: "The team whose projects and library are meant where a call names none: the number after /team/ in the team page's link. Optional.",
            placeholder: '1234567890123456789',
          },
          {
            name: 'allowChanges',
            label: 'Changes allowed',
            description: 'yes lets the calls that write to Figma run through this connection - posting, replying to and deleting comments. Empty, they are refused.',
            placeholder: 'no',
          },
        ],
        /* Testing a connection asks whose token it is, and reaches the default team where one is set. */
        check: (connection) => {
          let me;
          try {
            me = meRead(figmaOf(connection));
          } catch (failed) {
            return { ok: false, message: failed.message };
          }
          const who = `${me.handle ?? 'an unnamed account'}${me.email ? ` (${me.email})` : ''}`;
          const team = given(dig(connection, 'fields', 'teamId'));
          let teamSaid = '';
          if (team.length > 0) {
            if (!/^\d+$/.test(team)) return { ok: false, message: `signed in as ${who}, but the default team ${team} is not a team id - it is the number after /team/ in the team page's link` };
            try {
              const listed = projectsListed(connection, team);
              teamSaid = `, team ${listed.name ?? team} with ${listed.total} project${listed.total === 1 ? '' : 's'}`;
            } catch (failed) {
              teamSaid = `; the default team could not be read: ${failed.message}`;
            }
          }
          return { ok: true, message: `the token is ${who}'s${teamSaid}${changesAllowed(connection) ? '; changes allowed' : '; read only'}` };
        },
      },
    ];
  }

  permissions() {
    return [];
  }

  capabilities() {
    // Every request goes to the connection's Figma host, or fetches a picture Figma rendered.
    return ['NETWORK_REQUEST'];
  }

  skills() {
    return [
      new OrknuxSkill({
        id: 'figma-working-from-a-design',
        name: 'Working from a Figma design',
        description:
          'How to read a Figma file without drowning in it - overview, then one frame, then a picture to look at - where the colours, type, components and variables are, and what commenting may and may not do.',
        content: FIGMA_SKILL,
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
        name: 'getFile',
        description:
          "Reads a Figma file's outline: its name, editor, last change and version, the components, component " +
          'sets and styles it uses, and each page with its top-level frames (id, name, type, size). Never the ' +
          'whole layer tree - with depth given (1 to 12) it answers that many levels compactly, capped at 600 ' +
          'layers. version is a version id from listVersions, to read the file as it was. Reads only.',
        params: [
          CONNECTION,
          FILE,
          { name: 'depth', type: 'number', required: false, default: 0, description: 'Levels of layers to describe; 0, the outline only.' },
          { name: 'version', type: 'string', required: false, default: '' },
        ],
        returnType: 'map',
        run: (figma, file, depth, version) => fileRead(figma, file, depth, version),
      }),

      new OrknuxFunction({
        name: 'getNodes',
        description:
          'Reads layers by id and describes each compactly with its children to depth (2 unless given, 20 at ' +
          'most): type, name, box, fills and strokes as hex, corner radius, opacity, effects, auto layout ' +
          '(direction, gap, padding, alignment), sizing, text with its font, the component an instance is of ' +
          'and its properties, and the styles it uses. ids are node ids (1:2) or links, comma separated; ' +
          "left empty, a link given as file names the layer. detail full answers Figma's own JSON instead, " +
          'refused where it is too large. Reads only.',
        params: [
          CONNECTION,
          FILE,
          IDS('Node ids, as 1:2 or 1-2, or links with node-id - comma separated, 50 at most.'),
          { name: 'depth', type: 'number', required: false, default: 2 },
          { name: 'detail', type: 'string', required: false, default: 'compact' },
        ],
        returnType: 'map',
        run: (figma, file, ids, depth, detail) => nodesRead(figma, file, ids, depth, detail),
      }),

      new OrknuxFunction({
        name: 'findNodes',
        description:
          'Finds layers in a file by name or text (case-insensitive, part of it is enough) and by type ' +
          '(FRAME, COMPONENT, INSTANCE, TEXT, SECTION...), answering each with id, page, the path of names ' +
          'down to it, its size and a link. page narrows to one page by name or id. Layers deeper than depth ' +
          '(6 unless given, 30 at most) are not searched. limit caps it, 50 unless given. Reads only.',
        params: [
          CONNECTION,
          FILE,
          { name: 'text', type: 'string', required: false, default: '' },
          { name: 'type', type: 'string', required: false, default: '' },
          { name: 'page', type: 'string', required: false, default: '' },
          { name: 'depth', type: 'number', required: false, default: 6 },
          LIMIT(50, MOST_ROWS),
        ],
        returnType: 'map',
        run: (figma, file, text, type, page, depth, limit) => nodesFound(figma, file, text, type, page, depth, limit),
      }),

      new OrknuxFunction({
        name: 'exportImages',
        description:
          'Renders layers as pictures - png (the default), jpg, svg or pdf - and keeps up to six in this ' +
          'session, each under a contentKey that picture_view shows and any tool that attaches or uploads a ' +
          "file takes; Figma's own address comes back too. ids are node ids or links, comma separated; left " +
          'empty, a link given as file names the layer. scale is 1 unless given, 0.01 to 4, for png and jpg. ' +
          'keep false answers the addresses only. Reads only.',
        params: [
          CONNECTION,
          FILE,
          IDS('Node ids, as 1:2 or 1-2, or links with node-id - comma separated, 50 at most.'),
          { name: 'format', type: 'string', required: false, default: 'png' },
          { name: 'scale', type: 'number', required: false, default: 1 },
          { name: 'keep', type: 'boolean', required: false, default: true },
        ],
        returnType: 'map',
        run: (figma, file, ids, format, scale, keepPictures) => imagesExported(figma, file, ids, format, scale, keepPictures),
      }),

      new OrknuxFunction({
        name: 'listProjects',
        description:
          "Lists a team's projects, with their ids for listProjectFiles. team is the number after /team/ in " +
          "the team page's link, or that link; left empty, the connection's default team. Reads only.",
        params: [CONNECTION, TEAM],
        returnType: 'map',
        run: (figma, team) => projectsListed(figma, team),
      }),

      new OrknuxFunction({
        name: 'listProjectFiles',
        description:
          "Lists a project's files, most recently changed first: key, name, last change, thumbnail and link. " +
          'project is its id from listProjects, or a link to it. Reads only.',
        params: [CONNECTION, { name: 'project', type: 'string', description: "The project's id, or its link." }],
        returnType: 'map',
        run: (figma, project) => projectFilesListed(figma, project),
      }),

      new OrknuxFunction({
        name: 'listVersions',
        description:
          "Lists a file's version history, newest first: id, when, the label and description somebody gave " +
          'it (autosaves have none) and who. getFile with version reads the file as it was. limit caps it, ' +
          '30 unless given. Reads only.',
        params: [CONNECTION, FILE, LIMIT(30, MOST_ROWS)],
        returnType: 'map',
        run: (figma, file, limit) => versionsListed(figma, file, limit),
      }),

      new OrknuxFunction({
        name: 'listComments',
        description:
          "Lists a file's comment threads, newest first, each with its replies in order: id, author, when, " +
          'the message as markdown, and the layer it is pinned to with a link. Open threads only unless ' +
          'includeResolved. limit caps the threads, 50 unless given. Reads only.',
        params: [CONNECTION, FILE, { name: 'includeResolved', type: 'boolean', required: false, default: false }, LIMIT(50, MOST_ROWS)],
        returnType: 'map',
        run: (figma, file, includeResolved, limit) => commentsListed(figma, file, includeResolved, limit),
      }),

      new OrknuxFunction({
        name: 'listComponents',
        description:
          'Lists published components - or component sets, with sets true - of one file, or of a team library ' +
          "when file is left empty (the connection's default team unless team is given): name, key, node id, " +
          'file, description, page, frame and set. search narrows by name or description. limit caps it, 100 ' +
          'unless given. Reads only.',
        params: [
          CONNECTION,
          { ...FILE, required: false, default: '', description: 'A file key or link; left empty, a team library.' },
          TEAM,
          { name: 'search', type: 'string', required: false, default: '' },
          { name: 'sets', type: 'boolean', required: false, default: false },
          LIMIT(100, MOST_ROWS),
        ],
        returnType: 'map',
        run: (figma, file, team, search, sets, limit) => componentsListed(figma, file, team, search, sets, limit),
      }),

      new OrknuxFunction({
        name: 'listStyles',
        description:
          'Lists published styles - colours (FILL), type (TEXT), EFFECT and GRID - of one file, or of a team ' +
          "library when file is left empty: name, type, key, node id, file and description. getNodes reads a " +
          "style's node for its values. type narrows to one kind. limit caps it, 200 unless given. Reads only.",
        params: [
          CONNECTION,
          { ...FILE, required: false, default: '', description: 'A file key or link; left empty, a team library.' },
          TEAM,
          { name: 'type', type: 'string', required: false, default: '' },
          LIMIT(200, MOST_ROWS),
        ],
        returnType: 'map',
        run: (figma, file, team, type, limit) => stylesListed(figma, file, team, type, limit),
      }),

      new OrknuxFunction({
        name: 'getVariables',
        description:
          "Reads a file's local variables by collection, with each mode's value - colours as hex, aliases as " +
          'the variable they point at - and the CSS name where one is set. collection narrows to one by name. ' +
          "Figma serves variables only on Enterprise plans; elsewhere it is refused and says so. limit caps " +
          'the variables, 300 unless given. Reads only.',
        params: [CONNECTION, FILE, { name: 'collection', type: 'string', required: false, default: '' }, LIMIT(300, 2000)],
        returnType: 'map',
        run: (figma, file, collection, limit) => variablesRead(figma, file, collection, limit),
      }),

      new OrknuxFunction({
        name: 'postComment',
        description:
          'Posts a comment on a file as the token\'s owner - a change, which the connection must allow. node ' +
          'pins it to a layer (an id or a link; a link given as file brings its own), x and y offset it from ' +
          "the layer's corner; with no node it is on the file as a whole. Answers the comment and its id.",
        params: [
          CONNECTION,
          FILE,
          { name: 'message', type: 'string' },
          { name: 'node', type: 'string', required: false, default: '' },
          { name: 'x', type: 'number', required: false, default: 0 },
          { name: 'y', type: 'number', required: false, default: 0 },
        ],
        returnType: 'map',
        run: (figma, file, message, node, x, y) => commentPosted(figma, file, message, node, x, y),
      }),

      new OrknuxFunction({
        name: 'replyToComment',
        description:
          "Replies in a comment's thread as the token's owner - a change, which the connection must allow. " +
          'commentId is any comment of the thread, from listComments. Answers the reply and its id.',
        params: [CONNECTION, FILE, { name: 'commentId', type: 'string' }, { name: 'message', type: 'string' }],
        returnType: 'map',
        run: (figma, file, commentId, message) => commentReplied(figma, file, commentId, message),
      }),

      new OrknuxFunction({
        name: 'deleteComment',
        description:
          "Deletes one of the token's owner's own comments - a change, which the connection must allow. " +
          "Somebody else's comment is refused before anything is sent. commentId is from listComments.",
        params: [CONNECTION, FILE, { name: 'commentId', type: 'string' }],
        returnType: 'map',
        run: (figma, file, commentId) => commentDeleted(figma, file, commentId),
      }),
    ];
  }
}
