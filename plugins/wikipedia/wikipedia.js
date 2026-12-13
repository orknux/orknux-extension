/*
 * Wikipedia, as a plugin.
 *
 * What this exists for is an agent that needs to know something the world has
 * already written down: who somebody was, what a term means, when something
 * happened, what the article in another language calls it. Read-only, and on
 * purpose: there is no call here that edits a page, and there should not be -
 * an encyclopedia written by people is not a place for a model's drafts.
 *
 * ## Where it asks
 *
 * Every call goes to one wiki, `https://<language>.<project>`, made by the
 * *server* under NETWORK_REQUEST and the installation's proxy rules. Which
 * wiki is the connection's: a Wikipedia connection holds a language (English
 * when empty) and a project (`wikipedia.org` when empty), so a workspace keeps
 * "Wikipedia (en)" and "Wikipedia (pl)" side by side and every call names one
 * as its first argument, the way every Jira call names a Jira. Every call may
 * still name another language for itself - so an agent can read the Polish
 * article and the English one in the same turn - and a link given as a title
 * brings its own. Any wiki Wikimedia runs on MediaWiki answers the same API, so
 * `wiktionary.org` or `wikivoyage.org` work as the project too, and a project
 * that is a whole host already - `commons.wikimedia.org` - is used as it is.
 *
 * The connection holds no credential, because Wikipedia has none to give.
 * There are no plugin settings either: everything a call needs to know about
 * where it asks is on the connection it was handed.
 *
 * ## The User-Agent is the etiquette
 *
 * Wikimedia asks every client of its API for a User-Agent that names the
 * client and says how to reach whoever runs it, and blocks the ones that do
 * not. So each request carries `Orknux-Wikipedia-plugin/<version>`, this
 * repository's address, and the connection's `contact` when an administrator fills
 * it in - and nothing else: no address of anybody's is put there unless
 * somebody typed it into that box.
 *
 * The other half of the etiquette is `maxlag`: every action API request says it
 * will step back when the replicas are lagging, and a request told to is
 * refused in words naming the wait rather than asked again in a loop. A 429 is
 * thrown with its Retry-After, which the server notices and waits out itself -
 * a plugin's call has a wall clock and sleeping inside it would spend it.
 *
 * Licensed under the Apache License, Version 2.0.
 * SPDX-License-Identifier: Apache-2.0
 */

/** What the User-Agent calls this plugin; kept in step with plugin.json. */
const VERSION = '0.1.0';

/** Where whoever reads a User-Agent in a Wikimedia log can find out what this is. */
const HOME = 'https://github.com/michjak-szymanski/orknux-extension';

/** The longest piece of an article one `read` answers, whatever it is asked. */
const MOST_CHARS = 50000;

/** A nested field, or null rather than a thrown error on the way down. */
function at(holder, name) {
  if (holder === null || typeof holder !== 'object') {
    return null;
  }
  const held = holder[name];
  return held === undefined ? null : held;
}

/** A string argument, trimmed, or '' for anything that is not one. */
function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** A whole number between two bounds, or the fallback when it is not a number at all. */
function clamp(value, least, most, fallback) {
  const number = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.min(most, Math.max(least, number));
}

/**
 * Markup out of a search snippet or a news story: the tags dropped and the
 * handful of entities MediaWiki writes put back, so a model reads prose and
 * not `<span class="searchmatch">`.
 */
function plain(html) {
  if (typeof html !== 'string') {
    return '';
  }
  return html
    .replace(/<[^>]*>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The Wikimedia projects that come in language editions, as `<language>.<project>`.
 * Anything else - commons.wikimedia.org, www.wikidata.org - is one wiki at one host.
 */
const EDITIONS = ['wikipedia.org', 'wiktionary.org', 'wikiquote.org', 'wikibooks.org', 'wikisource.org', 'wikinews.org', 'wikiversity.org', 'wikivoyage.org'];

/**
 * A host taken apart into the language edition it names and its project:
 * `pl.m.wikipedia.org` is Polish on wikipedia.org, while `commons.wikimedia.org`
 * is a project of its own with no language - its first label is not one, and
 * reading it as one is how it became commons.wikipedia.org.
 */
function hostParts(host) {
  const bare = host.toLowerCase().replace(/^www\./, '').replace(/^([a-z0-9-]+)\.m\./, '$1.');
  const labels = bare.split('.');
  if (labels.length === 3 && EDITIONS.includes(labels.slice(1).join('.')) && /^[a-z][a-z0-9-]{0,30}$/.test(labels[0])) {
    return { language: labels[0], project: labels.slice(1).join('.') };
  }
  return { language: '', project: bare };
}

/** The connection's project, checked as the host name it becomes and taken apart as `hostParts` does. */
function projectOf(settings) {
  const project = (text(at(settings, 'project')) || 'wikipedia.org').toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(project)) {
    throw new Error(`the connection's project "${project}" is not a host name like wikipedia.org or wiktionary.org`);
  }
  return hostParts(project);
}

/**
 * Which wiki a call asks: its host, and the language it is in.
 *
 * The language is the call's, else the connection's, else the one its project
 * was written with (pl.wikipedia.org), else English; the project is the
 * connection's, else Wikipedia. Both are checked as the pieces of a host name
 * they become, because they are typed by people and a model, and a slash or an
 * `@` in either would put the request somewhere else entirely.
 */
function wiki(settings, language) {
  const parts = projectOf(settings);
  /*
   * A project of three labels or more that names no language edition is a
   * host already - commons.wikimedia.org - and has none to put in front of it.
   */
  if (parts.language === '' && parts.project.split('.').length > 2) {
    return { host: parts.project, language: '' };
  }
  const chosen = (text(language) || text(at(settings, 'language')) || parts.language || 'en').toLowerCase();
  if (!/^[a-z][a-z0-9-]{0,30}$/.test(chosen)) {
    throw new Error(`"${chosen}" is not a language edition - write its code, like en, de, pl or zh-yue`);
  }
  return { host: `${chosen}.${parts.project}`, language: chosen };
}

/**
 * The User-Agent Wikimedia asks for: what this is, where it lives, and the
 * administrator's contact if they gave one. Control characters are taken out
 * because a header is one line, and a long one is cut because a header is not
 * a letter.
 */
function userAgent(settings) {
  const contact = text(at(settings, 'contact')).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 200).trim();
  return `Orknux-Wikipedia-plugin/${VERSION} (${HOME}${contact.length > 0 ? '; ' + contact : ''})`;
}

