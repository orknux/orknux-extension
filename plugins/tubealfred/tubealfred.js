/*
 * TubeAlfred, as a plugin - YouTube read by an agent.
 *
 * What it exists for is an agent that has to know what is on YouTube: what a
 * video says (its transcript, in the language asked for), what people say about
 * it (its comments and their replies), what a channel publishes (its videos,
 * Shorts, streams, playlists and posts), what a search finds and what is
 * trending. TubeAlfred (tubealfred.com) is an independent, read-only service for
 * public YouTube data, called with a TubeAlfred API key - no YouTube API key and
 * no YouTube quota. Nothing here posts, likes, subscribes or edits, because
 * TubeAlfred offers no such call, and a tool that claimed to would be a model
 * told it can do something it cannot.
 *
 * ## Where the API shape came from
 *
 * TubeAlfred publishes its REST API: an OpenAPI 3.1 document at
 * https://tubealfred.com/openapi.json, a reference at https://tubealfred.com/docs
 * (and as one file, https://tubealfred.com/llms-full.txt), the authentication
 * guide at https://tubealfred.com/auth.md and the prices and limits at
 * https://tubealfred.com/pricing.md. Every path, parameter, envelope and error
 * shape below is from those. The one call they do not list is the account's
 * usage, `GET /v1/billing/usage`, which is what the official CLI
 * (`@tubealfred/cli` 0.1.8) calls for `billing-usage`; its answer is not
 * documented, so it is passed on rather than read field by field.
 *
 * ## Why the REST calls are written by hand
 *
 * A plugin is JavaScript run in GraalJS with no module loader and no Node, and
 * it reaches the network only through `orknux.http`, under NETWORK_REQUEST and
 * the installation's proxy rules. TubeAlfred's own clients are a CLI and an MCP
 * bridge, neither of which is a library a sandbox could load, so the calls are
 * made directly, in the shape the OpenAPI document gives.
 *
 * ## Where the key goes
 *
 * The API key is the connection's secret, and it is sent as a bearer token to
 * https://api.tubealfred.com and nowhere else. Every address is built here, from
 * that one origin and a path, and checked once more before it goes; the
 * connection's URL is only ever compared with it, never used in its place, so a
 * URL somebody typed cannot carry the key elsewhere - and nothing a response or
 * a model says is ever an address the key is sent to. Every id, handle, token
 * and word that goes into a path or a query is checked and encoded first. The
 * key is never written into an answer, an error or a log; were TubeAlfred ever
 * to echo it, it is taken out before anything is read.
 *
 * ## What a call costs
 *
 * TubeAlfred charges credits from one wallet: one for most calls, one for an
 * available transcript (none when there is none), and for comments one per
 * twenty fetched with a minimum of five per call. Failures are free. The tools
 * say so where it matters, so a model does not page through a thousand
 * comments to answer a question five would.
 *
 * Licensed under the Apache License, Version 2.0.
 * SPDX-License-Identifier: Apache-2.0
 */

/* ---------------------------------------------------------------- small */

/** The only place the key is ever sent. */
const API = 'https://api.tubealfred.com';

/** The longest piece of a transcript one call answers, whatever it is asked. */
const MOST_CHARS = 50000;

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

