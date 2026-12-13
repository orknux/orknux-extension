/*
 * Miro - the whiteboards one access token can see, read and drawn on from a
 * workflow or by an agent: which boards there are, what is on one (sticky
 * notes, shapes, text, cards, frames, images, app cards and the connectors
 * between them) as short rows with their words and where they sit, the tags
 * and the people - and, behind a switch on the connection, the things a
 * facilitator does: add a sticky note, a shape, some text, a card, a frame or
 * a connector, lay a whole brainstorm out as a grid that does not overlap,
 * move or reword an item, tag it, delete it, and make or copy a board.
 *
 * ## Why the REST calls are written by hand
 *
 * The rule in orknux-server is to use a vendor's SDK rather than hand-roll its
 * protocol, and this file is the exception that rule names: a plugin is
 * JavaScript run in GraalJS with no host access, no module loader, no sockets
 * and no Node, and it reaches the network only through `orknux.http`, the door
 * the server hands it under NETWORK_REQUEST and the installation's proxy
 * rules. `@mirohq/miro-api` is built on Node's HTTP stack and cannot run here,
 * so Miro's REST API v2 is spoken directly below - a bearer token, JSON in and
 * out, cursor and offset paging - in the narrowest form that works.
 *
 * ## What it will not do
 *
 * Nothing that changes a board runs unless the connection says changes are
 * allowed - the `allowChanges` field, empty by default - on top of whatever the
 * agent was granted. A workflow calls a plugin function without any agent
 * grant, so the connection is the one switch that holds for both doors.
 *
 * The token goes to the connection's own host and nowhere else: a `next` link
 * naming another host is refused rather than followed with it.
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

/** A number rounded for reading - positions are floats nobody needs the tail of. */
function round(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.round(number) : null;
}

/** A size rounded up to a whole unit, without a float's last digit pushing it one further. */
function whole(value) {
  return Math.ceil(Math.round(value * 1000) / 1000);
}

/** A map a caller gave, or an empty one. */
function mapOf(value, what) {
  if (value === undefined || value === null || value === '') return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error(`${what} is a map, as {"x": 0, "y": 0}`);
  return value;
}

/** A number out of a map a caller gave, or null where it is not there. */
function numberIn(map, name, what) {
  const value = map[name];
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number)) throw new Error(`${what}.${name} is not a number - it was ${JSON.stringify(value)}`);
  return number;
}

/** Every list is capped, and so is how many pages are read to fill it. */
const MOST_ITEMS = 2000;
const MOST_PAGES = 60;
/** Miro's own page sizes: 50 for items, connectors, boards, tags and members. */
const PAGE = 50;
/** The most a bulk create takes in one request - Miro's limit, and it is all or nothing. */
const BULK = 20;
/** The most sticky notes one createStickyNotes lays out. */
const MOST_NOTES = 200;

/* ------------------------------------------------------- the connection */

const DEFAULT_API = 'https://api.miro.com';

/**
 * The connection a call named, checked for what calling Miro takes.
 *
 * Only a connection of this plugin's own kind crosses with `url`, `secret` and
 * `fields`; anything else arrives as a bare handle, so saying which it was is
 * kinder than a request with no token.
 */
function miroOf(connection) {
  if (connection === undefined || connection === null || connection === '') {
    throw new Error('no Miro connection was given, and every Miro call needs one');
  }
  if (typeof connection !== 'object' || typeof connection.url !== 'string') {
    throw new Error(
      "the miro argument names a connection that is not a Miro connection of this plugin's kind, " +
        'so its token never reached the plugin - pass a Miro connection',
    );
  }
  if (typeof connection.secret !== 'string' || connection.secret.trim().length === 0) {
    throw new Error("the Miro connection has no access token - store the Miro app's access token as the connection's secret");
  }
  return connection;
}

/** The API's root for this connection, without a trailing slash. */
function apiRoot(connection) {
  const url = given(connection.url).replace(/\/+$/, '').replace(/\/v[12]$/i, '');
  const root = url.length === 0 ? DEFAULT_API : url;
  const origin = originOf(root);
  if (origin === null || origin.scheme !== 'https') {
    throw new Error(`the Miro connection's URL ${root} should be an https address with a plain host, as https://api.miro.com`);
  }
  return root;
}

/**
 * An address's scheme, host and port, or null where its authority is anything
 * but a plain host name and an optional port. There is no URL class in the
 * sandbox, and reading less strictly than the server's HTTP client is how a
 * token leaks: `https://api.miro.com:x@evil.example/` reads as Miro's host up
 * to its first colon, while the client sends it to evil.example with
 * `api.miro.com:x` as its user. So userinfo, IP literals, percent escapes and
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

/** The token as a bearer header wants it: a pasted "Bearer x" is forgiven. */
function tokenOf(connection) {
  return connection.secret.trim().replace(/^bearer\s+/i, '');
}

/** Whether changes may be made through this connection. */
function changesAllowed(connection) {
  return ['yes', 'true', 'on', '1'].includes(given(dig(connection, 'fields', 'allowChanges')).toLowerCase());
}

/** Refuses a change before anything is sent, saying where the switch is. */
function mayChange(connection, what) {
  if (!changesAllowed(connection)) {
    throw new Error(
      `${what} changes Miro, and this Miro connection does not allow changes - nothing was sent. ` +
        'Whoever administers the connection sets its "Changes allowed" field to yes to let changing calls through it.',
    );
  }
}

/* ------------------------------------------------------- the rate limit */

/**
 * What Miro last said about the credit budget. Miro meters a token in credits
 * per minute - a read costs less than a write, a bulk create more - and says
 * on every response how many are left; this keeps the last word so an answer
 * can warn before the next call is refused rather than after.
 */
let BUDGET = null;

function budgetFrom(headers) {
  const limit = Number(headerOf(headers, 'x-ratelimit-limit'));
  const remaining = Number(headerOf(headers, 'x-ratelimit-remaining'));
  if (!Number.isFinite(limit) || !Number.isFinite(remaining) || limit <= 0 || headerOf(headers, 'x-ratelimit-remaining') === null) return;
  BUDGET = { limit, remaining, resetsIn: secondsUntil(headerOf(headers, 'x-ratelimit-reset')) };
}

/**
 * Seconds until a reset Miro named - which it gives as a Unix time, though a
 * small number is read as seconds already, so either spelling is understood.
 */
function secondsUntil(said) {
  const text = given(said);
  if (!/^\d+(\.\d+)?$/.test(text)) return null;
  const number = Number(text);
  if (number > 1e12) return Math.max(0, Math.ceil(number / 1000 - Date.now() / 1000));
  if (number > 1e9) return Math.max(0, Math.ceil(number - Date.now() / 1000));
  return Math.ceil(number);
}

/** The warning an answer carries when the budget is nearly spent, or nothing. */
function budgetNote() {
  if (BUDGET === null || BUDGET.remaining > BUDGET.limit * 0.2) return {};
  return {
    rateLimit: {
      remaining: BUDGET.remaining,
      limit: BUDGET.limit,
      ...(BUDGET.resetsIn === null ? {} : { resetsInSeconds: BUDGET.resetsIn }),
      note: `only ${BUDGET.remaining} of this token's ${BUDGET.limit} Miro credits for the minute are left - ask for less, or wait for the reset, before large reads or bulk creates`,
    },
  };
}

/**
 * A 429 said as one, with how long Miro asked to be left alone.
 *
 * The sandbox has no way to wait - a plugin call has a wall clock, and a sleep
 * inside it spends that clock - so the call fails here, and the server, which
 * reads the same Retry-After off the response on its way through the door,
 * waits outside the sandbox and calls again where the wait is short enough.
 */
function throttled(answered) {
  const after = headerOf(answered.headers, 'retry-after');
  const seconds =
    after !== null && /^\d+$/.test(after.trim())
      ? Number(after.trim())
      : secondsUntil(headerOf(answered.headers, 'x-ratelimit-reset'));
  return Object.assign(
    new Error(
      "Miro is refusing these requests because this token's credit budget for the minute is spent (429)" +
        (seconds !== null ? ` - it resets in ${seconds} seconds` : '') +
        '. Nothing was changed by the refused request; ask again after that, and ask for less at once (a smaller limit, one board, one type).',
    ),
    { status: 429, retryAfter: seconds },
  );
}

/* ------------------------------------------------------------------ API */

/** What Miro's refusals mean for whoever reads them, by status. */
const STATUS_HINTS = {
  400: 'Miro could not take the request as it was written',
  401: 'the access token was not accepted - it may be mistyped, revoked, or an expiring OAuth token past its hour; make a new one and store it on the connection',
  403: "the token may not do this - it needs the boards:write scope to change a board, and its user has to be able to edit that board (a viewer or commenter cannot); a board in another team is out of the token's reach",
  404: "there is nothing there that this token can see - check the id or link, and that the board is shared with the token's user or team",
  409: 'Miro refused it as a conflict with the board as it stands',
  413: 'the request was larger than Miro takes - send fewer items at once',
  415: 'Miro did not take the body as JSON',
};

/** Why Miro refused a request, readably. */
function refusal(answered, method, path) {
  const json = jsonOf(answered);
  const message = given(at(json, 'message'));
  const code = given(at(json, 'code'));
  const fields = Array.isArray(dig(json, 'context', 'fields'))
    ? dig(json, 'context', 'fields')
        .slice(0, 5)
        .map((one) => `${given(at(one, 'field'))}: ${given(at(one, 'message')) || given(at(one, 'reason'))}`)
    : [];
  const text = String(answered.body ?? '').trim();
  const said =
    message.length > 0
      ? `${code.length > 0 ? `${code}: ` : ''}${clipped(message, 500)}`
      : text.length > 0 && !text.startsWith('<')
        ? clipped(text, 300)
        : '';
  const hint = STATUS_HINTS[answered.status];
  return Object.assign(
    new Error(
      `Miro answered ${answered.status}${said.length > 0 ? ` - ${said}` : ''}` +
        (fields.length > 0 ? ` (${fields.join('; ')})` : '') +
        (hint === undefined ? '' : ` - ${hint}`) +
        ` [${method} ${path}]`,
    ),
    { status: answered.status, code: code.length > 0 ? code : null },
  );
}