/** A header from an answer, whatever case the server handed its name over in. */
function header(answered, name) {
  const headers = at(answered, 'headers') ?? {};
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === name) {
      return String(headers[key]);
    }
  }
  return null;
}

/** An article's address on its wiki, as a person would paste it. */
function articleUrl(host, title) {
  return `https://${host}/wiki/${encodeURIComponent(String(title).replace(/ /g, '_')).replace(/%2F/g, '/').replace(/%3A/g, ':')}`;
}

/**
 * One GET, answered as JSON or thrown in words.
 *
 * The refusals are the point. A proxy rule that does not let the server out
 * says so, a 429 says when to come back (and the server, which notices it,
 * waits that out and asks again), and anything that is not JSON is called what
 * it is rather than read as an empty answer.
 */
function fetched(where, settings) {
  const agent = userAgent(settings);
  /* Api-User-Agent too: it is the header Wikimedia reads where a User-Agent is rewritten on the way. */
  const answered = orknux.http.get(where.url, { accept: 'application/json', 'user-agent': agent, 'api-user-agent': agent });
  if (answered.error !== undefined) {
    throw new Error(
      `could not reach ${where.host}: ${answered.error}` +
        (/may not be reached/.test(answered.error)
          ? ` - the installation's proxy rules have to allow ${where.host}`
          : ''),
    );
  }
  if (answered.status === 429) {
    const after = header(answered, 'retry-after');
    throw new Error(
      `${where.host} is limiting how often it is asked (429)` + (after === null ? '' : ` - try again in ${after} seconds`),
    );
  }
  let json = answered.json;
  if (json === undefined || json === null) {
    try {
      json = JSON.parse(answered.body);
    } catch (notJson) {
      json = null;
    }
  }
  if (answered.status === 404 && where.rest) {
    return null;
  }
  if (answered.status >= 400) {
    const said = plain(at(at(json, 'error'), 'info') ?? at(json, 'detail') ?? at(json, 'title') ?? '');
    throw new Error(`${where.host} answered ${answered.status}${said.length > 0 ? ': ' + said : ''}`);
  }
  if (json === null || typeof json !== 'object') {
    throw new Error(`${where.host} answered with something other than JSON - is ${where.host} a MediaWiki wiki?`);
  }
  return json;
}

/**
 * The action API, asked one question.
 *
 * Always `formatversion=2`, whose pages are an array and whose booleans are
 * booleans, and always `maxlag=5`: the API answers a request that says so with
 * an error rather than piling it onto replicas already behind, and that error
 * is passed on as a wait rather than asked again.
 */
function api(settings, language, query) {
  const where = wiki(settings, language);
  const pairs = Object.keys(query)
    .filter((key) => query[key] !== undefined && query[key] !== null && query[key] !== '')
    .map((key) => `${key}=${encodeURIComponent(String(query[key]))}`);
  pairs.push('format=json', 'formatversion=2', 'maxlag=5');
  const json = fetched({ host: where.host, url: `https://${where.host}/w/api.php?${pairs.join('&')}` }, settings);
  const error = at(json, 'error');
  if (error !== null) {
    if (at(error, 'code') === 'maxlag') {
      const lag = at(error, 'lag');
      throw new Error(
        `${where.host} is asking clients to wait while its database replicas catch up` +
          (typeof lag === 'number' ? ` (${Math.round(lag)} seconds behind)` : '') +
          ' - try again in a few seconds',
      );
    }
    throw new Error(`${where.host} refused the request: ${plain(at(error, 'info') ?? at(error, 'code') ?? 'no reason given')}`);
  }
  return { json, host: where.host, language: where.language };
}

/**
 * What the model wrote as a title, made into a title and a wiki.
 *
 * A model as often has a link as a name - somebody pasted it, a search
 * answered it - so a wiki address is taken as well: its host decides the
 * language and its fragment the section, which is what the link meant. Its
 * project has to be the connection's: a Wiktionary link read from Wikipedia
 * would answer a different page under the same title, so it is refused.
 */