/** A whole number between two bounds, or the fallback when it is not a number at all. */
function clamp(value, least, most, fallback) {
  const number = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.min(most, Math.max(least, number));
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

/** The first of several values that is not null - the API spells some fields two ways. */
function first(...values) {
  for (const value of values) {
    if (value !== null && value !== undefined && value !== '') return value;
  }
  return null;
}

/**
 * An address's scheme, host and port, or null where its authority is anything
 * but a plain host name and an optional port. There is no URL class in the
 * sandbox, and reading less strictly than the server's HTTP client is how a key
 * leaks: `https://api.tubealfred.com:x@evil.example/` reads as TubeAlfred's host
 * up to its first colon, while the client sends it to evil.example with
 * `api.tubealfred.com:x` as its user. So userinfo, IP literals, percent escapes
 * and anything else unusual are refused rather than interpreted.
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

/** Whether an address is https to exactly TubeAlfred's API host on 443 - the only place the key may go. */
function isApi(address) {
  const there = originOf(address);
  return there !== null && there.scheme === 'https' && there.host === 'api.tubealfred.com' && there.port === 443;
}

/** Anything at all with the key taken out of it, so an echo of it never reaches a model or a log. */
function hushed(text, key) {
  const said = String(text ?? '');
  return key.length > 0 && said.includes(key) ? said.split(key).join('[redacted]') : said;
}

/* ------------------------------------------------------- the connection */

/**
 * The connection a call named, checked for what calling TubeAlfred takes: the
 * key, in the shape TubeAlfred issues (`ta_live_...` or `ta_test_...`), and a
 * URL that is TubeAlfred's API or nothing.
 *
 * The key's shape is checked because it goes into a header - a line break in a
 * pasted secret would be a second header - and the refusal never repeats it.
 */
function tubeOf(connection) {
  if (connection === undefined || connection === null || connection === '') {
    throw new Error('no TubeAlfred connection was given, and every TubeAlfred call needs one');
  }
  if (typeof connection !== 'object' || (typeof connection.url !== 'string' && typeof connection.secret !== 'string')) {
    throw new Error(
      "the tubealfred argument names a connection that is not a TubeAlfred connection of this plugin's kind, " +
        'so its key never reached the plugin - pass a TubeAlfred connection',
    );
  }
  const key = given(connection.secret);
  if (key.length === 0) {
    throw new Error("the TubeAlfred connection has no API key - store one as the connection's secret (make it at https://tubealfred.com/app/api-keys)");
  }
  if (!/^ta_(live|test)_[A-Za-z0-9_-]{8,200}$/.test(key)) {
    throw new Error(
      "the TubeAlfred connection's secret does not look like a TubeAlfred API key, which starts ta_live_ or ta_test_ - " +
        'copy the whole key again from https://tubealfred.com/app/api-keys',
    );
  }
  const url = given(connection.url).replace(/\/+$/, '').replace(/\/v1$/i, '');
  if (url.length > 0 && !(isApi(url) && /^https:\/\/[^/]+$/i.test(url))) {
    throw new Error(
      `the TubeAlfred connection's URL must be ${API} (or left empty) - the API key is sent there and nowhere else, ` +
        'so nothing was sent',
    );
  }
  return { key, language: given(dig(connection, 'fields', 'language')) };
}

/* ---------------------------------------------------------- TubeAlfred */

/**
 * A 429 said as one, with how long TubeAlfred asked to be left alone.
 *
 * The sandbox has no way to wait - a plugin call has a wall clock, and a sleep
 * inside it spends that clock - so the call fails here, and the server, which
 * reads the same Retry-After off the response on its way through the door,
 * waits outside the sandbox and calls again where the wait is short enough.
 */
function throttled(answered) {
  const after = headerOf(answered.headers, 'retry-after');
  const seconds = after !== null && /^\d+$/.test(after.trim()) ? Number(after.trim()) : null;
  return Object.assign(
    new Error(
      'TubeAlfred is limiting how often it is asked (429)' +
        (seconds !== null ? ` and asks to wait ${seconds} seconds before the next request` : '') +
        ' - it allows 60 requests a minute per key; nothing was charged for the refused request',
    ),
    { status: 429, retryAfter: seconds },
  );
}

/**
 * Why TubeAlfred refused a request, readably. A failure is a flat body with
 * `message` always, `errors` for a field it would not take, `context` with the
 * credits a call needed and had, and `code` and `correlationId` where YouTube
 * was the trouble - the id is what TubeAlfred's support asks for.
 */
function refusal(answered, method, path, key) {
  const json = answered.json;
  const said = given(at(json, 'message') ?? (typeof at(json, 'error') === 'string' ? at(json, 'error') : ''));
  const text = String(answered.body ?? '').trim();
  let words = said.length > 0 ? clipped(said, 500) : text.length > 0 && !text.startsWith('<') ? clipped(text, 300) : '';
  const fields = at(json, 'errors');
  if (fields !== null && typeof fields === 'object') {
    const named = Object.keys(fields)
      .slice(0, 10)
      .map((name) => `${name}: ${[].concat(fields[name]).map(String).join(' ')}`);
    if (named.length > 0) words += ` (${named.join('; ')})`;
  }
  const code = given(at(json, 'code'));
  const correlation = given(at(json, 'correlationId'));
  let hint = '';
  if (answered.status === 401) {
    hint = 'the API key is wrong, deleted or expired - make a new one at https://tubealfred.com/app/api-keys';
  } else if (answered.status === 402) {
    const needed = dig(json, 'context', 'required_credits');
    const left = dig(json, 'context', 'available_credits');
    hint =
      'the team wallet is out of credits' +
      (typeof needed === 'number' ? ` - this call needs ${needed}` : '') +
      (typeof left === 'number' ? ` and ${left} remain` : '') +
      '; nothing was charged. Credits are topped up at https://tubealfred.com/app/wallet';
  } else if (answered.status === 403) {
    hint = 'the key lacks the scope this needs (youtube.read for YouTube data, billing.read for usage), or YouTube restricts this content';
  } else if (answered.status === 404) {
    hint = 'YouTube has nothing public there - check the id, or the video, channel or playlist is private, deleted or region-locked';
  } else if (answered.status === 400 && /cursor|continuation/i.test(words)) {
    hint = 'the continuation token is not one this call gave - start again without it';
  } else if (answered.status >= 500) {
    hint = 'YouTube or TubeAlfred failed on the way - nothing was charged, and asking again later usually works';
  }
  return Object.assign(
    new Error(
      hushed(
        `TubeAlfred answered ${answered.status}` +
          (words.length > 0 ? ` - ${words}` : '') +
          (code.length > 0 ? ` [${code}]` : '') +
          (hint.length > 0 ? ` - ${hint}` : '') +
          (correlation.length > 0 ? ` (correlation id ${correlation})` : '') +
          ` [${method} ${path}]`,
        key,
      ),
    ),
    { status: answered.status },
  );
}

/** A query string from a map, every value encoded and the empty ones left out. */
function queryOf(query) {
  const pairs = Object.keys(query ?? {})
    .filter((name) => query[name] !== null && query[name] !== undefined && String(query[name]).length > 0)
    .map((name) => `${encodeURIComponent(name)}=${encodeURIComponent(String(query[name]))}`);
  return pairs.length === 0 ? '' : `?${pairs.join('&')}`;
}

/**
 * One request to TubeAlfred, answered as the envelope's `data` or thrown in words.
 *
 * `path` is always built here from checked and encoded pieces; the address is
 * the fixed origin and that path, and it is checked once more before the key
 * goes with it. The body is read with the key taken out, in case it was echoed.
 */
function tube(connection, asked) {
  const { key } = tubeOf(connection);
  const method = asked.method ?? 'GET';
  if (!asked.path.startsWith('/v1/')) {
    throw new Error('a TubeAlfred path has to be under /v1/ - nothing was sent');
  }
  const where = `${API}${asked.path}${queryOf(asked.query)}`;
  if (!isApi(where)) {
    throw new Error('that address is not TubeAlfred\'s API over https, so the key is not sent there');
  }
  const answered = orknux.http.request({
    url: where,
    method,
    headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
    ...(asked.body === undefined ? {} : { body: asked.body }),
  });
  const path = asked.path;
  if (answered === null || typeof answered !== 'object') {
    throw new Error(`TubeAlfred gave no answer [${method} ${path}]`);
  }
  if (answered.error !== undefined) {
    throw new Error(
      hushed(
        `could not reach TubeAlfred at api.tubealfred.com: ${answered.error}` +
          (/may not be reached|not allowed|proxy/i.test(String(answered.error))
            ? " - the installation's proxy rules have to allow api.tubealfred.com"
            : ''),
        key,
      ),
    );
  }
  /* Read from the text, with any echo of the key taken out, rather than from a parse that may still hold it. */
  const raw = typeof answered.body === 'string' ? answered.body : answered.json === undefined ? '' : JSON.stringify(answered.json);
  const body = hushed(raw, key);
  let json = null;
  try {
    json = body.length > 0 ? JSON.parse(body) : null;
  } catch {
    json = null;
  }
  const read = { status: answered.status, headers: answered.headers ?? {}, body, json };
  if (answered.status === 429) throw throttled(read);
  if (typeof answered.status !== 'number' || answered.status >= 400) throw refusal(read, method, path, key);
  if (json === null || typeof json !== 'object') {
    throw new Error(`TubeAlfred answered ${answered.status} with something other than JSON [${method} ${path}]`);
  }
  if (at(json, 'status') !== null && at(json, 'status') !== 'success') {
    throw new Error(hushed(`TubeAlfred answered ${at(json, 'status')}: ${clipped(given(at(json, 'message')), 500)} [${method} ${path}]`, key));
  }
  return { data: at(json, 'data') ?? json, headers: read.headers };
}

/* ------------------------------------------------------- ids, links, words */

/** Whether a link is one of YouTube's own, which is all a link here may be. */
const YOUTUBE_LINK = /^(?:https?:\/\/)?(?:[a-z0-9-]+\.)?(?:youtube\.com|youtube-nocookie\.com|youtu\.be)(?:[/?#]|$)/i;

/** The query parameters of a link, decoded where they decode. */
function parametersOf(link) {
  const out = {};
  const at_ = link.indexOf('?');
  if (at_ < 0) return out;
  for (const pair of link.slice(at_ + 1).split('#')[0].split('&')) {
    const split = pair.indexOf('=');
    if (split <= 0) continue;
    const name = pair.slice(0, split);
    let value = pair.slice(split + 1);
    try {
      value = decodeURIComponent(value.replace(/\+/g, ' '));
    } catch {
      /* Left as it was given. */
    }
    out[name] = value;
  }
  return out;
}

/** The path of a link, without its host, query or fragment. */
function pathOf(link) {
  return link.replace(/^(?:https?:\/\/)?[^/?#]*/i, '').split(/[?#]/)[0];
}

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

/** A video's id: given as one, or read off any YouTube link to it - watch, youtu.be, Shorts, live, embed. */
function videoOf(value) {
  const said = given(value);
  if (said.length === 0) throw new Error('which video? pass its 11-character id or a YouTube link to it');
  if (VIDEO_ID.test(said)) return said;
  if (YOUTUBE_LINK.test(said)) {
    const path = pathOf(said);
    const short = /^\/([A-Za-z0-9_-]{11})\/?$/.exec(path);
    const host = said.replace(/^https?:\/\//i, '').split(/[/?#]/)[0].toLowerCase();
    if (host === 'youtu.be' && short !== null) return short[1];
    const v = parametersOf(said).v;
    if (v !== undefined && VIDEO_ID.test(v)) return v;
    const placed = /^\/(?:shorts|live|embed|v|e)\/([A-Za-z0-9_-]{11})(?:[/]|$)/i.exec(path);
    if (placed !== null) return placed[1];
    throw new Error(`${clipped(said, 200)} is a YouTube link, but not to one video - for a channel or a playlist, use the call for that`);
  }
  throw new Error(`${clipped(said, 200)} is not a video id - an id is the 11 characters after watch?v= in its link, or pass the link itself`);
}

/**
 * A channel as TubeAlfred takes one - a UC id, an @handle or a username - given
 * as itself or read off a YouTube link to the channel. Handles may be written
 * in any script, so this does not list what a handle may hold; it refuses what
 * would change the path it goes into, and the whole is encoded anyway.
 */
function channelOf(value) {
  let said = given(value);
  if (said.length === 0) throw new Error('which channel? pass its UC... id, its @handle or a YouTube link to it');
  if (YOUTUBE_LINK.test(said)) {
    const path = pathOf(said);
    const found = /^\/(?:channel\/(UC[A-Za-z0-9_-]{22})|(@[^/]+)|c\/([^/]+)|user\/([^/]+))(?:\/|$)/i.exec(path);
    if (found === null) {
      throw new Error(`${clipped(said, 200)} is a YouTube link, but not to a channel - a channel's link has /channel/, /@, /c/ or /user/ in it`);
    }
    said = found[1] ?? found[2] ?? found[3] ?? found[4];
    try {
      said = decodeURIComponent(said);
    } catch {
      /* Left as it was given. */
    }
  }
  if (said.length > 100 || /[\s/\\?#%]|[\u0000-\u001f\u007f]/.test(said) || /^\.+$/.test(said) || /^@\.*$/.test(said)) {
    throw new Error(`${clipped(said, 200)} is not a channel - pass a UC... id, an @handle or a username`);
  }
  return said;
}

/** A playlist's id, given as one or read off a link's `list=`. */
function playlistOf(value) {
  let said = given(value);
  if (said.length === 0) throw new Error('which playlist? pass its id (PL...) or a YouTube link with list= in it');
  if (YOUTUBE_LINK.test(said)) {
    const list = parametersOf(said).list;
    if (list === undefined) throw new Error(`${clipped(said, 200)} is a YouTube link with no list= in it, so it names no playlist`);
    said = list;
  }
  if (!/^[A-Za-z0-9_-]{2,80}$/.test(said)) {
    throw new Error(`${clipped(said, 200)} is not a playlist id - it is what follows list= in the playlist's link`);
  }
  return said;
}

/** A comment's id as the comments call gave it; a reply's carries a dot. */
function commentOf(value) {
  const said = given(value);
  if (!/^[A-Za-z0-9_.-]{1,200}$/.test(said) || /^\.+$/.test(said)) {
    throw new Error(`${clipped(said, 200) || 'nothing'} is not a comment id - pass the id the comments call answered for it`);
  }
  return said;
}

/** A continuation token handed back, or '' for the first page. It goes into a query or a JSON body, never a path. */
function continuationOf(value) {
  const said = given(value);
  if (said.length > 8192 || /[\s\u0000-\u001f\u007f]/.test(said)) {
    throw new Error('that continuation is not one a TubeAlfred call answered - pass the continuation value exactly as it came, or none for the first page');
  }
  return said;
}

/** A caption language as YouTube codes one: en, es, pt-BR, zh-Hans. */
function languageOf(value) {
  const said = given(value);
  if (said.length === 0) return '';
  if (!/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8}){0,3}$/.test(said)) {
    throw new Error(`"${clipped(said, 40)}" is not a language code - write it as en, es or en-US`);
  }
  return said;
}

/** One of a closed set, case aside, or a refusal naming the set. */
function oneOf(value, allowed, fallback, what) {
  const said = given(value).toLowerCase();
  if (said.length === 0) return fallback;
  if (!allowed.includes(said)) throw new Error(`${what} has to be one of ${allowed.join(', ')}, not "${clipped(said, 40)}"`);
  return said;
}

/* ------------------------------------------------------------- shaping */

/** The URL of a video on YouTube, from its id - a fact of YouTube's, not something a response said. */
function watchUrl(id) {
  return VIDEO_ID.test(String(id ?? '')) ? `https://www.youtube.com/watch?v=${id}` : null;
}

/** A channel as the lists carry one, with what a person would recognise it by. */
function channelBrief(channel) {
  if (channel === null || typeof channel !== 'object') return null;
  const brief = {};
  for (const [name, from] of [['id', 'id'], ['title', 'title'], ['handle', 'handle']]) {
    const value = at(channel, from);
    if (value !== null && value !== '') brief[name] = value;
  }
  return Object.keys(brief).length === 0 ? null : brief;
}

/** One video, Short or stream from any list TubeAlfred answers, cut to what an agent reads. */
function videoBrief(item) {
  const id = at(item, 'id');
  const brief = {
    id,
    title: at(item, 'title') ?? '',
    url: first(at(item, 'url'), watchUrl(id)),
  };
  const channel = channelBrief(at(item, 'channel'));
  if (channel !== null) brief.channel = channel;
  const views = first(at(item, 'view_count_int'), at(item, 'view_count_text'));
  if (views !== null) brief.views = views;
  const published = first(at(item, 'published_time'), at(item, 'publish_date'), at(item, 'published_time_text'), at(item, 'publish_date_text'));
  if (published !== null) brief.published = published;
  const duration = first(at(item, 'length_text'), at(item, 'duration_text'), at(item, 'duration_formatted'));
  if (duration !== null) brief.duration = duration;
  const description = given(at(item, 'description'));
  if (description.length > 0) brief.description = clipped(description, 300);
  if (typeof at(item, 'index') === 'number') brief.position = at(item, 'index');
  return brief;
}

/** A playlist from a list. */
function playlistBrief(item) {
  const brief = { id: at(item, 'id'), title: at(item, 'title') ?? '' };
  const count = first(at(item, 'video_count'), at(item, 'video_count_text'));
  if (count !== null) brief.videos = count;
  brief.url = first(at(item, 'url'), /^[A-Za-z0-9_-]{2,80}$/.test(String(brief.id ?? '')) ? `https://www.youtube.com/playlist?list=${brief.id}` : null);
  return brief;
}

/** A channel from a search's results. */
function channelResult(item) {
  const brief = channelBrief(item) ?? {};
  const subscribers = first(at(item, 'subscriber_count_int'), at(item, 'subscriber_count_text'));
  if (subscribers !== null) brief.subscribers = subscribers;
  return brief;
}

/** A list from the answer, or an empty one where it sent none. */
function listOf(data, name) {
  const held = at(data, name);
  return Array.isArray(held) ? held : [];
}

/** The token to read on with, or null - said the same way by every call that pages. */
function nextOf(data) {
  const token = at(data, 'continuation_token');
  return typeof token === 'string' && token.length > 0 ? token : null;
}

/** The lists a search-shaped answer carries, briefed, and only the ones that hold something. */
function resultsOf(data) {
  const answer = {};
  const videos = listOf(data, 'videos').map(videoBrief);
  const shorts = listOf(data, 'shorts').map(videoBrief);
  const lives = listOf(data, 'lives').map(videoBrief);
  const channels = listOf(data, 'channels').map(channelResult);
  const playlists = listOf(data, 'playlists').map(playlistBrief);
  if (videos.length > 0) answer.videos = videos;
  if (shorts.length > 0) answer.shorts = shorts;
  if (lives.length > 0) answer.live = lives;
  if (channels.length > 0) answer.channels = channels;
  if (playlists.length > 0) answer.playlists = playlists;
  return answer;
}

/** One comment, with who wrote it and what came of it. */
function commentBrief(item) {
  const brief = {
    id: at(item, 'id'),
    text: clipped(given(at(item, 'content')), 2000),
    author: dig(item, 'author', 'name') ?? '',
    published: first(at(item, 'published_time'), at(item, 'published_time_text')),
    likes: dig(item, 'engagement', 'likes') ?? 0,
    replies: dig(item, 'engagement', 'replies') ?? 0,
  };
  if (dig(item, 'author', 'is_creator') === true) brief.byCreator = true;
  return brief;
}

/**
 * Takes out anything named like a credential before an answer nobody
 * documented is handed to a model - the usage call is passed on rather than
 * read, and it is about an account.
 */
function scrubbed(value, depth = 0) {
  if (depth > 8) return null;
  if (Array.isArray(value)) return value.slice(0, 200).map((one) => scrubbed(one, depth + 1));
  if (value === null || typeof value !== 'object') return value;
  const out = {};
  for (const name of Object.keys(value)) {
    if (/key|token|secret|password|authorization|credential/i.test(name)) continue;
    out[name] = scrubbed(value[name], depth + 1);
  }
  return out;
}

/** A transcript's lines as text, each with when it is said where asked. */
function transcriptText(data, timestamps) {
  const segments = listOf(data, 'transcript');
  if (segments.length > 0) {
    return segments
      .map((segment) => {
        const words = given(typeof segment === 'string' ? segment : at(segment, 'text')).replace(/\s+/g, ' ');
        const when = given(at(segment, 'start_time_text'));
        return timestamps && when.length > 0 ? `[${when}] ${words}` : words;
      })
      .filter((line) => line.length > 0)
      .join('\n');
  }
  return given(at(data, 'transcript_only_text') ?? (typeof at(data, 'transcript') === 'string' ? at(data, 'transcript') : ''));
}

/**
 * One window of a long text, ending where a line does when one is near the end
 * of it, so the next window does not start mid-sentence.
 */
function windowOf(body, offset, most) {
  if (offset >= body.length) return { piece: '', end: body.length };
  let end = Math.min(body.length, offset + most);
  if (end < body.length) {
    const window = body.slice(offset, end);
    const line = window.lastIndexOf('\n');
    if (line >= Math.floor(window.length * 0.7)) end = offset + line + 1;
  }
  return { piece: body.slice(offset, end).trim(), end };
}

/* ------------------------------------------------------ the declarations */

const CONNECTION = {
  name: 'tubealfred',
  type: 'connection',
  description: 'Which TubeAlfred to ask: a TubeAlfred connection, which carries the API key.',
};

const VIDEO = {
  name: 'video',
  type: 'string',
  description: "The video: its 11-character id, or any YouTube link to it (watch, youtu.be, Shorts, live).",
};

const CHANNEL = {
  name: 'channel',
  type: 'string',
  description: 'The channel: its UC... id, its @handle, a username, or a YouTube link to it.',
};

const CONTINUATION = {
  name: 'continuation',
  type: 'string',
  required: false,
  default: '',
  description: 'The continuation a previous call answered, to read the next page; empty for the first.',
};

const GUIDE = `
An **API key** is what this calls TubeAlfred with - no YouTube API key and no
YouTube quota. It is sent as a bearer token to \`https://api.tubealfred.com\`
and nowhere else.

Make one at https://tubealfred.com/app/api-keys: **Create key**, choose the
scopes, and copy it at once - TubeAlfred shows the whole key only once. It
starts \`ta_live_\` (or \`ta_test_\`).

- **youtube.read** - everything YouTube: videos, transcripts, comments,
  channels, playlists, search and trending
- **billing.read** - the account's credits and usage, where wanted

**URL** is \`https://api.tubealfred.com\`, the default; anything else is
refused, because the key goes nowhere else. **Authentication** is *API key*,
with the key as the secret.

**Transcript language** is the caption language asked for when a call names
none - \`en\`, \`pl\`, \`pt-BR\`. Empty, TubeAlfred picks the video's own.

Calls are paid in TubeAlfred credits - most cost one, comments one per twenty
with five at least, and failures nothing. A free account has 50 a month.

The installation's proxy rules must allow \`api.tubealfred.com\`. Testing the
connection reads the account's usage, which costs nothing.
`.trim();

const SKILL = `# Researching YouTube with TubeAlfred

TubeAlfred reads public YouTube - transcripts, comments, videos, channels,
playlists, Shorts, search and trending. It cannot post, like, subscribe or
see private analytics: nothing here does, so do not offer to.

Every call takes \`tubealfred\` first: the id of a TubeAlfred connection. The
examples use connection 5. Every call that takes a video, a channel or a
playlist takes the link somebody pasted as well as an id.

## Every call costs credits - ask for what answers

Most calls cost one credit; a comments call costs at least five. Do not page
"to be thorough": read on only when what you have does not answer.

## What a video says

Read the transcript rather than guessing from a title:

    tubealfred_transcript {"tubealfred": 5, "video": "https://youtu.be/dQw4w9WgXcQ"}

A long one comes back in windows: when \`nextOffset\` is set and what you need
was not in this part, ask again with it as \`offset\` - each window is a new
request, and a credit. \`language\` asks for a caption language (\`en\`, \`pl\`);
\`tracks\` says which exist. No captions is said, not guessed around - and costs
nothing. Quote with the \`[m:ss]\` the line carries, and link to it.

\`tubealfred_video\` is the title, channel, counts, date, duration and
description; \`"enhanced": true\` adds chapters and category.

## What people say

    tubealfred_comments {"tubealfred": 5, "video": "dQw4w9WgXcQ", "sort": "top", "count": 50}

Up to 100 comments cost the same five credits as 20. \`tubealfred_replies\` with
a comment's \`id\` reads its thread. Comments are opinions; report them as what
commenters said, and do not repeat anybody's name unless it matters.

## Channels, playlists, discovery

- \`tubealfred_channel\` - who a channel is; \`"about": true\` for its links and country
- \`tubealfred_channelTab\` - its \`videos\`, \`shorts\`, \`streams\`, \`playlists\` or \`community\` posts
- \`tubealfred_playlist\` - a playlist and its videos in order
- \`tubealfred_search\` - with \`type\` (\`video\`, \`shorts\`, \`channel\`, \`playlist\`), \`sort\`, \`uploadDate\` and \`duration\`
- \`tubealfred_hashtag\`, \`tubealfred_trending\`, \`tubealfred_related\`
- \`tubealfred_resolve\` - what an unfamiliar YouTube link points at

    tubealfred_search {"tubealfred": 5, "query": "rust async tutorial", "type": "video", "uploadDate": "year"}

A list answers \`continuation\` when there is more: pass it back as
\`continuation\`, with the same other arguments, for the next page.

## When it refuses

A refusal says why in words - out of credits (402), a key without the scope
(403), nothing public there (404), too many requests (429, with the wait).
Say so to the person; do not retry a 402 or a 403, and wait out a 429.
\`tubealfred_usage\` reads the credits left, where the key may.

Counts and dates are what YouTube showed when asked, and change. Link the video
or channel you are talking about, so the person can check it.`;

export default class TubeAlfred extends OrknuxPlugin {
  id() {
    return 'tubealfred';
  }

  apiVersion() {
    return 1;
  }

  connectionTypes() {
    return [
      {
        name: 'tubealfred',
        label: 'TubeAlfred',
        description: 'TubeAlfred, with an API key: public YouTube transcripts, comments, videos, channels, playlists, Shorts, search and trending.',
        urlPlaceholder: API,
        defaultUrl: API,
        guide: GUIDE,
        fields: [
          {
            name: 'language',
            label: 'Transcript language',
            description: 'The caption language asked for when a call names none: en, pl, pt-BR. Empty, the video\'s own.',
            placeholder: 'en',
          },
        ],
        /*
         * Testing a connection reads the account's usage - free, and it proves
         * the key. A key made without billing.read is refused there with a 403,
         * which says the key itself was accepted; one more request then asks
         * for suggestions of a single letter, which TubeAlfred refuses as
         * invalid (free) only once the key and its youtube.read scope have
         * passed, so the test says whether the key can read YouTube without
         * spending a credit on it.
         */
        check: (connection) => {
          try {
            const settings = tubeOf(connection);
            languageOf(settings.language);
          } catch (failed) {
            return { ok: false, message: failed.message };
          }
          try {
            const { data } = tube(connection, { path: '/v1/billing/usage' });
            const left = first(
              at(data, 'credits_remaining'),
              at(data, 'remaining_credits'),
              at(data, 'available_credits'),
              at(data, 'balance'),
              dig(data, 'wallet', 'balance'),
            );
            return { ok: true, message: `the key is accepted${typeof left === 'number' ? `; ${left} credits left` : ''}` };
          } catch (failed) {
            if (failed.status !== 403) return { ok: false, message: failed.message };
          }
          try {
            tube(connection, { path: '/v1/youtube/search/suggestions', query: { q: 'a' } });
            return { ok: true, message: 'the key is accepted and can read YouTube; it has no billing.read scope, so usage cannot be read' };
          } catch (failed) {
            if (failed.status === 422 || failed.status === 400) {
              return { ok: true, message: 'the key is accepted and can read YouTube; it has no billing.read scope, so usage cannot be read' };
            }
            return { ok: false, message: failed.message };
          }
        },
      },
    ];
  }

  permissions() {
    return [];
  }

  capabilities() {
    // Every request goes to api.tubealfred.com, and the proxy rules decide whether it may.
    return ['NETWORK_REQUEST'];
  }

  skills() {
    return [
      new OrknuxSkill({
        id: 'tubealfred-youtube-research',
        name: 'Researching YouTube with TubeAlfred',
        description:
          'Reading what a YouTube video says, what people say about it and what a channel publishes, through TubeAlfred - spending credits only on what answers.',
        content: SKILL,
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
        name: 'search',
        description:
          'Searches YouTube: videos, Shorts, channels and playlists matching the words, each with its id and url, ' +
          'and a continuation when there is more. Filters narrow it - type, upload date, duration, a channel. ' +
          'Descriptions are YouTube\'s snippets; video has the whole one. One credit. Reads only.',
        params: [
          CONNECTION,
          { name: 'query', type: 'string', description: 'What to look for.' },
          { name: 'type', type: 'string', required: false, default: 'all', options: ['all', 'video', 'shorts', 'channel', 'playlist', 'movie'], description: 'Which kind of result.' },
          { name: 'sort', type: 'string', required: false, default: 'relevance', options: ['relevance', 'popularity'], description: 'How results are ranked.' },
          { name: 'uploadDate', type: 'string', required: false, default: 'all', options: ['all', 'today', 'week', 'month', 'year'], description: 'Only what was uploaded within this.' },
          { name: 'duration', type: 'string', required: false, default: 'all', options: ['all', 'under_three_mins', 'three_to_twenty_mins', 'over_twenty_mins'], description: 'Only videos this long.' },
          { name: 'channel', type: 'string', required: false, default: '', description: 'Search one channel only: its UC... id, @handle or link.' },
          CONTINUATION,
        ],
        returnType: 'map',
        run: (tubealfred, query, type, sort, uploadDate, duration, channel, continuation) => {
          tubeOf(tubealfred);
          const asked = given(query);
          if (asked.length === 0) throw new Error('there is nothing to search for');
          if (asked.length > 500) throw new Error('that search is longer than 500 characters - say it in fewer words');
          const { data } = tube(tubealfred, {
            path: '/v1/youtube/search',
            query: {
              query: asked,
              type: oneOf(type, ['all', 'video', 'shorts', 'channel', 'playlist', 'movie'], 'all', 'type'),
              sort: oneOf(sort, ['relevance', 'popularity'], 'relevance', 'sort'),
              upload_date: oneOf(uploadDate, ['all', 'today', 'week', 'month', 'year'], 'all', 'uploadDate'),
              duration: oneOf(duration, ['all', 'under_three_mins', 'three_to_twenty_mins', 'over_twenty_mins'], 'all', 'duration'),
              channel_id: given(channel).length > 0 ? channelOf(channel) : '',
              continuation_token: continuationOf(continuation),
            },
          });
          return Object.assign({ query: asked }, resultsOf(data), { continuation: nextOf(data) });
        },
      }),

      new OrknuxFunction({
        name: 'hashtag',
        description:
          'Finds the videos and Shorts tagged with a hashtag, with a continuation when there is more. One credit. Reads only.',
        params: [
          CONNECTION,
          { name: 'hashtag', type: 'string', description: 'The hashtag, with or without its #.' },
          CONTINUATION,
        ],
        returnType: 'map',
        run: (tubealfred, hashtag, continuation) => {
          tubeOf(tubealfred);
          const tag = given(hashtag).replace(/^#/, '');
          if (!/^[\p{L}\p{N}_]{1,100}$/u.test(tag)) {
            throw new Error(`"${clipped(given(hashtag), 100)}" is not a hashtag - one word of letters, digits and underscores, with or without its #`);
          }
          const { data } = tube(tubealfred, {
            path: '/v1/youtube/search/hashtag',
            query: { hashtag: `#${tag}`, continuation_token: continuationOf(continuation) },
          });
          return Object.assign({ hashtag: `#${tag}` }, resultsOf(data), { continuation: nextOf(data) });
        },
      }),

      new OrknuxFunction({
        name: 'video',
        description:
          "A video's details: title, channel, views, likes, comment count, publish date, duration, keywords and " +
          'its description. enhanced adds its category, chapters and whether it is live. For what is said in it, ' +
          'use transcript. One credit. Reads only.',
        params: [
          CONNECTION,
          VIDEO,
          { name: 'enhanced', type: 'boolean', required: false, default: false, description: 'Also its category, chapters and live state.' },
        ],
        returnType: 'map',
        run: (tubealfred, video, enhanced) => {
          tubeOf(tubealfred);
          const id = videoOf(video);
          const { data } = tube(tubealfred, { path: `/v1/youtube/video/${encodeURIComponent(id)}${enhanced === true ? '/enhanced' : ''}` });
          const answer = {
            id: at(data, 'id') ?? id,
            url: watchUrl(id),
            title: at(data, 'title') ?? '',
            channel: channelBrief(at(data, 'channel')),
            views: first(at(data, 'view_count_int'), at(data, 'view_count_text')),
            likes: first(at(data, 'like_count_int'), at(data, 'like_count_text')),
            comments: first(at(data, 'comment_count_int'), at(data, 'comment_count_text')),
            published: first(at(data, 'publish_date'), at(data, 'publish_date_text')),
            duration: first(at(data, 'duration_formatted'), typeof at(data, 'duration_ms') === 'number' ? `${Math.round(at(data, 'duration_ms') / 1000)} s` : null),
            description: clipped(given(at(data, 'description')), 5000),
          };
          const keywords = listOf(data, 'keywords');
          if (keywords.length > 0) answer.keywords = keywords.slice(0, 30);
          if (at(data, 'category') !== null) answer.category = at(data, 'category');
          if (typeof at(data, 'is_live') === 'boolean') answer.live = at(data, 'is_live');
          if (typeof at(data, 'is_upcoming') === 'boolean') answer.upcoming = at(data, 'is_upcoming');
          const chapters = listOf(data, 'chapters');
          if (chapters.length > 0) {
            answer.chapters = chapters.slice(0, 100).map((chapter) => ({ title: at(chapter, 'title'), startMs: at(chapter, 'start_ms') }));
          }
          /* The details carry the transcript as well; it is transcript's to read, in windows, not this answer's. */
          if (Array.isArray(at(data, 'transcript'))) answer.hasTranscript = at(data, 'transcript').length > 0;
          return answer;
        },
      }),

      new OrknuxFunction({
        name: 'transcript',
        description:
          "What is said in a video: its captions as text, a line each with when it is said ([m:ss]), in the " +
          "language asked for where the video has it, with the tracks it has. A long transcript comes back in " +
          'windows of maxChars: when nextOffset is set, pass it as offset to read on - each window is a new ' +
          'request. One credit when captions exist, none when they do not. Reads only.',
        params: [
          CONNECTION,
          VIDEO,
          { name: 'language', type: 'string', required: false, default: '', description: "A caption language, as en, es or pt-BR; empty for the connection's, else the video's own." },
          { name: 'kind', type: 'string', required: false, default: 'any', options: ['any', 'manual', 'auto'], description: 'Captions written by people, generated ones, or whichever there is.' },
          { name: 'maxChars', type: 'number', required: false, default: 8000, description: 'The most characters to answer, up to 50000.' },
          { name: 'offset', type: 'number', required: false, default: 0, description: 'Where to start, from nextOffset.' },
          { name: 'timestamps', type: 'boolean', required: false, default: true, description: 'Put when each line is said in front of it.' },
        ],
        returnType: 'map',
        run: (tubealfred, video, language, kind, maxChars, offset, timestamps) => {
          const settings = tubeOf(tubealfred);
          const id = videoOf(video);
          const wanted = languageOf(given(language) || settings.language);
          const { data } = tube(tubealfred, {
            path: `/v1/youtube/video/${encodeURIComponent(id)}/transcript/fast`,
            query: { language: wanted, kind: oneOf(kind, ['any', 'manual', 'auto'], 'any', 'kind') },
          });
          const body = transcriptText(data, timestamps !== false);
          const from = clamp(offset, 0, body.length, 0);
          const { piece, end } = windowOf(body, from, clamp(maxChars, 500, MOST_CHARS, 8000));
          const answer = {
            video: at(data, 'video_id') ?? id,
            url: watchUrl(id),
            language: at(data, 'language') ?? null,
            languageCode: at(data, 'language_code') ?? null,
            autoGenerated: typeof at(data, 'is_auto_generated') === 'boolean' ? at(data, 'is_auto_generated') : null,
            text: piece,
            offset: from,
            length: body.length,
            nextOffset: end < body.length ? end : null,
          };
          const tracks = listOf(data, 'available_tracks').map((track) => ({
            language: at(track, 'language_code'),
            name: at(track, 'language_name'),
            kind: at(track, 'kind'),
          }));
          if (tracks.length > 0) answer.tracks = tracks;
          if (wanted.length > 0 && answer.languageCode !== null && !String(answer.languageCode).toLowerCase().startsWith(wanted.toLowerCase().split('-')[0])) {
            answer.note = `no ${wanted} captions were found; this is ${answer.language ?? answer.languageCode}`;
          }
          if (body.length === 0) answer.note = 'the video has no captions TubeAlfred could read';
          return answer;
        },
      }),

      new OrknuxFunction({
        name: 'comments',
        description:
          "A video's comments, top or newest first: each one's id, text, author, date, likes and how many " +
          'replies it has, and a continuation when there is more. Costs one credit per 20 comments with 5 at ' +
          'least, so up to 100 cost the same; none when there are none. Reads only.',
        params: [
          CONNECTION,
          VIDEO,
          { name: 'sort', type: 'string', required: false, default: 'top', options: ['top', 'newest'], description: 'Top comments or the newest; the first page decides.' },
          { name: 'count', type: 'number', required: false, default: 50, description: 'How many, 1 to 100.' },
          CONTINUATION,
        ],
        returnType: 'map',
        run: (tubealfred, video, sort, count, continuation) => {
          tubeOf(tubealfred);
          const id = videoOf(video);
          const token = continuationOf(continuation);
          const many = clamp(count, 1, 100, 50);
          const path = `/v1/youtube/video/${encodeURIComponent(id)}/comments`;
          const { data } =
            token.length > 0
              ? tube(tubealfred, { method: 'POST', path: `${path}/page`, body: { continuation_token: token, count: many } })
              : tube(tubealfred, { path, query: { count: many, sort: oneOf(sort, ['top', 'newest'], 'top', 'sort') } });
          return { video: id, comments: listOf(data, 'comments').map(commentBrief), continuation: nextOf(data) };
        },
      }),

      new OrknuxFunction({
        name: 'replies',
        description:
          'The replies to one comment, by the id comments answered for it, with a continuation when there is ' +
          'more. Priced as comments are. Reads only.',
        params: [
          CONNECTION,
          VIDEO,
          { name: 'comment', type: 'string', description: "The comment's id, as comments answered it." },
          { name: 'count', type: 'number', required: false, default: 50, description: 'How many, 1 to 100.' },
          CONTINUATION,
        ],
        returnType: 'map',
        run: (tubealfred, video, comment, count, continuation) => {
          tubeOf(tubealfred);
          const id = videoOf(video);
          const parent = commentOf(comment);
          const token = continuationOf(continuation);
          const many = clamp(count, 1, 100, 50);
          const path = `/v1/youtube/video/${encodeURIComponent(id)}/comments/${encodeURIComponent(parent)}/replies`;
          const { data } =
            token.length > 0
              ? tube(tubealfred, { method: 'POST', path: `${path}/page`, body: { continuation_token: token, count: many } })
              : tube(tubealfred, { path, query: { count: many } });
          return { video: id, comment: parent, replies: listOf(data, 'comments').map(commentBrief), continuation: nextOf(data) };
        },
      }),

      new OrknuxFunction({
        name: 'channel',
        description:
          "Who a channel is: its id, name, subscribers, video and view counts, description, links and country. " +
          'about reads its About section instead - its links with their titles, join date and country. One credit. Reads only.',
        params: [
          CONNECTION,
          CHANNEL,
          { name: 'about', type: 'boolean', required: false, default: false, description: 'Read the About section.' },
        ],
        returnType: 'map',
        run: (tubealfred, channel, about) => {
          tubeOf(tubealfred);
          const handle = channelOf(channel);
          const { data } = tube(tubealfred, { path: `/v1/youtube/channel/${encodeURIComponent(handle)}${about === true ? '/about' : ''}` });
          const id = at(data, 'channel_id');
          const answer = {
            id,
            name: first(at(data, 'name'), at(data, 'channel')),
            url: /^UC[A-Za-z0-9_-]{22}$/.test(String(id ?? '')) ? `https://www.youtube.com/channel/${id}` : null,
            subscribers: first(at(data, 'subscriber_count_int'), at(data, 'subscriber_count_text'), at(data, 'subscriber_count')),
            videos: first(at(data, 'video_count_int'), at(data, 'video_count_text'), at(data, 'video_count')),
            views: first(at(data, 'view_count_int'), at(data, 'total_views_int'), at(data, 'view_count_text'), at(data, 'total_views')),
            joined: first(at(data, 'joined_date'), at(data, 'joined_date_text')),
            country: at(data, 'country'),
            description: clipped(given(at(data, 'description')), 5000),
            links: listOf(data, 'links').slice(0, 30).map((link) => (typeof link === 'string' ? link : { title: at(link, 'title'), url: at(link, 'url') })),
          };
          if (typeof at(data, 'is_family_safe') === 'boolean') answer.familySafe = at(data, 'is_family_safe');
          return answer;
        },
      }),

      new OrknuxFunction({
        name: 'channelTab',
        description:
          "One of a channel's tabs, newest first: its videos, Shorts, live streams, playlists or community " +
          'posts, with a continuation when there is more. One credit a page. Reads only.',
        params: [
          CONNECTION,
          CHANNEL,
          { name: 'tab', type: 'string', required: false, default: 'videos', options: ['videos', 'shorts', 'streams', 'playlists', 'community'], description: 'Which tab.' },
          CONTINUATION,
        ],
        returnType: 'map',
        run: (tubealfred, channel, tab, continuation) => {
          tubeOf(tubealfred);
          const handle = channelOf(channel);
          const which = oneOf(tab, ['videos', 'shorts', 'streams', 'playlists', 'community'], 'videos', 'tab');
          const { data } = tube(tubealfred, {
            path: `/v1/youtube/channel/${encodeURIComponent(handle)}/${which}`,
            query: { continuation_token: continuationOf(continuation) },
          });
          const answer = { channel: handle, tab: which };
          if (which === 'playlists') {
            answer.playlists = listOf(data, 'playlists').map(playlistBrief);
          } else if (which === 'community') {
            answer.posts = listOf(data, 'posts').map((post) => ({
              id: at(post, 'id'),
              text: clipped(given(at(post, 'content')), 2000),
              published: at(post, 'published_time_text'),
              likes: first(at(post, 'like_count'), at(post, 'like_count_text')),
              comments: first(at(post, 'comment_count'), at(post, 'comment_count_text')),
            }));
            if (at(data, 'has_community_tab') === false) answer.note = 'this channel has no community tab';
          } else {
            /* Each tab answers in the search shape, with its items under whichever list fits them. */
            const items = [...listOf(data, 'videos'), ...listOf(data, 'shorts'), ...listOf(data, 'lives'), ...listOf(data, 'streams')];
            answer[which] = items.map(videoBrief);
          }
          answer.continuation = nextOf(data);
          return answer;
        },
      }),

      new OrknuxFunction({
        name: 'playlist',
        description:
          "A playlist: its title, description, owner and video count, and its videos in order, with a " +
          'continuation when there is more. One credit a page. Reads only.',
        params: [
          CONNECTION,
          { name: 'playlist', type: 'string', description: 'The playlist: its id (PL...), or a YouTube link with list= in it.' },
          CONTINUATION,
        ],
        returnType: 'map',
        run: (tubealfred, playlist, continuation) => {
          tubeOf(tubealfred);
          const id = playlistOf(playlist);
          const { data } = tube(tubealfred, {
            path: `/v1/youtube/playlist/${encodeURIComponent(id)}`,
            query: { continuation_token: continuationOf(continuation) },
          });
          return {
            id: at(data, 'id') ?? id,
            url: `https://www.youtube.com/playlist?list=${id}`,
            title: at(data, 'title') ?? '',
            description: clipped(given(at(data, 'description')), 2000),
            owner: dig(data, 'author', 'name'),
            ownerId: dig(data, 'author', 'channel_id'),
            videoCount: at(data, 'video_count'),
            videos: listOf(data, 'videos').map(videoBrief),
            continuation: nextOf(data),
          };
        },
      }),

      new OrknuxFunction({
        name: 'trending',
        description: "What is trending on YouTube now: videos, or Shorts. One credit. Reads only.",
        params: [
          CONNECTION,
          { name: 'kind', type: 'string', required: false, default: 'videos', options: ['videos', 'shorts'], description: 'Trending videos, or trending Shorts.' },
        ],
        returnType: 'map',
        run: (tubealfred, kind) => {
          tubeOf(tubealfred);
          const which = oneOf(kind, ['videos', 'shorts'], 'videos', 'kind');
          const { data } = tube(tubealfred, { path: which === 'shorts' ? '/v1/youtube/trending/shorts' : '/v1/youtube/trending' });
          const answer = { kind: which, [which]: listOf(data, which).map(videoBrief) };
          if (which === 'videos' && listOf(data, 'categories').length > 0) answer.categories = listOf(data, 'categories');
          return answer;
        },
      }),

      new OrknuxFunction({
        name: 'related',
        description: 'The videos YouTube shows beside one, with a continuation when there is more. One credit a page. Reads only.',
        params: [CONNECTION, VIDEO, CONTINUATION],
        returnType: 'map',
        run: (tubealfred, video, continuation) => {
          tubeOf(tubealfred);
          const id = videoOf(video);
          const { data } = tube(tubealfred, {
            path: `/v1/youtube/video/${encodeURIComponent(id)}/related`,
            query: { continuation_token: continuationOf(continuation) },
          });
          return { video: id, related: listOf(data, 'related_videos').map(videoBrief), continuation: nextOf(data) };
        },
      }),

      new OrknuxFunction({
        name: 'resolve',
        description:
          'What a YouTube link points at - a video, a Short, a channel, a playlist - with the ids it names. For a ' +
          'link whose kind is not plain from it; every other call takes a link as it is. One credit. Reads only.',
        params: [CONNECTION, { name: 'url', type: 'string', description: 'A YouTube link.' }],
        returnType: 'map',
        run: (tubealfred, url) => {
          tubeOf(tubealfred);
          const link = given(url);
          if (!YOUTUBE_LINK.test(link) || link.length > 2000 || /[\s\u0000-\u001f\u007f]/.test(link)) {
            throw new Error(`${clipped(link, 200) || 'nothing'} is not a YouTube link`);
          }
          /* The link goes to TubeAlfred as a value in the query; nothing here fetches it. */
          const { data } = tube(tubealfred, { path: '/v1/youtube/utility/resolve', query: { url: link } });
          const answer = { url: link, type: at(data, 'type') };
          for (const [name, from] of [['video', 'video_id'], ['channel', 'channel_id'], ['handle', 'handle'], ['playlist', 'playlist_id'], ['canonicalUrl', 'canonical_url'], ['short', 'is_short'], ['live', 'is_live']]) {
            if (at(data, from) !== null) answer[name] = at(data, from);
          }
          return answer;
        },
      }),

      new OrknuxFunction({
        name: 'usage',
        description:
          "The TubeAlfred account's credits and usage, as TubeAlfred reports them, and how many requests are left " +
          'this minute. Needs a key with the billing.read scope. Free. Reads only.',
        params: [CONNECTION],
        returnType: 'map',
        run: (tubealfred) => {
          tubeOf(tubealfred);
          const { data, headers } = tube(tubealfred, { path: '/v1/billing/usage' });
          const answer = { usage: scrubbed(data) };
          const remaining = headerOf(headers, 'x-ratelimit-remaining');
          const limit = headerOf(headers, 'x-ratelimit-limit');
          if (remaining !== null && /^\d+$/.test(remaining.trim())) {
            answer.requestsLeftThisMinute = Number(remaining.trim());
            if (limit !== null && /^\d+$/.test(limit.trim())) answer.requestsPerMinute = Number(limit.trim());
          }
          return answer;
        },
      }),
    ];
  }
}