/** The address a request goes to: a path on the connection's host, or a link Miro handed back on that same host. */
function addressOf(connection, asked) {
  const root = apiRoot(connection);
  if (/^https?:\/\//i.test(asked.path)) {
    if (!sameOrigin(asked.path, root)) {
      throw new Error(`${hostOf(asked.path)} is not this connection's Miro host (${hostOf(root)}) over https, so the token is not sent there`);
    }
    return asked.path;
  }
  const query = asked.query ?? {};
  const parts = Object.keys(query)
    .filter((key) => given(query[key]).length > 0)
    .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(String(query[key]))}`);
  return `${root}${asked.path}${parts.length === 0 ? '' : (asked.path.includes('?') ? '&' : '?') + parts.join('&')}`;
}

/**
 * One request to Miro, answered as `{status, json}` or thrown in words.
 *
 * `allow` names statuses that are answers rather than failures - a 404 where
 * the question was whether something exists.
 */
function call(connection, asked) {
  const method = asked.method ?? 'GET';
  const where = addressOf(connection, asked);
  const answered = orknux.http.request({
    url: where,
    method,
    headers: Object.assign(
      { authorization: `Bearer ${tokenOf(connection)}`, accept: 'application/json' },
      asked.body === undefined ? {} : { 'content-type': 'application/json' },
    ),
    ...(asked.body === undefined ? {} : { body: asked.body }),
  });
  const path = where.replace(/^https?:\/\/[^/]+/i, '').split('?')[0];
  if (answered.error !== undefined) {
    throw new Error(`could not reach Miro at ${hostOf(where)}: ${answered.error} - the installation's proxy rules have to allow api.miro.com`);
  }
  budgetFrom(answered.headers);
  if (answered.status === 429) throw throttled(answered);
  if (answered.status >= 400 && !(asked.allow ?? []).includes(answered.status)) {
    throw refusal(answered, method, path);
  }
  return { status: answered.status, json: jsonOf(answered) };
}

/**
 * Every row of a cursor-paged list (items, connectors), following the cursor
 * until `most` are held or MOST_PAGES were read - and saying which, so a cut
 * list is never read as all of it.
 */
function cursored(connection, path, query, most) {
  const rows = [];
  let cursor = '';
  let pages = 0;
  let total = null;
  for (;;) {
    const answered = call(connection, { path, query: { ...query, limit: PAGE, cursor } }).json;
    pages += 1;
    const data = at(answered, 'data');
    if (Array.isArray(data)) rows.push(...data);
    if (total === null && Number.isFinite(Number(at(answered, 'total')))) total = Number(at(answered, 'total'));
    cursor = given(at(answered, 'cursor'));
    if (cursor.length === 0 || rows.length >= most || pages >= MOST_PAGES || !Array.isArray(data) || data.length === 0) break;
  }
  return { rows: rows.slice(0, most), cut: rows.length > most || cursor.length > 0, total };
}

/** The same for the offset-paged lists (boards, tags, members). */
function offsetted(connection, path, query, most) {
  const rows = [];
  let total = null;
  let pages = 0;
  for (;;) {
    const answered = call(connection, { path, query: { ...query, limit: PAGE, offset: rows.length } }).json;
    pages += 1;
    const data = at(answered, 'data');
    if (Array.isArray(data)) rows.push(...data);
    if (Number.isFinite(Number(at(answered, 'total')))) total = Number(at(answered, 'total'));
    const more = Array.isArray(data) && data.length === PAGE && (total === null || rows.length < total);
    if (!more || rows.length >= most || pages >= MOST_PAGES) break;
  }
  return { rows: rows.slice(0, most), cut: rows.length > most || (total !== null && total > Math.min(rows.length, most)), total };
}

/** What a list answers beside its rows: whether it was cut, and a sentence saying so. */
function cutNote(cut, shown, what, how) {
  return cut ? { cut: true, note: `only the first ${shown} ${what} are listed - ${how}` } : { cut: false };
}

/* ------------------------------------------------- boards, items, links */

const BOARD_ID = /^[A-Za-z0-9_-]{4,}=*$/;
const ITEM_ID = /^\d{1,30}$/;

/**
 * A board and, where a link carried one, an item - out of an id or a link.
 *
 * A board link is `https://miro.com/app/board/uXjVO1234=/`, and a link to one
 * item on it adds `?moveToWidget=<item id>`; the id ends in `=` more often than
 * not, and arrives percent-encoded from some places.
 */
function referenceOf(value) {
  const said = given(value);
  if (said.length === 0) return { board: '', item: '', linked: false };
  const link = /miro\.com\/app\/(?:board|live-embed|embed)\/([^/?#\s]+)/i.exec(said);
  if (link !== null) {
    let board;
    try {
      board = decodeURIComponent(link[1]);
    } catch {
      board = link[1];
    }
    const widget = /[?&#](?:moveToWidget|widget|itemId)=(\d+)/i.exec(said);
    return { board, item: widget === null ? '' : widget[1], linked: true };
  }
  if (/^https?:\/\//i.test(said)) {
    throw new Error(`${said} is not a Miro board link - one looks like https://miro.com/app/board/uXjVO1234abc=/`);
  }
  return { board: said, item: '', linked: false };
}

/** The board a call meant: the one given, by id or link, or the connection's default. */
function boardOf(connection, value) {
  let board = referenceOf(value).board;
  if (board.length === 0) board = referenceOf(dig(connection, 'fields', 'defaultBoard')).board;
  if (board.length === 0) {
    throw new Error('which board? pass its id or its link (https://miro.com/app/board/<id>/), or set a default board on the Miro connection - listBoards says which there are');
  }
  if (!BOARD_ID.test(board)) throw new Error(`${board} is not a Miro board id - one looks like uXjVO1234abc=, and a board's link carries it`);
  return board;
}

/**
 * The board and the item a call meant. An item link names its board as well,
 * so the board may be left empty when the item is given as a link.
 */
function itemOf(connection, boardValue, itemValue, what = 'item') {
  const fromLink = referenceOf(itemValue);
  const fromItem = fromLink.linked ? fromLink : { board: '', item: '' };
  const said = given(itemValue);
  const item = fromItem.item.length > 0 ? fromItem.item : /^https?:\/\//i.test(said) ? '' : said;
  if (item.length === 0) {
    throw new Error(`which ${what}? pass its id (listItems answers them) or a link to it, as https://miro.com/app/board/<board>/?moveToWidget=<id>`);
  }
  if (!ITEM_ID.test(item)) throw new Error(`${item} is not a Miro item id - those are long numbers, as 3458764512345678901`);
  const givenBoard = referenceOf(boardValue).board;
  if (givenBoard.length > 0 && fromItem.board.length > 0 && givenBoard !== fromItem.board) {
    throw new Error(`the ${what} link is on board ${fromItem.board}, not on ${givenBoard} - pass one board`);
  }
  const board = boardOf(connection, givenBoard.length > 0 ? givenBoard : fromItem.board);
  return { board, item };
}

/** A board id as it goes into a path: the `=` it ends with left as it is. */
function boardPath(board) {
  return `/v2/boards/${encodeURIComponent(board).replace(/%3D/gi, '=')}`;
}

/** A board's link, as Miro spells one. */
function boardLink(board) {
  return `https://miro.com/app/board/${board}/`;
}

/** An item's link: the board's, opened on that item. */
function itemLink(board, item) {
  return `https://miro.com/app/board/${board}/?moveToWidget=${item}&cot=14`;
}

/* --------------------------------------------------------------- content */

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** What an item says, without the HTML Miro keeps it in. */
function plainOf(html) {
  const text = String(html ?? '')
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\/\s*(p|div|li|h[1-6])\s*>/gi, '\n')
    .replace(/<\s*li[^>]*>/gi, '- ')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name) => {
      if (name[0] === '#') {
        const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
      }
      return ENTITIES[name.toLowerCase()] ?? whole;
    });
  return text
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line, index, all) => line.length > 0 || (index > 0 && all[index - 1].length > 0))
    .join('\n')
    .trim();
}

/** The markup Miro takes inline, which a caller may send. */
const INLINE_HTML = /<\/?(p|br|strong|b|em|i|u|s|a|ul|ol|li|span)\b[^>]*>/i;

/** The names of those tags, matched whole. */
const INLINE_TAGS = /^(p|br|strong|b|em|i|u|s|a|ul|ol|li|span)$/i;

/** Any tag, for picking the allowed ones out of written HTML. */
const ANY_TAG = /<(\/?)([A-Za-z][A-Za-z0-9]*)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/g;