function titled(settings, given, language) {
  const written = text(given);
  if (written.length === 0) {
    throw new Error('no article title was given');
  }
  const link = /^https?:\/\/([a-z0-9.-]+)\/wiki\/([^?#]+)(?:\?[^#]*)?(?:#(.*))?$/i.exec(written);
  if (link !== null) {
    const linked = hostParts(link[1]);
    const mine = projectOf(settings);
    if (linked.project !== mine.project) {
      throw new Error(
        `that link is to ${link[1].toLowerCase()}, on ${linked.project}, and this connection reads ${mine.project} - ` +
          `use a connection whose project is ${linked.project}, or give the title on its own`,
      );
    }
    let title = link[2];
    let fragment = link[3] ?? '';
    try {
      title = decodeURIComponent(title);
      fragment = decodeURIComponent(fragment);
    } catch (malformed) {
      /* An address with a stray % is still mostly a title. */
    }
    return { title: title.replace(/_/g, ' '), language: linked.language, section: fragment.replace(/_/g, ' ') };
  }
  return { title: written, language: text(language), section: '' };
}

/** The title a redirect was followed from, or null where none was. */
function arrivedBy(json) {
  const redirect = (at(at(json, 'query'), 'redirects') ?? [])[0];
  return redirect === undefined ? null : at(redirect, 'from');
}

/**
 * The one page a title asked about, or a refusal that says what was meant.
 *
 * A missing page is the commonest wrong turn there is - a model guesses a title
 * the way it would be written in prose - so the refusal searches once and
 * names what does exist, which turns a dead end into the next call.
 */
function onePage(settings, asked, answered) {
  const page = (at(at(answered.json, 'query'), 'pages') ?? [])[0];
  if (page === undefined || at(page, 'invalid') === true) {
    throw new Error(`"${asked.title}" is not a title ${answered.host} can have${at(page, 'invalidreason') ? ': ' + at(page, 'invalidreason') : ''}`);
  }
  if (at(page, 'missing') === true) {
    let near = [];
    try {
      near = searchTitles(settings, asked.language, asked.title, 5);
    } catch (unreachable) {
      near = [];
    }
    throw new Error(
      `${answered.host} has no article titled "${asked.title}"` +
        (near.length > 0 ? ` - the nearest titles are ${near.map((one) => `"${one}"`).join(', ')}` : ' - search for it first'),
    );
  }
  return page;
}

/** Up to `limit` titles a search finds, for a refusal to name. */
function searchTitles(settings, language, query, limit) {
  const ask = (words) =>
    at(
      api(settings, language, {
        action: 'query',
        list: 'search',
        srsearch: words,
        srlimit: limit,
        srnamespace: 0,
        srprop: 'wordcount',
        srinfo: 'suggestion',
      }).json,
      'query',
    );
  let found = ask(query);
  /* A misspelt title finds nothing by itself; the spelling Wikipedia suggests usually finds it. */
  const suggestion = at(at(found, 'searchinfo'), 'suggestion');
  if ((at(found, 'search') ?? []).length === 0 && typeof suggestion === 'string' && suggestion.length > 0) {
    found = ask(suggestion);
  }
  return (at(found, 'search') ?? []).map((one) => at(one, 'title'));
}

/**
 * An article's plain text cut into its sections.
 *
 * `exsectionformat=wiki` writes each heading as `== Heading ==`, with one `=`
 * more per level, which is what this reads. The lead - everything before the
 * first heading - is section 0, so every number a model is shown is one it can
 * hand back.
 */
function cut(extract) {
  const body = String(extract ?? '').replace(/\r\n/g, '\n');
  const found = [];
  const heading = /^(={2,6})\s*(.+?)\s*\1\s*$/gm;
  let match;
  while ((match = heading.exec(body)) !== null) {
    found.push({ level: match[1].length - 1, heading: match[2], start: match.index, after: match.index + match[0].length });
  }
  const sections = [{ number: 0, level: 0, heading: '(lead)', start: 0, after: 0 }];
  found.forEach((one, index) => sections.push(Object.assign({ number: index + 1 }, one)));
  /* A section runs until the next heading of its own level or above, so a chapter carries its subsections. */
  for (let index = 0; index < sections.length; index++) {
    const section = sections[index];
    let end = body.length;
    for (let next = index + 1; next < sections.length; next++) {
      if (section.number === 0 || sections[next].level <= section.level) {
        end = sections[next].start;
        break;
      }
    }
    section.end = end;
  }
  return { body, sections };
}

/** Blank runs squeezed to one empty line, which is all the shape plain text has. */
function tidy(body) {
  return body.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** The section a call named - by number, by heading, or by a heading's start - or a refusal listing them. */
function chosen(sections, wanted, title) {
  const asked = text(wanted);
  if (/^\d+$/.test(asked)) {
    const numbered = sections.find((one) => one.number === Number(asked));
    if (numbered !== undefined) {
      return numbered;
    }
  } else {
    const lower = asked.toLowerCase();
    const exact = sections.find((one) => one.heading.toLowerCase() === lower);
    if (exact !== undefined) {
      return exact;
    }
    const started = sections.find((one) => one.heading.toLowerCase().startsWith(lower));
    if (started !== undefined) {
      return started;
    }
    const inside = sections.find((one) => one.heading.toLowerCase().includes(lower));
    if (inside !== undefined) {
      return inside;
    }
  }
  const named = sections.slice(0, 40).map((one) => `${one.number} ${one.heading}`).join('; ');
  throw new Error(`"${title}" has no section "${asked}" - it has ${named}${sections.length > 40 ? '; ...' : ''}`);
}

/**
 * One window of a long text, ending where a paragraph or a sentence does when
 * one is near the end of it, so the next window does not start mid-word.
 */
function windowOf(body, offset, most) {
  if (offset >= body.length) {
    return { piece: '', end: body.length };
  }
  let end = Math.min(body.length, offset + most);
  if (end < body.length) {
    const window = body.slice(offset, end);
    const floor = Math.floor(window.length * 0.7);
    const paragraph = window.lastIndexOf('\n\n');
    const sentence = window.lastIndexOf('. ');
    if (paragraph >= floor) {
      end = offset + paragraph + 2;
    } else if (sentence >= floor) {
      end = offset + sentence + 2;
    }
  }
  return { piece: body.slice(offset, end).trim(), end };
}

/** The whole plain text of one article, and the page it came from. */
function wholeText(settings, asked) {
  const answered = api(settings, asked.language, {
    action: 'query',
    titles: asked.title,
    redirects: 1,
    prop: 'extracts|info',
    explaintext: 1,
    exsectionformat: 'wiki',
    inprop: 'url',
  });
  const page = onePage(settings, asked, answered);
  return { answered, page };
}

/** The language a langlink's address is on - `als` for the link Wikipedia codes `gsw` - which is what a call takes. */
function editionOf(url, fallback) {
  const host = /^https?:\/\/([a-z0-9-]+)\./i.exec(String(url ?? ''));
  return host === null ? fallback : host[1].toLowerCase();
}

/** Today in UTC, as the featured feed spells a day. */
function today() {
  const now = new Date();
  const two = (number) => String(number).padStart(2, '0');
  return `${now.getUTCFullYear()}-${two(now.getUTCMonth() + 1)}-${two(now.getUTCDate())}`;
}

/** The first argument of every call: which wiki to ask. */
const CONNECTION = {
  name: 'wikipedia',
  type: 'connection',
  description: 'Which wiki to ask: a Wikipedia connection, which says the language edition and the project.',
};

/** What the connection page shows while one is being set up. */
const GUIDE = `
**Language** is the edition this connection reads - \`en\`, \`de\`, \`pl\`,
\`simple\` - and **Project** the Wikimedia project, \`wikipedia.org\` unless
it is \`wiktionary.org\`, \`wikivoyage.org\` or another. Add one connection
per edition an agent should read by default - *Wikipedia (en)*, *Wikipedia
(pl)*; any call can still ask another language for one request.

Leave **URL** as it is and the auth at **None**: Wikipedia needs no account and
no key, and the wiki is the language and the project, not the address.

**Contact** goes into the User-Agent every request carries. Wikimedia asks
every API client to say how to reach whoever runs it, and blocks the ones that
do not - an address or a web page of this installation's operator is what
belongs there. Nothing else is put in the header.

The installation's proxy rules have to allow \`*.wikipedia.org\` (or the
project's own hosts) and \`*.wikimedia.org\`.
`.trim();

/**
 * Which wiki a connection names, as the language, project and contact the
 * rest of this file reads.
 *
 * Only a connection of this plugin's own kind arrives with its fields; anything
 * else is a bare handle or the id it was written as, and saying so is kinder
 * than quietly asking English Wikipedia. A project left empty falls back to the
 * connection's address when somebody did type one there, and to Wikipedia.
 */
function siteOf(connection) {
  if (connection === undefined || connection === null || connection === '') {
    throw new Error('no Wikipedia connection was given, and every Wikipedia call needs one');
  }
  if (typeof connection !== 'object' || (typeof connection.url !== 'string' && typeof connection.fields !== 'object')) {
    throw new Error(
      "the wikipedia argument names a connection that is not a Wikipedia connection of this plugin's kind, " +
        'so which wiki it means never reached the plugin - pass a Wikipedia connection',
    );
  }
  const fields = connection.fields ?? {};
  const language = text(fields.language);
  /*
   * An address typed as https://de.wikipedia.org names its language too: it is
   * the connection's language where the Language field is empty, and only its
   * project part counts as the project - so a call naming another language
   * still gets it, rather than being sent to de.wikipedia.org regardless.
   */
  const address = /^https?:\/\/(?:www\.)?([^/:?#]+)/i.exec(text(connection.url));
  const fromAddress = hostParts(address === null ? '' : address[1]);
  return {
    language: language || fromAddress.language,
    project: text(fields.project) || fromAddress.project,
    contact: text(fields.contact),
  };
}

export default class Wikipedia extends OrknuxPlugin {

  id() {
    return 'wikipedia';
  }

  apiVersion() {
    return 1;
  }

  /*
   * The kind of wiki this plugin reads, so a workspace can hold "Wikipedia
   * (en)" and "Wikipedia (pl)" side by side and each call says which it means.
   * No credential: Wikipedia has none to give, so the auth stays None.
   */
  connectionTypes() {
    return [
      {
        name: 'wikipedia',
        label: 'Wikipedia',
        description: 'One Wikipedia language edition - or any Wikimedia wiki - to search and read. No account needed.',
        defaultUrl: 'https://wikipedia.org',
        guide: GUIDE,
        fields: [
          { name: 'language', label: 'Language', description: 'The language edition, as its code: en, de, pl, simple. English when left empty.', placeholder: 'en' },
          {
            name: 'project',
            label: 'Project',
            description:
              'Which Wikimedia project: wikipedia.org when left empty, or wiktionary.org, wikivoyage.org, wikiquote.org. ' +
              'A whole host such as commons.wikimedia.org is used as it is.',
            placeholder: 'wikipedia.org',
          },
          {
            name: 'contact',
            label: 'Contact',
            description:
              "How Wikimedia can reach whoever runs this installation - an address or a web page - put in the User-Agent every request carries, as their API etiquette asks. Optional.",
            placeholder: 'https://orknux.example.com or ops@example.com',
          },
        ],
        /*
         * Testing a connection asks the wiki what it is - one small siteinfo
         * request - so a mistyped language reads as that, not as a search that
         * found nothing later.
         */
        check: (connection) => {
          let answered;
          try {
            answered = api(siteOf(connection), '', { action: 'query', meta: 'siteinfo', siprop: 'general' });
          } catch (failed) {
            /* A language edition that does not exist is a host that does not resolve - said as the test's answer. */
            return { ok: false, message: failed.message };
          }
          const general = at(at(answered.json, 'query'), 'general');
          if (general === null) {
            return { ok: false, message: `${answered.host} answered, but not as a MediaWiki wiki does` };
          }
          return {
            ok: true,
            message: `${at(general, 'sitename') ?? answered.host} (${at(general, 'lang') ?? answered.language}) at ${answered.host} - ${at(general, 'generator') ?? 'MediaWiki'}`,
          };
        },
      },
    ];
  }

  permissions() {
    return [];
  }

  capabilities() {
    // Asked for because this plugin is about one outside service: every request
    // goes to a Wikimedia wiki, and the proxy rules decide whether it may.
    return ['NETWORK_REQUEST'];
  }

  objects() {
    return [
      new OrknuxObject({
        name: 'Summary',
        description: "An article's opening, in plain text, with what it is and where it lives.",
        properties: [
          { name: 'title', kind: 'string', description: 'The article it came from, after any redirect.' },
          { name: 'description', kind: 'string', description: 'The one-line description, where the article has one.' },
          { name: 'extract', kind: 'string', description: 'The lead section, as plain text.' },
          { name: 'url', kind: 'string', description: 'The article on the wiki.' },
          { name: 'language', kind: 'string', description: 'The language edition it was read from.' },
          {
            name: 'disambiguation',
            kind: 'boolean',
            description: 'Whether this is a page listing several meanings rather than an article.',
          },
          {
            name: 'candidates',
            kind: 'array',
            of: 'string',
            description: 'On a disambiguation page, the articles it points at.',
          },
          { name: 'redirectedFrom', kind: 'string', description: 'The title asked for, where it redirected here.' },
        ],
      }),
    ];
  }

  /* The agents' surface: every call, fronted. Proxies, so everything stays the functions' own. */
  tools() {
    return [
      new OrknuxFunctionTool({ function: 'search' }),
      new OrknuxFunctionTool({ function: 'summary' }),
      new OrknuxFunctionTool({ function: 'sections' }),
      new OrknuxFunctionTool({ function: 'read' }),
      new OrknuxFunctionTool({ function: 'links' }),
      new OrknuxFunctionTool({ function: 'categories' }),
      new OrknuxFunctionTool({ function: 'languages' }),
      new OrknuxFunctionTool({ function: 'random' }),
      new OrknuxFunctionTool({ function: 'featured' }),
    ];
  }

  /*
   * When to reach for this at all, and in what order - which no single tool
   * description can say, because each is read only once a call is chosen.
   */
  skills() {
    return [
      new OrknuxSkill({
        id: 'wikipedia-research',
        name: 'Looking something up on Wikipedia',
        description:
          'Finding the right article, reading only the part that answers, and saying where it came from.',
        content: `# Looking something up on Wikipedia

Wikipedia answers most "who was", "what is" and "when did" questions, and it
is cheap to ask badly and expensive to read carelessly. The order below keeps
both down.

## Which wiki

Every call takes \`wikipedia\` first: the id of a Wikipedia connection, which
says the language edition and the project. A workspace may hold several -
*Wikipedia (en)*, *Wikipedia (pl)* - so take the one in the language of the
question, or the conversation. The examples below use connection 4.

## Search before you guess a title

A title is how Wikipedia spells it, not how you would. Ask \`wikipedia_search\`
first unless you already hold the exact title or a link:

\`wikipedia_search\` with \`{"wikipedia": 4, "query": "Ada Lovelace analytical engine notes"}\`

Pick the result whose title and snippet are about the subject, not the first
one that mentions your words. If nothing comes back the answer says what it
searched instead - read that before searching again.

## Summary first, then only the section you need

\`wikipedia_summary\` is the article's opening paragraph and a one-line
description, and it answers more questions than you would think. Stop there if
it does.

When it does not, do not read the whole article. Ask for its outline and read
one section:

\`wikipedia_sections\` with \`{"wikipedia": 4, "title": "Ada Lovelace"}\`

\`wikipedia_read\` with \`{"wikipedia": 4, "title": "Ada Lovelace", "section": "Death"}\`

A long section comes back in windows: when the answer has a \`nextOffset\`, pass
it as \`offset\` to read on - but only if what you need was not in the part you
have.

## A disambiguation page is a question back to you

When \`disambiguation\` is true the title has several meanings and the page is
a list, not an article. Choose from \`candidates\` by what the conversation is
about and ask for that one; if the conversation does not say which, ask the
person rather than picking.

## Other languages

Some subjects are covered far better in their own language. \`wikipedia_languages\`
with a \`target\` gives the title there, and every call takes \`language\` to read
it - from the same connection, or from one for that language where the
workspace has one:

\`wikipedia_languages\` with \`{"wikipedia": 4, "title": "Rybnik", "target": "pl"}\`

\`wikipedia_summary\` with \`{"wikipedia": 4, "title": "Rybnik", "language": "pl"}\`

Answer in the language of the conversation, whichever edition you read.

## Saying what you found

Give the answer in your own words and the article's \`url\` beside it, so the
person can check it. Wikipedia changes and is sometimes wrong: for anything
that matters - a figure, a date, a claim about a living person - say that it is
what Wikipedia says, not that it is so.

There is no way to edit Wikipedia from here, and none is wanted. If an article
looks wrong, say so to the person.`,
      }),
    ];
  }

  functions() {
    return [
      new OrknuxFunction({
        name: 'search',
        description:
          'Searches Wikipedia for articles about something, best match first. Answers each match\'s ' +
          'title, a snippet of where the words were found, its size in words and its url. When ' +
          'nothing matches and Wikipedia suggests a spelling, searches that instead and says so. ' +
          'Use a title from here for summary, sections and read.',
        params: [
          CONNECTION,
          { name: 'query', type: 'string', description: 'What to look for - words, a name, a phrase in quotes.' },
          { name: 'limit', type: 'number', required: false, default: 10, description: 'How many matches, 1 to 50.' },
          {
            name: 'language',
            type: 'string',
            required: false,
            default: '',
            description: 'A language edition to search instead of the default one - en, de, pl.',
          },
        ],
        returnType: 'map',
        run: (wikipedia, query, limit, language) => {
          const settings = siteOf(wikipedia);
          const asked = text(query);
          if (asked.length === 0) {
            throw new Error('there is nothing to search for');
          }
          const count = clamp(limit, 1, 50, 10);
          const ask = (words) =>
            api(settings, language, {
              action: 'query',
              list: 'search',
              srsearch: words,
              srlimit: count,
              srnamespace: 0,
              srprop: 'snippet|wordcount',
              srinfo: 'totalhits|suggestion',
            });
          let answered = ask(asked);
          let searched = asked;
          const suggestion = at(at(at(answered.json, 'query'), 'searchinfo'), 'suggestion');
          /* A misspelling answers nothing and a suggestion; asking the suggestion is what a person would do next. */
          if ((at(at(answered.json, 'query'), 'search') ?? []).length === 0 && typeof suggestion === 'string' && suggestion.length > 0) {
            answered = ask(suggestion);
            searched = suggestion;
          }
          const query_ = at(answered.json, 'query');
          const answer = {
            query: searched,
            language: answered.language,
            totalHits: at(at(query_, 'searchinfo'), 'totalhits') ?? 0,
            results: (at(query_, 'search') ?? []).map((one) => ({
              title: at(one, 'title'),
              snippet: plain(at(one, 'snippet')),
              words: at(one, 'wordcount'),
              url: articleUrl(answered.host, at(one, 'title')),
            })),
          };
          if (searched !== asked) {
            answer.searchedInsteadOf = asked;
          }
          return answer;
        },
      }),

      new OrknuxFunction({
        name: 'summary',
        description:
          "Reads an article's opening: its one-line description and its lead section as plain text, " +
          'with its url. Takes a title or a Wikipedia link, and follows redirects. On a disambiguation ' +
          'page it says so and lists the articles it points at, to choose one from.',
        params: [
          CONNECTION,
          { name: 'title', type: 'string', description: 'The article\'s title, or its address on the wiki.' },
          {
            name: 'language',
            type: 'string',
            required: false,
            default: '',
            description: 'A language edition to read instead of the default one - en, de, pl.',
          },
        ],
        returnType: 'Summary',
        run: (wikipedia, title, language) => {
          const settings = siteOf(wikipedia);
          const asked = titled(settings, title, language);
          const answered = api(settings, asked.language, {
            action: 'query',
            titles: asked.title,
            redirects: 1,
            prop: 'extracts|description|pageprops|info',
            exintro: 1,
            explaintext: 1,
            ppprop: 'disambiguation',
            inprop: 'url',
          });
          const page = onePage(settings, asked, answered);
          const disambiguation = at(at(page, 'pageprops'), 'disambiguation') !== null;
          const summary = {
            title: at(page, 'title'),
            description: at(page, 'description') ?? '',
            extract: tidy(String(at(page, 'extract') ?? '')),
            url: at(page, 'fullurl') ?? articleUrl(answered.host, at(page, 'title')),
            language: answered.language,
            disambiguation,
          };
          /*
           * A disambiguation page's lead is "X may refer to:" and the list is
           * further down, so the lead alone is a sentence with nothing after
           * it. So the extract becomes the whole page - which is the list, one
           * meaning a line with what it is - and the candidates are the
           * articles it links to that carry the name, because the rest of its
           * links are the "see also" and the lists it happens to mention, and
           * Wikipedia answers them alphabetically, which buries the planet
           * under fifty things starting with A.
           */
          if (disambiguation) {
            const listed = api(settings, asked.language, {
              action: 'query',
              titles: summary.title,
              prop: 'extracts|links',
              explaintext: 1,
              exsectionformat: 'plain',
              plnamespace: 0,
              pllimit: 'max',
            });
            const listedPage = (at(at(listed.json, 'query'), 'pages') ?? [])[0];
            const whole = tidy(String(at(listedPage, 'extract') ?? ''));
            if (whole.length > 0) {
              summary.extract = whole.length > 4000 ? whole.slice(0, whole.lastIndexOf('\n', 4000)) + '\n...' : whole;
            }
            const name = summary.title.replace(/\s*\(.*\)\s*$/, '').toLowerCase();
            const links = (at(listedPage, 'links') ?? []).map((one) => String(at(one, 'title')));
            const named = links.filter((one) => one.toLowerCase().includes(name));
            summary.candidates = (named.length > 0 ? named : links).slice(0, 60);
          }
          const from = arrivedBy(answered.json);
          if (from !== null) {
            summary.redirectedFrom = from;
          }
          return summary;
        },
      }),

      new OrknuxFunction({
        name: 'sections',
        description:
          "Lists an article's sections in order - number, level and heading - with how many " +
          'characters each holds, so read can be asked for just the one that answers. Section 0 is the ' +
          'lead. Takes a title or a Wikipedia link, and follows redirects.',
        params: [
          CONNECTION,
          { name: 'title', type: 'string', description: 'The article\'s title, or its address on the wiki.' },
          {
            name: 'language',
            type: 'string',
            required: false,
            default: '',
            description: 'A language edition to read instead of the default one - en, de, pl.',
          },
        ],
        returnType: 'map',
        run: (wikipedia, title, language) => {
          const settings = siteOf(wikipedia);
          const asked = titled(settings, title, language);
          const { answered, page } = wholeText(settings, asked);
          const { body, sections } = cut(at(page, 'extract'));
          const answer = {
            title: at(page, 'title'),
            url: at(page, 'fullurl') ?? articleUrl(answered.host, at(page, 'title')),
            language: answered.language,
            characters: body.length,
            sections: sections.map((one) => ({
              number: one.number,
              level: one.level,
              heading: one.heading,
              characters: tidy(body.slice(one.after, one.end)).length,
            })),
          };
          const from = arrivedBy(answered.json);
          if (from !== null) {
            answer.redirectedFrom = from;
          }
          return answer;
        },
      }),

      new OrknuxFunction({
        name: 'read',
        description:
          "Reads an article's text as plain text, the whole of it or one section with its subsections - " +
          'named by its heading or by its number from sections. A long text comes back in windows of ' +
          'maxChars: when nextOffset is set, pass it as offset to read on. Takes a title or a ' +
          'Wikipedia link; a link\'s #fragment picks the section.',
        params: [
          CONNECTION,
          { name: 'title', type: 'string', description: 'The article\'s title, or its address on the wiki.' },
          {
            name: 'section',
            type: 'string',
            required: false,
            default: '',
            description: 'A heading, the start of one, or a number from sections; empty for the whole article.',
          },
          {
            name: 'maxChars',
            type: 'number',
            required: false,
            default: 6000,
            description: 'The most characters to answer, up to 50000.',
          },
          { name: 'offset', type: 'number', required: false, default: 0, description: 'Where to start, from nextOffset.' },
          {
            name: 'language',
            type: 'string',
            required: false,
            default: '',
            description: 'A language edition to read instead of the default one - en, de, pl.',
          },
        ],
        returnType: 'map',
        run: (wikipedia, title, section, maxChars, offset, language) => {
          const settings = siteOf(wikipedia);
          const asked = titled(settings, title, language);
          const { answered, page } = wholeText(settings, asked);
          const { body, sections } = cut(at(page, 'extract'));
          const wanted = text(section) || asked.section;
          let part = null;
          let selected = body;
          if (wanted.length > 0) {
            part = chosen(sections, wanted, at(page, 'title'));
            selected = part.number === 0 ? body.slice(0, part.end) : body.slice(part.start, part.end);
          }
          selected = tidy(selected);
          const from = clamp(offset, 0, selected.length, 0);
          const { piece, end } = windowOf(selected, from, clamp(maxChars, 200, MOST_CHARS, 6000));
          const answer = {
            title: at(page, 'title'),
            url: at(page, 'fullurl') ?? articleUrl(answered.host, at(page, 'title')),
            language: answered.language,
            section: part === null ? null : part.heading,
            text: piece,
            offset: from,
            length: selected.length,
            nextOffset: end < selected.length ? end : null,
          };
          const redirected = arrivedBy(answered.json);
          if (redirected !== null) {
            answer.redirectedFrom = redirected;
          }
          return answer;
        },
      }),

      new OrknuxFunction({
        name: 'links',
        description:
          'Lists the articles an article links to - alphabetically, not in the order they appear in ' +
          'its text. A way to the next article to read when the answer is one step away.',
        params: [
          CONNECTION,
          { name: 'title', type: 'string', description: 'The article\'s title, or its address on the wiki.' },
          { name: 'limit', type: 'number', required: false, default: 100, description: 'How many, 1 to 500.' },
          {
            name: 'language',
            type: 'string',
            required: false,
            default: '',
            description: 'A language edition to read instead of the default one - en, de, pl.',
          },
        ],
        returnType: 'map',
        run: (wikipedia, title, limit, language) => {
          const settings = siteOf(wikipedia);
          const asked = titled(settings, title, language);
          const answered = api(settings, asked.language, {
            action: 'query',
            titles: asked.title,
            redirects: 1,
            prop: 'links',
            plnamespace: 0,
            pllimit: clamp(limit, 1, 500, 100),
          });
          const page = onePage(settings, asked, answered);
          return {
            title: at(page, 'title'),
            language: answered.language,
            links: (at(page, 'links') ?? []).map((one) => at(one, 'title')),
            more: at(answered.json, 'continue') !== null,
          };
        },
      }),

      new OrknuxFunction({
        name: 'categories',
        description:
          'Lists the categories an article is in - the visible ones, not the maintenance categories ' +
          'editors use - which say what kind of thing it is about.',
        params: [
          CONNECTION,
          { name: 'title', type: 'string', description: 'The article\'s title, or its address on the wiki.' },
          {
            name: 'language',
            type: 'string',
            required: false,
            default: '',
            description: 'A language edition to read instead of the default one - en, de, pl.',
          },
        ],
        returnType: 'map',
        run: (wikipedia, title, language) => {
          const settings = siteOf(wikipedia);
          const asked = titled(settings, title, language);
          const answered = api(settings, asked.language, {
            action: 'query',
            titles: asked.title,
            redirects: 1,
            prop: 'categories',
            clshow: '!hidden',
            cllimit: 'max',
          });
          const page = onePage(settings, asked, answered);
          return {
            title: at(page, 'title'),
            language: answered.language,
            /* The prefix is the namespace's local name - Category:, Kategoria: - and says nothing. */
            categories: (at(page, 'categories') ?? []).map((one) => String(at(one, 'title')).replace(/^[^:]+:/, '')),
          };
        },
      }),

      new OrknuxFunction({
        name: 'languages',
        description:
          'Finds the same article in other language editions: each one\'s language, its name, the ' +
          'title there and its url. With target - a code like pl, or a name like Polish - answers just ' +
          'that one. Pass the language and title it answers to summary or read.',
        params: [
          CONNECTION,
          { name: 'title', type: 'string', description: 'The article\'s title, or its address on the wiki.' },
          {
            name: 'target',
            type: 'string',
            required: false,
            default: '',
            description: 'One language to find, as a code or a name; empty for every one.',
          },
          {
            name: 'language',
            type: 'string',
            required: false,
            default: '',
            description: 'The language edition the title is in, when it is not the default one.',
          },
        ],
        returnType: 'map',
        run: (wikipedia, title, target, language) => {
          const settings = siteOf(wikipedia);
          const asked = titled(settings, title, language);
          const answered = api(settings, asked.language, {
            action: 'query',
            titles: asked.title,
            redirects: 1,
            prop: 'langlinks',
            lllimit: 'max',
            llprop: 'url|langname|autonym',
          });
          const page = onePage(settings, asked, answered);
          const editions = (at(page, 'langlinks') ?? []).map((one) => ({
            language: editionOf(at(one, 'url'), at(one, 'lang')),
            name: at(one, 'langname') ?? at(one, 'lang'),
            autonym: at(one, 'autonym') ?? '',
            title: at(one, 'title'),
            url: at(one, 'url'),
          }));
          const wanted = text(target).toLowerCase();
          if (wanted.length === 0) {
            return { title: at(page, 'title'), language: answered.language, languages: editions };
          }
          const found = editions.find(
            (one) =>
              one.language === wanted ||
              String(one.name).toLowerCase() === wanted ||
              String(one.autonym).toLowerCase() === wanted,
          ) ?? (at(page, 'langlinks') ?? [])
            .map((one, index) => (at(one, 'lang') === wanted ? editions[index] : null))
            .find((one) => one !== null);
          if (found === undefined) {
            throw new Error(
              `"${at(page, 'title')}" on ${answered.host} links to no article in ${text(target)}` +
                (editions.length === 0 ? ', or in any other language' : ` - it has ${editions.length} other editions; leave target empty to list them`),
            );
          }
          return { title: at(page, 'title'), language: answered.language, languages: [found] };
        },
      }),

      new OrknuxFunction({
        name: 'random',
        description: 'Picks random articles and answers each one\'s title, description, opening sentences and url.',
        params: [
          CONNECTION,
          { name: 'count', type: 'number', required: false, default: 1, description: 'How many, 1 to 10.' },
          {
            name: 'language',
            type: 'string',
            required: false,
            default: '',
            description: 'A language edition to pick from instead of the default one - en, de, pl.',
          },
        ],
        returnType: 'map',
        run: (wikipedia, count, language) => {
          const settings = siteOf(wikipedia);
          const answered = api(settings, language, {
            action: 'query',
            generator: 'random',
            grnnamespace: 0,
            grnlimit: clamp(count, 1, 10, 1),
            prop: 'extracts|description|info',
            exintro: 1,
            explaintext: 1,
            exsentences: 2,
            exlimit: 'max',
            inprop: 'url',
          });
          return {
            language: answered.language,
            articles: (at(at(answered.json, 'query'), 'pages') ?? []).map((page) => ({
              title: at(page, 'title'),
              description: at(page, 'description') ?? '',
              extract: tidy(String(at(page, 'extract') ?? '')),
              url: at(page, 'fullurl') ?? articleUrl(answered.host, at(page, 'title')),
            })),
          };
        },
      }),

      new OrknuxFunction({
        name: 'featured',
        description:
          "A day's front page: the featured article, the most read articles, the news, the " +
          'anniversaries on this day and the picture of the day. Today unless date is given as ' +
          'YYYY-MM-DD. Not every language edition publishes one.',
        params: [
          CONNECTION,
          { name: 'date', type: 'string', required: false, default: '', description: 'YYYY-MM-DD; empty for today.' },
          {
            name: 'language',
            type: 'string',
            required: false,
            default: '',
            description: 'A language edition to read instead of the default one - en, de, pl.',
          },
        ],
        returnType: 'map',
        run: (wikipedia, date, language) => {
          const settings = siteOf(wikipedia);
          const asked = text(date).toLowerCase();
          const day = asked.length === 0 || asked === 'today' ? today() : asked;
          const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
          if (parts === null) {
            throw new Error(`"${text(date)}" is not a date - write it as YYYY-MM-DD, or leave it empty for today`);
          }
          const where = wiki(settings, language);
          const json = fetched(
            {
              host: where.host,
              url: `https://${where.host}/api/rest_v1/feed/featured/${parts[1]}/${parts[2]}/${parts[3]}`,
              rest: true,
            },
            settings,
          );
          if (json === null) {
            throw new Error(`${where.host} publishes no featured content for ${day} - not every language edition and project has a front page feed`);
          }
          const titleOf = (page) => at(at(page, 'titles'), 'normalized') ?? String(at(page, 'title') ?? '').replace(/_/g, ' ');
          const article = (page) => ({
            title: titleOf(page),
            description: at(page, 'description') ?? '',
            url: at(at(at(page, 'content_urls'), 'desktop'), 'page') ?? articleUrl(where.host, titleOf(page)),
          });
          const answer = { date: day, language: where.language };
          const tfa = at(json, 'tfa');
          if (tfa !== null) {
            answer.featuredArticle = Object.assign(article(tfa), { extract: at(tfa, 'extract') ?? '' });
          }
          const read = at(at(json, 'mostread'), 'articles');
          if (Array.isArray(read)) {
            answer.mostRead = read.slice(0, 10).map((page) => Object.assign(article(page), { views: at(page, 'views') }));
          }
          const news = at(json, 'news');
          if (Array.isArray(news)) {
            answer.news = news.map((story) => ({
              story: plain(at(story, 'story')),
              articles: (at(story, 'links') ?? []).map(titleOf),
            }));
          }
          const onThisDay = at(json, 'onthisday');
          if (Array.isArray(onThisDay)) {
            answer.onThisDay = onThisDay.slice(0, 10).map((event) => ({
              year: at(event, 'year'),
              text: plain(at(event, 'text')),
              articles: (at(event, 'pages') ?? []).slice(0, 3).map(titleOf),
            }));
          }
          const image = at(json, 'image');
          if (image !== null) {
            answer.picture = {
              title: String(at(image, 'title') ?? ''),
              description: plain(at(at(image, 'description'), 'text') ?? ''),
              url: at(image, 'file_page') ?? '',
            };
          }
          return answer;
        },
      }),
    ];
  }
}