/** Text in written HTML escaped, leaving an entity the caller already wrote as it is. */
function escaped(text) {
  return text
    .replace(/&(?!(?:#\d{1,7}|#x[0-9A-Fa-f]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});)/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * One allowed tag, rebuilt rather than passed on: its name, and for a link
 * only an http, https or mailto href. Every other attribute - an event
 * handler, a style - is dropped, since nothing here can say what Miro would
 * make of it.
 */
function inlineTag(closing, name, attributes) {
  const tag = name.toLowerCase();
  if (closing) return tag === 'br' ? '' : `</${tag}>`;
  if (tag !== 'a') return `<${tag}>`;
  const found = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(attributes);
  const href = found === null ? '' : (found[1] ?? found[2] ?? found[3]).trim();
  return /^(https?:|mailto:)/i.test(href) ? `<a href="${escaped(href).replace(/"/g, '&quot;')}">` : '<a>';
}

/**
 * Content to write. Where the caller wrote Miro's inline tags, those tags are
 * kept and everything else is escaped - a `<script>` or an `<img onerror>`
 * beside a `<b>` is shown as text, not sent as markup. Otherwise it is plain
 * text, escaped, with its line breaks kept as paragraphs.
 */
function contentOf(text) {
  const said = String(text ?? '');
  if (INLINE_HTML.test(said)) {
    let out = '';
    let from = 0;
    for (const found of said.matchAll(ANY_TAG)) {
      const allowed = INLINE_TAGS.test(found[2]);
      out += escaped(said.slice(from, found.index));
      out += allowed ? inlineTag(found[1] === '/', found[2], found[3]) : escaped(found[0]);
      from = found.index + found[0].length;
    }
    return out + escaped(said.slice(from));
  }
  return said
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .split(/\r?\n/)
    .map((line) => `<p>${line}</p>`)
    .join('');
}

/** The colours a sticky note may be - Miro takes these names and no others. */
const STICKY_COLORS = [
  'gray', 'light_yellow', 'yellow', 'orange', 'light_green', 'green', 'dark_green', 'cyan',
  'light_pink', 'pink', 'violet', 'red', 'light_blue', 'blue', 'dark_blue', 'black',
];

/** The same names as colours, for everything else - which Miro takes only as hex. */
const NAMED_HEX = {
  gray: '#e6e6e6', light_yellow: '#fff9b1', yellow: '#f5d128', orange: '#ff9d48', light_green: '#d5f692',
  green: '#c9df56', dark_green: '#93d275', cyan: '#67c6c0', light_pink: '#ffcee0', pink: '#ea94bb',
  violet: '#be88c7', red: '#f16c7f', light_blue: '#a6ccf5', blue: '#6cd8fa', dark_blue: '#9ea9ff',
  black: '#1a1a1a', white: '#ffffff',
};

const COLOR_ALIASES = { grey: 'gray', purple: 'violet', lightyellow: 'light_yellow', lightgreen: 'light_green', darkgreen: 'dark_green', lightpink: 'light_pink', lightblue: 'light_blue', darkblue: 'dark_blue' };

function colorName(value) {
  const name = given(value).toLowerCase().replace(/[\s-]+/g, '_');
  return COLOR_ALIASES[name.replace(/_/g, '')] ?? COLOR_ALIASES[name] ?? name;
}

/** A sticky note's colour, by one of Miro's names. */
function stickyColorOf(value) {
  const name = colorName(value);
  if (name.length === 0) return 'light_yellow';
  if (!STICKY_COLORS.includes(name)) {
    throw new Error(`${value} is not a sticky note colour - Miro takes ${STICKY_COLORS.join(', ')}`);
  }
  return name;
}

/** Any other colour: hex, or one of the sticky names turned into its hex. */
function hexOf(value, what) {
  const said = given(value);
  if (said.length === 0) return null;
  if (/^#?[0-9a-f]{6}$/i.test(said)) return `#${said.replace(/^#/, '').toLowerCase()}`;
  if (/^#?[0-9a-f]{3}$/i.test(said)) {
    const short = said.replace(/^#/, '').toLowerCase();
    return `#${short[0]}${short[0]}${short[1]}${short[1]}${short[2]}${short[2]}`;
  }
  const hex = NAMED_HEX[colorName(said)];
  if (hex === undefined) throw new Error(`${said} is not a colour for ${what} - give hex as #ff9d48, or one of ${Object.keys(NAMED_HEX).join(', ')}`);
  return hex;
}

/** The shapes Miro draws. */
const SHAPES = [
  'rectangle', 'round_rectangle', 'circle', 'triangle', 'rhombus', 'parallelogram', 'trapezoid', 'pentagon',
  'hexagon', 'octagon', 'wedge_round_rectangle_callout', 'star', 'flow_chart_predefined_process', 'cloud',
  'cross', 'can', 'right_arrow', 'left_arrow', 'left_right_arrow', 'left_brace', 'right_brace',
];

/** The colours a tag may be. */
const TAG_COLORS = ['red', 'light_green', 'cyan', 'yellow', 'magenta', 'green', 'blue', 'gray', 'violet', 'dark_green', 'dark_blue', 'black'];

/** The item types a board listing can be narrowed to, and what Miro calls each in a path. */
const ITEM_TYPES = ['sticky_note', 'shape', 'text', 'card', 'frame', 'image', 'app_card', 'document', 'embed', 'preview'];
const PATHS = {
  sticky_note: 'sticky_notes', shape: 'shapes', text: 'texts', card: 'cards', frame: 'frames',
  image: 'images', app_card: 'app_cards', document: 'documents', embed: 'embeds',
};
const TYPE_ALIASES = { sticky: 'sticky_note', stickies: 'sticky_note', sticky_notes: 'sticky_note', note: 'sticky_note', notes: 'sticky_note', connectors: 'connector', line: 'connector', lines: 'connector', arrow: 'connector', arrows: 'connector' };

/** The types a caller asked for, comma separated, each checked. */
function typesOf(value) {
  const said = given(value);
  if (said.length === 0) return [];
  const types = said.split(/[,\s]+/).filter((one) => one.length > 0).map((one) => {
    const name = one.toLowerCase().replace(/-/g, '_');
    const plain = TYPE_ALIASES[name] ?? (name.endsWith('s') && ITEM_TYPES.includes(name.slice(0, -1)) ? name.slice(0, -1) : name);
    if (plain !== 'connector' && !ITEM_TYPES.includes(plain)) {
      throw new Error(`${one} is not an item type - Miro's are ${[...ITEM_TYPES, 'connector'].join(', ')}`);
    }
    return plain;
  });
  return [...new Set(types)];
}

/* ----------------------------------------------------- items, compactly */

/** The words an item carries, whichever field its type keeps them in. */
function textOf(item) {
  const data = at(item, 'data') ?? {};
  const type = at(item, 'type');
  if (type === 'card' || type === 'app_card') {
    const title = plainOf(at(data, 'title'));
    const description = plainOf(at(data, 'description'));
    return description.length > 0 ? `${title}\n${description}`.trim() : title;
  }
  if (type === 'frame' || type === 'image' || type === 'document') return plainOf(at(data, 'title'));
  if (type === 'embed' || type === 'preview') return given(at(data, 'url'));
  return plainOf(at(data, 'content'));
}

/** An item's colour, as its type keeps it. */
function colorOf(item) {
  const style = at(item, 'style') ?? {};
  return at(style, 'fillColor') ?? at(style, 'cardTheme') ?? null;
}

/** An item as a short row: what it is, what it says, where it sits and in which frame. */
function compact(item, frames = {}, most = 500) {
  const parent = given(dig(item, 'parent', 'id'));
  const text = textOf(item);
  const row = {
    id: String(at(item, 'id') ?? ''),
    type: at(item, 'type'),
    text: clipped(text, most),
    x: round(dig(item, 'position', 'x')),
    y: round(dig(item, 'position', 'y')),
    width: round(dig(item, 'geometry', 'width')),
    height: round(dig(item, 'geometry', 'height')),
  };
  const color = colorOf(item);
  if (color !== null) row.color = color;
  if (parent.length > 0) {
    row.frame = parent;
    if (frames[parent] !== undefined) row.frameTitle = frames[parent];
  }
  const tags = dig(item, 'data', 'tagIds') ?? at(item, 'tagIds');
  if (Array.isArray(tags) && tags.length > 0) row.tags = tags.map(String);
  const shape = dig(item, 'data', 'shape');
  if (at(item, 'type') === 'shape' && shape !== null) row.shape = shape;
  return row;
}

/** A connector as a short row: which item to which, and what it says. */
function compactConnector(connector, texts = {}) {
  const from = given(dig(connector, 'startItem', 'id'));
  const to = given(dig(connector, 'endItem', 'id'));
  const captions = (at(connector, 'captions') ?? []).map((one) => plainOf(at(one, 'content'))).filter((one) => one.length > 0);
  return {
    id: String(at(connector, 'id') ?? ''),
    type: 'connector',
    from,
    ...(texts[from] !== undefined ? { fromText: texts[from] } : {}),
    to,
    ...(texts[to] !== undefined ? { toText: texts[to] } : {}),
    ...(captions.length > 0 ? { caption: captions.join(' / ') } : {}),
    shape: at(connector, 'shape'),
  };
}

/** Every frame on a board, id to title, for naming the frame an item is in. */
function frameTitles(connection, board, most = 500) {
  const listed = cursored(connection, `${boardPath(board)}/items`, { type: 'frame' }, most);
  const titles = {};
  for (const frame of listed.rows) titles[String(at(frame, 'id'))] = plainOf(dig(frame, 'data', 'title')) || '(untitled frame)';
  return titles;
}

/** One item, read; a connector is looked for where an item is not found. */
function readItem(connection, board, item) {
  const found = call(connection, { path: `${boardPath(board)}/items/${item}`, allow: [404] });
  if (found.status !== 404) return found.json;
  const connector = call(connection, { path: `${boardPath(board)}/connectors/${item}`, allow: [404] });
  if (connector.status !== 404) return { ...connector.json, type: 'connector' };
  throw new Error(`board ${board} has no item ${item} that this token can see - listItems says what is on it`);
}

/* ------------------------------------------------------------- the reads */

function boardRow(board) {
  return {
    id: at(board, 'id'),
    name: at(board, 'name'),
    description: clipped(given(at(board, 'description')), 300),
    link: at(board, 'viewLink') ?? (at(board, 'id') === null ? null : boardLink(at(board, 'id'))),
    owner: dig(board, 'owner', 'name'),
    team: dig(board, 'team', 'name'),
    modifiedAt: at(board, 'modifiedAt'),
  };
}

function boardsListed(miro, query, limit) {
  const connection = miroOf(miro);
  const most = capped(limit, 50, 500);
  const words = given(query);
  const team = given(dig(connection, 'fields', 'teamId'));
  const listed = offsetted(
    connection,
    '/v2/boards',
    { ...(words.length > 0 ? { query: words } : {}), ...(team.length > 0 ? { team_id: team } : {}), sort: 'last_modified' },
    most,
  );
  const boards = listed.rows.map(boardRow);
  return {
    boards,
    shown: boards.length,
    ...(listed.total !== null ? { total: listed.total } : {}),
    ...cutNote(listed.cut, boards.length, 'boards', 'search with query, or raise limit'),
    ...(boards.length === 0 ? { note: words.length > 0 ? `no board this token can see matches ${words}` : 'this token sees no board - its user has to be a member of a board, or of the team it lives in' } : {}),
    ...budgetNote(),
  };
}

function boardRead(miro, boardValue) {
  const connection = miroOf(miro);
  const board = boardOf(connection, boardValue);
  const json = call(connection, { path: boardPath(board) }).json;
  return {
    ...boardRow(json),
    createdAt: at(json, 'createdAt'),
    createdBy: dig(json, 'createdBy', 'name'),
    modifiedBy: dig(json, 'modifiedBy', 'name'),
    yourRole: dig(json, 'currentUserMembership', 'role'),
    sharing: dig(json, 'policy', 'sharingPolicy', 'access'),
    ...budgetNote(),
  };
}

function itemsListed(miro, boardValue, typesValue, limit, frameValue) {
  const connection = miroOf(miro);
  const board = boardOf(connection, boardValue);
  const types = typesOf(typesValue);
  const most = capped(limit, 200, MOST_ITEMS);
  const frame = given(frameValue).length > 0 ? itemOf(connection, board, frameValue, 'frame').item : '';
  const base = `${boardPath(board)}/items`;
  const scope = frame.length > 0 ? { parent_item_id: frame } : {};

  const itemTypes = types.filter((one) => one !== 'connector');
  const wantsConnectors = types.includes('connector');
  const rows = [];
  let cut = false;
  let total = null;
  if (types.length === 0 || itemTypes.length > 0) {
    const asks = itemTypes.length === 0 ? [''] : itemTypes;
    for (const type of asks) {
      if (rows.length >= most) {
        cut = true;
        break;
      }
      const listed = cursored(connection, base, { ...scope, ...(type.length > 0 ? { type } : {}) }, most - rows.length);
      rows.push(...listed.rows);
      cut = cut || listed.cut;
      if (asks.length === 1) total = listed.total;
    }
  }

  // Frames are named wherever an item sits in one, from the rows when they hold the frames, else asked once.
  let frames = {};
  for (const row of rows) if (at(row, 'type') === 'frame') frames[String(at(row, 'id'))] = plainOf(dig(row, 'data', 'title')) || '(untitled frame)';
  const parents = rows.map((row) => given(dig(row, 'parent', 'id'))).filter((id) => id.length > 0 && frames[id] === undefined);
  if (parents.length > 0) frames = { ...frameTitles(connection, board), ...frames };

  const items = rows.map((row) => compact(row, frames));
  let connectors = [];
  if (wantsConnectors && frame.length === 0) {
    const listed = cursored(connection, `${boardPath(board)}/connectors`, {}, Math.max(1, most - items.length));
    const texts = {};
    for (const item of items) texts[item.id] = clipped(item.text, 80);
    connectors = listed.rows.map((one) => compactConnector(one, texts));
    cut = cut || listed.cut;
  }
  const byType = {};
  for (const one of [...items, ...connectors]) byType[one.type] = (byType[one.type] ?? 0) + 1;
  return {
    board,
    ...(frame.length > 0 ? { frame, frameTitle: frames[frame] ?? null } : {}),
    items: [...items, ...connectors],
    shown: items.length + connectors.length,
    byType,
    ...(total !== null && itemTypes.length <= 1 && !wantsConnectors ? { total } : {}),
    ...cutNote(cut, items.length + connectors.length, 'items', 'narrow by type or frame, or raise limit'),
    ...(wantsConnectors && frame.length > 0 ? { connectorsNote: 'connectors belong to the board rather than a frame - listConnectors lists them' } : {}),
    ...budgetNote(),
  };
}

function itemRead(miro, boardValue, itemValue) {
  const connection = miroOf(miro);
  const { board, item } = itemOf(connection, boardValue, itemValue);
  const read = readItem(connection, board, item);
  if (at(read, 'type') === 'connector') {
    const ends = {};
    for (const end of [given(dig(read, 'startItem', 'id')), given(dig(read, 'endItem', 'id'))]) {
      if (end.length === 0) continue;
      const one = call(connection, { path: `${boardPath(board)}/items/${end}`, allow: [404] });
      if (one.status !== 404) ends[end] = clipped(textOf(one.json), 200);
    }
    return { board, ...compactConnector(read, ends), style: at(read, 'style') ?? {}, link: itemLink(board, item), ...budgetNote() };
  }
  const parent = given(dig(read, 'parent', 'id'));
  const frames = {};
  if (parent.length > 0) {
    const frame = call(connection, { path: `${boardPath(board)}/items/${parent}`, allow: [404] });
    if (frame.status !== 404) frames[parent] = plainOf(dig(frame.json, 'data', 'title')) || '(untitled frame)';
  }
  return {
    board,
    ...compact(read, frames, 20000),
    ...(given(dig(read, 'data', 'dueDate')).length > 0 ? { dueDate: dig(read, 'data', 'dueDate') } : {}),
    ...(given(dig(read, 'data', 'imageUrl')).length > 0 ? { imageUrl: dig(read, 'data', 'imageUrl') } : {}),
    positionRelativeTo: dig(read, 'position', 'relativeTo'),
    style: at(read, 'style') ?? {},
    createdAt: at(read, 'createdAt'),
    createdBy: dig(read, 'createdBy', 'id'),
    modifiedAt: at(read, 'modifiedAt'),
    link: itemLink(board, item),
    ...budgetNote(),
  };
}

function frameItemsListed(miro, boardValue, frameValue, limit) {
  const connection = miroOf(miro);
  const { board, item: frame } = itemOf(connection, boardValue, frameValue, 'frame');
  const read = call(connection, { path: `${boardPath(board)}/items/${frame}`, allow: [404] });
  if (read.status === 404) throw new Error(`board ${board} has no frame ${frame} - listItems with type frame lists them`);
  if (at(read.json, 'type') !== 'frame') throw new Error(`item ${frame} is a ${at(read.json, 'type')}, not a frame - listItems with type frame lists the frames`);
  const listed = itemsListed(miro, board, '', limit, frame);
  return {
    ...listed,
    frameTitle: plainOf(dig(read.json, 'data', 'title')) || '(untitled frame)',
    frameSize: { width: round(dig(read.json, 'geometry', 'width')), height: round(dig(read.json, 'geometry', 'height')) },
    note: `${listed.note === undefined ? '' : `${listed.note}. `}positions inside a frame are measured from its top-left corner`,
  };
}

function connectorsListed(miro, boardValue, limit, describe) {
  const connection = miroOf(miro);
  const board = boardOf(connection, boardValue);
  const most = capped(limit, 200, MOST_ITEMS);
  const listed = cursored(connection, `${boardPath(board)}/connectors`, {}, most);
  const texts = {};
  if (describe !== false && listed.rows.length > 0) {
    // The ends named by what they say, from one listing of the board rather than a read per end.
    const items = cursored(connection, `${boardPath(board)}/items`, {}, 1000).rows;
    for (const item of items) texts[String(at(item, 'id'))] = clipped(textOf(item), 80);
  }
  const connectors = listed.rows.map((one) => compactConnector(one, texts));
  return { board, connectors, shown: connectors.length, ...cutNote(listed.cut, connectors.length, 'connectors', 'raise limit'), ...budgetNote() };
}

function tagsRead(connection, board) {
  return offsetted(connection, `${boardPath(board)}/tags`, {}, 500).rows.map((one) => ({
    id: String(at(one, 'id') ?? ''),
    title: at(one, 'title'),
    color: at(one, 'fillColor'),
  }));
}

function tagsListed(miro, boardValue) {
  const connection = miroOf(miro);
  const board = boardOf(connection, boardValue);
  const tags = tagsRead(connection, board);
  return { board, tags, shown: tags.length, ...budgetNote() };
}

function membersListed(miro, boardValue, limit) {
  const connection = miroOf(miro);
  const board = boardOf(connection, boardValue);
  const listed = offsetted(connection, `${boardPath(board)}/members`, {}, capped(limit, 100, 500));
  const members = listed.rows.map((one) => ({ id: String(at(one, 'id') ?? ''), name: at(one, 'name'), role: at(one, 'role') }));
  return { board, members, shown: members.length, ...cutNote(listed.cut, members.length, 'members', 'raise limit'), ...budgetNote() };
}

/* -------------------------------------------------------- free space */

/** Default sizes of what is placed, where Miro decides the height from the width. */
const STICKY_RATIO = { square: 228 / 199, rectangle: 228 / 350 };
const STICKY_WIDTH = { square: 199, rectangle: 350 };
/** Room left between what is placed and what was there, and inside a frame's edge. */
const MARGIN = 100;

/** Where an item's box is, from its centre and size. */
function boxOf(item) {
  const x = Number(dig(item, 'position', 'x'));
  const y = Number(dig(item, 'position', 'y'));
  const width = Number(dig(item, 'geometry', 'width')) || 200;
  const height = Number(dig(item, 'geometry', 'height')) || width;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { left: x - width / 2, top: y - height / 2, right: x + width / 2, bottom: y + height / 2 };
}

/**
 * Where a block of the given size can go without covering anything: inside a
 * frame, below whatever is in it already (the frame grown to hold it); on the
 * board, to the right of everything there. Answers the block's top-left, in
 * the coordinates its items will be given in - the frame's own, from its
 * top-left corner, or the board's.
 */
function freeSpot(connection, board, frame, width, height) {
  if (frame !== null) {
    const children = cursored(connection, `${boardPath(board)}/items`, { parent_item_id: frame.id }, 1000).rows;
    const boxes = children.map(boxOf).filter((one) => one !== null);
    const top = boxes.length === 0 ? MARGIN : Math.max(...boxes.map((one) => one.bottom)) + MARGIN;
    return { x: MARGIN, y: top };
  }
  // Only what sits on the board itself: an item in a frame is inside its frame's box already.
  const everything = cursored(connection, `${boardPath(board)}/items`, {}, 1000).rows.filter((one) => given(dig(one, 'parent', 'id')).length === 0);
  const boxes = everything.map(boxOf).filter((one) => one !== null);
  if (boxes.length === 0) return { x: -width / 2, y: -height / 2 };
  return { x: Math.max(...boxes.map((one) => one.right)) + MARGIN * 2, y: Math.min(...boxes.map((one) => one.top)) };
}

/** A frame read for placing things in it: its id, size and where its top-left is on the board. */
function frameFor(connection, board, value) {
  const id = itemOf(connection, board, value, 'frame').item;
  const read = call(connection, { path: `${boardPath(board)}/items/${id}`, allow: [404] });
  if (read.status === 404) throw new Error(`board ${board} has no frame ${id} - listItems with type frame lists them`);
  if (at(read.json, 'type') !== 'frame') throw new Error(`item ${id} is a ${at(read.json, 'type')}, not a frame - only a frame holds other items`);
  const width = Number(dig(read.json, 'geometry', 'width')) || 0;
  const height = Number(dig(read.json, 'geometry', 'height')) || 0;
  return {
    id,
    title: plainOf(dig(read.json, 'data', 'title')),
    width,
    height,
    left: Number(dig(read.json, 'position', 'x')) - width / 2,
    top: Number(dig(read.json, 'position', 'y')) - height / 2,
  };
}

/**
 * A frame made big enough to hold a block ending at `right`, `bottom` (in its
 * own coordinates), its top-left kept where it is so nothing already in it
 * moves. Answers whether it had to grow.
 */
function frameGrown(connection, board, frame, right, bottom) {
  const width = Math.max(frame.width, whole(right + MARGIN));
  const height = Math.max(frame.height, whole(bottom + MARGIN));
  if (width === frame.width && height === frame.height) return null;
  call(connection, {
    method: 'PATCH',
    path: `${boardPath(board)}/frames/${frame.id}`,
    body: { geometry: { width, height }, position: { x: frame.left + width / 2, y: frame.top + height / 2, origin: 'center' } },
  });
  const grown = { from: { width: round(frame.width), height: round(frame.height) }, to: { width, height } };
  frame.width = width;
  frame.height = height;
  return grown;
}

/* ----------------------------------------------------------- the changes */

/** What every create says back: the item as a row, and its link. */
function made(board, json, frames = {}) {
  return { board, ...compact(json, frames), link: itemLink(board, String(at(json, 'id'))) };
}

/**
 * Where one new item goes and in which frame: the position given (in the
 * frame's coordinates where a frame is given), or a free spot. Answers the
 * request's position and parent, and whether the frame grew.
 */
function placed(connection, board, positionValue, frameValue, width, height) {
  const position = mapOf(positionValue, 'position');
  const x = numberIn(position, 'x', 'position');
  const y = numberIn(position, 'y', 'position');
  const frame = given(frameValue).length > 0 ? frameFor(connection, board, frameValue) : null;
  let centre;
  if (x !== null && y !== null) {
    centre = { x, y };
  } else if (x !== null || y !== null) {
    throw new Error('position takes both x and y, or neither to have a free spot found');
  } else {
    const spot = freeSpot(connection, board, frame, width, height);
    centre = { x: spot.x + width / 2, y: spot.y + height / 2 };
  }
  const grew = frame === null ? null : frameGrown(connection, board, frame, centre.x + width / 2, centre.y + height / 2);
  return {
    position: { x: centre.x, y: centre.y, origin: 'center' },
    ...(frame === null ? {} : { parent: { id: frame.id } }),
    grew,
    frame,
  };
}

/** Width and height a caller gave, either optional. */
function sizeOf(value, otherwise) {
  const size = mapOf(value, 'size');
  const width = numberIn(size, 'width', 'size');
  const height = numberIn(size, 'height', 'size');
  if ((width !== null && width <= 0) || (height !== null && height <= 0)) throw new Error('size takes a width and height above zero');
  return { width: width ?? otherwise.width, height: height ?? otherwise.height, given: width !== null || height !== null };
}

function placedNote(where) {
  return {
    ...(where.frame === null ? {} : { frameTitle: where.frame.title }),
    ...(where.grew === null ? {} : { frameGrew: where.grew }),
  };
}

function stickyCreated(miro, boardValue, content, color, positionValue, frameValue, shape) {
  const connection = miroOf(miro);
  mayChange(connection, 'createStickyNote');
  const board = boardOf(connection, boardValue);
  const form = given(shape).toLowerCase() || 'square';
  if (!['square', 'rectangle'].includes(form)) throw new Error(`${shape} is not a sticky note shape - square or rectangle`);
  const fill = stickyColorOf(color);
  const wide = STICKY_WIDTH[form];
  const where = placed(connection, board, positionValue, frameValue, wide, wide * STICKY_RATIO[form]);
  const json = call(connection, {
    method: 'POST',
    path: `${boardPath(board)}/sticky_notes`,
    body: {
      data: { content: contentOf(content), shape: form },
      style: { fillColor: fill },
      position: where.position,
      geometry: { width: wide },
      ...(where.parent === undefined ? {} : { parent: where.parent }),
    },
  }).json;
  return { ...made(board, json), ...placedNote(where), ...budgetNote() };
}

function textCreated(miro, boardValue, content, positionValue, frameValue, color, fontSize, width) {
  const connection = miroOf(miro);
  mayChange(connection, 'createText');
  const board = boardOf(connection, boardValue);
  const wide = capped(width, 300, 8000);
  const size = capped(fontSize, 14, 288);
  const hex = hexOf(color, 'text');
  const where = placed(connection, board, positionValue, frameValue, wide, size * 2);
  const json = call(connection, {
    method: 'POST',
    path: `${boardPath(board)}/texts`,
    body: {
      data: { content: contentOf(content) },
      style: { fontSize: String(size), ...(hex === null ? {} : { color: hex }) },
      position: where.position,
      geometry: { width: wide },
      ...(where.parent === undefined ? {} : { parent: where.parent }),
    },
  }).json;
  return { ...made(board, json), ...placedNote(where), ...budgetNote() };
}

function shapeCreated(miro, boardValue, content, shape, color, positionValue, sizeValue, frameValue) {
  const connection = miroOf(miro);
  mayChange(connection, 'createShape');
  const board = boardOf(connection, boardValue);
  const form = given(shape).toLowerCase().replace(/[\s-]+/g, '_') || 'rectangle';
  if (!SHAPES.includes(form)) throw new Error(`${shape} is not a shape Miro draws - it draws ${SHAPES.join(', ')}`);
  const hex = hexOf(color, 'a shape');
  const size = sizeOf(sizeValue, { width: 200, height: form === 'circle' ? 200 : 120 });
  const where = placed(connection, board, positionValue, frameValue, size.width, size.height);
  const json = call(connection, {
    method: 'POST',
    path: `${boardPath(board)}/shapes`,
    body: {
      data: { content: contentOf(content), shape: form },
      style: hex === null ? {} : { fillColor: hex },
      position: where.position,
      geometry: { width: size.width, height: size.height },
      ...(where.parent === undefined ? {} : { parent: where.parent }),
    },
  }).json;
  return { ...made(board, json), ...placedNote(where), ...budgetNote() };
}

function cardCreated(miro, boardValue, title, description, dueDate, color, positionValue, frameValue) {
  const connection = miroOf(miro);
  mayChange(connection, 'createCard');
  const board = boardOf(connection, boardValue);
  if (given(title).length === 0) throw new Error('a card needs a title');
  const due = given(dueDate);
  if (due.length > 0 && !/^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/.test(due)) {
    throw new Error(`${due} is not a date - write it as 2026-12-31, or an ISO instant`);
  }
  const hex = hexOf(color, 'a card');
  const where = placed(connection, board, positionValue, frameValue, 320, 94);
  const json = call(connection, {
    method: 'POST',
    path: `${boardPath(board)}/cards`,
    body: {
      data: {
        title: contentOf(title),
        ...(given(description).length > 0 ? { description: contentOf(description) } : {}),
        ...(due.length > 0 ? { dueDate: due.length === 10 ? `${due}T00:00:00Z` : due } : {}),
      },
      ...(hex === null ? {} : { style: { cardTheme: hex } }),
      position: where.position,
      ...(where.parent === undefined ? {} : { parent: where.parent }),
    },
  }).json;
  return { ...made(board, json), ...placedNote(where), ...budgetNote() };
}

function frameCreated(miro, boardValue, title, sizeValue, color, positionValue) {
  const connection = miroOf(miro);
  mayChange(connection, 'createFrame');
  const board = boardOf(connection, boardValue);
  const size = sizeOf(sizeValue, { width: 1600, height: 1000 });
  const hex = hexOf(color, 'a frame');
  const where = placed(connection, board, positionValue, '', size.width, size.height);
  const json = call(connection, {
    method: 'POST',
    path: `${boardPath(board)}/frames`,
    body: {
      data: { title: given(title), format: 'custom', type: 'freeform' },
      ...(hex === null ? {} : { style: { fillColor: hex } }),
      position: where.position,
      geometry: { width: size.width, height: size.height },
    },
  }).json;
  return { ...made(board, json), note: 'positions of what is put in a frame are measured from its top-left corner', ...budgetNote() };
}

const CONNECTOR_SHAPES = ['straight', 'elbowed', 'curved'];
const CAPS = ['none', 'arrow', 'stealth', 'filled_triangle', 'triangle', 'filled_diamond', 'diamond', 'filled_oval', 'oval', 'erd_one', 'erd_many'];

function connectorCreated(miro, boardValue, fromValue, toValue, caption, shape, endCap, color) {
  const connection = miroOf(miro);
  mayChange(connection, 'createConnector');
  const from = itemOf(connection, boardValue, fromValue, 'start item');
  const to = itemOf(connection, from.board, toValue, 'end item');
  if (from.item === to.item) throw new Error('a connector joins two different items - from and to are the same');
  const form = given(shape).toLowerCase() || 'curved';
  if (!CONNECTOR_SHAPES.includes(form)) throw new Error(`${shape} is not a connector shape - ${CONNECTOR_SHAPES.join(', ')}`);
  const cap = given(endCap).toLowerCase() || 'arrow';
  if (!CAPS.includes(cap)) throw new Error(`${endCap} is not an end cap - ${CAPS.join(', ')}`);
  const hex = hexOf(color, 'a connector');
  const json = call(connection, {
    method: 'POST',
    path: `${boardPath(from.board)}/connectors`,
    body: {
      startItem: { id: from.item },
      endItem: { id: to.item },
      shape: form,
      style: { endStrokeCap: cap, ...(hex === null ? {} : { strokeColor: hex }) },
      ...(given(caption).length > 0 ? { captions: [{ content: contentOf(caption) }] } : {}),
    },
  }).json;
  return { board: from.board, ...compactConnector(json), ...budgetNote() };
}

/** Where each type keeps the words an update gives it. */
function dataFor(type, content) {
  if (type === 'sticky_note' || type === 'text' || type === 'shape') return { content: contentOf(content) };
  if (type === 'card' || type === 'app_card') return { title: contentOf(content) };
  if (type === 'frame' || type === 'image' || type === 'document') return { title: String(content) };
  throw new Error(`a ${type} has no text to change`);
}

/** Where each type keeps its colour, checked the way that type takes it. */
function styleFor(type, color) {
  if (type === 'sticky_note') return { fillColor: stickyColorOf(color) };
  if (type === 'card' || type === 'app_card') return { cardTheme: hexOf(color, 'a card') };
  if (type === 'text') return { color: hexOf(color, 'text') };
  if (type === 'shape' || type === 'frame') return { fillColor: hexOf(color, `a ${type}`) };
  throw new Error(`a ${type} has no colour to change`);
}

function itemUpdated(miro, boardValue, itemValue, content, positionValue, color, sizeValue, frameValue, styleValue) {
  const connection = miroOf(miro);
  mayChange(connection, 'updateItem');
  const { board, item } = itemOf(connection, boardValue, itemValue);
  const before = readItem(connection, board, item);
  const type = at(before, 'type');
  const words = content === undefined || content === null ? '' : String(content);
  const position = mapOf(positionValue, 'position');
  const style = mapOf(styleValue, 'style');
  const size = mapOf(sizeValue, 'size');

  if (type === 'connector') {
    const body = {
      ...(words.length > 0 ? { captions: [{ content: contentOf(words) }] } : {}),
      ...(given(color).length > 0 || Object.keys(style).length > 0
        ? { style: { ...style, ...(given(color).length > 0 ? { strokeColor: hexOf(color, 'a connector') } : {}) } }
        : {}),
    };
    if (Object.keys(body).length === 0) throw new Error('nothing to change on a connector - give content (its caption), color or style');
    const json = call(connection, { method: 'PATCH', path: `${boardPath(board)}/connectors/${item}`, body }).json;
    return { board, ...compactConnector(json), ...budgetNote() };
  }

  const path = PATHS[type];
  if (path === undefined) throw new Error(`a ${type} cannot be changed through this call - only moved in Miro itself`);
  const body = {};
  if (words.length > 0) body.data = dataFor(type, words);
  if (given(color).length > 0) body.style = styleFor(type, color);
  if (Object.keys(style).length > 0) body.style = { ...(body.style ?? {}), ...style };
  const x = numberIn(position, 'x', 'position');
  const y = numberIn(position, 'y', 'position');
  if ((x === null) !== (y === null)) throw new Error('position takes both x and y');
  if (x !== null) body.position = { x, y, origin: 'center' };
  const width = numberIn(size, 'width', 'size');
  const height = numberIn(size, 'height', 'size');
  if (width !== null || height !== null) {
    if (type === 'text') {
      // A text's height follows what it says, so Miro takes only its width.
      if (height !== null) throw new Error('a text grows to fit what it says, so Miro takes only its width - give size as {"width": ...}. Nothing was changed');
      body.geometry = { width };
    } else if (type === 'sticky_note') {
      // A sticky note keeps its proportions, so Miro takes its width or its height, never both.
      if (width !== null && height !== null) {
        throw new Error('a sticky note keeps its proportions, so Miro takes its width or its height, not both - give one. Nothing was changed');
      }
      body.geometry = width !== null ? { width } : { height };
    } else {
      body.geometry = {
        ...(width !== null ? { width } : {}),
        ...(height !== null ? { height } : {}),
      };
    }
  }
  if (given(frameValue).length > 0) {
    if (type === 'frame') throw new Error('a frame cannot go inside another frame');
    body.parent = { id: frameFor(connection, board, frameValue).id };
  }
  if (Object.keys(body).length === 0) throw new Error('nothing to change - give content, position, color, size, style or frame');
  const json = call(connection, { method: 'PATCH', path: `${boardPath(board)}/${path}/${item}`, body }).json;
  return {
    ...made(board, json),
    before: compact(before),
    ...(body.parent === undefined ? {} : { note: "moved into the frame; its position is now measured from the frame's top-left corner" }),
    ...budgetNote(),
  };
}

function itemDeleted(miro, boardValue, itemValue) {
  const connection = miroOf(miro);
  mayChange(connection, 'deleteItem');
  const { board, item } = itemOf(connection, boardValue, itemValue);
  const before = readItem(connection, board, item);
  const connector = at(before, 'type') === 'connector';
  let inside = 0;
  if (at(before, 'type') === 'frame') {
    inside = cursored(connection, `${boardPath(board)}/items`, { parent_item_id: item }, 1000).rows.length;
  }
  call(connection, { method: 'DELETE', path: `${boardPath(board)}/${connector ? 'connectors' : 'items'}/${item}` });
  return {
    board,
    deleted: connector ? compactConnector(before) : compact(before),
    ...(at(before, 'type') === 'frame' ? { note: `the frame held ${inside} item${inside === 1 ? '' : 's'}; listItems shows whether they are still on the board` } : {}),
    ...budgetNote(),
  };
}

/** The types Miro lets carry a tag. */
const TAGGABLE = ['sticky_note', 'card'];

/** A tag of the board's, by title (any case) or id; null where there is none. */
function tagNamed(connection, board, value) {
  const said = given(value);
  if (said.length === 0) throw new Error('which tag? pass its title or id - listTags says which the board has');
  const tags = tagsRead(connection, board);
  return { tags, found: tags.find((one) => one.id === said) ?? tags.find((one) => given(one.title).toLowerCase() === said.toLowerCase()) ?? null };
}

function itemTagged(miro, boardValue, itemValue, tagValue, color) {
  const connection = miroOf(miro);
  mayChange(connection, 'tagItem');
  const { board, item } = itemOf(connection, boardValue, itemValue);
  const target = readItem(connection, board, item);
  if (!TAGGABLE.includes(at(target, 'type'))) throw new Error(`a ${at(target, 'type')} cannot carry a tag - Miro tags only sticky notes and cards. Nothing was changed.`);
  let { found } = tagNamed(connection, board, tagValue);
  let created = false;
  if (found === null) {
    const title = given(tagValue);
    if (title.length > 120) throw new Error('a tag title is at most 120 characters');
    const fill = colorName(color) || 'red';
    if (!TAG_COLORS.includes(fill)) throw new Error(`${color} is not a tag colour - ${TAG_COLORS.join(', ')}`);
    const json = call(connection, { method: 'POST', path: `${boardPath(board)}/tags`, body: { title, fillColor: fill } }).json;
    found = { id: String(at(json, 'id')), title: at(json, 'title') ?? title, color: at(json, 'fillColor') ?? fill };
    created = true;
  }
  call(connection, { method: 'POST', path: `${boardPath(board)}/items/${item}`, query: { tag_id: found.id } });
  return { board, item, text: clipped(textOf(target), 200), tag: found, tagCreated: created, ...budgetNote() };
}

function itemUntagged(miro, boardValue, itemValue, tagValue) {
  const connection = miroOf(miro);
  mayChange(connection, 'untagItem');
  const { board, item } = itemOf(connection, boardValue, itemValue);
  const { found, tags } = tagNamed(connection, board, tagValue);
  if (found === null) {
    throw new Error(`board ${board} has no tag ${given(tagValue)} - its tags are ${tags.map((one) => one.title).join(', ') || 'none'}. Nothing was changed.`);
  }
  call(connection, { method: 'DELETE', path: `${boardPath(board)}/items/${item}`, query: { tag_id: found.id } });
  return { board, item, removed: found, ...budgetNote() };
}

/** One note of a batch: a string, or `{content, color}`. */
function noteOf(value, index, fallback) {
  if (typeof value === 'string' || typeof value === 'number') return { content: String(value), color: fallback };
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const content = value.content ?? value.text ?? value.title;
    if (content === undefined || content === null) throw new Error(`note ${index + 1} has no content - each is a string or {"content": "...", "color": "yellow"}`);
    return { content: String(content), color: given(value.color).length > 0 ? stickyColorOf(value.color) : fallback };
  }
  throw new Error(`note ${index + 1} is neither text nor {"content": "..."}`);
}

/**
 * Many sticky notes laid out as a grid, created twenty at a time.
 *
 * The grid is worked out here so nothing overlaps: each cell is a note's own
 * width and height (a square note is taller than wide) plus the gap, and the
 * block as a whole goes where `freeSpot` finds room - below what a frame holds
 * already, growing the frame to fit, or to the right of everything on the
 * board. A new frame, where one is asked for, is made the block's size.
 *
 * Each request of twenty is all or nothing in Miro; a later one refused - by
 * the rate limit, most likely - does not undo the earlier, so the answer says
 * which notes were made and which were not, rather than throwing them away.
 */
function stickiesCreated(miro, boardValue, notesValue, frameValue, newFrame, color, layoutValue) {
  const connection = miroOf(miro);
  mayChange(connection, 'createStickyNotes');
  const board = boardOf(connection, boardValue);
  if (!Array.isArray(notesValue) || notesValue.length === 0) throw new Error('notes is a list of texts, or of {"content": "...", "color": "..."}, and it was empty');
  if (notesValue.length > MOST_NOTES) throw new Error(`${notesValue.length} notes is more than the ${MOST_NOTES} one call lays out - split them, a frame each`);
  if (given(frameValue).length > 0 && given(newFrame).length > 0) throw new Error('give frame (an existing one) or newFrame (a title for a new one), not both');
  const fallback = stickyColorOf(color);
  const notes = notesValue.map((one, index) => noteOf(one, index, fallback));

  const layout = mapOf(layoutValue, 'layout');
  const form = given(layout.shape).toLowerCase() || 'square';
  if (!['square', 'rectangle'].includes(form)) throw new Error(`${layout.shape} is not a sticky note shape - square or rectangle`);
  const width = capped(layout.width, STICKY_WIDTH[form], 2000);
  const height = width * STICKY_RATIO[form];
  const gap = layout.gap === undefined || layout.gap === null || layout.gap === '' ? 40 : Math.max(0, Number(layout.gap) || 0);
  const columns = capped(layout.columns, Math.ceil(Math.sqrt(notes.length)), 100);
  const rows = Math.ceil(notes.length / columns);
  const blockWidth = Math.min(columns, notes.length) * width + (Math.min(columns, notes.length) - 1) * gap;
  const blockHeight = rows * height + (rows - 1) * gap;

  let frame = null;
  let origin;
  let grew = null;
  let frameMade = null;
  const x = numberIn(layout, 'x', 'layout');
  const y = numberIn(layout, 'y', 'layout');
  if ((x === null) !== (y === null)) throw new Error('layout takes both x and y (the grid\'s top-left), or neither to have room found');
  if (given(newFrame).length > 0) {
    const frameWidth = whole(blockWidth + 2 * MARGIN);
    const frameHeight = whole(blockHeight + 2 * MARGIN);
    const spot = x !== null ? { x, y } : freeSpot(connection, board, null, frameWidth, frameHeight);
    const json = call(connection, {
      method: 'POST',
      path: `${boardPath(board)}/frames`,
      body: {
        data: { title: given(newFrame), format: 'custom', type: 'freeform' },
        position: { x: spot.x + frameWidth / 2, y: spot.y + frameHeight / 2, origin: 'center' },
        geometry: { width: frameWidth, height: frameHeight },
      },
    }).json;
    frame = { id: String(at(json, 'id')), title: given(newFrame), width: frameWidth, height: frameHeight };
    frameMade = { id: frame.id, title: frame.title, link: itemLink(board, frame.id) };
    origin = { x: MARGIN, y: MARGIN };
  } else if (given(frameValue).length > 0) {
    frame = frameFor(connection, board, frameValue);
    origin = x !== null ? { x, y } : freeSpot(connection, board, frame, blockWidth, blockHeight);
    grew = frameGrown(connection, board, frame, origin.x + blockWidth, origin.y + blockHeight);
  } else {
    origin = x !== null ? { x, y } : freeSpot(connection, board, null, blockWidth, blockHeight);
  }

  const requests = notes.map((note, index) => ({
    type: 'sticky_note',
    data: { content: contentOf(note.content), shape: form },
    style: { fillColor: note.color },
    position: {
      x: origin.x + (index % columns) * (width + gap) + width / 2,
      y: origin.y + Math.floor(index / columns) * (height + gap) + height / 2,
      origin: 'center',
    },
    geometry: { width },
    ...(frame === null ? {} : { parent: { id: frame.id } }),
  }));

  const created = [];
  let failure = null;
  for (let start = 0; start < requests.length; start += BULK) {
    const chunk = requests.slice(start, start + BULK);
    try {
      const json = call(connection, { method: 'POST', path: `${boardPath(board)}/items/bulk`, body: chunk }).json;
      const data = Array.isArray(json) ? json : at(json, 'data') ?? [];
      created.push(...data.map((one) => compact(one)));
    } catch (refused) {
      if (created.length === 0 && frameMade === null && grew === null) throw refused;
      failure = { message: refused.message, notCreated: notes.slice(start).map((one) => one.content) };
      break;
    }
  }
  return {
    board,
    created: created.length,
    notes: created.map((one) => ({ id: one.id, text: clipped(one.text, 80), x: one.x, y: one.y })),
    grid: { columns: Math.min(columns, notes.length), rows, noteWidth: Math.round(width), noteHeight: Math.round(height), gap, width: Math.round(blockWidth), height: Math.round(blockHeight), topLeft: { x: round(origin.x), y: round(origin.y) } },
    ...(frame === null ? {} : { frame: frame.id, frameTitle: frame.title, positionsRelativeTo: "the frame's top-left corner" }),
    ...(frameMade === null ? {} : { frameCreated: frameMade }),
    ...(grew === null ? {} : { frameGrew: grew }),
    ...(failure === null ? {} : { failed: failure.message, notCreated: failure.notCreated, note: `${created.length} of ${notes.length} notes were made before Miro refused the rest - nothing made was undone; ask again for notCreated, below the others` }),
    link: frame === null ? boardLink(board) : itemLink(board, frame.id),
    ...budgetNote(),
  };
}

function boardCreated(miro, name, description, teamValue) {
  const connection = miroOf(miro);
  mayChange(connection, 'createBoard');
  const title = given(name);
  if (title.length === 0 || title.length > 60) throw new Error('a board name is 1 to 60 characters');
  if (given(description).length > 300) throw new Error('a board description is at most 300 characters');
  const team = given(teamValue) || given(dig(connection, 'fields', 'teamId'));
  const json = call(connection, {
    method: 'POST',
    path: '/v2/boards',
    body: { name: title, ...(given(description).length > 0 ? { description: given(description) } : {}), ...(team.length > 0 ? { teamId: team } : {}) },
  }).json;
  return { ...boardRow(json), ...budgetNote() };
}

function boardCopied(miro, boardValue, name, description, teamValue) {
  const connection = miroOf(miro);
  mayChange(connection, 'copyBoard');
  const board = boardOf(connection, boardValue);
  const title = given(name);
  if (title.length > 60) throw new Error('a board name is at most 60 characters');
  const team = given(teamValue) || given(dig(connection, 'fields', 'teamId'));
  const json = call(connection, {
    method: 'PUT',
    path: '/v2/boards',
    query: { copy_from: board },
    body: { ...(title.length > 0 ? { name: title } : {}), ...(given(description).length > 0 ? { description: given(description) } : {}), ...(team.length > 0 ? { teamId: team } : {}) },
  }).json;
  return { copiedFrom: board, ...boardRow(json), ...budgetNote() };
}

/* --------------------------------------------------------- the connection test */

function checked(miro) {
  const connection = miroOf(miro);
  let who = '';
  let scopes = [];
  const token = call(connection, { path: '/v1/oauth-token', allow: [400, 403, 404, 405] });
  if (token.status < 400) {
    scopes = Array.isArray(at(token.json, 'scopes')) ? at(token.json, 'scopes').map(String) : [];
    const user = dig(token.json, 'user', 'name') ?? dig(token.json, 'createdBy', 'name');
    const team = dig(token.json, 'team', 'name');
    who = `${user === null ? 'a token' : `${user}'s token`}${team === null ? '' : ` in team ${team}`}`;
  }
  const boards = call(connection, { path: '/v2/boards', query: { limit: 1 } }).json;
  const total = Number(at(boards, 'total') ?? (Array.isArray(at(boards, 'data')) ? at(boards, 'data').length : 0));
  const fallback = referenceOf(dig(connection, 'fields', 'defaultBoard')).board;
  let defaultName = null;
  if (fallback.length > 0) {
    const read = call(connection, { path: boardPath(fallback), allow: [403, 404] });
    if (read.status >= 400) return { ok: false, message: `the token works, but the default board ${fallback} is not one it can open - share the board with its user, or change the default` };
    defaultName = at(read.json, 'name');
  }
  const allowed = changesAllowed(connection);
  const warning =
    allowed && scopes.length > 0 && !scopes.includes('boards:write')
      ? ' - but the token has no boards:write scope, so every change will be refused by Miro'
      : '';
  return {
    ok: true,
    message:
      `${who.length > 0 ? `${who} works` : 'the token works'} - ${total} board${total === 1 ? '' : 's'} visible` +
      (scopes.length > 0 ? `, scopes ${scopes.join(' ')}` : '') +
      (defaultName === null ? '' : `, default board ${defaultName}`) +
      (allowed ? '; changes allowed' : '; read only') +
      warning,
  };
}

/* ------------------------------------------------------ the declarations */

const CONNECTION = {
  name: 'miro',
  type: 'connection',
  description: 'Which Miro to ask: a Miro connection, which carries the access token and the default board.',
};

const BOARD = {
  name: 'board',
  type: 'string',
  required: false,
  default: '',
  description: "A board's id or its link (https://miro.com/app/board/<id>/); left empty, the connection's default board.",
};

const ITEM = { name: 'item', type: 'string', description: 'The item: its id, or a link to it (a board link with ?moveToWidget=<id>), which names the board too.' };

const FRAME = { name: 'frame', type: 'string', required: false, default: '', description: 'A frame to put it in, by id or link; positions are then from the frame\'s top-left corner.' };

const POSITION = {
  name: 'position',
  type: 'map',
  required: false,
  default: {},
  description: 'Where its centre goes, {"x": 0, "y": 0}; left empty, a free spot is found so nothing is covered.',
};

const LIMIT = (most, top) => ({ name: 'limit', type: 'number', required: false, default: most, description: `At most this many, ${most} unless given, ${top} at most.` });

const GUIDE = `
An **access token** is what this calls Miro's REST API with, as a bearer token.

Make one: in Miro open *Settings → Your apps → Create new app* (or
https://developers.miro.com, *Your apps*), give it the scopes **boards:read**
and **boards:write** (only boards:read for a connection that only reads),
then *Install app and get OAuth token* and pick the team. Miro shows the token
once; copy it. Turn **Expire user authorization token** off for the app, or the
token stops working after an hour.

**URL** is \`https://api.miro.com\`, the default. **Authentication** is *API
key*, with the token as the secret.

**Default board** is a board's id or link, used wherever a call names none.
**Team** is a team id, used to make boards and to narrow listBoards.

The token can see what its user can see in the team it was installed in: a
board must be shared with that user, or open to the team.

**Changes allowed**: empty, every call that changes a board is refused before
anything is sent, whatever the agent was granted. Set it to \`yes\` to let them
through.

The installation's proxy rules must allow \`api.miro.com\`. Testing the
connection reads the token's user, team and scopes and counts its boards.
`.trim();

const MIRO_SKILL = `# Working on a Miro board

Read the board before you draw on it, and draw so a person can read it after.

## Finding things

1. **Which board.** A link a person pastes works anywhere a board is wanted -
   \`https://miro.com/app/board/uXjVO1234=/\` - and a link to one item
   (\`?moveToWidget=<id>\`) works where an item is wanted, naming its board too.
   \`miro_listBoards\` with \`query\` searches by name.
2. **What is on it.** \`miro_listItems\` answers each item as one row: id, type,
   text without its HTML, x/y of its centre, size, colour, and the frame it is
   in (\`frame\`, \`frameTitle\`). Narrow it with \`types\`
   ("sticky_note,card") or \`frame\` - a big board is thousands of items, and a
   listing spends the token's rate-limit credits.
3. **Structure.** Frames are the sections of a board: list them first
   (\`types: "frame"\`), then \`miro_listFrameItems\` for one. Connectors say
   what leads to what: \`miro_listConnectors\` names both ends by their text.
4. **Tags** group sticky notes and cards: \`miro_listTags\`, and a row's
   \`tags\` are tag ids.

## Drawing

Changing calls are refused unless the connection allows changes; say so
rather than looking for a way round.

- **Positions** are the item's centre. On the board they are from the board's
  centre; inside a frame, from the frame's top-left corner. Leave \`position\`
  empty and a free spot is found - below what a frame holds, or to the right of
  everything on the board - so nothing is covered.
- **A brainstorm** is one \`miro_createStickyNotes\` call: the notes as a list,
  \`newFrame\` to put them in a frame of their own sized to fit, and the grid
  worked out so none overlap. Use a colour per theme
  (\`{"content": "...", "color": "pink"}\`); sticky note colours are named
  (light_yellow, yellow, orange, light_green, green, cyan, pink, violet, red,
  light_blue, blue, gray ...).
- **A diagram**: shapes first (\`miro_createShape\`, rectangle, circle,
  rhombus for a decision ...), then \`miro_createConnector\` between their ids,
  with a caption where the link needs words.
- **Text** goes as plain text, lines kept; bold and lists can be written as
  Miro's inline HTML (\`<strong>\`, \`<ul><li>\`).
- After drawing, give the person the link the call answered.

## Changing and deleting

\`miro_updateItem\` rewords, recolours, moves or resizes an item, or moves it
into a frame. \`miro_deleteItem\` cannot be undone through the API: delete only
what the person asked for, and say what it was. Deleting a frame may take what
is in it.
`;

export default class Miro extends OrknuxPlugin {
  id() {
    return 'miro';
  }

  apiVersion() {
    return 1;
  }

  connectionTypes() {
    return [
      {
        name: 'miro',
        label: 'Miro',
        description: "Miro whiteboards, through Miro's REST API with an access token.",
        urlPlaceholder: DEFAULT_API,
        defaultUrl: DEFAULT_API,
        guide: GUIDE,
        fields: [
          { name: 'defaultBoard', label: 'Default board', description: 'A board id or link, used wherever a call names no board. Optional.', placeholder: 'https://miro.com/app/board/uXjVO1234abc=/' },
          { name: 'teamId', label: 'Team', description: 'A team id: where createBoard makes boards, and what listBoards is narrowed to. Optional.', placeholder: '3074457350000000000' },
          { name: 'allowChanges', label: 'Changes allowed', description: 'yes lets the calls that change Miro run through this connection - creating, moving, tagging and deleting items, and making boards. Empty, they are refused.', placeholder: 'no' },
        ],
        /*
         * Testing a connection reads the token's own description and counts its
         * boards, so a token that works but sees nothing reads as exactly that.
         */
        check: (connection) => checked(connection),
      },
    ];
  }

  permissions() {
    return [];
  }

  capabilities() {
    // Every request goes to the connection's Miro host.
    return ['NETWORK_REQUEST'];
  }

  skills() {
    return [
      new OrknuxSkill({
        id: 'miro-working-on-a-board',
        name: 'Working on a Miro board',
        description:
          "How to read a Miro board without spending its rate limit, and how to draw on one so nothing overlaps: frames, sticky note grids, shapes and connectors, and what to check before deleting.",
        content: MIRO_SKILL,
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
        name: 'listBoards',
        description:
          'Lists the Miro boards the token can see, most recently changed first: id, name, description, link, ' +
          "owner, team and when it changed. query searches the boards' names and descriptions. limit caps it, " +
          '50 unless given. Reads only.',
        params: [CONNECTION, { name: 'query', type: 'string', required: false, default: '' }, LIMIT(50, 500)],
        returnType: 'map',
        run: (miro, query, limit) => boardsListed(miro, query, limit),
      }),

      new OrknuxFunction({
        name: 'getBoard',
        description:
          'Reads one board: name, description, link, owner, team, who made and last changed it, your role on ' +
          'it and how it is shared. board is its id or link. Reads only.',
        params: [CONNECTION, BOARD],
        returnType: 'map',
        run: (miro, board) => boardRead(miro, board),
      }),

      new OrknuxFunction({
        name: 'listItems',
        description:
          'Lists what is on a board, one short row per item: id, type, its text without HTML, x and y of its ' +
          'centre, width, height, colour, tag ids, and the frame it is in (frame, frameTitle). types narrows ' +
          'to some, comma separated: sticky_note, shape, text, card, frame, image, app_card, document, embed, ' +
          'connector. frame narrows to what one frame holds. limit caps it, 200 unless given, 2000 at most; ' +
          'cut and note say when there were more. Reads only.',
        params: [CONNECTION, BOARD, { name: 'types', type: 'string', required: false, default: '' }, LIMIT(200, 2000), FRAME],
        returnType: 'map',
        run: (miro, board, types, limit, frame) => itemsListed(miro, board, types, limit, frame),
      }),

      new OrknuxFunction({
        name: 'getItem',
        description:
          'Reads one item, or one connector, in full: its whole text, position and what it is measured from, ' +
          'size, style, frame, tags, due date for a card, when it was made and changed, and its link. item is ' +
          'its id or a link to it. Reads only.',
        params: [CONNECTION, ITEM, BOARD],
        returnType: 'map',
        run: (miro, item, board) => itemRead(miro, board, item),
      }),

      new OrknuxFunction({
        name: 'listFrameItems',
        description:
          "Lists what one frame holds, as listItems does, with the frame's title and size. Positions are from " +
          "the frame's top-left corner. frame is its id or link. limit caps it, 200 unless given. Reads only.",
        params: [CONNECTION, { name: 'frame', type: 'string', description: 'The frame, by id or link.' }, BOARD, LIMIT(200, 2000)],
        returnType: 'map',
        run: (miro, frame, board, limit) => frameItemsListed(miro, board, frame, limit),
      }),

      new OrknuxFunction({
        name: 'listConnectors',
        description:
          "Lists a board's connectors - the lines between items: which item to which, each end named by its " +
          'text (fromText, toText), caption and shape. describe set to false skips naming the ends, which saves ' +
          'reading the board. limit caps it, 200 unless given. Reads only.',
        params: [CONNECTION, BOARD, LIMIT(200, 2000), { name: 'describe', type: 'boolean', required: false, default: true }],
        returnType: 'map',
        run: (miro, board, limit, describe) => connectorsListed(miro, board, limit, describe),
      }),

      new OrknuxFunction({
        name: 'listTags',
        description: "Lists a board's tags: id, title and colour. Tags group sticky notes and cards. Reads only.",
        params: [CONNECTION, BOARD],
        returnType: 'map',
        run: (miro, board) => tagsListed(miro, board),
      }),

      new OrknuxFunction({
        name: 'listBoardMembers',
        description: "Lists who is on a board: id, name and role (viewer, commenter, editor, coowner, owner). limit caps it, 100 unless given. Reads only.",
        params: [CONNECTION, BOARD, LIMIT(100, 500)],
        returnType: 'map',
        run: (miro, board, limit) => membersListed(miro, board, limit),
      }),

      new OrknuxFunction({
        name: 'createStickyNote',
        description:
          'Adds one sticky note - a change, which the connection must allow. content is its text (plain, or ' +
          "Miro's inline HTML). color is one of gray, light_yellow, yellow, orange, light_green, green, " +
          'dark_green, cyan, light_pink, pink, violet, red, light_blue, blue, dark_blue, black. position is its ' +
          'centre; left empty, a free spot is found. frame puts it in a frame. Answers its id and link. For ' +
          'many notes, createStickyNotes lays them out at once.',
        params: [
          CONNECTION,
          { name: 'content', type: 'string' },
          BOARD,
          { name: 'color', type: 'string', required: false, default: 'light_yellow' },
          POSITION,
          FRAME,
          { name: 'shape', type: 'string', required: false, default: 'square', options: ['square', 'rectangle'] },
        ],
        returnType: 'map',
        run: (miro, content, board, color, position, frame, shape) => stickyCreated(miro, board, content, color, position, frame, shape),
      }),

      new OrknuxFunction({
        name: 'createStickyNotes',
        description:
          'Adds many sticky notes at once, laid out as a grid where none overlap - a change, which the ' +
          'connection must allow. The call for a brainstorm. notes is a list of texts, or of {"content", ' +
          '"color"}; 200 at most. newFrame makes a frame of that title sized to fit them; frame puts them in an ' +
          'existing frame, below what it holds, growing it to fit; neither, they go to the right of everything ' +
          'on the board. color is the colour of notes that name none. layout may give columns (a near-square ' +
          'grid unless given), width, gap, shape (square or rectangle), and x and y for the top-left. Answers ' +
          'each note\'s id and place, and where Miro refused part, which notes were not made.',
        params: [
          CONNECTION,
          { name: 'notes', type: 'array' },
          BOARD,
          FRAME,
          { name: 'newFrame', type: 'string', required: false, default: '', description: 'A title: the notes go in a new frame of that title, sized to fit.' },
          { name: 'color', type: 'string', required: false, default: 'light_yellow' },
          { name: 'layout', type: 'map', required: false, default: {} },
        ],
        returnType: 'map',
        run: (miro, notes, board, frame, newFrame, color, layout) => stickiesCreated(miro, board, notes, frame, newFrame, color, layout),
      }),

      new OrknuxFunction({
        name: 'createText',
        description:
          'Adds a text item - a change, which the connection must allow. content is the text, lines kept. ' +
          'color is its colour, hex or a colour name; fontSize 14 unless given; width 300 unless given. ' +
          'position and frame as for a sticky note.',
        params: [
          CONNECTION,
          { name: 'content', type: 'string' },
          BOARD,
          POSITION,
          FRAME,
          { name: 'color', type: 'string', required: false, default: '' },
          { name: 'fontSize', type: 'number', required: false, default: 14 },
          { name: 'width', type: 'number', required: false, default: 300 },
        ],
        returnType: 'map',
        run: (miro, content, board, position, frame, color, fontSize, width) => textCreated(miro, board, content, position, frame, color, fontSize, width),
      }),

      new OrknuxFunction({
        name: 'createShape',
        description:
          'Adds a shape with text in it - a change, which the connection must allow. shape is rectangle unless ' +
          'given, or round_rectangle, circle, triangle, rhombus, parallelogram, hexagon, star, cloud, can, ' +
          'right_arrow and the rest of Miro\'s. color fills it, hex or a colour name. size is {"width", ' +
          '"height"}, 200 by 120 unless given. position and frame as for a sticky note. Connect shapes with ' +
          'createConnector.',
        params: [
          CONNECTION,
          BOARD,
          { name: 'content', type: 'string', required: false, default: '' },
          { name: 'shape', type: 'string', required: false, default: 'rectangle' },
          { name: 'color', type: 'string', required: false, default: '' },
          POSITION,
          { name: 'size', type: 'map', required: false, default: {} },
          FRAME,
        ],
        returnType: 'map',
        run: (miro, board, content, shape, color, position, size, frame) => shapeCreated(miro, board, content, shape, color, position, size, frame),
      }),

      new OrknuxFunction({
        name: 'createCard',
        description:
          'Adds a card - a change, which the connection must allow: a title, a description, a due date ' +
          '(2026-12-31) and a colour for its theme. position and frame as for a sticky note.',
        params: [
          CONNECTION,
          { name: 'title', type: 'string' },
          BOARD,
          { name: 'description', type: 'string', required: false, default: '' },
          { name: 'dueDate', type: 'string', required: false, default: '' },
          { name: 'color', type: 'string', required: false, default: '' },
          POSITION,
          FRAME,
        ],
        returnType: 'map',
        run: (miro, title, board, description, dueDate, color, position, frame) => cardCreated(miro, board, title, description, dueDate, color, position, frame),
      }),

      new OrknuxFunction({
        name: 'createFrame',
        description:
          'Adds a frame - a section of the board other items go in - a change, which the connection must ' +
          'allow. size is {"width", "height"}, 1600 by 1000 unless given. color fills it, hex or a colour name. ' +
          'position is its centre on the board; left empty, it goes to the right of everything there.',
        params: [
          CONNECTION,
          { name: 'title', type: 'string' },
          BOARD,
          { name: 'size', type: 'map', required: false, default: {} },
          { name: 'color', type: 'string', required: false, default: '' },
          POSITION,
        ],
        returnType: 'map',
        run: (miro, title, board, size, color, position) => frameCreated(miro, board, title, size, color, position),
      }),

      new OrknuxFunction({
        name: 'createConnector',
        description:
          'Draws a connector from one item to another - a change, which the connection must allow. from and ' +
          'to are item ids or links. caption is text on the line. shape is curved unless given, or straight or ' +
          'elbowed. endCap is arrow unless given, or none, stealth, triangle, diamond, oval, erd_one, erd_many ' +
          'and their filled_ forms. color is hex or a colour name.',
        params: [
          CONNECTION,
          { name: 'from', type: 'string' },
          { name: 'to', type: 'string' },
          BOARD,
          { name: 'caption', type: 'string', required: false, default: '' },
          { name: 'shape', type: 'string', required: false, default: 'curved', options: ['straight', 'elbowed', 'curved'] },
          { name: 'endCap', type: 'string', required: false, default: 'arrow' },
          { name: 'color', type: 'string', required: false, default: '' },
        ],
        returnType: 'map',
        run: (miro, from, to, board, caption, shape, endCap, color) => connectorCreated(miro, board, from, to, caption, shape, endCap, color),
      }),

      new OrknuxFunction({
        name: 'updateItem',
        description:
          'Changes an item or a connector - a change, which the connection must allow. Give only what changes: ' +
          "content (its text; a card's or frame's title; a connector's caption), position (its centre), color, " +
          'size ({"width", "height"}; a sticky note takes one of the two, a text only a width), frame (moves it into that ' +
          "frame) and style (Miro's style fields, as {\"textAlign\": \"left\"}). Answers it before and after.",
        params: [
          CONNECTION,
          ITEM,
          BOARD,
          { name: 'content', type: 'string', required: false, default: '' },
          { name: 'position', type: 'map', required: false, default: {} },
          { name: 'color', type: 'string', required: false, default: '' },
          { name: 'size', type: 'map', required: false, default: {} },
          { name: 'frame', type: 'string', required: false, default: '' },
          { name: 'style', type: 'map', required: false, default: {} },
        ],
        returnType: 'map',
        run: (miro, item, board, content, position, color, size, frame, style) => itemUpdated(miro, board, item, content, position, color, size, frame, style),
      }),

      new OrknuxFunction({
        name: 'deleteItem',
        description:
          'Deletes an item or a connector from the board, for good - a destructive change, which the ' +
          'connection must allow. Answers what it was. Do this only when a person asked for exactly this to ' +
          'go; deleting a frame may take what is in it.',
        params: [CONNECTION, ITEM, BOARD],
        returnType: 'map',
        run: (miro, item, board) => itemDeleted(miro, board, item),
      }),

      new OrknuxFunction({
        name: 'tagItem',
        description:
          'Puts a tag on a sticky note or card - a change, which the connection must allow. tag is a tag of the ' +
          "board's by title or id; a title the board has no tag for makes one, in color (red unless given, or " +
          'light_green, cyan, yellow, magenta, green, blue, gray, violet, dark_green, dark_blue, black).',
        params: [CONNECTION, ITEM, { name: 'tag', type: 'string' }, BOARD, { name: 'color', type: 'string', required: false, default: 'red' }],
        returnType: 'map',
        run: (miro, item, tag, board, color) => itemTagged(miro, board, item, tag, color),
      }),

      new OrknuxFunction({
        name: 'untagItem',
        description: 'Takes a tag off a sticky note or card - a change, which the connection must allow. tag is its title or id; the tag stays on the board.',
        params: [CONNECTION, ITEM, { name: 'tag', type: 'string' }, BOARD],
        returnType: 'map',
        run: (miro, item, tag, board) => itemUntagged(miro, board, item, tag),
      }),

      new OrknuxFunction({
        name: 'createBoard',
        description:
          "Makes a new, empty board - a change, which the connection must allow. name is up to 60 characters. " +
          "team is a team id; left empty, the connection's team, or the token's own. Answers its id and link.",
        params: [
          CONNECTION,
          { name: 'name', type: 'string' },
          { name: 'description', type: 'string', required: false, default: '' },
          { name: 'team', type: 'string', required: false, default: '' },
        ],
        returnType: 'map',
        run: (miro, name, description, team) => boardCreated(miro, name, description, team),
      }),

      new OrknuxFunction({
        name: 'copyBoard',
        description:
          'Copies a board, everything on it, into a new board - a change, which the connection must allow. ' +
          'name is the copy\'s, up to 60 characters; left empty, Miro names it. team as for createBoard. Answers ' +
          "the copy's id and link.",
        params: [
          CONNECTION,
          BOARD,
          { name: 'name', type: 'string', required: false, default: '' },
          { name: 'description', type: 'string', required: false, default: '' },
          { name: 'team', type: 'string', required: false, default: '' },
        ],
        returnType: 'map',
        run: (miro, board, name, description, team) => boardCopied(miro, board, name, description, team),
      }),
    ];
  }
}
