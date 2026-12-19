/*
 * Slack, as a plugin.
 *
 * What this exists for is the question a workflow cannot answer from the payload
 * alone: what is in this thread. Slack's `message` event carries `thread_ts` and
 * `parent_user_id` and no count, so "is this the first reply" — which is the
 * commonest thing anybody wants to gate a workflow on — is unanswerable from
 * what arrives. Reading the thread is the only way, and reading it needs the
 * network.
 *
 * A plugin has no network, deliberately and permanently: the sandbox is built
 * with `IOAccess.NONE`, and `PluginPermission` is a closed list with no spelling
 * for a socket. So this asks the *server* to read the thread, under a capability
 * a person accepted, through a connection a workspace pointed it at. For all of
 * that surface the plugin never sees a token and could not use one - uploads,
 * and the readers that list channels and fetch attachments, included. The
 * tokens are the connection's, its Bot Token and its User Token, and nowhere
 * else: the plugin's own `botToken` and `userToken` parameters went in 1.35.0.
 *
 * ## Setting one up
 *
 * 1. Load this plugin and accept the capabilities it asks for.
 * 2. Point its `slack` parameter at the workspace's Slack connection.
 * 3. Use `slack_isFirstReply` as a function condition.
 *
 * The `orknux.slack` calls are wrapped here on purpose: a workflow's condition
 * and an agent's tool both call by NAME, and a name is exactly what a bare
 * capability call does not have. So each call is declared once as a function -
 * workflows call those - and fronted for agents by an `OrknuxFunctionTool` in
 * `tools()`, one implementation under two surfaces, with descriptions written
 * for the model that reads them. `isFirstReply` is the one thing here the raw
 * API does not answer on its own.
 *
 * ## Why the connection is an argument and not just a setting
 *
 * A workspace with two Slack connections has two Slacks. A reply that arrived on
 * one has to be read through that one — read through the other it is a thread
 * that does not exist, or worse, a different thread with the same timestamp. So
 * every function here takes a connection, and a trigger says which one its event
 * came in on: wire `trigger.connection` to the condition's argument and it is
 * right by construction rather than by whichever connection was configured.
 *
 * Falls back to the `slack` parameter when nothing is passed, which is what a
 * workspace with one Slack wants and is one fewer thing to wire.
 *
 * ## Uploading files
 *
 * Through the connection, under SLACK_UPLOAD_FILE, like everything else here:
 * the server holds the bot token and makes Slack's upload calls itself, so a
 * workspace keeps that token once, on its Slack connection. Uploads go through
 * the configured `slack` connection, and `post` hangs its attachments through
 * the connection it posts through.
 *
 * Until the server had that door this went the way the github plugin goes -
 * under NETWORK_REQUEST, straight at Slack's Web API, with a copy of the bot
 * token in a `botToken` parameter. That path is gone: without the grant an
 * upload answers which permission to accept, rather than a second way round.
 *
 * What each is for follows from the shapes a sandbox can hold — text, and
 * bytes wearing base64, which is what the upload door and the http door's
 * `download` carry them as:
 *
 * - `upload` puts *text content* on Slack — a CSV, a log, a mermaid source —
 *   through the external upload flow (`files.getUploadURLExternal`, the upload
 *   url, `files.completeUploadExternal`). The scope it needs is `files:write`.
 * - `uploadBinary` puts *bytes* on Slack the same way, passed as base64 — a
 *   PDF the pdf plugin wrote, an image — up to the door's 10 MB.
 * - `uploadFromUrl` copies a file *from a url* onto Slack — a rendered mermaid
 *   diagram, a PDF a build published — fetching up to 5 MB of bytes and
 *   uploading them, so the channel holds the file and not a link.
 * - `remoteFile` attaches a url *without* copying: Slack keeps a pointer and
 *   shows a card, under `remote_files:write` and `remote_files:share`. The
 *   right door when the bytes should stay where they are, or exceed the caps.
 *
 * ## Reading Slack's Web API
 *
 * The readers - `findChannels`, `listThreads`, `findUsers`, `findRecent`, the
 * permalinks they build from `auth.test`, `listAttachments` and
 * `readAttachment` - call Slack's own read methods, which no narrower
 * capability fronts. They go through the configured `slack` connection under
 * SLACK_WEB_API_READ, with the connection's bot token: `orknux.slack.api` for
 * a method, and `orknux.slack.download` for a file's bytes, which come back
 * text as text and binary as base64.
 *
 * Before the server had that door they went under NETWORK_REQUEST with a copy
 * of the bot token in `botToken`; that path went with the parameter, on the
 * upload one's terms. Search reads the connection's User Token field, the one
 * place a user token is kept.
 *
 * Licensed under the Apache License, Version 2.0.
 * SPDX-License-Identifier: Apache-2.0
 */

/** A nested field, or null rather than a thrown error on the way down. */
function at(holder, name) {
  if (holder === null || typeof holder !== 'object') {
    return null;
  }
  const held = holder[name];
  return held === undefined ? null : held;
}

/**
 * The sentence a call answers where a grant it needs has not been accepted.
 *
 * Said in terms of what somebody can do about it - who, which permission, and
 * where - because the person reading it is usually not the one who can accept
 * it, and "not granted" alone sends them looking for a setting that is not
 * theirs. There is no second way round any more: the plugin's own token
 * parameters went in 1.35.0, so a missing grant is the whole of the answer.
 */
function ungranted(capability, doing) {
  return (
    `the Slack plugin cannot ${doing} until an administrator accepts the ${capability} ` +
    "permission on the plugin's page"
  );
}

const UPLOADING = 'put files on Slack';
const READING = 'read Slack';

/**
 * Whether a refusal was the upload door not being granted, rather than Slack
 * or the connection saying no.
 */
function unoffered(error) {
  return typeof error === 'string' && /not granted SLACK_UPLOAD_FILE|cannot upload files to Slack/.test(error);
}

/**
 * That a file has somewhere to go, or the sentence saying why it has not.
 * Asked before anything is fetched, so nowhere to put a file costs nothing.
 */
function uploadable(settings, connection, door) {
  if (!(connection || settings.slack)) {
    throw new Error(
      "there is no Slack to upload through: pass the connection, or point the plugin's slack parameter at one",
    );
  }
  if (typeof orknux.slack[door] !== 'function') {
    throw new Error(ungranted('SLACK_UPLOAD_FILE', UPLOADING));
  }
}

/**
 * A file put on Slack through a connection, by the server, with that
 * connection's own token.
 *
 * Every refusal is the answer - a scope Slack wants, a channel the bot is not
 * in - and the grant not being accepted is said as the one thing to do about
 * it.
 *
 * @param door `upload` or `remoteFile`, the two calls the grant covers.
 */
function viaConnection(settings, connection, door, file) {
  uploadable(settings, connection, door);
  const answered = through((use) => orknux.slack[door](use, file), connection, settings.slack);
  if (answered.error === undefined) {
    return { id: at(answered, 'id'), permalink: at(answered, 'permalink') };
  }
  if (unoffered(answered.error)) {
    throw new Error(ungranted('SLACK_UPLOAD_FILE', UPLOADING));
  }
  throw new Error(`could not put ${file.filename || file.url} on Slack: ${answered.error}`);
}

/**
 * Whether a refusal was the read door not being granted, rather than Slack or
 * the connection saying no.
 */
function unread(error) {
  return typeof error === 'string' && /not granted SLACK_WEB_API_READ|cannot read the Slack Web API/.test(error);
}

/**
 * That a read has a connection to go through, or the sentence saying why not.
 *
 * The readers take no connection argument, so the configured `slack` one is
 * the only one they read through.
 */
function readable(settings, door) {
  if (!settings.slack) {
    throw new Error("there is no Slack to read through: point the plugin's slack parameter at a Slack connection");
  }
  if (typeof orknux.slack[door] !== 'function') {
    throw new Error(ungranted('SLACK_WEB_API_READ', READING));
  }
}

/**
 * One of Slack's read methods, answered or thrown: through the configured
 * connection under SLACK_WEB_API_READ, with that connection's own bot token.
 *
 * Where Slack itself refused, its `needed` is said beside its word, because a
 * bare `missing_scope` sends somebody looking through the whole app's scopes.
 */
function readSlack(settings, method, args) {
  readable(settings, 'api');
  const sent = {};
  for (const [name, value] of Object.entries(args)) {
    // Left out rather than sent empty: an empty cursor is not a cursor.
    if (value !== undefined && value !== null && value !== '') sent[name] = value;
  }
  const answered = orknux.slack.api(settings.slack, method, sent);
  if (answered.error === undefined) return answered.json;
  if (unread(answered.error)) {
    throw new Error(ungranted('SLACK_WEB_API_READ', READING));
  }
  if (answered.json !== undefined && answered.json !== null) {
    const needed = at(answered.json, 'needed');
    throw new Error(
      `Slack refused ${method}: ${answered.error}${typeof needed === 'string' ? ` (it wants ${needed})` : ''}`,
    );
  }
  throw new Error(`could not read Slack's ${method}: ${answered.error}`);
}

/**
 * A short name for something read out of Slack, derived from the thing itself.
 *
 * The file's own id where Slack gave one: reading the same attachment twice
 * lands on the same key and simply overwrites itself, and nothing here has to
 * ask what time it is or keep a number between calls.
 *
 * It used to hash the whole value, a character at a time, in the sandbox - and
 * an 8.9 MB PDF is 11.9 million characters of base64, which ran the plugin out
 * of its ten million statements in six seconds, every time, whatever the
 * timeout. Without an id it hashes the length and at most the first 64 KB, so
 * the cost no longer grows with the file. FNV-1a because it is four lines and
 * this is a name, not a checksum.
 */
const KEY_SAMPLE = 65536;

function keyFor(described, text) {
  const id = at(described, 'id');
  if (typeof id === 'string' && /^[A-Za-z0-9]+$/.test(id)) {
    return `slack.${id}`;
  }
  let hash = 0x811c9dc5 ^ text.length;
  const sampled = Math.min(text.length, KEY_SAMPLE);
  for (let at = 0; at < sampled; at += 1) {
    hash ^= text.charCodeAt(at);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `slack.${(hash >>> 0).toString(36)}`;
}

/**
 * What one attachment answers, with what it read kept under a key.
 *
 * Both halves of the answer are here because both can be handed straight on:
 * text or bytes to `upload` as its contentKey, with what it is recorded
 * beside it so the upload does not have to guess. Reading a PDF out of a thread and putting it in
 * another channel should not mean either of us typing it out.
 */
function attachmentRead(described, mimetype, size, content, base64) {
  const held = typeof content === 'string' ? content : base64;
  const key = keyFor(described, held);
  // What it is, said with it: an older server takes the value and ignores the rest.
  const kept = orknux.session.store.put(key, held, {
    contentType: typeof mimetype === 'string' && mimetype.length > 0 ? mimetype : null,
    binary: typeof content !== 'string',
  });
  /*
   * Inside a session a refused put is said as itself. Falling through to the
   * bytes in the answer instead turned "the store keeps at most 8 MB" into
   * "returned 11870631 characters of JSON, more than the 4194304 it is
   * allowed" - the answer's own cap, which nobody can raise and which said
   * nothing about the setting that could.
   */
  if (kept.error !== undefined && !/no session store here/.test(String(kept.error))) {
    throw new Error(
      `read the file, but could not keep it in this session: ${kept.error}. ` +
        'An administrator can raise Session Value Size under Admin -> Settings.',
    );
  }

  return {
    name: at(described, 'name'),
    mimetype: mimetype,
    size: size,
    content: content,
    base64: base64,
    // Empty outside a session, which is exactly when the content above is the
    // only copy there is.
    key: kept.error === undefined ? key : '',
  };
}

/**
 * One attachment as a model should be handed it: the text, or the key.
 *
 * Base64 goes, because nobody reads base64. A model reads every character of
 * an answer, and bytes wearing base64 are thousands of them spent to arrive at
 * a key a dozen characters long naming the same bytes on the server - so the
 * key is what comes back and `uploadBinary` is what takes it.
 *
 * Text stays, and this is the difference between this and the renderers. An
 * SVG nobody reads; a CSV or a log is exactly what somebody asked for when
 * they read an attachment at all. Stripping that would answer "there is a file
 * and I will not tell you what is in it".
 *
 * And where there was nowhere to keep it, the key is empty and the bytes are
 * all there is, so they stay.
 */
function readAsKeyed(attachment) {
  if (attachment.key.length === 0) {
    return attachment;
  }
  if (typeof attachment.base64 === 'string') {
    return { ...attachment, base64: '' };
  }
  /*
   * Text too long to read is its beginning and the key. A 176 MB CSV answered
   * whole was 180 million characters, refused by the answer's own cap after
   * every setting had been raised for it - and no model reads that much
   * anyway. The beginning shows the columns; the key is the whole file.
   */
  const content = attachment.content;
  if (typeof content === 'string' && content.length > TEXT_READ_MOST) {
    const cut = content.lastIndexOf('\n', TEXT_READ_MOST);
    return {
      ...attachment,
      content: content.slice(0, cut > 0 ? cut + 1 : TEXT_READ_MOST),
      truncated: true,
      characters: content.length,
      note:
        `This is only the beginning: the file is ${content.length} characters, too long to read ` +
        `here. The whole of it is kept under the key ${attachment.key} - to work on all of it, ` +
        'hand that key to a tool that takes a stored file, such as orkbox_import to put it into ' +
        'a box and process it there. Do not try to read it whole.',
    };
  }
  return attachment;
}

/** How many characters of a text attachment a model is handed before it is told to use the key. */
const TEXT_READ_MOST = 200000;

/**
 * A filename for a fetched url: its last path segment where that reads as a
 * name, else `file` with the extension its content type implies — because a
 * mermaid.ink url's last segment is the whole encoded diagram, not a name.
 */
function namedFromUrl(url, contentType) {
  const tail = url.split(/[?#]/)[0].split('/').slice(3).filter((one) => one.length > 0).pop() ?? '';
  if (tail.length > 0 && tail.length <= 80 && tail.includes('.')) {
    return tail;
  }
  const known = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/gif': 'gif',
    'image/svg+xml': 'svg',
    'image/webp': 'webp',
    'application/pdf': 'pdf',
    'text/csv': 'csv',
  };
  const extension = known[String(contentType ?? '').split(';')[0].trim()];
  return extension === undefined ? 'file' : `file.${extension}`;
}

/**
 * A comment or a thread with no channel is refused rather than dropped.
 *
 * An empty channel only uploads: Slack hosts the file and shares it nowhere,
 * so the comment and the thread went with it - and the call still answered an
 * id and a permalink. A model read that as delivered, ended its turn with
 * finish_answer, and the thread it was answering heard nothing at all.
 */
function sharedSomewhere(channel, comment, threadTs) {
  const empty = (value) => typeof value !== 'string' || value.trim().length === 0;
  if (empty(channel) && (!empty(comment) || !empty(threadTs))) {
    throw new Error(
      'nothing was uploaded: a comment or threadTs needs the channel id it goes to, and channel ' +
        'was empty. Pass the channel the thread is in - an empty channel only uploads, shares the ' +
        'file nowhere and posts no message.',
    );
  }
}

/**
 * Text put on Slack as a file it hosts.
 *
 * The server runs Slack's external upload flow - an upload url naming the
 * byte length, the bytes, then the completing call that also shares to a
 * channel and says something about it - with the connection's own token.
 */
function uploadedText(settings, filename, content, channel, comment, threadTs, connection) {
  sharedSomewhere(channel, comment, threadTs);
  if (typeof filename !== 'string' || filename.length === 0) {
    throw new Error('an upload needs a filename');
  }
  if (typeof content !== 'string' || content.length === 0) {
    throw new Error('there is no content to upload');
  }

  return viaConnection(settings, connection, 'upload', {
    filename: filename,
    content: content,
    channel: channel || undefined,
    comment: comment || undefined,
    threadTs: threadTs || undefined,
  });
}

/** Base64 as a validator reads it: whole quads, padding only at the end. */
const STRICT_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/**
 * What a session keeps under a key, as the text it is or as the base64 of
 * the bytes it is - one answer for every door that takes a contentKey.
 *
 * The server says which. A key kept as text and sent as bytes is refused by
 * the http door ("the body was said to be base64 and is not"), which is how
 * a .md or .txt attachment on `post` failed while the same key uploaded fine
 * through the agents' `upload`: that tool asked the kind and the attachment
 * path did not. Where the server records no kind - one from before it kept
 * kinds, or a key put without one - the value is read the old way: strict
 * base64 is bytes, unless it decodes to markup, which is text.
 */
function keptUnder(contentKey) {
  const held = orknux.session.store.get(contentKey);
  if (typeof held !== 'string' || held.length === 0) {
    throw new Error(
      `nothing is kept under ${contentKey} in this session: make the file again and pass ` +
        'the key that answer carried. A key is only good for the session it was made in.',
    );
  }
  const kind = typeof orknux.session.store.kind === 'function' ? orknux.session.store.kind(contentKey) : null;
  if (kind !== null && kind !== undefined) {
    return kind.binary ? { base64: held } : { text: held };
  }
  if (held.length >= 64 && STRICT_BASE64.test(held)) {
    const decoded = orknux.encoding.decodeBase64(held);
    if (typeof decoded.text === 'string' && /^\s*</.test(decoded.text)) {
      return { text: decoded.text };
    }
    return { base64: held };
  }
  return { text: held };
}

/** Bytes, passed as base64, put on Slack the same way. */
function uploadedBytes(settings, filename, base64, channel, comment, threadTs, connection) {
  sharedSomewhere(channel, comment, threadTs);
  if (typeof filename !== 'string' || filename.length === 0) {
    throw new Error('an upload needs a filename');
  }
  const packed = typeof base64 === 'string' ? base64.replace(/\s+/g, '') : '';
  if (packed.length === 0) {
    throw new Error('there are no bytes to upload');
  }

  return viaConnection(settings, connection, 'upload', {
    filename: filename,
    base64: packed,
    channel: channel || undefined,
    comment: comment || undefined,
    threadTs: threadTs || undefined,
  });
}

/** A file fetched from a url and put on Slack, so the workspace holds it. */
function uploadedFromUrl(settings, url, filename, channel, comment, threadTs, connection) {
  sharedSomewhere(channel, comment, threadTs);
  if (typeof url !== 'string' || !/^https?:\/\//.test(url)) {
    throw new Error('a file is fetched by its http(s) url, and none was passed');
  }
  uploadable(settings, connection, 'upload'); // before the fetch, so nowhere to put it costs nothing

  const got = orknux.http.download(url);
  if (got.error !== undefined) {
    throw new Error(`could not fetch the file: ${got.error}`);
  }
  if (got.status >= 400) {
    throw new Error(`${url} answered ${got.status}`);
  }

  const named =
    typeof filename === 'string' && filename.length > 0
      ? filename
      : namedFromUrl(url, got.contentType);

  return viaConnection(settings, connection, 'upload', {
    filename: named,
    base64: got.base64,
    channel: channel || undefined,
    comment: comment || undefined,
    threadTs: threadTs || undefined,
  });
}

/*
 * Markdown, turned into what Slack actually reads.
 *
 * This was the markdown plugin's `toSlack` and now lives here, because here is
 * where it is used: `post` converts on the way out, and a caller that has to
 * remember a second plugin first is a caller that forgets. What moved is the
 * machinery - the parking, the ordering, the tables and headings mrkdwn has no
 * spelling for - and what changed on the way is written at each place it did.
 *
 * ## Why it is hand-written rather than a library
 *
 * There is no markdown-to-mrkdwn library worth bundling: the ones that exist
 * are a page of regex, and the hard part is not parsing. The hard part is
 * *what not to touch* - an asterisk inside a code span is an asterisk, a URL
 * inside a link is not text, `<@U0123ABCD>` is a person, and a fenced block is
 * literal to its last character. So all of those are lifted out and parked
 * before anything runs, and put back at the end. That ordering is the trick.
 */

/**
 * The character a lifted-out piece is parked under.
 *
 * A control character, because it is the one thing that cannot occur in
 * anybody's markdown by accident - a placeholder built out of letters could be
 * written by the text it is protecting.
 */
const MARK = '\u0000';

/** Lifts pieces out of the text so nothing below rewrites their insides. */
function protector() {
  const held = [];
  return {
    /** Parks `text` and answers the placeholder standing in for it. */
    park(text) {
      held.push(text);
      return `${MARK}${held.length - 1}${MARK}`;
    },
    /**
     * Puts every parked piece back where its placeholder stands.
     *
     * Repeatedly, because a parked piece can hold a placeholder of its own -
     * bold wrapping a code span parks the code first and then parks the bold
     * around the marker - so one pass would leave the inner one showing.
     */
    restore(text) {
      let written = text;
      const pattern = new RegExp(`${MARK}(\\d+)${MARK}`, 'g');
      for (let pass = 0; pass < 10 && written.includes(MARK); pass++) {
        written = written.replace(pattern, (whole, index) => held[Number(index)] ?? '');
      }
      return written;
    },
  };
}

/**
 * Slack's own markup, which is not markdown and must survive untouched.
 *
 * `<@U0123ABCD>` is a person, `<#C0123|general>` a channel, `<!here>` an
 * announcement, `<https://x.com|text>` a link already spelled the way Slack
 * spells them. The markdown plugin escaped every `<` it found, because nothing
 * reaching it was ever Slack's own; here the opposite is true - `mention`
 * answers one of these and the skill says to put it in the text - so they are
 * parked before the escaping rather than eaten by it.
 */
const SLACK_MARKUP = /<(?:[@#!][^>\n]*|(?:https?|mailto):[^>\n]*)>/g;

/** An `&` that already begins an entity, which must not be escaped twice. */
const ENTITY = /^&(?:amp|lt|gt|quot|#\d+|#x[0-9a-fA-F]+);/;

/**
 * What would otherwise be read as markup, escaped so text stays text.
 *
 * `<` and `&` only. The markdown plugin escaped `>` as well, and that is the
 * one rule that could not come with it: `>` at the start of a line is Slack's
 * blockquote, which the posting skill now tells a model to use when it answers
 * a message that is not the one above it. Escaping it turned every quote into
 * a literal greater-than.
 *
 * A bare `>` elsewhere reads as itself, and cannot close anything, because
 * every `<` left by the time this runs is escaped here.
 */
function escaped(text) {
  return text.replace(/&/g, (whole, at, all) => (ENTITY.test(all.slice(at)) ? whole : '&amp;')).replace(/</g, '&lt;');
}

/** A table row split into its cells, with the pipes and padding gone. */
function cellsOf(line) {
  return line
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((cell) => cell.trim());
}

/** Whether a line is a table's `|---|:--:|` separator rather than content. */
function isRule(line) {
  return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line);
}

/**
 * A message whose line breaks arrived as the two characters `\` and `n`.
 *
 * Seen in a channel: a whole answer on one line, reading
 * `*Using my friend*\n\n> why you did not use your friend?\n\nI managed to…`.
 * The model wrote the escape sequence instead of the newline - double-escaped
 * on the way into the tool call - and what that costs is not one blank line.
 * The blockquote dies, because `>` is only a quote at the start of a line; the
 * bold dies too, because Slack will not close `*…*` when a backslash follows
 * the closing asterisk. One missing newline reads as a model that ignored
 * every rule it had been given.
 *
 * Advice would not fix it. The model cannot see the message afterwards, and
 * this repository has already learned once - with base64 typed into an upload -
 * that an instruction is not a fix for something a model does while looking
 * the other way.
 *
 * **When it fires**, and the limit is deliberate: either the text holds no real
 * line break at all, which is the shape of the fault and not of a sentence
 * about it, or it holds `\\n\\n`, which no filename and no Windows path can be.
 * A one-line message *about* `\\n` is the case this would get wrong, and the
 * escape hatch is the one that protects everything else here - backticks. Code
 * is parked before this runs.
 */
function unflattened(text) {
  const flattened = !text.includes('\n') || text.includes('\\n\\n');
  return flattened ? text.replace(/\\r\\n|\\n/g, '\n') : text;
}

/**
 * Markdown as Slack's mrkdwn.
 *
 * The order is the whole of it: fences, then inline code, then Slack's own
 * markup, then links - each lifted out and parked - and only then the
 * emphasis, which is the pass that would otherwise chew through a URL or a
 * code span.
 */
function mrkdwn(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return text;
  }

  const parked = protector();
  let held = text.replace(/\r\n?/g, '\n');

  /*
   * Fenced blocks first and whole. The language tag goes: Slack has no
   * highlighting to give it to, and shows it as the code's first line.
   */
  held = held.replace(/```[^\n]*\n([\s\S]*?)```/g, (whole, code) =>
    parked.park('```\n' + escaped(code.replace(/\n$/, '')) + '\n```'),
  );
  /* An unterminated fence is still a fence to the end of the message. */
  held = held.replace(/```[^\n]*\n([\s\S]*)$/, (whole, code) => parked.park('```\n' + escaped(code) + '\n```'));

  /* Then inline code, which protects whatever punctuation is inside it. */
  held = held.replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1/g, (whole, ticks, code) => parked.park('`' + escaped(code) + '`'));

  /* Then Slack's own markup, which is already right and is nobody's markdown. */
  held = held.replace(SLACK_MARKUP, (whole) => parked.park(whole));

  /* With the code out of reach, a line break written as an escape is a fault. */
  held = unflattened(held);

  /*
   * Then links and images, parked already converted: the url must not meet the
   * emphasis pass, and `[text](url)` and `![alt](url)` differ only in what
   * Slack should show for them.
   */
  held = held.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (whole, alt, url) =>
    parked.park(alt.trim().length > 0 ? `<${url}|${escaped(alt)}>` : `<${url}>`),
  );
  held = held.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (whole, label, url) =>
    parked.park(`<${url}|${escaped(inline(label, parked))}>`),
  );

  /* Everything remaining is text, so it is safe to escape all at once. */
  held = escaped(held);

  const lines = held.split('\n');
  const written = [];
  for (const line of lines) {
    let one = line;

    /* A table's separator row carries no content, and its cells become lines. */
    if (isRule(one) && written.length > 0) {
      continue;
    }
    if (one.includes('|') && /^\s*\|/.test(one)) {
      written.push(cellsOf(one).join('  '));
      continue;
    }

    /* Headings: bold, because mrkdwn has none. */
    one = one.replace(/^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/, (whole, hashes, said) =>
      said.trim().length > 0 ? parked.park(`*${inline(said.trim(), parked)}*`) : '',
    );

    /* Rules: a line, because three hyphens on their own read as nothing. */
    one = one.replace(/^\s{0,3}([-*_])(\s*\1){2,}\s*$/, '──────────');

    /* Bullets: the character Slack's own lists use, with the nesting kept. */
    one = one.replace(/^(\s*)[-*+][ \t]+/, (whole, indent) => `${indent}•  `);
    /* Ordered items keep their number; only the spacing is made even. */
    one = one.replace(/^(\s*)(\d+)[.)][ \t]+/, (whole, indent, number) => `${indent}${number}.  `);

    written.push(inline(one, parked));
  }

  return parked.restore(written.join('\n'));
}

/**
 * The emphasis pass, on one line's worth of already-protected text.
 *
 * Double before single, always: `**bold**` has to become `*bold*` before
 * anything looks at a lone asterisk, or the second pass eats the first one's
 * output.
 *
 * **And single emphasis is left exactly as it was written**, which is where
 * this parts company with the plugin it came from. There, everything arriving
 * was markdown by definition, so `*italic*` became `_italic_`. Here the text is
 * as often already mrkdwn - a single asterisk is bold and a single underscore
 * is italic - and rewriting those would break the messages that were right,
 * which is a worse fault than the one being fixed. So only the shapes that are
 * *never* valid mrkdwn are touched.
 */
function inline(text, parked) {
  let held = text;

  /*
   * What the double markers become is *parked*, not written back into the
   * line: `*bold*` left in the text is indistinguishable from something a
   * later pass should look at. The contents go round again on the way in, so
   * emphasis nested inside emphasis is converted rather than frozen.
   */
  const bold = (whole, inner) => parked.park(`*${inline(inner, parked)}*`);
  /* ***both*** is bold and italic, which Slack spells by nesting the two. */
  held = held.replace(/\*\*\*(?!\s)([\s\S]+?)(?<!\s)\*\*\*/g, (whole, inner) =>
    parked.park(`*_${inline(inner, parked)}_*`),
  );
  held = held.replace(/\*\*(?!\s)([\s\S]+?)(?<!\s)\*\*/g, bold);
  held = held.replace(/__(?!\s)([\s\S]+?)(?<!\s)__/g, bold);
  /* ~~struck~~ loses a tilde; Slack spells it with one. */
  held = held.replace(/~~(?!\s)([\s\S]+?)(?<!\s)~~/g, (whole, inner) => parked.park(`~${inline(inner, parked)}~`));

  return held;
}

/**
 * What `post` hangs on its message, sorted before anything is sent: the files
 * it will upload into the conversation, and the links it can only quote.
 *
 * A map is a file that is not on Slack yet - a key, text, bytes or a url - and
 * is uploaded as it is. A string is a file already on Slack: its id is read
 * off the permalink and its bytes fetched through the connection, so it can be
 * put where the message goes; one whose id cannot be read, or that cannot be
 * fetched, is quoted as a link instead, which is all there is to do with it.
 */
function toHang(settings, attachments) {
  const files = [];
  const links = [];
  if (!Array.isArray(attachments)) {
    return { files, links };
  }
  for (const one of attachments) {
    if (typeof one === 'string') {
      if (one.length === 0) continue;
      const id = /\/(F[A-Z0-9]{6,})(?:\/|$)/.exec(one);
      const got = id === null ? null : orknux.slack.download(settings.slack, id[1]);
      if (got === null || got.error !== undefined) {
        links.push(one);
        continue;
      }
      const name = at(at(got, 'file'), 'name') ?? id[1];
      files.push(typeof got.text === 'string' ? { filename: name, content: got.text } : { filename: name, base64: got.base64 });
      continue;
    }
    if (one !== null && typeof one === 'object') {
      /*
       * Read now, before the message goes: a key that names nothing, or a map
       * that names no file, must stop the post rather than leave a message
       * saying "attached" over nothing.
       */
      const contentKey = at(one, 'contentKey');
      if (typeof contentKey === 'string' && contentKey.length > 0) {
        const kept = keptUnder(contentKey);
        const filename = at(one, 'filename');
        files.push(kept.text !== undefined ? { filename, content: kept.text } : { filename, base64: kept.base64 });
        continue;
      }
      if (!['content', 'base64', 'url'].some((field) => typeof at(one, field) === 'string')) {
        throw new Error('an attachment map says which file by contentKey, content or url, and none was set');
      }
      files.push(one);
    }
  }
  return { files, links };
}

/** One file of `post`'s, uploaded into the channel or thread its message went to; answers its permalink. */
function hang(settings, one, channel, threadTs, connection) {
  const filename = at(one, 'filename');
  const named = typeof filename === 'string' ? filename : '';
  const content = at(one, 'content');
  const base64 = at(one, 'base64');
  const url = at(one, 'url');

  // A key was read into content or base64 by toHang, before the message went.
  let hosted;
  if (typeof base64 === 'string') {
    hosted = uploadedBytes(settings, named, base64, channel, '', threadTs, connection);
  } else if (typeof content === 'string') {
    hosted = uploadedText(settings, named, content, channel, '', threadTs, connection);
  } else if (typeof url === 'string') {
    hosted = uploadedFromUrl(settings, url, named, channel, '', threadTs, connection);
  } else {
    throw new Error('an attachment map says which file by contentKey, content or url, and none was set');
  }
  return at(hosted, 'permalink');
}

/**
 * How many channels one scan will read, and how far back it reads.
 *
 * `findRecent` costs one request per channel, inside a single sandbox call, so
 * the cap is what keeps a workspace of four hundred channels from being a
 * timeout. Fifteen is about what fits comfortably; past that, name the channel.
 */
const SCANNED = 15;

/** One page of history, which is Slack's own maximum for the call. */
const PAGE = 200;

/*
 * How many pages one call reads of each channel. One across many channels,
 * which keeps a scan of fifteen inside a single sandbox call; five of a named
 * channel, a thousand messages; and never more than twenty, however many are
 * asked for. Past that the call answers a cursor and the next call carries on.
 * Asked for: "can it search piece by piece?" - it could not, and said so.
 */
const PAGES_ACROSS = 1;
const PAGES_NAMED = 5;
const PAGES_MOST = 20;

/*
 * How many threads one call opens to read their replies. History answers a
 * thread's first message only, so a scan that never opened one missed most of
 * what a thread said - which is what somebody asking to summarise threads
 * wants. A request each, so a cap; past it the answer is not complete.
 */
const THREADS_READ = 30;

/** The noise a channel keeps that nobody is searching for. */
const NOISE = ['channel_join', 'channel_leave', 'group_join', 'group_leave'];

/**
 * Every channel the bot has been invited to.
 *
 * `users.conversations` answers the token's own memberships, which for a bot
 * token is exactly what it can read — so this is both the list to scan and the
 * boundary the scan cannot cross. A bot in no private channel cannot be asked
 * to read one, and no scope changes that.
 */
function joined(settings) {
  return pagesOf(
    settings,
    'users.conversations',
    { types: 'public_channel,private_channel', exclude_archived: 'true', limit: '1000' },
    MEMBERSHIPS,
  ).items;
}

/**
 * Every page of a listing, to a cap.
 *
 * Slack's paged calls do not answer `limit` items and then stop - they answer
 * *up to* that many, often far fewer, and hand back a cursor. A workspace of
 * nine and a half thousand channels sent thirty-seven a page, so a scan that
 * asked for two hundred and read five pages saw a hundred and eighty-five
 * conversations and concluded the channel did not exist. Following the cursor
 * is the whole of the fix; the caps below are what keeps that bounded.
 */
function pagesOf(settings, method, args, cap) {
  const items = [];
  let cursor = '';
  let complete = false;
  for (let page = 0; page < cap; page += 1) {
    const answered = readSlack(settings, method, { ...args, cursor: cursor });
    for (const one of at(answered, 'channels') ?? []) {
      items.push(one);
    }
    cursor = at(at(answered, 'response_metadata'), 'next_cursor') ?? '';
    if (typeof cursor !== 'string' || cursor.length === 0) {
      complete = true;
      break;
    }
  }
  return { items: items, complete: complete };
}

/**
 * The workspace's own address, so a permalink is built rather than fetched.
 *
 * `chat.getPermalink` answers one link per call, which would be a request per
 * match. `auth.test` needs no scope at all and answers the workspace url once,
 * and a permalink is that url, the channel and the timestamp with its dot
 * taken out — which is a string, not a round trip.
 */
function workspaceUrl(settings) {
  const who = readSlack(settings, 'auth.test', {});
  const url = at(who, 'url');
  return typeof url === 'string' ? url.replace(/\/+$/, '') : null;
}

/**
 * How many people one call will look up before it stops asking.
 *
 * A name costs a request, and a busy channel has a long tail of one-message
 * authors. Twenty covers a thread or a scan several times over; past that the
 * ids come back unresolved rather than the call taking a minute.
 */
const NAMED = 20;

/**
 * Names for the people who wrote a set of messages, each asked for once.
 *
 * A thread of forty messages from three people is three lookups, not forty:
 * Slack writes an author as `U0123ABCD` on every single one, and the same id
 * resolves to the same person all day. A lookup that fails leaves the name
 * null rather than failing the read - an unresolved author is a worse answer
 * than an id, and a missing thread is worse than both.
 */
function namesFor(connection, settings, ids, cap) {
  const names = new Map();
  for (const id of ids) {
    if (typeof id !== 'string' || id.length === 0 || names.has(id)) {
      continue;
    }
    if (names.size >= cap) {
      names.set(id, null);
      continue;
    }
    const found = through((use) => orknux.slack.user(use, id), connection, settings.slack);
    names.set(
      id,
      found.error === undefined
        ? at(found, 'displayName') || at(found, 'realName') || at(found, 'name') || null
        : null,
    );
  }
  return names;
}

/**
 * Names for a set of channels, each asked for once, the way `namesFor` does
 * people: `conversations.info` through the configured Slack, under
 * SLACK_WEB_API_READ. One Slack will not describe - not granted, private
 * without the bot, gone - is null, and is drawn as the id it was.
 */
function channelNamesFor(settings, ids, cap) {
  const names = new Map();
  for (const id of ids) {
    if (typeof id !== 'string' || id.length === 0 || names.has(id)) continue;
    if (names.size >= cap) {
      names.set(id, null);
      continue;
    }
    const found = through((use) => orknux.slack.api(use, 'conversations.info', { channel: id }), null, settings.slack);
    names.set(id, found.error === undefined ? at(at(found.json, 'channel') ?? {}, 'name') || null : null);
  }
  return names;
}

/** The same messages, each carrying who wrote it rather than only their id. */
function withAuthors(connection, settings, messages) {
  const names = namesFor(connection, settings, messages.map((one) => at(one, 'user')), NAMED);
  return messages.map((one) => ({ ...one, userName: names.get(at(one, 'user')) ?? null }));
}

/**
 * How much of a workspace's directory one search will read.
 *
 * `users.list` is the only way to match a name - Slack has no user search for
 * a bot - and it answers two hundred accounts a page. Five pages covers a
 * thousand people, which is most workspaces whole; past that the answer says
 * it was cut rather than pretending nobody else matched.
 */
const DIRECTORY = 25;

/**
 * And the pages of the bot's *own* channels, which is a much shorter list.
 *
 * Three covers a bot in a few thousand conversations, and it is read first
 * because a channel somebody has added the bot to is always in it - which
 * turns "find #ipit-185" from a walk through nine thousand channels into one
 * request that already has the answer.
 */
const MEMBERSHIPS = 3;

/** What an address looks like, closely enough to decide which call to make. */
const ADDRESS = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/** One conversation as the declared `Channel` shape — see objects(). */
function channelOf(one, site) {
  const id = at(one, 'id');
  return {
    id: id,
    name: at(one, 'name'),
    private: at(one, 'is_private') === true,
    archived: at(one, 'is_archived') === true,
    /*
     * Whether the bot is in it, which is the field that decides what else can
     * be done with the answer: findRecent and listThreads read the channels
     * the bot was invited to and nothing else.
     */
    member: at(one, 'is_member') === true,
    members: at(one, 'num_members'),
    topic: at(at(one, 'topic'), 'value'),
    purpose: at(at(one, 'purpose'), 'value'),
    url: site === null || typeof id !== 'string' ? null : `${site}/archives/${id}`,
  };
}

/** A Slack timestamp as a moment anybody can read. */
function whenOf(ts) {
  const seconds = Number(String(ts ?? '').split('.')[0]);
  return Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : null;
}

/** One Slack account as the declared `User` shape — see objects(). */
function userOf(one) {
  const profile = at(one, 'profile');
  const shown = at(profile, 'display_name');
  return {
    id: at(one, 'id'),
    name: at(one, 'name'),
    realName: at(profile, 'real_name') ?? at(one, 'real_name'),
    /* Slack writes an empty string for somebody who set none; null says it plainer. */
    displayName: typeof shown === 'string' && shown.length > 0 ? shown : null,
    email: at(profile, 'email'),
    bot: at(one, 'is_bot') === true,
  };
}

/*
 * A search of text the bot has read, as near to full text as a scan gets.
 *
 * Asked for: "can you make this almost full text search?" Every word had to
 * appear exactly, capitals aside - so "wysylki" missed "wysyłki", "wysyłka"
 * missed "wysyłek", and a word inside "Flash-Wysyłki" was found only by luck.
 * Now: diacritics folded, words split on anything that is not a letter or a
 * digit, a word matched by its stem so its other forms match too, "a phrase"
 * in quotes, OR between alternatives, and -word to leave one out.
 */

/** Lower case with the marks taken off, and the letters NFD cannot split handled by hand. */
function folded(text) {
  const lower = String(text ?? '').toLowerCase();
  /*
   * Text that is all ASCII has no marks to take off and none of the letters
   * below, so the seven passes after this would hand it back unchanged - and
   * this runs on every message a scan reads, which is thousands a call.
   */
  if (!/[^\x00-\x7f]/.test(lower)) {
    return lower;
  }
  return lower
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/ł/g, 'l')
    .replace(/đ/g, 'd')
    .replace(/ø/g, 'o')
    .replace(/ß/g, 'ss')
    .replace(/æ/g, 'ae')
    .replace(/œ/g, 'oe');
}

/** The words of a text, folded, in order. */
function wordsOf(text) {
  return folded(text).split(/[^\p{L}\p{N}]+/u).filter((one) => one.length > 0);
}

/*
 * What a word in the query matches: a word in the text that starts with its
 * stem. A long word loses its last two letters and a middling one its last,
 * which is roughly where an inflected language keeps its endings - "wysylka"
 * becomes "wysyl" and finds wysylki, wysylek, wysylkami - while a short word
 * is taken as it is and matches as a prefix, so "prod" finds "production".
 */
function stemOf(word) {
  if (word.length >= 7) {
    return word.slice(0, word.length - 2);
  }
  if (word.length >= 5) {
    return word.slice(0, word.length - 1);
  }
  return word;
}

/**
 * A query, read once: OR-separated groups, each of phrases that must all be
 * there and words that must not.
 */
function parsedQuery(query) {
  const groups = [];
  let current = { must: [], mustNot: [] };
  const pattern = /(-?)"([^"]*)"|(\S+)/g;
  let found;
  while ((found = pattern.exec(String(query ?? ''))) !== null) {
    if (found[3] !== undefined && found[3] === 'OR') {
      if (current.must.length > 0 || current.mustNot.length > 0) {
        groups.push(current);
      }
      current = { must: [], mustNot: [] };
      continue;
    }
    const negated = found[1] === '-' || (found[3] !== undefined && found[3].startsWith('-') && found[3].length > 1);
    const raw = found[2] !== undefined ? found[2] : negated ? found[3].slice(1) : found[3];
    const phrase = wordsOf(raw).map(stemOf);
    if (phrase.length === 0) {
      continue;
    }
    (negated ? current.mustNot : current.must).push(phrase);
  }
  if (current.must.length > 0 || current.mustNot.length > 0) {
    groups.push(current);
  }
  return groups;
}

/*
 * A phrase as one regular expression over the folded text: its first stem at
 * the start of a word, and each stem after it at the start of the word that
 * follows. That is the same question as splitting the text into words and
 * asking whether consecutive words start with the stems - a word is a run of
 * letters and digits, so "starts a word" is "not preceded by one" - asked
 * without making the words.
 *
 * Why it is asked this way: the server runs this file in an interpreter, where
 * every call to a function - an arrow handed to every(), filter() or some() -
 * allocates its frame on the heap, and this is asked of every message a scan
 * reads. Splitting each one into words and walking them with closures cost
 * about 80 KB of garbage a message, 16 MB a page of 200 and 400 MB a scan of
 * fifteen channels, and an agent paging through history made that hundreds of
 * megabytes a second for as long as it kept going (orknux-server #616). The
 * expression runs inside the regex engine, which makes no frames at all.
 */
const WORD = '[\\p{L}\\p{N}]';
const APART = '[^\\p{L}\\p{N}]+';

function phraseOf(phrase) {
  /* A stem is letters and digits by construction; escaped anyway, since it becomes a pattern. */
  const stems = phrase.map((stem) => stem.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'));
  return new RegExp(`(?<!${WORD})${stems.join(`${WORD}*${APART}`)}`, 'u');
}

/**
 * A parsed query made into the test a message is put to, once per call.
 *
 * Any group whose phrases are all there and whose exclusions are not. Before
 * the expressions, every stem of a group is looked for as a plain substring:
 * a word that starts with a stem holds it, so a text lacking one cannot
 * answer, and that is most of the messages any query is put to.
 */
function matcherOf(groups) {
  const compiled = groups
    .filter((group) => group.must.length > 0)
    .map((group) => ({
      stems: group.must.flat(),
      must: group.must.map(phraseOf),
      mustNot: group.mustNot.map(phraseOf),
    }));
  return (text) => {
    const flat = folded(text);
    for (const group of compiled) {
      let holds = true;
      for (const stem of group.stems) {
        if (!flat.includes(stem)) {
          holds = false;
          break;
        }
      }
      for (let at = 0; holds && at < group.must.length; at += 1) {
        holds = group.must[at].test(flat);
      }
      for (let at = 0; holds && at < group.mustNot.length; at += 1) {
        holds = !group.mustNot[at].test(flat);
      }
      if (holds) {
        return true;
      }
    }
    return false;
  };
}

/** A text object's words - `{type: 'mrkdwn', text}` or `{type: 'plain_text', text}` - or null. */
function wordsOfText(said) {
  const words = at(said, 'text');
  return typeof words === 'string' && words.trim().length > 0 ? words : null;
}

/** What a row of buttons and menus offers, as lines: `Buttons: [Ack] [Close]`, `Options: a · b`. */
function offeredBy(elements) {
  const buttons = [];
  const options = [];
  for (const element of Array.isArray(elements) ? elements : []) {
    if (at(element, 'type') === 'button') {
      const label = wordsOfText(at(element, 'text'));
      if (label !== null) buttons.push(`[${label}]`);
    }
    for (const option of at(element, 'options') ?? []) {
      const label = wordsOfText(at(option, 'text'));
      if (label !== null) options.push(label);
    }
  }
  const lines = [];
  if (buttons.length > 0) lines.push(`Buttons: ${buttons.join(' ')}`);
  if (options.length > 0) lines.push(`Options: ${options.join(' · ')}`);
  return lines;
}

/** One block as lines. `rich_text` says nothing here: it is a person's message, and `text` already says it. */
function blockLines(block) {
  switch (at(block, 'type')) {
    case 'header': {
      const words = wordsOfText(at(block, 'text'));
      return words === null ? [] : [`*${words}*`];
    }
    case 'section': {
      const lines = [];
      const words = wordsOfText(at(block, 'text'));
      if (words !== null) lines.push(words);
      for (const field of at(block, 'fields') ?? []) {
        const said = wordsOfText(field);
        if (said !== null) lines.push(said);
      }
      const accessory = at(block, 'accessory');
      if (accessory !== undefined && accessory !== null) lines.push(...offeredBy([accessory]));
      return lines;
    }
    case 'context': {
      const words = (at(block, 'elements') ?? [])
        .filter((one) => at(one, 'type') === 'mrkdwn' || at(one, 'type') === 'plain_text')
        .map(wordsOfText)
        .filter((one) => one !== null);
      return words.length === 0 ? [] : [words.join(' · ')];
    }
    case 'actions':
      return offeredBy(at(block, 'elements'));
    case 'image': {
      const words = wordsOfText(at(block, 'title')) ?? at(block, 'alt_text');
      return typeof words === 'string' && words.trim().length > 0 ? [`(image: ${words})`] : [];
    }
    default:
      return [];
  }
}

/** One legacy attachment as lines: an alert's title, its fields, its footer. */
function attachmentLines(attached) {
  const lines = [];
  const add = (value) => {
    if (typeof value === 'string' && value.trim().length > 0) lines.push(value);
  };
  add(at(attached, 'pretext'));
  add(at(attached, 'author_name'));
  const title = at(attached, 'title');
  if (typeof title === 'string' && title.trim().length > 0) {
    const link = at(attached, 'title_link');
    lines.push(typeof link === 'string' && link.trim().length > 0 ? `*${title}* (${link})` : `*${title}*`);
  }
  add(at(attached, 'text'));
  for (const field of at(attached, 'fields') ?? []) {
    const name = String(at(field, 'title') ?? '').trim();
    const value = String(at(field, 'value') ?? '').trim();
    add(name.length === 0 ? value : `${name}: ${value}`);
  }
  for (const block of at(attached, 'blocks') ?? []) lines.push(...blockLines(block));
  add(at(attached, 'footer'));
  if (lines.length === 0) add(at(attached, 'fallback'));
  return lines;
}

/*
 * Everything a message says, and not only its text - the same reading the
 * server gives a thread (`SlackCards` there; a change to one is a change to
 * both). An app's message - an Opsgenie alert, a CI result, a poll - carries
 * its words in attachments and blocks, and its text is a notification line or
 * nothing: read as text alone, an alert was an empty message and a poll a
 * question with no options. Buttons are said as `Buttons: [Acknowledge]`, so a
 * model can see what the message offers a person to press.
 */
function cardOf(one) {
  const own = String(at(one, 'text') ?? '').trim();
  const card = [];
  for (const block of at(one, 'blocks') ?? []) card.push(...blockLines(block));
  for (const attached of at(one, 'attachments') ?? []) card.push(...attachmentLines(attached));
  const seen = new Set([own]);
  const fresh = [];
  for (const line of card) {
    const trimmed = line.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      fresh.push(trimmed);
    }
  }
  if (fresh.length === 0) return own;
  return own.length === 0 ? fresh.join('\n') : `${own}\n\n${fresh.join('\n')}`;
}

/*
 * Everything a message says, not only its text. A bot's message often carries
 * its words in attachments - a build result, a link preview, a forwarded
 * message - and a file is found by its name as often as by what was said
 * beside it.
 */
function spokenIn(one) {
  const parts = [cardOf(one)];
  for (const file of at(one, 'files') ?? []) {
    parts.push(at(file, 'title'), at(file, 'name'));
  }
  return parts.filter((part) => typeof part === 'string' && part.length > 0).join('\n');
}

/** Whether every word is somewhere in the text, in any order and whatever the capitals. */
function carries(text, terms) {
  const haystack = String(text ?? '').toLowerCase();
  return terms.every((term) => haystack.includes(term));
}

/**
 * Whether a failure was the connection being gone rather than Slack saying no.
 *
 * The event a workflow carries holds the connection it came in on, and every
 * function here tells the caller to pass it - so when that connection has
 * since been deleted, what fails is the caller doing exactly as it was told.
 */
function connectionGone(error) {
  return typeof error === 'string' && error.includes('has been deleted');
}

/**
 * One call, through the connection asked for, or through the configured one.
 *
 * A connection id travels inside the event payload and outlives the connection
 * itself: delete the connection and every event already in flight still names
 * it. An agent handed one of those did as it was told, was told the connection
 * is gone, and had to work out on its own that an empty string means "the
 * configured one" - a wasted turn on the way to the only other option there is.
 *
 * So the fallback happens here. It cannot reach another workspace's Slack: the
 * server checks that the caller may use the connection it names, and the
 * configured one is this workspace's own, chosen in the plugin's settings. What
 * it can do is send through a different connection of this workspace than the
 * one named, which is worth a line in the log and is better than not sending.
 *
 * @param call takes a connection id and answers what the door answered.
 */
/**
 * Which connection a type was told, as the id the server's door takes.
 *
 * A connection argument arrives as the handle a connection setting does - an
 * object with an id - and the plugin's configured Slack is the fallback where
 * the variable said nothing, for the same reason `through` falls back: it is
 * this workspace's own, and better than answering nothing.
 */
function connectionArgument(args, settings) {
  const told = args && typeof args === 'object' ? args.slack : undefined;
  const id = told && typeof told === 'object' ? told.id : told;
  if (id !== undefined && id !== null && String(id).length > 0) return String(id);
  const configured = settings && settings.slack;
  const own = configured && typeof configured === 'object' ? configured.id : configured;
  return own === undefined || own === null || String(own).length === 0 ? null : String(own);
}

/**
 * A Slack function as an agent's tool, with its connection said as one.
 *
 * The functions take the connection first, as text: a workflow node hands on
 * the one its trigger came in on, and an empty one means the configured
 * Slack. A model had none of that to go on - it was told to pass "the
 * connection the event came in on" with no event in front of it, and wrote
 * "id1". Its tool takes the connection last and as a connection, may leave it
 * out, and is shown by the server which Slack connections it was granted,
 * each by id and name. The function behind it is unchanged.
 */
function slackTool(fn) {
  const rest = fn.params.filter((one) => one.name !== 'connection');
  return new OrknuxTool({
    name: fn.name,
    description: (fn.description ?? '').replace(
      /\s*Pass the connection the event came in on,? or an empty\s+string to\s+use the configured\s+one\.(\s*An empty string is always safe:[^.]*\.)?/,
      '',
    ),
    params: [...rest, { name: 'connection', type: 'connection', required: false }],
    returnType: fn.returnType,
    run: (...given) => fn.run(given[rest.length] ?? '', ...given.slice(0, rest.length)),
  });
}

const HISTORY = ['channels:history', 'groups:history', 'im:history', 'mpim:history'];

/**
 * What each of the plugin's own functions needs, on both sides: the
 * capabilities an administrator accepts here, and the scopes Slack gave the
 * token there - each scope group met by any one of it. Held beside the
 * functions rather than derived, because a scope is a fact about Slack's
 * method, not about the code calling it; README's scope table says the same.
 */
const NEEDS = [
  { name: 'readThread', grants: ['SLACK_READ_THREAD'], bot: [HISTORY] },
  { name: 'readMessage', grants: ['SLACK_READ_MESSAGE'], bot: [HISTORY] },
  { name: 'findChannels', grants: ['SLACK_WEB_API_READ'], bot: [['channels:read', 'groups:read']] },
  { name: 'listThreads', grants: ['SLACK_WEB_API_READ'], bot: [['channels:history', 'groups:history'], ['channels:read', 'groups:read']] },
  { name: 'findRecent', grants: ['SLACK_WEB_API_READ'], bot: [['channels:history', 'groups:history'], ['channels:read', 'groups:read']] },
  { name: 'findUsers', grants: ['SLACK_WEB_API_READ'], bot: [['users:read']] },
  { name: 'channelMembers', grants: ['SLACK_WEB_API_READ'], bot: [['channels:read', 'groups:read'], ['users:read']] },
  { name: 'whoIs', grants: ['SLACK_READ_USER'], bot: [['users:read']] },
  { name: 'mention', grants: ['SLACK_MENTION'], bot: [['users:read']] },
  { name: 'search', grants: ['SLACK_SEARCH'], user: [['search:read']] },
  { name: 'post', grants: ['SLACK_POST_MESSAGE'], bot: [['chat:write']] },
  { name: 'react', grants: ['SLACK_ADD_REACTION'], bot: [['reactions:write']] },
  { name: 'upload', grants: ['SLACK_UPLOAD_FILE'], bot: [['files:write']] },
  { name: 'uploadBinary', grants: ['SLACK_UPLOAD_FILE'], bot: [['files:write']] },
  { name: 'uploadFromUrl', grants: ['SLACK_UPLOAD_FILE', 'NETWORK_REQUEST'], bot: [['files:write']] },
  { name: 'remoteFile', grants: ['SLACK_UPLOAD_FILE'], bot: [['remote_files:write'], ['remote_files:share']] },
  { name: 'listAttachments', grants: ['SLACK_WEB_API_READ'], bot: [['files:read'], HISTORY] },
  { name: 'readAttachment', grants: ['SLACK_WEB_API_READ'], bot: [['files:read']] },
  { name: 'threadLinks', grants: ['PLUGIN_STORE'] },
];

/** A scope group as a person would ask for it: one scope, or "one of" several. */
function scopeWanted(group) {
  return group.length === 1 ? group[0] : `one of ${group.join(', ')}`;
}

/**
 * Whether one function will work, and what it lacks, from what is known.
 * `ready` is null where something it depends on could not be read - an
 * unknown is not a yes, and a model told "ready" would stop looking.
 */
function accessFor(need, granted, bot, user) {
  // bot and user: { held: true | false | null, scopes: string[] | null }
  const missing = [];
  let unknown = false;
  for (const grant of need.grants) {
    if (granted === null) unknown = true;
    else if (!granted.includes(grant)) missing.push(`${grant} accepted on the Slack plugin's page in Orknux`);
  }
  for (const group of need.bot ?? []) {
    if (bot.held === false) missing.push(`a bot token (xoxb-) on the connection, with ${scopeWanted(group)}`);
    else if (bot.scopes === null) unknown = true;
    else if (!group.some((scope) => bot.scopes.includes(scope))) missing.push(`bot token scope ${scopeWanted(group)}`);
  }
  for (const group of need.user ?? []) {
    if (user.held === false) missing.push(`a user token on the connection, with ${scopeWanted(group)}`);
    else if (user.scopes === null) unknown = true;
    else if (!group.some((scope) => user.scopes.includes(scope))) missing.push(`user token scope ${scopeWanted(group)}`);
  }
  return { name: need.name, ready: missing.length > 0 ? false : unknown ? null : true, missing: missing };
}

function through(call, asked, configured) {
  const first = call(asked || configured);
  if (first.error === undefined || !asked || asked === configured) return first;
  if (!connectionGone(first.error)) return first;

  orknux.log.warn(
    `the connection this event came in on (${asked && typeof asked === 'object' ? asked.id : asked}) has been deleted; using the configured one instead`,
  );
  return call(configured);
}

/*
 * Linked threads.
 *
 * An agent asked in one thread often carries the question to another - asks a
 * team in its channel, tells a customer's thread what was decided. Each is a
 * conversation of its own, and the next person in either has no way to know
 * the other exists. So when `post` goes from the thread the agent is answering
 * in to a different one, the link is kept, on both sides: in the plugin's own
 * store (PLUGIN_STORE), one key per thread, `thread:<channel>:<threadTs>`,
 * holding the threads it was relayed to and from. `threadLinks` reads them.
 *
 * Where the agent is answering in comes from the server
 * (`orknux.session.origin()`), never from the model, so a link cannot be
 * invented; a post made outside a Slack conversation links nothing. Keeping a
 * link never fails a post: the message went, and that is what was asked.
 */
const LINK_PREFIX = 'thread:';
const MOST_LINKS = 50;
const EXCERPT = 200;

function threadKey(channel, threadTs) {
  return `${LINK_PREFIX}${channel}:${threadTs}`;
}

/** The Slack thread the agent is answering in, or null. */
function originThread() {
  const from = orknux.session && typeof orknux.session.origin === 'function' ? orknux.session.origin() : null;
  if (from === null || typeof from !== 'object' || from.source !== 'slack') return null;
  if (typeof from.channel !== 'string' || typeof from.threadTs !== 'string' || from.threadTs === '') return null;
  return {
    connection: from.connection === null || from.connection === undefined ? null : String(from.connection),
    channel: from.channel,
    threadTs: from.threadTs,
    user: typeof from.user === 'string' ? from.user : null,
  };
}

/** Adds [link] to the list kept for [thread], newest first, once per thread and direction. */
function addLink(thread, link) {
  const key = threadKey(thread.channel, thread.threadTs);
  const held = orknux.store.get(key);
  const links = Array.isArray(held && held.links) ? held.links : [];
  const kept = links.filter((one) => !(one.channel === link.channel && one.threadTs === link.threadTs && one.direction === link.direction));
  return orknux.store.put(key, { links: [link, ...kept].slice(0, MOST_LINKS) });
}

/**
 * Keeps the link between the thread the agent answers in and the one it just
 * posted to - [channel], in [threadTs] or as a new message [ts] that starts a
 * thread. Nothing where the two are the same thread, or there is no origin.
 */
function linkFromOrigin(channel, threadTs, ts, said) {
  try {
    const from = originThread();
    if (from === null) return null;
    const to = { channel, threadTs: threadTs || ts };
    if (!to.threadTs || (to.channel === from.channel && to.threadTs === from.threadTs)) return null;
    const at = new Date().toISOString();
    const excerpt = String(said || '').slice(0, EXCERPT);
    const by = from.user ? { user: from.user } : {};
    const sent = addLink(from, { direction: 'sent-to', channel: to.channel, threadTs: to.threadTs, connection: from.connection, at, excerpt, ...by });
    if (sent && sent.error !== undefined) {
      orknux.log.info(`the link to ${to.channel} ${to.threadTs} was not kept: ${sent.error}`);
      return null;
    }
    addLink(to, { direction: 'received-from', channel: from.channel, threadTs: from.threadTs, connection: from.connection, at, excerpt, ...by });
    return to;
  } catch (failure) {
    orknux.log.info(`a thread link was not kept: ${failure && failure.message ? failure.message : failure}`);
    return null;
  }
}

/** How many channels and people one look at the Thread Links page names before it leaves ids as they are. */
const PAGE_NAMED = 40;

/**
 * Every link one workspace keeps, once per pair: read from the side that sent,
 * since each link is kept on both. With channel names and the asker's name
 * where Slack answers them, and permalinks; a lookup that fails leaves the id.
 */
function linkedThreads(settings) {
  const listed = orknux.store.list(LINK_PREFIX, 500);
  if (listed.error !== undefined) throw new Error(ungranted('PLUGIN_STORE', 'keep links between threads'));
  const pairs = [];
  for (const entry of listed.entries || []) {
    const [channel, threadTs] = String(entry.key).slice(LINK_PREFIX.length).split(':');
    const links = Array.isArray(entry.value && entry.value.links) ? entry.value.links : [];
    for (const one of links) {
      if (one.direction !== 'sent-to') continue;
      pairs.push({
        from: { channel, threadTs },
        to: { channel: one.channel, threadTs: one.threadTs },
        at: one.at || '',
        excerpt: one.excerpt || '',
        user: one.user || null,
      });
    }
  }
  pairs.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  let site = null;
  const channels = new Map();
  const people = new Map();
  const slackReachable = settings && settings.slack;
  if (pairs.length > 0 && slackReachable) {
    try {
      site = workspaceUrl(settings);
    } catch (ignored) {
      site = null;
    }
  }
  const channelName = (id) => {
    if (!slackReachable || channels.has(id)) return channels.get(id) || null;
    if (channels.size >= PAGE_NAMED) return null;
    let name = null;
    try {
      const info = readSlack(settings, 'conversations.info', { channel: id });
      const held = at(info, 'channel');
      name = held && typeof held.name === 'string' ? held.name : null;
    } catch (ignored) {
      name = null;
    }
    channels.set(id, name);
    return name;
  };
  const personName = (id) => {
    if (!id || !slackReachable) return null;
    if (people.has(id)) return people.get(id);
    if (people.size >= PAGE_NAMED) return null;
    let name = null;
    try {
      const info = readSlack(settings, 'users.info', { user: id });
      const held = at(info, 'user');
      name = held ? (held.real_name || held.name || null) : null;
    } catch (ignored) {
      name = null;
    }
    people.set(id, name);
    return name;
  };
  const thread = (one) => ({
    channel: one.channel,
    channelName: channelName(one.channel),
    threadTs: one.threadTs,
    permalink: site ? `${site}/archives/${one.channel}/p${String(one.threadTs).replace('.', '')}` : '',
  });
  return pairs.map((one) => ({
    from: thread(one.from),
    to: thread(one.to),
    at: one.at,
    excerpt: one.excerpt,
    user: one.user,
    userName: personName(one.user),
  }));
}

/*
 * Admin → Thread Links: every pair of linked threads, in every workspace or
 * one. The page belongs to no workspace, and the links are kept in each, so
 * it asks the server's list of workspaces (its context) one at a time and
 * names the workspace in each call. Drawn with the DOM rather than markup
 * built from strings, so a channel name or an excerpt is only ever text.
 */
const THREAD_LINKS_PAGE = `
<style>
  .section{border:1px solid var(--color-border);border-radius:8px;padding:20px 24px;margin:0 0 16px;background:var(--color-surface-raised)}
  .toolbar{display:flex;flex-wrap:wrap;gap:12px;align-items:flex-end;margin:0 0 16px}
  .toolbar .field{margin:0;min-width:220px;flex:0 1 280px}
  .toolbar .grow{flex:1 1 240px}
  .count{margin:0 0 12px;color:var(--color-text-secondary);font-size:13px}
  .empty{margin:8px 0;color:var(--color-text-secondary)}
  table{table-layout:fixed}
  th,td{padding:10px 12px;vertical-align:top}
  th:first-child,td:first-child{padding-left:0}
  th:last-child,td:last-child{padding-right:0}
  tr:last-child td{border-bottom:0}
  .thread a,.thread span.name{font-weight:500;color:var(--color-text-primary);text-decoration:none}
  .thread a:hover{text-decoration:underline}
  .thread .ts{display:block;font:12px var(--font-mono);color:var(--color-text-muted);margin-top:2px}
  .arrow{color:var(--color-text-muted);text-align:center}
  .said{color:var(--color-text-body);overflow-wrap:anywhere}
  .meta{display:block;font-size:12px;color:var(--color-text-secondary);margin-top:4px}
  .ws{display:inline-block;padding:1px 8px;border:1px solid var(--color-border);border-radius:999px;font-size:12px;color:var(--color-text-secondary);white-space:nowrap}
  .trouble{margin:0 0 8px;color:var(--color-danger);font-size:13px}
</style>
<div class="section">
  <div class="toolbar">
    <div class="field">
      <label for="workspace">Workspace</label>
      <select id="workspace" data-thread-links-workspace><option value="">All workspaces</option></select>
    </div>
    <div class="field grow">
      <label for="search">Search</label>
      <input id="search" type="search" placeholder="Channel, person or words" data-thread-links-search>
    </div>
  </div>
  <div id="trouble"></div>
  <p class="count" id="count">Reading the links…</p>
  <table id="table" hidden>
    <colgroup><col style="width:22%"><col style="width:32px"><col style="width:22%"><col><col style="width:16%"></colgroup>
    <thead><tr><th>From</th><th></th><th>To</th><th>What was posted</th><th>Workspace</th></tr></thead>
    <tbody id="rows" data-thread-links-rows></tbody>
  </table>
  <p class="empty" id="empty" hidden data-thread-links-empty></p>
</div>
<script>
(function(){
  var workspaces = __WORKSPACES__;
  var all = [];
  var $ = function(id){ return document.getElementById(id); };
  function el(tag, cls, text){ var e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined && text !== null) e.textContent = text; return e; }
  function when(iso){ var d = new Date(iso); return isNaN(d) ? '' : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }); }
  function thread(t){
    var cell = el('td', 'thread');
    var label = t.channelName ? '#' + t.channelName : t.channel;
    if (t.permalink) { var a = el('a', null, label); a.href = t.permalink; a.target = '_blank'; a.rel = 'noopener'; cell.appendChild(a); }
    else cell.appendChild(el('span', 'name', label));
    cell.appendChild(el('span', 'ts', t.threadTs));
    return cell;
  }
  function draw(){
    var chosen = $('workspace').value;
    var words = $('search').value.trim().toLowerCase();
    var shown = all.filter(function(one){
      if (chosen && String(one.workspaceId) !== chosen) return false;
      if (!words) return true;
      return [one.from.channelName, one.from.channel, one.to.channelName, one.to.channel, one.excerpt, one.userName, one.user, one.workspaceName]
        .some(function(v){ return v && String(v).toLowerCase().indexOf(words) >= 0; });
    });
    var rows = $('rows'); rows.textContent = '';
    shown.forEach(function(one){
      var tr = el('tr'); tr.setAttribute('data-thread-link', '');
      tr.appendChild(thread(one.from));
      tr.appendChild(el('td', 'arrow', '→'));
      tr.appendChild(thread(one.to));
      var said = el('td', 'said', one.excerpt || '');
      said.appendChild(el('span', 'meta', [when(one.at), one.userName || one.user ? 'asked by ' + (one.userName || one.user) : ''].filter(Boolean).join(' · ')));
      tr.appendChild(said);
      var ws = el('td'); ws.appendChild(el('span', 'ws', one.workspaceName)); tr.appendChild(ws);
      rows.appendChild(tr);
    });
    $('table').hidden = shown.length === 0;
    $('empty').hidden = shown.length > 0;
    $('empty').textContent = all.length === 0
      ? 'No threads are linked yet. A link is kept when an agent posts from the Slack thread it is answering in into a different thread.'
      : 'No linked threads match.';
    $('count').textContent = shown.length === all.length
      ? all.length + (all.length === 1 ? ' linked pair of threads' : ' linked pairs of threads')
      : shown.length + ' of ' + all.length + ' linked pairs of threads';
  }
  $('workspace').addEventListener('change', draw);
  $('search').addEventListener('input', draw);
  Promise.all(workspaces.map(function(w){
    return orknux.call('links', { workspaceId: w.id }).then(function(answer){
      (answer && answer.links || []).forEach(function(one){ one.workspaceId = w.id; one.workspaceName = w.name; all.push(one); });
      return answer && answer.links ? answer.links.length : 0;
    }, function(failure){
      $('trouble').appendChild(el('p', 'trouble', w.name + ': ' + (failure && failure.message ? failure.message : failure)));
      return 0;
    });
  })).then(function(counts){
    workspaces.forEach(function(w, i){ if (counts[i] > 0) { var o = el('option', null, w.name); o.value = String(w.id); $('workspace').appendChild(o); } });
    all.sort(function(a, b){ return String(b.at).localeCompare(String(a.at)); });
    draw();
  });
})();
</script>
`;

/*
 * The "Slack agent" template: a workflow that answers whoever mentions the
 * bot, in their thread, keeping one conversation per thread - the Slack
 * mention trigger (showing that the bot is working), an agent holding this
 * plugin's reading tools, and this plugin's own Respond in Slack. It is the
 * export Orknux writes; using the template asks for the Slack connection the
 * trigger listens on and the model the agent thinks with, where the workspace
 * has none called "Slack" or "Chat model".
 */
const SLACK_AGENT_TEMPLATE = {
  "formatVersion": 1,
  "producedBy": "Orknux Slack plugin",
  "exportedAt": "2026-12-09T00:00:00Z",
  "depth": "DEEP",
  "roots": [
    {
      "kind": "WORKFLOW",
      "name": "Slack agent"
    }
  ],
  "requires": {
    "variables": []
  },
  "components": [
    {
      "kind": "ACTION",
      "name": "Respond in Slack",
      "type": "EXECUTE",
      "subtype": "PLUGIN_ACTION",
      "connectionRef": null,
      "connectionAction": null,
      "content": null,
      "targetName": null,
      "emailTo": null,
      "emailCc": null,
      "emailSubject": null,
      "emailReplyTo": null,
      "url": null,
      "method": null,
      "headers": null,
      "functionRef": null,
      "pluginKey": "slack",
      "pluginAction": "respond",
      "conditionExpression": null,
      "conditionRef": null,
      "timeoutSeconds": null,
      "retryIntervalSeconds": null,
      "durationSeconds": null,
      "speechText": null,
      "speechVoice": null,
      "speechModelRef": null,
      "icon": "slack",
      "mappings": []
    },
    {
      "kind": "TRIGGER",
      "name": "Slack agent: bot mentioned",
      "type": "INCOMING_CONNECTION",
      "connectionRef": {
        "name": "Slack",
        "provider": null,
        "type": "SLACK"
      },
      "action": "MENTION",
      "cron": null,
      "timezone": null,
      "webhookPath": null,
      "objectRef": null,
      "authType": "NONE",
      "authFunctionRef": null,
      "conditionRef": null,
      "payload": null,
      "icon": "slack",
      "showWorking": true
    },
    {
      "kind": "AGENT",
      "name": "Slack agent",
      "type": "LLM",
      "description": "Answers people who mention the bot in Slack, in the thread they wrote in.",
      "systemPrompt": "You are a helpful assistant answering people who mention you in Slack.\n\nAnswer in the thread you were asked in. Write plain Markdown - not Slack's own markup: what you write is converted for Slack after you.\n\nAnswer the question first, then explain, briefly. If you are not sure, say so and name what would settle it. Never invent a link, a date or a name: use your tools to look things up - read the thread you were mentioned in when the question refers to it.",
      "enabled": true,
      "orknuxAccess": false,
      "mayAskForTools": false,
      "boxLabels": [],
      "icon": "bot",
      "modelRef": {
        "name": "Chat model",
        "provider": null,
        "type": null
      },
      "mcpServerRefs": [],
      "toolRefs": [
        "slack_readThread",
        "slack_readMessage",
        "slack_whoIs",
        "slack_findUsers",
        "slack_findChannels",
        "slack_search",
        "slack_listAttachments",
        "slack_readAttachment",
        "note_to_self",
        "todo_add",
        "todo_list",
        "todo_reorder",
        "todo_note",
        "todo_complete",
        "current_time",
        "app_link",
        "timer_set",
        "timer_list",
        "timer_cancel",
        "watcher_set",
        "watcher_list",
        "watcher_finish",
        "watcher_update",
        "schedule_set",
        "schedule_list",
        "schedule_cancel",
        "rate_session",
        "remove_session_rating",
        "skill_list",
        "skill_load",
        "skill_search",
        "scratchpad_list",
        "scratchpad_read",
        "scratchpad_write",
        "scratchpad_append",
        "scratchpad_replace",
        "scratchpad_search",
        "scratchpad_delete",
        "save_artifact",
        "picture_view",
        "base64_encode",
        "base64_decode",
        "zip_files",
        "zip_extract",
        "validate_format",
        "pdf_fromHtml",
        "pdf_fromHtmlZip",
        "pdf_read",
        "pdf_search",
        "pdf_preview",
        "pdf_toPng",
        "charts_render",
        "diagram_render",
        "svg_draw",
        "svg_toPng",
        "svg_read",
        "svg_measure",
        "xml_query",
        "sheet_read",
        "midi_read",
        "midi_write",
        "midi_render",
        "markdown_toText",
        "date_today",
        "date_now",
        "date_describe",
        "date_shift",
        "date_shiftBusinessDays",
        "date_between",
        "date_businessDaysBetween",
        "date_isBusinessHours",
        "find_connections",
        "ask_agent",
        "ask_person",
        "agent_asks",
        "agent_list",
        "agent_wait",
        "finish_answer",
        "draw_picture",
        "picture_link",
        "flag_session",
        "unflag_session",
        "agent_stop",
        "session_usage",
        "code_run",
        "mcp_status"
      ],
      "delegatedTools": [],
      "blockedTools": [],
      "creatableModelRefs": [],
      "skillCatalogs": [
        "slack_plugin"
      ],
      "memoryCatalogs": [],
      "secretCatalogs": [],
      "variableCatalogs": [],
      "recipeVariables": [],
      "recipeMarks": [],
      "connectionRefs": [],
      "agentRefs": [],
      "requiredTools": [
        "note_to_self",
        "todo_add",
        "todo_list",
        "todo_reorder",
        "todo_note",
        "todo_complete",
        "current_time",
        "app_link",
        "timer_set",
        "timer_list",
        "timer_cancel",
        "watcher_set",
        "watcher_list",
        "watcher_finish",
        "watcher_update",
        "schedule_set",
        "schedule_list",
        "schedule_cancel",
        "skill_list",
        "skill_load",
        "skill_search",
        "scratchpad_list",
        "scratchpad_read",
        "scratchpad_write",
        "scratchpad_append",
        "scratchpad_replace",
        "scratchpad_search",
        "scratchpad_delete",
        "save_artifact",
        "base64_encode",
        "base64_decode",
        "zip_files",
        "zip_extract",
        "pdf_fromHtml",
        "pdf_fromHtmlZip",
        "pdf_read",
        "sheet_read",
        "markdown_toText",
        "date_today",
        "date_now",
        "date_describe",
        "date_shift",
        "date_shiftBusinessDays",
        "date_between",
        "date_businessDaysBetween",
        "date_isBusinessHours",
        "find_connections",
        "ask_agent",
        "ask_person",
        "agent_asks",
        "agent_list",
        "agent_wait",
        "finish_answer",
        "flag_session",
        "unflag_session",
        "agent_stop",
        "session_usage",
        "code_run"
      ],
      "hiddenSkills": [],
      "requiredSkills": [
        "watchers"
      ],
      "maxTools": 0,
      "memoryShare": null,
      "maxRounds": null,
      "maxSubagentsAtOnce": null,
      "reasoningEffort": null,
      "chattiness": "MEDIUM"
    },
    {
      "kind": "WORKFLOW",
      "name": "Slack agent",
      "description": "An agent that answers whoever mentions the bot in Slack, in their thread, and keeps one conversation per thread.",
      "nodes": [
        {
          "key": "action-respond",
          "kind": "ACTION",
          "name": "Answer in the thread",
          "description": null,
          "outputName": null,
          "orientation": null,
          "shape": null,
          "icon": "slack",
          "x": 760.0,
          "y": 120.0,
          "yesLabel": null,
          "noLabel": null,
          "fallbackEnabled": false,
          "streamOutput": false,
          "retryAttempts": null,
          "retryBackoffSeconds": null,
          "retryMultiplier": null,
          "retryMaxWaitSeconds": null,
          "retryJitter": null,
          "retryBudgetSeconds": null,
          "repeatTimes": null,
          "workflowOutput": false,
          "timeoutSeconds": null,
          "enabled": true,
          "agentRef": null,
          "triggerRef": null,
          "actionRef": "Respond in Slack",
          "conditionRef": null,
          "objectRef": null,
          "outputShapeRef": null,
          "outputNodeKey": null,
          "imageSize": null,
          "imageQuality": null,
          "imageStyle": null,
          "decisionSpec": null,
          "calledWorkflowRef": null,
          "mappings": [
            {
              "name": "commands",
              "expression": "trigger.commands",
              "mode": "REFERENCE",
              "sourceNodeKey": "trigger-slack",
              "fieldKind": null,
              "fieldElementKind": null,
              "fieldObjectRef": null
            },
            {
              "name": "channel",
              "expression": "trigger.channel",
              "mode": "REFERENCE",
              "sourceNodeKey": "trigger-slack",
              "fieldKind": null,
              "fieldElementKind": null,
              "fieldObjectRef": null
            },
            {
              "name": "threadTs",
              "expression": "trigger.threadTs",
              "mode": "REFERENCE",
              "sourceNodeKey": "trigger-slack",
              "fieldKind": null,
              "fieldElementKind": null,
              "fieldObjectRef": null
            },
            {
              "name": "text",
              "expression": "answer",
              "mode": "REFERENCE",
              "sourceNodeKey": "agent-slack",
              "fieldKind": null,
              "fieldElementKind": null,
              "fieldObjectRef": null
            }
          ]
        },
        {
          "key": "agent-slack",
          "kind": "AGENT",
          "name": "Slack agent",
          "description": null,
          "outputName": "answer",
          "orientation": null,
          "shape": null,
          "icon": "bot",
          "x": 380.0,
          "y": 120.0,
          "yesLabel": null,
          "noLabel": null,
          "fallbackEnabled": false,
          "streamOutput": true,
          "retryAttempts": 3,
          "retryBackoffSeconds": null,
          "retryMultiplier": null,
          "retryMaxWaitSeconds": null,
          "retryJitter": null,
          "retryBudgetSeconds": null,
          "repeatTimes": null,
          "workflowOutput": false,
          "timeoutSeconds": null,
          "enabled": true,
          "agentRef": "Slack agent",
          "triggerRef": null,
          "actionRef": null,
          "conditionRef": null,
          "objectRef": null,
          "outputShapeRef": null,
          "outputNodeKey": null,
          "imageSize": null,
          "imageQuality": null,
          "imageStyle": null,
          "decisionSpec": null,
          "calledWorkflowRef": null,
          "mappings": [
            {
              "name": "prompt",
              "expression": "trigger.text",
              "mode": "REFERENCE",
              "sourceNodeKey": "trigger-slack",
              "fieldKind": null,
              "fieldElementKind": null,
              "fieldObjectRef": null
            },
            {
              "name": "skillIds",
              "expression": "trigger.commands",
              "mode": "REFERENCE",
              "sourceNodeKey": "trigger-slack",
              "fieldKind": null,
              "fieldElementKind": null,
              "fieldObjectRef": null
            }
          ]
        },
        {
          "key": "session-thread",
          "kind": "SESSION",
          "name": "One conversation per thread",
          "description": null,
          "outputName": null,
          "orientation": null,
          "shape": null,
          "icon": "message-square",
          "x": 0.0,
          "y": 260.0,
          "yesLabel": null,
          "noLabel": null,
          "fallbackEnabled": false,
          "streamOutput": false,
          "retryAttempts": null,
          "retryBackoffSeconds": null,
          "retryMultiplier": null,
          "retryMaxWaitSeconds": null,
          "retryJitter": null,
          "retryBudgetSeconds": null,
          "repeatTimes": null,
          "workflowOutput": false,
          "timeoutSeconds": null,
          "enabled": true,
          "agentRef": null,
          "triggerRef": null,
          "actionRef": null,
          "conditionRef": null,
          "objectRef": null,
          "outputShapeRef": null,
          "outputNodeKey": null,
          "imageSize": null,
          "imageQuality": null,
          "imageStyle": null,
          "decisionSpec": null,
          "calledWorkflowRef": null,
          "mappings": [
            {
              "name": "sessionKeyPrefix",
              "expression": "slack_",
              "mode": "VALUE",
              "sourceNodeKey": null,
              "fieldKind": null,
              "fieldElementKind": null,
              "fieldObjectRef": null
            },
            {
              "name": "sessionKey",
              "expression": "trigger.threadTs",
              "mode": "REFERENCE",
              "sourceNodeKey": "trigger-slack",
              "fieldKind": null,
              "fieldElementKind": null,
              "fieldObjectRef": null
            }
          ]
        },
        {
          "key": "trigger-slack",
          "kind": "TRIGGER",
          "name": "Bot mentioned",
          "description": null,
          "outputName": null,
          "orientation": null,
          "shape": null,
          "icon": "slack",
          "x": 0.0,
          "y": 0.0,
          "yesLabel": null,
          "noLabel": null,
          "fallbackEnabled": false,
          "streamOutput": false,
          "retryAttempts": null,
          "retryBackoffSeconds": null,
          "retryMultiplier": null,
          "retryMaxWaitSeconds": null,
          "retryJitter": null,
          "retryBudgetSeconds": null,
          "repeatTimes": null,
          "workflowOutput": false,
          "timeoutSeconds": null,
          "enabled": true,
          "agentRef": null,
          "triggerRef": "Slack agent: bot mentioned",
          "actionRef": null,
          "conditionRef": null,
          "objectRef": null,
          "outputShapeRef": null,
          "outputNodeKey": null,
          "imageSize": null,
          "imageQuality": null,
          "imageStyle": null,
          "decisionSpec": null,
          "calledWorkflowRef": null,
          "mappings": []
        }
      ],
      "edges": [
        {
          "source": "agent-slack",
          "target": "action-respond",
          "branch": null,
          "option": null
        },
        {
          "source": "session-thread",
          "target": "agent-slack",
          "branch": null,
          "option": null
        },
        {
          "source": "trigger-slack",
          "target": "agent-slack",
          "branch": null,
          "option": null
        }
      ]
    }
  ]
};

export default class Slack extends OrknuxPlugin {

  id() {
    return 'slack';
  }

  apiVersion() {
    return 1;
  }

  parameters() {
    return [
      new OrknuxParameter({
        name: 'slack',
        description:
          'The Slack to read through when a function is not handed one. ' +
          'A workspace with two Slacks should pass the connection instead.',
        type: 'connection',
        connectionType: 'SLACK',
        required: false,
      }),
    ];
  }

  permissions() {
    // None. TEXT_ENCODING was for counting an upload's bytes on the old
    // botToken path; through the connection the server counts them.
    return [];
  }

  capabilities() {
    return [
      'SLACK_READ_THREAD',
      'SLACK_READ_MESSAGE',
      'SLACK_READ_USER',
      'SLACK_MENTION',
      'SLACK_POST_MESSAGE',
      'SLACK_ADD_REACTION',
      'SLACK_SEARCH',
      'SLACK_SUGGEST',
      // Every upload, through the connection and its own token. Without it
      // nothing here can put a file on Slack - there is no other way round.
      'SLACK_UPLOAD_FILE',
      // The readers - channels, threads, users, history, files - through the
      // connection and its own token. Without it they answer which grant to
      // accept, and nothing else.
      'SLACK_WEB_API_READ',
      // For uploadFromUrl's fetch of the file it copies, and nothing else.
      'NETWORK_REQUEST',
      // The links between threads post keeps, and threadLinks reads: this plugin's own data, in each workspace.
      'PLUGIN_STORE',
    ];
  }

  /*
   * The shapes these answers have.
   *
   * Most of them are the server's, not this plugin's: `readThread` hands back
   * what the SLACK_READ_THREAD capability answered, and declaring it here is
   * writing down a shape the server already guarantees rather than inventing
   * one. That is worth doing anyway — a caller should not have to read this
   * file to learn that `replies` counts the whole thread and `messages` only
   * the page that came back.
   */
  objects() {
    return [
      new OrknuxObject({
        name: 'MessageFile',
        description:
          'A file attached to a message in a thread. Narrower than Attachment on purpose: these are ' +
          'the four things reading a thread learns about a file, and a shape promising a permalink ' +
          'that never arrives is worse than one that does not mention it.',
        properties: [
          { name: 'id', kind: 'string', description: 'What readAttachment takes.' },
          { name: 'name', kind: 'string', description: 'The filename.' },
          { name: 'mimetype', kind: 'string', description: 'What decides whether readAttachment answers text or bytes.' },
          { name: 'size', kind: 'number', description: 'In bytes.' },
        ],
      }),

      new OrknuxObject({
        name: 'Message',
        description: 'One message in a thread.',
        properties: [
          { name: 'ts', kind: 'string', description: "Slack's timestamp, which is also the message's id." },
          { name: 'user', kind: 'string', description: 'Who wrote it, as an id, or null where Slack said neither.' },
          {
            name: 'userName',
            kind: 'string',
            description:
              'Who that id is, resolved - the display name, or the real name where there is no ' +
              'display name. Null where withNames was off, where the lookup was refused, or ' +
              'past the twentieth distinct author in one call.',
          },
          { name: 'text', kind: 'string', description: 'What it says, in mrkdwn.' },
          {
            name: 'parent',
            kind: 'boolean',
            description: 'Whether this is the message the thread hangs under, rather than a reply.',
          },
          {
            name: 'files',
            kind: 'array',
            of: 'MessageFile',
            description:
              'What was attached to it, empty where nothing was. Pass a file id to readAttachment for ' +
              'its content - this is how a file somebody uploaded earlier in the thread is found.',
          },
        ],
      }),

      new OrknuxObject({
        name: 'Thread',
        description: 'The messages under one parent, oldest first.',
        properties: [
          { name: 'messages', kind: 'array', of: 'Message', description: 'The page that came back, capped by limit.' },
          {
            name: 'replies',
            kind: 'number',
            description: "Slack's own count of the whole thread, not of this page. replies === 1 is the first reply.",
          },
        ],
      }),

      new OrknuxObject({
        name: 'LinkedMessage',
        description: 'The one message a permalink points at.',
        properties: [
          { name: 'channel', kind: 'string', description: 'The channel id it lives in.' },
          { name: 'ts', kind: 'string', description: 'Its own timestamp.' },
          { name: 'user', kind: 'string', description: 'Who wrote it, or null.' },
          { name: 'text', kind: 'string', description: 'What it says.' },
          { name: 'threadTs', kind: 'string', description: "The thread's parent ts, or null outside a thread." },
        ],
      }),

      new OrknuxObject({
        name: 'User',
        description: 'Who a Slack user id belongs to.',
        properties: [
          { name: 'id', kind: 'string', description: 'The U… id itself.' },
          { name: 'name', kind: 'string', description: 'The username.' },
          { name: 'realName', kind: 'string', description: 'Their actual name, where they set one.' },
          { name: 'displayName', kind: 'string', description: 'What Slack shows in a channel.' },
          {
            name: 'email',
            kind: 'string',
            description:
              'Their address, where the token may see one - it takes the users:read.email scope, ' +
              'and is null without it. whoIs answers null here; findUsers fills it in.',
          },
          { name: 'bot', kind: 'boolean', description: 'Whether this is an app rather than a person.' },
        ],
      }),

      new OrknuxObject({
        name: 'Channel',
        description: 'One conversation in the workspace.',
        properties: [
          { name: 'id', kind: 'string', description: 'The C… id every other call takes.' },
          { name: 'name', kind: 'string', description: 'Without the hash.' },
          { name: 'private', kind: 'boolean', description: 'A private channel rather than a public one.' },
          { name: 'archived', kind: 'boolean', description: 'Kept but closed. Excluded unless withArchived asked for them.' },
          {
            name: 'member',
            kind: 'boolean',
            description:
              'The bot is in it — which decides what else can be done with this channel, because ' +
              'reading history needs an invitation and no scope substitutes for one.',
          },
          { name: 'members', kind: 'number', description: 'How many people are in it.' },
          { name: 'topic', kind: 'string', description: 'What the channel says it is about right now.' },
          { name: 'purpose', kind: 'string', description: 'What it was made for.' },
          { name: 'url', kind: 'string', description: 'The channel, for a person to open.' },
        ],
      }),

      new OrknuxObject({
        name: 'Channels',
        description: 'What looking for channels came to.',
        properties: [
          { name: 'channels', kind: 'array', of: 'Channel', description: 'Capped by limit.' },
          { name: 'total', kind: 'number', description: 'How many matched what was read, before limit.' },
          { name: 'read', kind: 'number', description: 'How many conversations were looked at.' },
          {
            name: 'complete',
            kind: 'boolean',
            description: 'The whole list was read. False means a large workspace ran past the page cap.',
          },
        ],
      }),

      new OrknuxObject({
        name: 'ThreadSummary',
        description: 'A thread in a channel, as the parent message and what came of it.',
        properties: [
          { name: 'ts', kind: 'string', description: "The parent's timestamp — this is the threadTs every other call takes." },
          { name: 'user', kind: 'string', description: 'Who started it, as an id.' },
          { name: 'userName', kind: 'string', description: 'Who that is, resolved, unless withNames was off.' },
          { name: 'text', kind: 'string', description: 'What the parent says, which is what the thread is about.' },
          { name: 'replies', kind: 'number', description: "Slack's own count of the replies under it." },
          { name: 'repliers', kind: 'number', description: 'How many different people answered.' },
          { name: 'started', kind: 'string', description: 'When the parent was posted, as ISO 8601.' },
          { name: 'lastReply', kind: 'string', description: 'When it was last answered, as ISO 8601.' },
          { name: 'permalink', kind: 'string', description: 'The way into it — readThread takes the channel and ts.' },
        ],
      }),

      new OrknuxObject({
        name: 'Threads',
        description: 'The threads found in one channel, newest activity first.',
        properties: [
          { name: 'channel', kind: 'string', description: 'The channel they are in, as an id.' },
          { name: 'threads', kind: 'array', of: 'ThreadSummary', description: 'Capped by limit.' },
          { name: 'total', kind: 'number', description: 'How many threads the window held, before limit.' },
          { name: 'messages', kind: 'number', description: 'How many messages were read to find them.' },
          { name: 'since', kind: 'string', description: 'The oldest moment read, as ISO 8601.' },
          {
            name: 'complete',
            kind: 'boolean',
            description: 'The window was read whole. False means older messages in it went unread.',
          },
        ],
      }),

      new OrknuxObject({
        name: 'ChannelMembers',
        description: 'Who is in one channel.',
        properties: [
          { name: 'channel', kind: 'string', description: 'The channel id, resolved if a name was passed.' },
          { name: 'members', kind: 'array', of: 'User', description: 'Capped by limit. Without withNames, ids alone.' },
          { name: 'total', kind: 'number', description: 'How many members were read, before limit.' },
          {
            name: 'complete',
            kind: 'boolean',
            description: 'Every member was read. False means a very large channel ran past the page cap.',
          },
        ],
      }),

      new OrknuxObject({
        name: 'FoundUsers',
        description: 'What looking for people came to.',
        properties: [
          { name: 'users', kind: 'array', of: 'User', description: 'Capped by limit.' },
          { name: 'total', kind: 'number', description: 'How many matched what was read, before limit.' },
          { name: 'read', kind: 'number', description: 'How many accounts were looked at to find them.' },
          {
            name: 'complete',
            kind: 'boolean',
            description:
              'The whole directory was read. False means a big workspace ran past the page cap ' +
              'and somebody further down may match - narrow the query, or use an email.',
          },
        ],
      }),

      new OrknuxObject({
        name: 'SearchMatch',
        description: 'One message a search matched.',
        properties: [
          { name: 'channel', kind: 'string', description: 'The channel id.' },
          { name: 'channelName', kind: 'string', description: 'Its name, without the hash.' },
          { name: 'ts', kind: 'string', description: 'The message timestamp.' },
          { name: 'user', kind: 'string', description: 'Who wrote it, as Slack named them in the match.' },
          {
            name: 'userName',
            kind: 'string',
            description:
              "Their name. Free from search, which carries one in the match; looked up by " +
              'findRecent, which gets an id like everything that reads history.',
          },
          { name: 'text', kind: 'string', description: 'What it says.' },
          {
            name: 'threadTs',
            kind: 'string',
            description: "The thread it is a reply in, by its first message's timestamp; null for a message in the channel itself.",
          },
          { name: 'permalink', kind: 'string', description: 'The way back to it — readMessage takes this.' },
        ],
      }),

      new OrknuxObject({
        name: 'SearchResult',
        description: 'What a search of Slack came to.',
        properties: [
          { name: 'matches', kind: 'array', of: 'SearchMatch', description: 'Capped by limit.' },
          { name: 'total', kind: 'number', description: 'How many the whole search holds, not how many came back.' },
        ],
      }),

      new OrknuxObject({
        name: 'RecentResult',
        description: 'What reading recent history came to — a scan, and honest about being one.',
        properties: [
          { name: 'matches', kind: 'array', of: 'SearchMatch', description: 'Newest first, capped by limit.' },
          { name: 'total', kind: 'number', description: 'How many matched in what was read, before limit.' },
          { name: 'channels', kind: 'number', description: 'How many channels were read.' },
          { name: 'messages', kind: 'number', description: 'How many messages were looked at to find them.' },
          { name: 'since', kind: 'string', description: 'The oldest moment read, as ISO 8601.' },
          { name: 'until', kind: 'string', description: 'The newest moment of the window, as ISO 8601 - now, unless skipDays moved it back.' },
          {
            name: 'complete',
            kind: 'boolean',
            description:
              'Every channel asked for was read to the end of the window. False means there is ' +
              'more inside it — pass nextCursor as cursor to carry on, narrow the days, or name one channel.',
          },
          {
            name: 'nextCursor',
            kind: 'string',
            description:
              'Where a named channel carries on: pass it back as cursor, with the same channel, query and ' +
              'days, for the next piece. Null when the window was read to its end.',
          },
          { name: 'threadsRead', kind: 'number', description: 'How many threads were opened to read their replies.' },
          {
            name: 'incompleteBecause',
            kind: 'string',
            description:
              'Why complete is false, in words to repeat rather than guess: more history, threads not ' +
              'opened yet, a channel refused, more matches than limit. Null when it is complete.',
          },
        ],
      }),

      new OrknuxObject({
        name: 'SlackToolAccess',
        description: 'Whether one of the Slack tools will work, and what it lacks.',
        properties: [
          { name: 'name', kind: 'string', description: 'The function; the tool is slack_ and this.' },
          {
            name: 'ready',
            kind: 'boolean',
            description: 'True when everything it needs is there; false when something is missing; null when something could not be read.',
          },
          { name: 'missing', kind: 'array', of: 'string', description: 'What would make it work, each said as what to grant and where.' },
        ],
      }),

      new OrknuxObject({
        name: 'SlackChannelAccess',
        description: 'What the bot can do in one channel.',
        properties: [
          { name: 'id', kind: 'string', description: 'The C… or G… id.' },
          { name: 'name', kind: 'string', description: 'Its name, without the #.' },
          { name: 'private', kind: 'boolean', description: 'A private channel is seen only once the bot is invited.' },
          { name: 'archived', kind: 'boolean', description: 'Nothing can be posted to an archived channel.' },
          { name: 'member', kind: 'boolean', description: 'Whether the bot is in it - what reading its history needs.' },
          { name: 'canRead', kind: 'boolean', description: 'Whether its messages and threads can be read: the bot in it, and a history scope. Null where the scopes are unknown.' },
          { name: 'canPost', kind: 'boolean', description: 'Whether a message can be posted there: chat:write and the bot in it, or chat:write.public for a public one. Null where the scopes are unknown.' },
        ],
      }),

      new OrknuxObject({
        name: 'SlackPermissions',
        description: 'What the Slack tools may do through one connection: what Orknux granted, and what Slack granted the token.',
        properties: [
          { name: 'team', kind: 'string', description: 'The Slack workspace the connection is in.' },
          { name: 'url', kind: 'string', description: "The Slack workspace's address." },
          { name: 'bot', kind: 'string', description: "The bot's user name in Slack." },
          { name: 'botUserId', kind: 'string', description: "The bot's U… id." },
          {
            name: 'granted',
            kind: 'array',
            of: 'string',
            description: "The capabilities accepted on the plugin's page in Orknux. Null on a server too old to say.",
          },
          {
            name: 'notGranted',
            kind: 'array',
            of: 'string',
            description: 'What the plugin asks for and was not accepted; an administrator accepts it on the plugin\'s page.',
          },
          {
            name: 'botScopes',
            kind: 'array',
            of: 'string',
            description: 'The scopes Slack gave the bot token. Null where they could not be read - see notes.',
          },
          { name: 'userToken', kind: 'boolean', description: 'Whether the connection holds a user token, which only search uses.' },
          { name: 'userScopes', kind: 'array', of: 'string', description: 'The user token\'s scopes; null without one, or where they could not be read.' },
          { name: 'tools', kind: 'array', of: 'SlackToolAccess', description: 'Each Slack tool: ready, or what it lacks.' },
          { name: 'channel', kind: 'object', of: 'SlackChannelAccess', description: 'The channel asked about; null where none was.' },
          { name: 'notes', kind: 'array', of: 'string', description: 'What could not be checked, and why - to repeat rather than guess.' },
        ],
      }),

      new OrknuxObject({
        name: 'ThreadLink',
        description: 'A Slack thread linked to another: posted to from it, or posting into it.',
        properties: [
          { name: 'direction', kind: 'string', description: 'sent-to: an agent posted from the thread into this one; received-from: this one posted into it.' },
          { name: 'channel', kind: 'string', description: 'The linked thread\'s channel id.' },
          { name: 'threadTs', kind: 'string', description: 'The linked thread\'s ts: what readThread and post take.' },
          { name: 'at', kind: 'string', description: 'When the post that linked them was made.' },
          { name: 'excerpt', kind: 'string', description: 'The first words of what was posted.' },
          { name: 'permalink', kind: 'string', description: 'A link to open the thread in Slack; empty where it could not be built.' },
        ],
      }),

      new OrknuxObject({
        name: 'ThreadLinks',
        description: 'One Slack thread, and the threads linked to it.',
        properties: [
          { name: 'channel', kind: 'string', description: 'The thread asked about.' },
          { name: 'threadTs', kind: 'string', description: 'Its ts.' },
          { name: 'links', kind: 'array', of: 'ThreadLink', description: 'Newest first.' },
        ],
      }),

      new OrknuxObject({
        name: 'Posted',
        description: 'A message that was posted.',
        properties: [
          { name: 'channel', kind: 'string', description: 'Where it landed — resolved, if a #name was passed.' },
          {
            name: 'ts',
            kind: 'string',
            description: 'Its own timestamp: what react hangs on, and what a reply threads onto.',
          },
        ],
      }),

      new OrknuxObject({
        name: 'HostedFile',
        description: 'A file now on Slack, however it got there.',
        properties: [
          { name: 'id', kind: 'string', description: 'The F… id; readAttachment takes it.' },
          {
            name: 'permalink',
            kind: 'string',
            description: "The link to it. Put this in a later post's attachments to show the file there too.",
          },
        ],
      }),

      new OrknuxObject({
        name: 'Attachment',
        description: 'A file hanging on a message, as a listing describes it.',
        properties: [
          { name: 'id', kind: 'string', description: 'What readAttachment takes.' },
          { name: 'name', kind: 'string', description: 'The filename.' },
          { name: 'title', kind: 'string', description: 'What Slack shows above it.' },
          { name: 'filetype', kind: 'string', description: "Slack's own short kind: pdf, png, csv." },
          { name: 'mimetype', kind: 'string', description: 'What decides whether readAttachment answers text or bytes.' },
          { name: 'size', kind: 'number', description: 'In bytes.' },
          { name: 'permalink', kind: 'string', description: 'The link for a person to open.' },
        ],
      }),

      new OrknuxObject({
        name: 'Attachments',
        description: 'The files hanging on one message.',
        properties: [
          {
            name: 'files',
            kind: 'array',
            of: 'Attachment',
            description: 'Empty where the message carried none.',
          },
        ],
      }),

      new OrknuxObject({
        name: 'AttachmentContent',
        description: 'One attachment read back — text as text, binary as bytes.',
        properties: [
          { name: 'name', kind: 'string', description: 'The filename.' },
          { name: 'mimetype', kind: 'string', description: 'What it claims to be.' },
          { name: 'size', kind: 'number', description: 'In bytes.' },
          {
            name: 'content',
            kind: 'string',
            description: 'The text, where it is a text file. Null for anything binary.',
          },
          {
            name: 'base64',
            kind: 'string',
            description: 'The bytes, where it is binary. Null for a text file. Exactly one of these two is set.',
          },
          {
            name: 'truncated',
            kind: 'boolean',
            description: 'True where the text was too long to hand over and content is only its beginning; the whole file is under key.',
          },
          {
            name: 'characters',
            kind: 'number',
            description: 'How long the whole text is, where it was truncated.',
          },
          {
            name: 'key',
            kind: 'string',
            description:
              'Where what was read is kept for the rest of this session. Hand it straight on - ' +
              'to upload as contentKey, text or a file alike - ' +
              'rather than copying the content out. Empty where there was no session to keep it ' +
              'in.',
          },
        ],
      }),
    ];
  }

  /*
   * What the tool descriptions cannot carry: the half-dozen small habits that
   * separate a message people read from one they scroll past. Each is cheap,
   * none is discoverable from a function signature, and getting them wrong is
   * visible to everybody in the channel rather than only in a log.
   */
  pages() {
    return [
      {
        name: 'threadLinks',
        title: 'Thread Links',
        description: 'Slack threads an agent carried a question between: posted from one thread into another, in every workspace.',
        perspective: 'Admin',
        // The workspaces go in as JSON text; `<` is escaped so a name cannot close the script it sits in.
        render: (context) => THREAD_LINKS_PAGE.replace('__WORKSPACES__', () => JSON.stringify((context && context.workspaces) || []).replace(/</g, '\\u003c')),
        handle: (call, context) => {
          if (call.action === 'links') {
            const settings = (context && context.settings) || this.settings || {};
            return { links: linkedThreads(settings) };
          }
          throw new Error('the page asked for ' + call.action + ', which it does not have');
        },
      },
    ];
  }

  skills() {
    return [
      new OrknuxSkill({
        /*
         * The id is unchanged, and has to be: a workspace marks this one
         * Always and people type the command. What changed is its weight -
         * sixteen kilobytes of it went into one model's context in one
         * call, and the two halves that are not about writing a message are
         * their own pages now.
         */
        id: 'posting-to-slack-so-people-read-it',
        name: 'Posting to Slack so people read it',
        description: 'How a message is written, and where the reply goes.',
        content: `# Posting to Slack so people read it

A channel is somebody else's interface. Everything below is about not making
it worse.

## Markdown is not what Slack reads

Slack reads *mrkdwn*, which resembles markdown closely enough to be mistaken
for it. Write markdown and the reader sees your punctuation: \`**bold**\`
arrives with the asterisks showing, \`[text](url)\` as literal brackets,
\`# Heading\` as a hash and a space. You cannot see the message afterwards, so
nothing tells you it happened.

**Write mrkdwn** in everything you write for Slack - the answer you are
composing right now included - *unless something between you and the channel
converts for you*. Where your own instructions say a converter runs on the way
out, they are right and this page is not: write what they ask for and let it do
its job. Where nothing says so, assume nothing does, because a reply usually
reaches a channel exactly as you wrote it:

| you want | write | not |
|---|---|---|
| bold | \`*bold*\` | \`**bold**\` |
| italic | \`_italic_\` | \`*italic*\` |
| strikethrough | \`~struck~\` | \`~~struck~~\` |
| a link | \`<https://x.com|text>\` | \`[text](https://x.com)\` |
| a bullet | \`•\` then two spaces, or \`-\` | \`*\` |
| a heading | a bold line on its own | \`#\` |
| a quote | \`> quoted\` | \`>>> quoted\` |

A list of repositories, written properly:

    Here is the list:

    •  *orknux-extension*: plugins and the SDK
    •  *orknux-server*: the platform itself
    •  *orknux-ui*

and not \`*  **orknux-extension**:\`, which arrives with every asterisk showing.

There are **no headings and no tables** in mrkdwn at all. A \`#\` line is literal
text. A table on a phone-width screen is unreadable whatever the syntax - make
it a short list.

### If you are calling slack_post

It converts the shapes that are never valid mrkdwn on the way out, without
being asked - \`**bold**\`, \`~~struck~~\`, \`[text](url)\` and \`![alt](url)\`,
\`#\` headings, \`*\` and \`-\` bullets, numbered lists, tables and \`---\`
rules. Code spans and fences are left exactly as written; \`<@U0123ABCD>\`,
\`<#C0123|general>\` and \`<https://x.com|text>\` are left alone because they
are already Slack's own; and a single \`*\` or \`_\` is never touched, because
those are already mrkdwn and rewriting them would break the messages that were
right.

That is a safety net for text that reaches it, not a reason to write markdown.
Your own replies do not pass through it.

## Never write a mention by hand

\`<@U0123ABCD>\` looks guessable and is not. An id you invented either pings
nobody or pings a stranger. Call **\`slack_mention\`** with
the person's name and put its answer in the text exactly as it comes back.

The same applies in reverse: a message that arrives containing \`<@U…>\` is not
a name. \`slack_whoIs\` turns it into one before you quote it back at somebody.

## Show you have seen it, first

When a message asks something of you, react to it with \`eyes\` (👀) before
you do anything else - before reading the thread, loading a skill or calling
any other tool: \`slack_react\` with the channel, **that message's own
\`ts\`** and \`eyes\`. Work takes minutes and a reply is the first thing
anybody would otherwise see; the reaction tells them straight away that it
landed and somebody is on it, without a message to read.

Once per message: not again on later rounds, and not on your own messages.
It is not a reply, so answer as usual when you have something to say.

## Reply in the thread

If you are answering a message, pass its \`threadTs\` to \`slack_post\`. A reply
posted to the channel instead of the thread is a new conversation in front of
everybody, and the person who asked has to work out which answer is theirs.

Post to the channel itself only when starting something genuinely new.

## Quote what you are answering, if it is not the message above you

A thread is read in the order things arrived, not in the order they were
asked. When your reply lands directly under the message it answers, the
context is one line up and a quote is noise. When two or three other messages
have come in since — or you are answering the parent from thirty replies down,
or one of several things somebody asked at once — nothing on the screen says
which of them you mean, and the reader has to work it out.

So lead with the line you are answering, as a blockquote, and then answer it:

    > can we ship charts before Friday?

    Yes — the renderer is done, the packaging is a day.

\`>\` at the start of a line is a blockquote, and it is one of the few things
mrkdwn and markdown agree about. **Never \`>>>\`**: that quotes everything
after it to the end of the message, so your own answer arrives inside the
quote. One \`>\` per quoted line.

How to tell whether you need one: \`slack_readThread\` answers oldest first. If
the message you are answering is the last one in that list, skip the quote. If
anything comes after it, quote it.

And the quote itself:

- **One line, and the clause that matters.** Cut to the question and end with
  \`…\` where you cut. A quote longer than the answer under it has restated
  the thread at the people who were in it.
- **Their words, not your paraphrase.** The whole point is that somebody
  recognises the sentence as theirs, so fix nothing in it.
- **Name them where it is not obvious who it was** — \`> *Anna:* …\`, with the
  name resolved by \`slack_whoIs\`, never a raw \`<@U…>\`. \`slack_mention\` is
  for when you mean to ping somebody, and quoting them is not that.
- **Never quote yourself**, and never quote the message immediately above you.
- **It is not a substitute for \`threadTs\`.** A quote says which message; the
  thread is still where the reply belongs.

## Before you post at all

\`slack_readThread\` first when you are joining something already in progress.
Somebody has usually answered already, and the most annoying possible message
is a confident restatement of what the previous reply said.

React rather than reply when acknowledgement is all that is needed.
\`slack_react\` with a checkmark says "done, nothing to read here" without
adding a message to anybody's unread count.`,
      }),

      new OrknuxSkill({
        id: 'slack-sending-a-file',
        name: 'Sending a file to Slack',
        description:
          'When the answer is a document, a picture or a page rather than a sentence - which call ' +
          'takes it, and what Slack shows of each.',
        content: `# Sending a file to Slack

Some answers are not sentences. A report, a page, a picture, a log - those are
objects, and an object goes into the channel as a file rather than as message
text. This page is which call, which filename, and what Slack does with each.

## The decision

**Is the thing you made a sentence, or is it an object?** A conclusion, a
number, an answer to a question is a sentence, and it goes in the message. A
report, a page, a spec, an HTML document, a transcript, a table of forty rows,
a config, a diff, somebody's whole log — those are objects, and **an object
goes up as a file** even where you could have got away with pasting it. Post
two or three lines saying what it is and what it concludes, and attach the
rest: a wall of text costs everybody in the channel a scroll, and a summary
with a file costs the two people who care a click.

**What happens instead, most of the time, is that the document is typed into
the message.** A whole HTML page, or a forty-line report, arrives as message
text — and Slack is not a document viewer. It collapses anything long behind a
*Show more*, so the reader sees the first few lines of markup and a link to the
rest of it. Every \`<tag>\` is there in full. \`_\` and \`*\` inside the text get
read as formatting, so a path turns italic halfway through and the asterisks
vanish out of the parts that needed them. Nothing about it can be fixed
afterwards, because a message cannot be edited into being a file.

It is not a close call, for two reasons. A Slack message has no scrollbar of
its own, so a long one pushes the rest of the channel off the screen for
everybody who was reading something else. And Slack *keeps* a file: it is
named, it is found by that name in search, it downloads, and somebody can open
it again next week. A pasted wall of text is findable only by whoever remembers
which thread it was in.

So the habit: write the two or three lines that say what it is and what it
concludes, and put the thing itself under them. Reach for an upload before you
reach for a longer message — anything past about fifteen lines, or with a
structure of its own (headings, a table, sections), is already a file.

### What Slack does with it depends on the extension

| what you made | send | and the reader gets |
|---|---|---|
| a log, a CSV, JSON, a query, a config, source | \`slack_upload\` with its key, extension to match | a snippet — the first lines in the message, the rest a click away |
| markdown — notes, a summary, a README | \`slack_upload\` with its key and \`.md\` | the same snippet, readable where it lands |
| something long meant to be *read* | \`pdf_fromHtml\`, then \`slack_uploadBinary\` with \`.pdf\` | a preview, page by page, in the message |
| an HTML document | read the next section first | the *markup*, as a snippet |
| a picture or a diagram | \`slack_uploadBinary\` with \`.png\` | the picture itself |

Markdown is the cheap middle and usually the right first thought: a \`.md\`
upload costs no render and reads in place. Go to the PDF when it is long enough
to want pages, or when it carries a table or a diagram.

### HTML: Slack shows the source, not the page

Upload a \`.html\` and what arrives is the markup in a snippet with a download
button under it. **No Slack client renders a page.** So the thing you meant
somebody to look at is two clicks and a browser away, and most of the channel
will never get there.

Which means deciding what you are actually sending:

- **The page is for reading** — you wrote a report and HTML is merely how it
  came out. Put it through **\`pdf_fromHtml\`** and upload the PDF by its key.
  It previews in the message, which is the entire point.
- **The page is the artefact** — something asked for as a page, to open in a
  browser or hand to another tool. Upload the \`.html\` and **say so in the
  comment**: "download it and open it in a browser" is the sentence that saves
  somebody a puzzled click.

\`pdf_fromHtml\` is a report writer rather than a browser — no CSS, no raster
images, no links, and \`i\` sets regular. So write plain HTML *for it*:
headings, paragraphs, lists, and \`<pre class="mermaid">…</pre>\` for a
diagram. Handing it a styled page and hoping is how a document arrives looking
like nothing anybody designed. It also answers **\`problems\`** — read that,
and say what is missing rather than passing the file on as though it were
whole.

And **look at it before you send it.** \`pdf_preview\` draws a page as a picture
for you: a heading stranded at the foot of a page, a table run off the side, a
diagram crowding its column. One call, and it is the difference between sending
a document and sending a surprise.

### Three things to do instead of uploading, all wrong

- **Splitting it across messages.** A document posted as four messages is
  neither readable nor findable, and it interrupted the channel four times.
- **Pasting it and offering the file afterwards.** "Let me know if you want
  this as a file" asks somebody for a decision you were there to make. The
  file was the answer.
- **Leaving it on the orknux side** for a person to go and find — the section
  after next says why that is not delivery.

## Diagrams: always the picture, never the markup

**Slack draws no SVG.** It hosts one as a file and shows a card with a filename
on it, so an SVG posted to a channel is a thing people have to download and open
before they can see it — which is to say, a thing most of them will never see.

So take the default and do not think about it. Whatever draws your diagram
answers a **png** unless you ask otherwise, and that png goes to
\`slack_uploadBinary\` with a \`.png\` filename. Ask for SVG only when the
reader is not a person: something that embeds the markup, or a file somebody is
going to edit. Posting one to a channel is never that.

Pass the **\`key\`** the render answered, not the bytes. Whatever drew the
picture answers one beside it - \`{"png": "…", "key": "picture.1k3af9"}\` - and
that key is what the upload takes:

    slack_uploadBinary {"channel": "C0BQE04E273", "filename": "flow.png",
                        "contentKey": "picture.1k3af9", "comment": "the flow",
                        "threadTs": ""}

\`slack_uploadBinary\` takes that key in place of the bytes — there is no
argument to put bytes in, and that is on purpose. The answer reaches the next
call by going through you, and a few kilobytes of base64 does not survive being
written out again: one arrived with a stray character in the middle of it and
the whole call was rejected as malformed before anything ran. The key is a
dozen characters and what it names never leaves the server.

## A file belongs in the channel, not in an artifact

**Upload it here.** \`slack_upload\` takes any file - text, a picture, a PDF,
a zip - by the \`key\` its maker answered, and the server says which it is.
Text you wrote yourself goes in a scratchpad first: \`scratchpad_keep\` answers
its key. \`slack_uploadBinary\` does the same for bytes.

\`save_artifact\` keeps a file on the orknux side. That is the right place for
something a later step of the same run reads, and the wrong place for anything
a person is meant to see: getting at it means leaving the conversation and
finding the run it belongs to, which is a thing nobody does. A report saved as
an artifact and announced in a channel has not been delivered - it has been
filed.

So when the thing you made is *for somebody*, it goes in the message. Attach
it, and say in two lines what it is.

## If you are giving a link, give one that opens

Slack makes a link out of an **absolute** url - \`https://\` and a host. A path
on its own is not one. Markdown resolves a path against the page it sits in;
a chat message sits in no page, so Slack has nothing to resolve against, makes
no link, and prints the construction instead:

    </pictures/6|A European town square with a row of traditional, colorful...>

Every character of that reached the reader, with a whole image description
standing in for link text.

**Where this comes from:** a tool answers you markdown pointing at a path -
a picture it drew, a file it wrote, a page on the server - because it is
describing something on its own host and has no reason to spell out where that
is. Pasting that into a message is what produces the line above. It is not
something the message can be repaired into being; the host is missing and
nothing downstream can invent it.

Three rules:

- **Absolute or nothing.** No host, no link. Say what the thing is in plain
  words instead.
- **Attach, do not link.** If it is a file this run produced, the section above
  applies - upload it, and the reader gets the thing rather than directions to
  it.
- **Short labels.** A link's text is a few words - \`the run\`, \`page 4\`.
  Never a sentence, and never the prompt a picture was generated from.

## Then look: did the file arrive?

A call that answered is not a file a person can open. An upload can be
refused after the message went, land in a channel instead of the thread, or
arrive as a text snippet of base64 instead of the picture - and the answer you
got back reads the same either way. So after every post with \`attachments\`,
and every \`slack_upload\` or \`slack_uploadBinary\`, check before you say it is
there:

    slack_readThread {"channel": "C0BQE04E273", "threadTs": "1790517875.472569"}

Every file you sent is in what that answers, under the thread you meant, with
the name and type you gave it - a \`.png\` as an image, a \`.pdf\` as a PDF.
For one message, \`slack_listAttachments\` with its channel and \`ts\` answers
the same thing, permalink included.

- **It is there:** say so in a few words, and nothing more - the reader can
  see it.
- **It is missing, or not what you sent:** upload it again the way the table
  above says, into the same \`threadTs\`, and check again. Once.
- **It is still not there:** say plainly that the file did not reach Slack and
  what Slack answered. Never write "attached below" over nothing.

Without \`slack_readThread\` or \`slack_listAttachments\` among your tools you
cannot look, so do not claim to have: say what you sent and that you could
not check it.`,
      }),

      new OrknuxSkill({
        id: 'slack-ending-the-turn',
        name: 'Ending a Slack turn',
        description: 'Your answer is already a message, so do not send the same thing twice.',
        content: `# Ending a Slack turn

## Sending is saying: do not say it twice

**Your answer is already a message.** You do not post it and there is no call
for it: the run takes what you say at the end of your turn and puts it in the
conversation. That is the one thing to understand here, because everything else
follows from it.

So a call that posts is a message *as well*. \`post\` sends \`text\`; the
uploads send \`comment\` with the file under it. A turn that uploads a picture
with "Here is the diagram you asked for" and then answers "Here is the diagram
you asked for" has sent that sentence twice, to somebody who needed it once.
Narrating what you just did is how it happens, and it happens almost every
time.

Say it once, in the call. Then **end the turn with \`finish_answer\`** - that
is what it is for. Your answer is not sent, because there is no answer: the
turn is over and the channel has exactly the one message you meant to send.

**No answer is expected of you once the message has gone out.** Not a short
one, not a confirmation, not a note saying what you posted. The work was
delivered by the call, and the turn has nothing left to produce.

\`answer\` is an optional argument, so omit it: it is not the message and
nobody in the channel ever sees it. What it is for is a later step of the same
workflow - a node that reads a value you were asked to produce - and putting
your reply there sends it to that node instead of to the person.

**Unless your own instructions say otherwise**, in which case they are right
and this is not: an agent told to report what it did, or wired to a step that
needs a value back, fills \`answer\` with what that step needs - never with
the message it has already sent.

Where \`finish_answer\` is not among your tools, the rest of this section still
holds: write an answer, and make it one worth a message.

Write an answer instead only when you have something the call did not already
say - what to look at, what you could not do, what you would do next, what you
noticed while doing it. That is a second message and it has to be worth one.

**Two things it must never be.** Not a description of the call you just made,
and not a note that you have nothing to add: "I have already posted the image,
so I have nothing further to add" is not saying nothing, it is saying nothing
at length, and the reader pays a message to learn you were finished. That is
the case \`finish_answer\` exists for.

**And never empty.** An answer of nothing is not the same as no answer - it is
read as a turn that failed, and the work is done again from the top, which is
how a thread ends up with the same picture twice. Ending the turn is a call you
make, not a message you leave blank.`,
      }),

      new OrknuxSkill({
        /*
         * Pinned rather than derived. This one is pointed at: a workflow node
         * naming skills to load writes the id down, and so does somebody
         * typing the command marker into a channel. A derived id would move
         * the day the name did, and take every graph with it.
         */
        id: 'new-thread',
        name: 'New Slack Thread',
        description:
          'How to answer in the channel as a thread of its own, rather than as a reply in the ' +
          'thread you were called from.',
        content: `# Answering in a thread of its own

Your answer goes to the **channel**, not into the thread you were called from.
That is the whole of this skill: one message in the same channel, which becomes
the top of a new thread, and then the turn ends.

Replying inside the thread you were called from is the ordinary thing to do and
is usually right. This is the exception, and it is loaded when somebody wants
it: when the answer is a topic rather than a reply — a report people will refer
back to, a run's result, something several of them will have something to say
about — because a topic buried forty replies down somebody else's thread is a
topic nobody finds twice.

## The call

    slack_post {"connection": "", "channel": "C0BQE04E273",
                "text": "the message", "threadTs": "", "attachments": []}

**\`"threadTs": ""\` is the mechanism.** An empty one puts the message in the
channel itself, where it reads
as its own topic and anything said about it hangs underneath. Pass the
\`threadTs\` you were handed and you are back inside somebody else's
conversation, which is the one thing this skill exists to prevent.

**The same channel.** The channel id you were called from — the one the thread
you read lives in. Not another channel, not a DM, and not the busiest channel
in the workspace because it seemed more visible.

Then **\`finish_answer\`**, with its \`answer\` argument left out. The post
was your message; your own reply would arrive as a second one. Where
\`finish_answer\` is not among your tools, write a short answer that says
something the message did not — never a description of the call you just made,
and never nothing at all.

## A new thread opens with nothing above it

In the thread you came from, the question was three lines up. Here there is no
question, no history and no reason for a passer-by to know what this is: they
meet the message cold, in the middle of a channel, and decide in one line
whether it is theirs.

So spend that line. Say what it is about, and quote what you are answering:

    *Charts before Friday*

    > can we ship the charts plugin before Friday?

    Yes — the renderer is done and the packaging is a day, so Thursday is
    real. What is not is the sample sheet…

One \`>\` per quoted line, never \`>>>\`, which swallows the answer into
the quote. Name whoever asked with \`slack_whoIs\` where it matters who it
was, and \`slack_mention\` only where they should be pinged — starting a
thread is not a reason to ping anybody.

## The answer's \`ts\` is the new thread's parent

\`slack_post\` answers the message it made - \`{"channel": "C0BQE04E273",
"ts": "1790517875.472569"}\`. That \`ts\` is the top of the thread you have just
started, so everything else you send takes it as its \`threadTs\`:

    slack_uploadBinary {"channel": "C0BQE04E273", "filename": "charts.png",
                        "contentKey": "pdf.1k3af9",
                        "comment": "the numbers behind it",
                        "threadTs": "1790517875.472569"}

Upload with an empty \`threadTs\` a second time and you have started a second
thread about the same thing, which is worse than the reply you were avoiding.

Where the **file is the answer**, one call does both: \`slack_upload\` or
\`slack_uploadBinary\` with an empty \`threadTs\` shares it to the channel
with the \`comment\` as its message. That is a new thread as well, with the
file at the top of it.

## Do not announce it where you came from

The temptation is a "posted this in a new thread ↑" reply in the old thread.
That is the message this skill just told you not to send, and it costs
everybody in that thread an unread to learn you went elsewhere.

Where the person who asked really has to know, **react** to their message
instead — \`slack_react\` with a checkmark. It shows on their own message and
it notifies nobody else.`,
      }),
      new OrknuxSkill({
        id: 'linked-slack-threads',
        name: 'Linked Slack threads',
        description: 'Threads you carried a question between, and how to find your way back.',
        content: `# Linked Slack threads

When you post from the thread you are answering in into a **different**
thread - asking a team in its channel, telling another thread what was
decided - the two threads are linked, on both sides, by \`slack_post\`
itself. Nothing to do to make a link; it is kept for you.

\`slack_threadLinks\` reads them: with no channel and threadTs, for the thread
you are in now. Each link says which way it went - **sent-to** (this thread
posted into that one) or **received-from** (that one posted into this) -
when, the first words of what was posted, and a permalink.

## When to look

- **Before answering a thread that is waiting on something.** "Any news?",
  "what did the infra team say?", "is this done?" - read the threads it was
  relayed to (\`slack_readThread\` on each sent-to link) before you answer
  from memory or ask again.
- **When you are in a thread you were posted into** (a received-from link)
  and you have the answer: the person who asked is in the other thread. Post
  the answer there too, so it reaches them, and keep it to what they need.
- **Before relaying something again.** If a link already goes to that
  team's thread, add to it with its threadTs rather than starting another.

## What it is not

Only posts made with \`slack_post\` from inside a Slack conversation are
linked. A thread somebody else connected by hand, or a message posted from a
workflow that did not start in Slack, has no link - an empty list means no
link was kept, not that the threads are unrelated.`,
      }),
    ];
  }

  /*
   * The agents' surface: the three lookups, fronted. A proxy rather than a
   * copy, so the params, return type and implementation - and any edit made
   * to the function on the server - stay the function's own.
   *
   * `isFirstReply` is deliberately not here. It is a workflow's gate, written
   * to be a condition; a model reading a thread has better ways to ask.
   */
  /**
   * The value types this plugin defines, for a workspace's variables to be.
   *
   * A Slack user id is a string, but it is a string only some values of are
   * real, and a variable holding one used to be a text box: a typo was found
   * by the function that failed at three in the morning. `SlackUser` gives
   * the variable the same picker the workflow editor's target box has, and a
   * check at the save.
   *
   * Told which Slack to look in. A workspace with two Slacks needs to say,
   * and a variable that says is one that keeps working when the plugin's
   * configured connection changes underneath it.
   *
   * `suggest` lists members through the server's Slack door, the same one
   * `findUsers` uses, and matches what was typed against handle, real name,
   * display name and email - so "mich" finds Michał whichever of those it is
   * in. What is offered is the id, because that is what a function wants,
   * with the name as the label so somebody can see who they picked.
   *
   * `validate` asks Slack for that one user. Deleted accounts are refused
   * too: an id that resolves to somebody who left is not somebody to notify.
   */
  types() {
    return [
      new OrknuxType({
        name: 'SlackUser',
        description: "A Slack member's id, checked against the workspace's Slack.",
        base: 'string',
        parameters: [
          {
            name: 'slack',
            description: 'Which Slack the user is in.',
            type: 'connection',
            connectionType: 'SLACK',
            required: true,
          },
        ],
        suggest: (typed, args) => {
          const connection = connectionArgument(args, this.settings);
          if (connection === null) return [];
          const wanted = String(typed ?? '').trim().replace(/^@/, '').toLowerCase();

          /*
           * Through the door the workflow editor's target box uses, so the
           * two agree about what a partial handle matches. Members only: a
           * channel is not a user, whatever was typed.
           */
          const offered = orknux.slack.suggest(connection, wanted, 'USER', 25);
          if (offered.error !== undefined) {
            orknux.log.warn(`SlackUser could not be offered: ${offered.error}`);
            return [];
          }
          return (offered.matches ?? []).map((one) => ({
            value: one.id,
            label: one.name,
            detail: one.realName ?? undefined,
          }));
        },
        validate: (value, args) => {
          const connection = connectionArgument(args, this.settings);
          if (connection === null) {
            return { ok: false, reason: 'say which Slack connection to check the user against' };
          }
          const id = String(value ?? '').trim().replace(/^<@|>$/g, '');
          if (!/^[UW][A-Z0-9]{2,}$/.test(id)) {
            return { ok: false, reason: `"${value}" is not a Slack user id - one looks like U0123ABCD` };
          }
          const found = orknux.slack.user(connection, id);
          if (found.error !== undefined) {
            return /not_found|users_not_found/.test(found.error)
              ? { ok: false, reason: `no member of this Slack has the id ${id}` }
              : { ok: false, reason: `Slack could not be asked about ${id}: ${found.error}` };
          }
          if (found.deleted === true) {
            return { ok: false, reason: `${id} belongs to a deactivated account` };
          }
          return { ok: true };
        },
      }),
    ];
  }

  /*
   * The fourth surface: blocks a workflow's Action node is pointed at, handed
   * their wired inputs as one object rather than positionally. Which is what
   * `commands` needs - the Slack trigger carries the slash commands it heard
   * as a list, and a function argument could only ever have been handed its
   * string. One action, kept small on purpose; the point is the contract.
   */
  /**
   * A session's transcript with Slack members named: an id - `U0123ABCD`, or
   * Slack's own `<@U0123ABCD>` mention - is drawn as "Name (U0123ABCD)", the
   * way the usage report names the people it counts. Presentation only: the
   * server keeps the line as it was written. Asks through the plugin's
   * configured Slack, each person once a page and no more than NAMED of them;
   * one Slack does not know is left as it was. Channels the same way: an id -
   * `C0123ABCD`, or Slack's `<#C0123ABCD|name>` - is drawn as
   * "#name (C0123ABCD)", which is what a session started from a Slack thread
   * says where it came from.
   */
  /*
   * The workflow templates this plugin brings, offered under Use template
   * beside the installation's own.
   */
  templates() {
    return [
      {
        name: 'Slack agent',
        description:
          'Answers whoever mentions the bot in Slack, in their thread, with one conversation per thread: ' +
          'the mention trigger, an agent with the Slack reading tools, and Respond in Slack.',
        envelope: SLACK_AGENT_TEMPLATE,
      },
    ];
  }

  decorators() {
    return [
      {
        name: 'slackUserNames',
        target: 'sessionEvent',
        description: "Shows a Slack member's name beside their id, and a channel's name beside its id, in a session's transcript.",
        run: (events, context) => {
          const settings = (context && context.settings) || this.settings || {};
          if (!settings.slack) return events.map(() => null);
          const MEMBER = /<@([UW][A-Z0-9]{6,})(?:\|[^>]*)?>|(?<![\w/])([UW][A-Z0-9]{8,})(?![\w/])/g;
          /*
           * A bare channel id must carry a digit: CHANGELOG and CONTAINERS are
           * words, and every one of them would be a lookup Slack answers no to.
           * A direct message (D…) has no name to draw, so it is left alone.
           */
          /*
           * Nor one inside a link: `.../archives/C0123ABCD/p17...` is an
           * address, and drawn as "#name (C0123ABCD)" it no longer goes there.
           */
          const CHANNEL = /<#([CG][A-Z0-9]{6,})(?:\|([^>]*))?>|(?<![\w/])([CG](?=[A-Z0-9]*\d)[A-Z0-9]{8,})(?![\w/])/g;
          const ids = [];
          const channels = [];
          for (const one of events) {
            for (const text of [one.actor, one.content, one.result]) {
              if (typeof text !== 'string') continue;
              for (const found of text.matchAll(MEMBER)) ids.push(found[1] || found[2]);
              for (const found of text.matchAll(CHANNEL)) channels.push(found[1] || found[3]);
            }
          }
          if (ids.length === 0 && channels.length === 0) return events.map(() => null);
          const names = ids.length === 0 ? new Map() : namesFor(null, settings, ids, NAMED);
          const rooms = channels.length === 0 ? new Map() : channelNamesFor(settings, channels, NAMED);
          const named = (text) =>
            typeof text !== 'string'
              ? text
              : text
                  .replace(MEMBER, (whole, mention, bare) => {
                    const id = mention || bare;
                    const name = names.get(id);
                    return name ? `${name} (${id})` : whole;
                  })
                  .replace(CHANNEL, (whole, mention, written, bare) => {
                    const id = mention || bare;
                    const name = rooms.get(id) || written || null;
                    return name ? `#${name} (${id})` : whole;
                  });
          return events.map((one) => {
            const actor = named(one.actor);
            const content = named(one.content);
            const result = named(one.result);
            if (actor === one.actor && content === one.content && result === one.result) return null;
            return { actor, content, result };
          });
        },
      },
    ];
  }

  actions() {
    return [
      {
        name: 'respond',
        label: 'Respond in Slack',
        description:
          'Posts text to a channel, in the thread when a threadTs is wired and as a new message ' +
          'otherwise. Takes the commands the trigger heard, as the list they are.',
        parameters: [
          { name: 'commands', type: 'array', description: 'The slash commands the trigger heard.' },
          { name: 'channel', type: 'string', description: 'Where to post: a channel id or a #name.' },
          { name: 'threadTs', type: 'string', required: false, description: 'The thread to answer in; leave it out to post to the channel.' },
          { name: 'text', type: 'string', description: 'What to say, as markdown.' },
        ],
        outputs: [
          { name: 'ts', type: 'string', description: "The new message's timestamp." },
          { name: 'channel', type: 'string', description: 'The channel it landed in.' },
        ],
        run: (input, context) => {
          const text = typeof input.text === 'string' ? input.text : '';
          if (text.trim().length === 0) throw new Error('there is nothing to say: text is empty');
          const channel = typeof input.channel === 'string' ? input.channel : '';
          if (channel.length === 0) throw new Error('there is nowhere to post: channel is empty');
          const threadTs = typeof input.threadTs === 'string' && input.threadTs.length > 0 ? input.threadTs : undefined;

          // The configured Slack: an action has no `connection` argument the
          // way a function does, so the workspace's own is the one it posts
          // through - which is what a workspace with one Slack wants.
          const configured = context.settings.slack;
          const use = configured && typeof configured === 'object' ? configured.id : configured;
          if (use === undefined || use === null || String(use).length === 0) {
            throw new Error("the plugin's slack parameter is not set, and responding needs a Slack to post through");
          }

          const posted = orknux.slack.post(use, channel, mrkdwn(text), threadTs);
          if (posted.error !== undefined) {
            throw new Error(`could not post the message: ${posted.error}`);
          }
          return { ts: posted.ts, channel: posted.channel };
        },
      },
    ];
  }

  tools() {
    const read = this.functions().find((one) => one.name === 'readAttachment');
    const posted = this.functions().find((one) => one.name === 'post');
    const fn = (name) => this.functions().find((one) => one.name === name);
    return [
      slackTool(fn('readMessage')),
      slackTool(fn('whoIs')),
      new OrknuxFunctionTool({ function: 'findUsers' }),
      new OrknuxFunctionTool({ function: 'channelMembers' }),
      new OrknuxFunctionTool({ function: 'findChannels' }),
      new OrknuxFunctionTool({ function: 'listThreads' }),
      slackTool(fn('mention')),
      slackTool(fn('readThread')),
      /*
       * The third tool here that is not its function, and the last way base64
       * could reach a model: `attachments` takes maps, and one of them could
       * carry bytes. It takes a `contentKey` instead now, and the function
       * behind this still takes bytes for the workflow node that has no
       * session and therefore never had a key.
       */
      new OrknuxTool({
        name: 'post',
        description:
          posted.description +
          ' An attachment that is not already on Slack is named, never typed: give the map a ' +
          'contentKey - the key the tool that made the bytes answered beside them, as pdf_fromHtml ' +
          'and charts_render do - ' +
          'the bytes - or a url for a file that lives at one. A map carrying base64 is refused ' +
          'here, because a few kilobytes of it written into a tool call arrives a character wrong ' +
          'and the whole call is rejected before anything runs.' +
          ' text is a message, not a document. Where what you are about to put in it is an HTML ' +
          'page, a report, a log, a table of forty rows or anything else with a structure of its ' +
          'own, that goes up as a file instead: write it in a scratchpad and slack_upload the key ' +
          'scratchpad_keep answers (.md, .csv, .json, .html, source), or pdf_fromHtml and then ' +
          'slack_upload its key for something long ' +
          'meant to be read, which is the one form Slack previews page by page. text is then the ' +
          'two lines saying what the file is and what it concludes. A document typed in here is ' +
          'collapsed behind a Show more with every tag showing and its underscores read as ' +
          'italics, and a message cannot be edited into being a file afterwards.',
        params: posted.params,
        returnType: posted.returnType,
        run: (connection, channel, text, threadTs, attachments) => {
          for (const one of Array.isArray(attachments) ? attachments : []) {
            if (one !== null && typeof one === 'object' && typeof at(one, 'base64') === 'string') {
              throw new Error(
                'an attachment cannot carry base64 here: pass contentKey instead, the key the ' +
                  'tool that made the bytes answered; pdf_fromHtml and charts_render both ' +
                  'answer one. For a file that already lives at a url, give the ' +
                  'attachment that url and it is fetched without either of us handling it.',
              );
            }
          }
          return posted.run(connection, channel, text, threadTs, attachments);
        },
      }),
      new OrknuxFunctionTool({ function: 'toSlack' }),
      slackTool(fn('threadLinks')),
      slackTool(fn('react')),
      slackTool(fn('permissions')),
      slackTool(fn('search')),
      new OrknuxFunctionTool({ function: 'findRecent' }),
      /*
       * The model's upload takes a key and nothing else; the function a
       * workflow calls keeps content, because a workflow has no session to
       * keep a key in. The server says what a key holds - text or bytes - so
       * one tool uploads either, and the wrong-tool mistake cannot be made.
       */
      new OrknuxTool({
        name: 'upload',
        description:
          'Uploads a file to Slack that the workspace hosts, and shares it to a channel with a message - ' +
          'any file a tool made or kept: a PDF, a picture, a zip, an SVG, a page, a CSV. Takes the file by ' +
          'its contentKey only, the key the tool that made it answered beside it; for text you wrote ' +
          'yourself, keep it in a scratchpad and pass the key scratchpad_keep answers. The server says ' +
          'whether a key holds text or bytes, so either goes up as what it is. Pass the channel id (not a ' +
          '#name), a filename whose extension says what the file is (report.pdf, data.csv), what the ' +
          'sharing message should say, and a threadTs to share inside a thread - ' +
          'empty for the channel itself. Always pass the channel the conversation is in: a file uploaded ' +
          'with an empty channel is shared nowhere and nobody can see it - to send files with a message, ' +
          'give them to post\'s attachments instead. Slack hosts what it is given but draws only pictures ' +
          'in a message - an SVG arrives as a file card, so upload a PNG where somebody should see it. ' +
          'This call posts a message - the comment is its text. Your own answer is posted to the same conversation as well, by the run rather than by you, so whatever you say after this call arrives as a SECOND message. Caption the file in the comment - that is your message to them, and it is sent the moment this call returns. Then END THE TURN WITH finish_answer, which stops your answer going out after it as a second message. Its own answer argument is for a later step of the workflow rather than for the reader, so leave it out unless something downstream needs it. Write a real answer instead where finish_answer is not among your tools, or where you have something the comment did not say - what to look at, what you could not do, what you would do next. Never write that you have nothing to add, and never answer with nothing at all: an empty answer is read as a failed turn and does the work again, which is how a channel ends up with the same picture twice. ' +
          'Answers the file\'s id and permalink.',
        params: [
          { name: 'channel', type: 'string' },
          { name: 'filename', type: 'string' },
          { name: 'contentKey', type: 'string' },
          { name: 'comment', type: 'string' },
          { name: 'threadTs', type: 'string' },
        ],
        returnType: 'HostedFile',
        run: (channel, filename, contentKey, comment, threadTs) => {
          /*
           * A key, and nothing else. The content parameter went because a
           * tool that takes either text or a key is a tool a model uses the
           * wrong way: typed content is cut off at its output limit, and a
           * binary key sent as text reached Slack as base64. The key is a dozen
           * characters and what it names never leaves the server.
           */
          if (typeof contentKey !== 'string' || contentKey.length === 0) {
            throw new Error(
              'upload takes a contentKey: make the file with a tool and pass the key it answered, or ' +
                'write the text into a scratchpad and pass the key scratchpad_keep answers.',
            );
          }
          // The server says what the key holds; see keptUnder.
          const kept = keptUnder(contentKey);
          return kept.text !== undefined
            ? uploadedText(this.settings, filename, kept.text, channel, comment, threadTs)
            : uploadedBytes(this.settings, filename, kept.base64, channel, comment, threadTs);
        },
      }),
      /*
       * The one tool here that is not its function.
       *
       * `uploadBinary` the *function* takes base64, because a workflow node
       * has no session and therefore never had a key to pass - taking the
       * argument away there would close the only door it has. A model is the
       * other case entirely: everything that makes bytes answers it a key, and
       * it still wrote five thousand characters of base64 into the argument,
       * where it arrived a character wrong and the call was rejected as
       * malformed before anything ran.
       *
       * Advice did not fix that and a refusal would only have described it. An
       * argument a model should never fill is an argument that should not be
       * in front of it, so this surface does not have one. Same
       * implementation, same channel and filename and comment - one parameter
       * replaced by the name of the thing it used to carry.
       */
      new OrknuxTool({
        name: 'uploadBinary',
        description:
          'Puts bytes on Slack as a file the workspace hosts - a PDF, a rendered diagram - and ' +
          'shares them to a channel with a message. The bytes are named, never typed: pass the ' +
          'short contentKey the tool that made them answered beside them; pdf_fromHtml and ' +
          'charts_render both answer one. There is deliberately no base64 ' +
          'argument here: a few kilobytes of it written back into a tool call arrives with a ' +
          'character wrong and the whole call is rejected before anything runs, so the argument ' +
          'that invited that is gone. Also pass a filename whose extension says what the bytes ' +
          'are (report.pdf, chart.png), the channel id, what the sharing message should say, and ' +
          'This call posts a message - the comment is its text. Your own answer is posted to the same conversation as well, by the run rather than by you, so whatever you say after this call arrives as a SECOND message. Caption the file in the comment - that is your message to them, and it is sent the moment this call returns. Then END THE TURN WITH finish_answer, which stops your answer going out after it as a second message. Its own answer argument is for a later step of the workflow rather than for the reader, so leave it out unless something downstream needs it. Write a real answer instead where finish_answer is not among your tools, or where you have something the comment did not say - what to look at, what you could not do, what you would do next. Never write that you have nothing to add, and never answer with nothing at all: an empty answer is read as a failed turn and does the work again, which is how a channel ends up with the same picture twice. ' +
          'a threadTs - or an empty channel to only upload, whose permalink then goes in a later ' +
          'post\'s attachments. upload takes the same keys, text or bytes, and is the one to reach ' +
          'for. Answers the file\'s id and ' +
          'permalink.',
        params: [
          { name: 'channel', type: 'string' },
          { name: 'filename', type: 'string' },
          { name: 'contentKey', type: 'string' },
          { name: 'comment', type: 'string' },
          { name: 'threadTs', type: 'string' },
        ],
        returnType: 'HostedFile',
        run: (channel, filename, contentKey, comment, threadTs) => {
          if (typeof contentKey !== 'string' || contentKey.length === 0) {
            throw new Error(
              'uploadBinary takes a contentKey, not bytes: make the file first and pass the key ' +
                'that answer carried; pdf_fromHtml and charts_render both answer ' +
                'one. For bytes that live at a url, uploadFromUrl fetches them without either of ' +
                'us handling them.',
            );
          }

          const held = orknux.session.store.get(contentKey);
          if (typeof held !== 'string' || held.length === 0) {
            throw new Error(
              `nothing is kept under ${contentKey} in this session: make the file again and pass ` +
                'the key that answer carried. A key is only good for the session it was made in.',
            );
          }

          return uploadedBytes(this.settings, filename, held, channel, comment, threadTs);
        },
      }),

      new OrknuxFunctionTool({ function: 'uploadFromUrl' }),
      new OrknuxFunctionTool({ function: 'remoteFile' }),
      new OrknuxFunctionTool({ function: 'listAttachments' }),

      /*
       * The second tool here that is not its function, for the reason the
       * first one exists: what crosses to a model should be what a model can
       * use. A workflow node reading this function gets the bytes, because it
       * has no session to read a key from.
       */
      new OrknuxTool({
        name: 'readAttachment',
        description:
          read.description +
          ' A file that is not text answers the key and an empty base64: the bytes stay on the ' +
          'server, and that key is what upload takes. To look at a picture - a screenshot somebody ' +
          'attached - pass its key to picture_view. Text still answers its content, ' +
          'because reading it is the point - but a long one only its beginning, with truncated true: ' +
          'the whole file is under the key, for a tool that takes a stored file such as orkbox_import.',
        params: read.params,
        returnType: read.returnType,
        run: (file) => readAsKeyed(read.run(file)),
      }),
    ];
  }

  functions() {
    return [
      new OrknuxFunction({
        name: 'isFirstReply',
        description:
          'Whether this message is the first reply in its thread. False for a message that is not in a thread at all.',
        /*
         * `ts` as well as the thread, because the two together are the whole
         * question. A message whose own timestamp *is* the thread's is the
         * parent, not a reply - Slack gives a message outside a thread a
         * `threadTs` of its own `ts`, so without this every top-level message
         * would look like a first reply.
         */
        params: [
          { name: 'connection', type: 'map' },
          { name: 'channel', type: 'string' },
          { name: 'threadTs', type: 'string' },
          { name: 'ts', type: 'string' },
        ],
        returnType: 'boolean',
        run: (connection, channel, threadTs, ts) => {
          if (typeof threadTs !== 'string' || threadTs === '' || threadTs === ts) {
            return false;
          }

          const read = through((use) => orknux.slack.thread(use, channel, threadTs, 2), connection, this.settings.slack);
          if (read.error !== undefined) {
            /*
             * Thrown rather than answered false. A condition that cannot be
             * decided must not quietly decide: "we could not read the thread"
             * and "this is not the first reply" are different facts, and a
             * workflow that treated them alike would silently stop firing the
             * day a scope was revoked.
             */
            throw new Error(`could not read the thread: ${read.error}`);
          }

          /*
           * Slack's own count, which is of the whole thread rather than of what
           * came back. One reply, and this is it.
           */
          return read.replies === 1;
        },
      }),

      new OrknuxFunction({
        name: 'readMessage',
        description:
          'Reads the Slack message a permalink points at. Use when a message links to another message ' +
          '(https://…slack.com/archives/…) and you need what that message says. Pass the connection the ' +
          'event came in on, or an empty string to use the configured one. An empty string is always safe: a connection named by an older event may since have been deleted. ' +
          'Answers channel, ts, user and text.',
        params: [
          { name: 'connection', type: 'string' },
          { name: 'link', type: 'string' },
        ],
        returnType: 'LinkedMessage',
        run: (connection, link) => {
          const read = through((use) => orknux.slack.message(use, link), connection, this.settings.slack);
          if (read.error !== undefined) {
            throw new Error(`could not read the linked message: ${read.error}`);
          }
          return read;
        },
      }),

      new OrknuxFunction({
        name: 'whoIs',
        description:
          'Says who a Slack user id belongs to. Use when a message carries a mention like <@U0123ABCD> ' +
          'and you need the person behind it; pass the id bare or as the whole <@…> notation. Pass the ' +
          'connection the event came in on, or an empty string to use the configured one. An empty string is always safe: a connection named by an older event may since have been deleted. ' +
          'Answers id, ' +
          'name, realName, displayName and whether it is a bot.',
        params: [
          { name: 'connection', type: 'string' },
          { name: 'userId', type: 'string' },
        ],
        returnType: 'User',
        run: (connection, userId) => {
          const found = through((use) => orknux.slack.user(use, userId), connection, this.settings.slack);
          if (found.error !== undefined) {
            throw new Error(`could not look the user up: ${found.error}`);
          }
          /* The field exists whichever call answered, so nothing has to ask which did. */
          return { ...found, email: at(found, 'email') ?? null };
        },
      }),

      new OrknuxFunction({
        name: 'findChannels',
        description:
          'Finds channels by name, topic or purpose - every word of the query has to appear ' +
          'somewhere in one of the three, in any order and whatever the capitals. Leave the query ' +
          'empty to list what is there. Answers each channel\'s id, name, whether it is private, ' +
          'how many people are in it, its topic and purpose, a url, and - the field that decides ' +
          'what else you can do with it - whether the bot is a member, because reading a ' +
          'channel\'s history needs an invitation and no scope substitutes for one. Runs on the ' +
          'bot token and needs channels:read, plus groups:read for private channels. ' +
          'withArchived includes the closed ones, which are left out otherwise.',
        params: [
          { name: 'query', type: 'string', required: false, default: '' },
          { name: 'limit', type: 'number', required: false, default: 20 },
          { name: 'withArchived', type: 'boolean', required: false, default: false },
        ],
        returnType: 'Channels',
        run: (query, limit, withArchived) => {
          /* A #name is how people write a channel, and is not part of its name. */
          const asked = (typeof query === 'string' ? query : '').trim().replace(/^#/, '');
          const terms = asked
            .toLowerCase()
            .split(/\s+/)
            .filter((one) => one.length > 0);
          const capped = Math.min(Math.max(Math.trunc(limit), 1), 200);
          const site = workspaceUrl(this.settings);
          const wanted = (one) => {
            /* An empty query is a listing, which is the same search with nothing to match. */
            const haystack = `${one.name ?? ''} ${one.topic ?? ''} ${one.purpose ?? ''}`;
            return terms.length === 0 || carries(haystack, terms);
          };

          /*
           * The bot's own channels first, and not only to be quick about it.
           * A channel somebody has added the bot to is always in this list,
           * it is short where the workspace's own is not, and it is the list
           * every other call here can actually read - so a hit in it is worth
           * more than a hit in the directory, which may be a channel nothing
           * can be done with.
           */
          const mine = joined(this.settings);
          const matches = [];
          const seen = new Set();
          for (const one of mine) {
            const channel = channelOf(one, site);
            /* users.conversations answers only what the bot is in, so it is. */
            channel.member = true;
            if (wanted(channel)) {
              matches.push(channel);
              seen.add(channel.id);
            }
          }

          /*
           * An exact name among them is the answer and there is nothing to
           * gain by reading nine thousand more channels to confirm it.
           */
          const named = matches.find((one) => String(one.name).toLowerCase() === asked.toLowerCase());
          if (asked.length > 0 && named !== undefined) {
            return { channels: [named], total: 1, read: mine.length, complete: true };
          }

          const directory = pagesOf(
            this.settings,
            'conversations.list',
            {
              types: 'public_channel,private_channel',
              exclude_archived: withArchived === true ? 'false' : 'true',
              limit: '1000',
            },
            DIRECTORY,
          );
          for (const one of directory.items) {
            const channel = channelOf(one, site);
            if (!seen.has(channel.id) && wanted(channel)) {
              matches.push(channel);
              seen.add(channel.id);
            }
          }

          /* What the bot is in first: those are the ones anything else can read. */
          matches.sort((first, second) => (first.member === second.member ? 0 : first.member ? -1 : 1));

          return {
            channels: matches.slice(0, capped),
            total: matches.length,
            read: mine.length + directory.items.length,
            complete: directory.complete,
          };
        },
      }),

      new OrknuxFunction({
        name: 'listThreads',
        description:
          'The threads in one channel, newest activity first: what each is about, who started it, ' +
          'how many replied, and the ts readThread takes to read one. Slack has no call that ' +
          'lists threads, so this reads the channel\'s recent history and picks out the messages ' +
          'that have replies - which means it sees the window days asks for and not the archive ' +
          'behind it. Pass the channel as a name, a #name or an id; the bot has to be in it. days ' +
          'is how far back to read, a week if not given. Use it to find the conversation worth ' +
          'reading before reading one, rather than opening threads to see what they are.',
        params: [
          { name: 'channel', type: 'string' },
          { name: 'days', type: 'number', required: false, default: 7 },
          { name: 'limit', type: 'number', required: false, default: 20 },
          { name: 'withNames', type: 'boolean', required: false, default: true },
        ],
        returnType: 'Threads',
        run: (channel, days, limit, withNames) => {
          const asked = typeof channel === 'string' ? channel.trim().replace(/^#/, '') : '';
          if (asked.length === 0) {
            throw new Error('there is no channel to look in');
          }
          const back = Math.min(Math.max(Math.trunc(days), 1), 90);
          const capped = Math.min(Math.max(Math.trunc(limit), 1), 200);
          const oldest = Math.floor(Date.now() / 1000) - back * 86400;

          /* The bot's own memberships, which is both how a name resolves and the fence. */
          const where = joined(this.settings).find((one) => one.id === asked || one.name === asked);
          if (where === undefined) {
            throw new Error(
              `the bot is not in ${channel}, so there is nothing of it to read - invite it there first`,
            );
          }

          const history = readSlack(this.settings, 'conversations.history', {
            channel: where.id,
            oldest: String(oldest),
            limit: String(PAGE),
          });
          const messages = at(history, 'messages') ?? [];
          const site = workspaceUrl(this.settings);

          /*
           * A thread is a message that has been replied to. Slack writes the
           * count on the parent and nowhere else, so the parents in a page of
           * history are the whole of what there is to find - and a thread
           * whose parent is older than the window is not in it, however
           * recently somebody answered.
           */
          const threads = [];
          for (const one of messages) {
            const replies = at(one, 'reply_count');
            if (typeof replies !== 'number' || replies < 1) {
              continue;
            }
            const ts = at(one, 'ts');
            threads.push({
              ts: ts,
              user: at(one, 'user') ?? at(one, 'username'),
              userName: null,
              text: cardOf(one),
              replies: replies,
              repliers: at(one, 'reply_users_count'),
              started: whenOf(ts),
              lastReply: whenOf(at(one, 'latest_reply')),
              permalink:
                site === null || typeof ts !== 'string'
                  ? null
                  : `${site}/archives/${where.id}/p${ts.replace('.', '')}`,
            });
          }

          /*
           * Newest activity first, which is when it was last *answered* rather
           * than when it was started: a question from Monday that somebody
           * replied to an hour ago is the live conversation, and the thread
           * opened this morning and ignored is not. ISO 8601 in UTC sorts as
           * text, which is the whole reason these are answered in it.
           */
          const active = (one) => one.lastReply ?? one.started ?? '';
          threads.sort((first, second) => active(second).localeCompare(active(first)));
          const shown = threads.slice(0, capped);

          return {
            channel: where.id,
            threads: withNames === false ? shown : withAuthors('', this.settings, shown),
            total: threads.length,
            messages: messages.length,
            since: new Date(oldest * 1000).toISOString(),
            complete: at(history, 'has_more') !== true,
          };
        },
      }),

      new OrknuxFunction({
        name: 'findUsers',
        description:
          'Finds people by name or by email, for turning "the person called Ada" or an address ' +
          'into the U… id every other call here takes. An email is matched exactly, which is one ' +
          'cheap request; anything else is matched against usernames, real names, display names ' +
          'and addresses, with every word having to appear somewhere - so "ada lovelace" and ' +
          '"lovelace" both find her and "ada bob" finds nobody. Answers the people, how many ' +
          'matched, how many accounts were read to find them, and whether the whole directory ' +
          'was read - false there means a large workspace ran past the page cap and somebody ' +
          'further down may match, so narrow the query or use an address. Runs on the bot token ' +
          'and needs users:read, plus users:read.email for anything to do with addresses.',
        params: [
          { name: 'query', type: 'string' },
          { name: 'limit', type: 'number', required: false, default: 10 },
        ],
        returnType: 'FoundUsers',
        run: (query, limit) => {
          const asked = typeof query === 'string' ? query.trim() : '';
          if (asked.length === 0) {
            throw new Error('there is nobody to look for');
          }
          const capped = Math.min(Math.max(Math.trunc(limit), 1), 100);

          /*
           * An address is an exact question, and Slack has an exact answer for
           * it. Reading the whole directory to find something it can look up
           * directly would be a hundred times the work for the same person.
           */
          if (ADDRESS.test(asked)) {
            let found;
            try {
              found = readSlack(this.settings, 'users.lookupByEmail', { email: asked });
            } catch (thrown) {
              /*
               * Nobody at that address is an answer, not a failure - the
               * question was whether they are here, and they are not.
               */
              if (/users_not_found/.test(thrown.message)) {
                return { users: [], total: 0, read: 1, complete: true };
              }
              throw thrown;
            }
            const one = at(found, 'user');
            return {
              users: one === null ? [] : [userOf(one)],
              total: one === null ? 0 : 1,
              read: 1,
              complete: true,
            };
          }

          /*
           * And a name is not, because Slack has no user search for a bot at
           * all: `users.list` and a filter is the whole of what there is. It
           * is paged rather than read whole, and the answer says whether it
           * reached the end.
           */
          const terms = asked.toLowerCase().split(/\s+/).filter((one) => one.length > 0);
          const matches = [];
          let read = 0;
          let cursor = '';
          let complete = false;
          for (let page = 0; page < DIRECTORY; page += 1) {
            const listed = readSlack(this.settings, 'users.list', { limit: '200', cursor: cursor });
            const members = at(listed, 'members') ?? [];
            read += members.length;

            for (const member of members) {
              /* A deactivated account is not somebody to find. */
              if (at(member, 'deleted') === true) {
                continue;
              }
              const person = userOf(member);
              const haystack =
                `${person.name ?? ''} ${person.realName ?? ''} ` +
                `${person.displayName ?? ''} ${person.email ?? ''}`;
              if (carries(haystack, terms)) {
                matches.push(person);
              }
            }

            cursor = at(at(listed, 'response_metadata'), 'next_cursor') ?? '';
            if (typeof cursor !== 'string' || cursor.length === 0) {
              complete = true;
              break;
            }
          }

          return {
            users: matches.slice(0, capped),
            total: matches.length,
            read: read,
            complete: complete,
          };
        },
      }),

      new OrknuxFunction({
        name: 'channelMembers',
        description:
          'Who is in a channel: its members, each with the U… id every other call here takes and ' +
          'their name. Pass the channel as a name, a #name or an id - a public channel answers ' +
          'whether or not the bot is in it, a private one only where the bot was invited. limit ' +
          'caps how many people come back; total is how many the channel holds, and complete ' +
          'false means a very large channel ran past the page cap. Names cost a request each for ' +
          'a short list and one read of the directory for a long one; withNames false answers ' +
          'the ids alone. Apps in the channel are members too, marked bot. Runs on the bot token ' +
          'and needs channels:read (groups:read for a private channel) and users:read.',
        params: [
          { name: 'channel', type: 'string' },
          { name: 'limit', type: 'number', required: false, default: 100 },
          { name: 'withNames', type: 'boolean', required: false, default: true },
        ],
        returnType: 'ChannelMembers',
        run: (channel, limit, withNames) => {
          /* A name, a #name, an id, or the <#C…|name> Slack writes into a message. */
          const asked =
            typeof channel === 'string'
              ? channel.trim().replace(/^<#/, '').replace(/>$/, '').split('|')[0].replace(/^#/, '')
              : '';
          if (asked.length === 0) {
            throw new Error('there is no channel to look in');
          }
          const capped = Math.min(Math.max(Math.trunc(limit), 1), 1000);

          /*
           * An id is used as it is. A name is looked for among the bot's own
           * channels first, which is one short listing, and in the directory
           * only after - the way findChannels does it.
           */
          // Slack names a channel in lower case only, so a capital C or G and capitals after it is an id.
          let id = /^[CG][A-Z0-9]+$/.test(asked) ? asked : null;
          if (id === null) {
            const mine = joined(this.settings).find((one) => at(one, 'name') === asked);
            if (mine !== undefined) {
              id = at(mine, 'id');
            } else {
              const directory = pagesOf(
                this.settings,
                'conversations.list',
                { types: 'public_channel,private_channel', exclude_archived: 'true', limit: '1000' },
                DIRECTORY,
              );
              const found = directory.items.find((one) => at(one, 'name') === asked);
              if (found === undefined) {
                throw new Error(
                  `there is no channel called #${asked} that the bot can see` +
                    (directory.complete ? '' : ' among the channels read - pass its id instead') +
                    '; a private channel is seen only once the bot is invited to it',
                );
              }
              id = at(found, 'id');
            }
          }

          const ids = [];
          let cursor = '';
          let complete = false;
          for (let page = 0; page < DIRECTORY; page += 1) {
            let listed;
            try {
              listed = readSlack(this.settings, 'conversations.members', { channel: id, limit: '1000', cursor: cursor });
            } catch (thrown) {
              if (/channel_not_found/.test(thrown.message)) {
                throw new Error(
                  `Slack has no channel ${channel} that the bot can see - a private channel needs the bot invited to it`,
                );
              }
              throw thrown;
            }
            for (const one of at(listed, 'members') ?? []) {
              ids.push(one);
            }
            cursor = at(at(listed, 'response_metadata'), 'next_cursor') ?? '';
            if (typeof cursor !== 'string' || cursor.length === 0) {
              complete = true;
              break;
            }
          }

          const shown = ids.slice(0, capped);
          const bare = (one) => ({ id: one, name: null, realName: null, displayName: null, email: null, bot: false });
          if (withNames === false) {
            return { channel: id, members: shown.map(bare), total: ids.length, complete: complete };
          }

          /*
           * A short list is named one request a person; a long one by reading
           * the directory once and picking them out of it, which is a request
           * per two hundred accounts instead of one per member. Somebody the
           * directory's cap did not reach keeps their id and no name.
           */
          const known = new Map();
          if (shown.length <= NAMED) {
            for (const one of shown) {
              /* The door whoIs goes through, which answers the User shape itself. */
              const found = through((use) => orknux.slack.user(use, one), '', this.settings.slack);
              if (found.error === undefined) known.set(one, { ...found, email: at(found, 'email') ?? null });
              else orknux.log.warn(`could not name ${one}: ${found.error}`);
            }
          } else {
            const wanted = new Set(shown);
            let after = '';
            for (let page = 0; page < DIRECTORY && known.size < wanted.size; page += 1) {
              const listed = readSlack(this.settings, 'users.list', { limit: '200', cursor: after });
              for (const member of at(listed, 'members') ?? []) {
                const person = userOf(member);
                if (wanted.has(person.id)) known.set(person.id, person);
              }
              after = at(at(listed, 'response_metadata'), 'next_cursor') ?? '';
              if (typeof after !== 'string' || after.length === 0) break;
            }
          }
          return {
            channel: id,
            members: shown.map((one) => known.get(one) ?? bare(one)),
            total: ids.length,
            complete: complete,
          };
        },
      }),

      new OrknuxFunction({
        name: 'readThread',
        description:
          'Reads a Slack thread: the messages under one parent, oldest first, what each of them has ' +
          'attached, and how many replies the whole thread holds. A message somebody uploaded a file ' +
          'to carries it under files, with the id readAttachment takes - so a question about "the ' +
          'file" is answered by reading the thread rather than by guessing a timestamp. Pass the channel id and the thread\'s ts (threadTs on an event; a message\'s ' +
          'own ts when it is the parent). Pass the connection the event came in on, or an empty string to ' +
          'use the configured one. An empty string is always safe: a connection named by an older event may since have been deleted. limit caps how many messages come back. Each message says who wrote it as a userName as well as an id, ' +
          'so a thread reads as people rather than as U0123ABCD - that costs one lookup per ' +
          'distinct author and can be turned off with withNames where the ids are all you need.',
        params: [
          { name: 'connection', type: 'string' },
          { name: 'channel', type: 'string' },
          { name: 'threadTs', type: 'string' },
          { name: 'limit', type: 'number', required: false, default: 20 },
          { name: 'withNames', type: 'boolean', required: false, default: true },
        ],
        returnType: 'Thread',
        run: (connection, channel, threadTs, limit, withNames) => {
          const read = through((use) => orknux.slack.thread(use, channel, threadTs, limit), connection, this.settings.slack);
          if (read.error !== undefined) {
            throw new Error(`could not read the thread: ${read.error}`);
          }
          const messages = at(read, 'messages') ?? [];
          /*
           * On by default, because an id is not an answer. A thread where
           * every author reads `U0123ABCD` is one a model has to look four
           * people up to understand, and it will either spend four calls
           * doing it or guess - and the same ids resolve to the same people
           * whatever asks, so doing it once here is cheaper than any of that.
           */
          return {
            ...read,
            messages:
              withNames === false
                ? messages.map((one) => ({ ...one, userName: null }))
                : withAuthors(connection, this.settings, messages),
          };
        },
      }),

      new OrknuxFunction({
        name: 'post',
        description:
          'Posts a message to a Slack channel, written as mrkdwn on the way out - markdown that ' +
          'Slack would show as punctuation is converted, so **bold** arrives bold and a ' +
          '[link](url) arrives as one, while text already written as mrkdwn is left alone and ' +
          'code is never touched. Pass the channel id (or a #name), what to say, and a ' +
          'threadTs to reply inside a thread - or an empty threadTs to post to the channel itself. ' +
          'attachments puts files in the conversation right after the message, in the same thread or ' +
          'channel, as cards people open: a map for a file not on Slack yet - {filename, contentKey} ' +
          'for a file a tool made or kept (the usual way), {filename, content} for text like a CSV, ' +
          '{filename, base64} for bytes, or {url} to copy a file from a url - or a permalink string ' +
          'for a file already on Slack, which is read back and put there too. ' +
          'Pass an empty array for ' +
          'none. Pass the connection the event came in on, or an empty string to use the configured ' +
          'one. An empty string is always safe: a connection named by an older event may since have been deleted. This call posts a message - text is its words. Your own answer is posted to the same conversation as well, by the run rather than by you, so whatever you say after this call arrives as a SECOND message. Say it once, here, then end the turn with finish_answer so your answer is not sent after it as a second message - leaving its answer argument out, since that is for a later step of the workflow and not for the reader. Write a real answer instead where finish_answer is not among your tools, or where you have something this message did not say, and never answer with nothing at all - that is read as a failed turn and the work is done again. Answers the channel and the new message\'s ts.',
        params: [
          { name: 'connection', type: 'string' },
          { name: 'channel', type: 'string' },
          { name: 'text', type: 'string' },
          { name: 'threadTs', type: 'string' },
          { name: 'attachments', type: 'array' },
        ],
        returnType: 'Posted',
        run: (connection, channel, text, threadTs, attachments) => {
          /*
           * Slack attaches a hosted file to a message when the message carries
           * the file's permalink - that is Slack's own mechanism, so linking a
           * file that is already there needs nothing beyond SLACK_POST_MESSAGE.
           * A file that is *not* there yet is put there first, which is the
           * part that needs SLACK_UPLOAD_FILE. The `| ` label keeps the raw
           * url out of the text people read; the preview still unfurls.
           */
          /*
           * Written as mrkdwn on the way out, because this plugin is the one
           * that knows what Slack reads. Nothing else has to be installed and
           * nothing has to be called first: a message composed as markdown
           * arrives as the bold and the links it was meant to be.
           */
          /*
           * The files go into the conversation itself, after the words. A
           * file uploaded with no channel and linked from the message is a
           * file Slack shows nobody: it was never shared, so the link drew
           * nothing and an agent was told its attachments had arrived. Each
           * file is uploaded where the message went - the thread it answers,
           * or the channel - so it arrives as the card a person sees. A link
           * to a file already on Slack is read back and put there the same
           * way; one that cannot be read stays a link in the text.
           */
          const { files, links } = toHang(this.settings, attachments);
          let said = mrkdwn(text);
          if (links.length > 0) {
            said = `${said}${links.map((one) => ` <${one}| >`).join('')}`;
          }

          const posted = through(
            (use) => orknux.slack.post(use, channel, said, threadTs || undefined),
            connection,
            this.settings.slack,
          );
          if (posted.error !== undefined) {
            throw new Error(`could not post the message: ${posted.error}`);
          }
          const hung = files.map((one) => hang(this.settings, one, channel, threadTs || '', connection));
          // Posted from one thread into another: the two are linked, on both sides.
          linkFromOrigin(posted.channel || channel, threadTs || '', posted.ts, text);
          return hung.length === 0 ? posted : { ...posted, files: hung };
        },
      }),

      new OrknuxFunction({
        name: 'threadLinks',
        description:
          'The Slack threads linked to one thread: the ones an agent posted to from it ("sent-to") and the ' +
          'ones that posted into it ("received-from"), newest first, each with its channel, threadTs, when, ' +
          'the first words of what was posted, and a link to open it. A link is kept by post whenever an agent ' +
          'posts from the thread it is answering in into a different one. Leave channel and threadTs empty for ' +
          'the thread this conversation is in. Pass the connection the event came in on, or an empty string to ' +
          'use the configured one.',
        params: [
          { name: 'connection', type: 'string' },
          { name: 'channel', type: 'string' },
          { name: 'threadTs', type: 'string' },
        ],
        returnType: 'ThreadLinks',
        run: (connection, channel, threadTs) => {
          const here = channel && threadTs ? { channel, threadTs } : originThread();
          if (here === null) {
            throw new Error('say which thread: channel and threadTs - this conversation did not start in a Slack thread');
          }
          if (orknux.store.list(LINK_PREFIX, 1).error !== undefined) {
            throw new Error(ungranted('PLUGIN_STORE', 'keep links between threads'));
          }
          const held = orknux.store.get(threadKey(here.channel, here.threadTs));
          const links = Array.isArray(held && held.links) ? held.links : [];
          let site = null;
          if (links.length > 0) {
            try {
              site = workspaceUrl(this.settings);
            } catch (ignored) {
              site = null;
            }
          }
          return {
            channel: here.channel,
            threadTs: here.threadTs,
            links: links.map((one) => ({
              direction: one.direction,
              channel: one.channel,
              threadTs: one.threadTs,
              at: one.at,
              excerpt: one.excerpt || '',
              permalink: site ? `${site}/archives/${one.channel}/p${String(one.threadTs).replace('.', '')}` : '',
            })),
          };
        },
      }),

      /*
       * The conversion on its own, for text that is not going through `post`.
       *
       * `post` converts what reaches it, which covers the message being sent;
       * this covers everything else - a comment on an upload composed a step
       * earlier, a workflow node that builds text now and posts it three nodes
       * later, a Teams message a workspace wants spelled the same way, and
       * anybody who simply wants to see what their markdown becomes.
       *
       * The one function here that takes no connection, and deliberately: it
       * reaches nothing, asks nothing of Slack and cannot fail. An argument
       * that exists only to keep a shape is an argument somebody has to fill.
       */
      new OrknuxFunction({
        name: 'toSlack',
        description:
          'Turns markdown into the mrkdwn a Slack message actually reads, and answers it. **bold** ' +
          'becomes *bold*, [text](url) becomes <url|text>, headings become bold lines and tables ' +
          'become their rows - mrkdwn has neither. Code spans and fences are left exactly as they ' +
          'are, a single * or _ is never touched because that is already mrkdwn, and Slack\'s own ' +
          'markup - <@U0123ABCD>, <#C0123|general>, <https://x|text> - comes through untouched, and a ' +
          'message whose line breaks arrived as escapes is repaired. post already ' +
          'does all of this to what you give it, so reach for this only where the text is not ' +
          'going straight into a post: a comment composed earlier, a message another plugin will ' +
          'send, or seeing what your markdown becomes.',
        params: [{ name: 'markdown', type: 'string' }],
        returnType: 'string',
        run: (markdown) => (typeof markdown === 'string' ? mrkdwn(markdown) : ''),
      }),

      new OrknuxFunction({
        name: 'react',
        description:
          'Adds an emoji reaction to a Slack message. Pass the channel id, the message\'s own ts, and the ' +
          'emoji\'s short name with or without the colons. Already-reacted counts as done. Pass the ' +
          'connection the event came in on, or an empty string to use the configured one. An empty string is always safe: a connection named by an older event may since have been deleted.',
        params: [
          { name: 'connection', type: 'string' },
          { name: 'channel', type: 'string' },
          { name: 'ts', type: 'string' },
          { name: 'emoji', type: 'string' },
        ],
        returnType: 'boolean',
        run: (connection, channel, ts, emoji) => {
          const done = through((use) => orknux.slack.react(use, channel, ts, emoji), connection, this.settings.slack);
          if (done.error !== undefined) {
            throw new Error(`could not add the reaction: ${done.error}`);
          }
          return true;
        },
      }),

      new OrknuxFunction({
        name: 'permissions',
        description:
          'Checks what the Slack tools may do, before trying: which capabilities Orknux granted the ' +
          'plugin, which scopes Slack gave the connection\'s bot token (and its user token, which ' +
          'only search uses), and from those, each Slack tool marked ready or with what it lacks - ' +
          'said as what to grant and where, to pass on to a person. Name a channel - a name, #name ' +
          'or id - to also learn whether the bot is in it and can read and post there. Reads ' +
          'nothing but the token\'s own description and, for a channel, its info; sends nothing. ' +
          'Use it when a Slack tool was refused, or before telling somebody what you can do in ' +
          'Slack. Pass the connection the event came in on, or an empty string to use the configured one.',
        params: [
          { name: 'connection', type: 'string' },
          { name: 'channel', type: 'string', required: false, default: '' },
        ],
        returnType: 'SlackPermissions',
        run: (connection, channel) => {
          const notes = [];
          const declared = this.capabilities();
          const granted = typeof orknux.granted === 'function' ? orknux.granted() : null;
          if (granted === null) {
            notes.push("this Orknux server does not say which capabilities the plugin was granted; it needs 1.4.7 or later");
          }
          const notGranted = granted === null ? [] : declared.filter((one) => !granted.includes(one));

          const ask = (method, args, as) =>
            through(
              (use) => orknux.slack.api(use, method, args, as === 'user' ? { as: 'user' } : undefined),
              connection,
              this.settings.slack,
            );

          const answer = {
            team: null,
            url: null,
            bot: null,
            botUserId: null,
            granted: granted,
            notGranted: notGranted,
            botScopes: null,
            userToken: false,
            userScopes: null,
            tools: [],
            channel: null,
            notes: notes,
          };

          const reading = granted === null || granted.includes('SLACK_WEB_API_READ');
          let botHeld = null;
          if (!reading) {
            notes.push("the token's scopes cannot be read until SLACK_WEB_API_READ is accepted on the Slack plugin's page");
          } else {
            const who = ask('auth.test', {});
            if (who.error !== undefined && /no bot token|app-level token/.test(who.error)) {
              botHeld = false;
              notes.push(`the connection holds no bot token to call Slack with: ${who.error}`);
            } else if (who.error !== undefined) {
              notes.push(`Slack did not describe the bot token: ${who.error}`);
            } else {
              botHeld = true;
              answer.team = at(who.json, 'team') ?? null;
              answer.url = at(who.json, 'url') ?? null;
              answer.bot = at(who.json, 'user') ?? null;
              answer.botUserId = at(who.json, 'user_id') ?? null;
              if (Array.isArray(who.scopes)) {
                answer.botScopes = who.scopes;
              } else {
                notes.push("this Orknux server does not pass on the token's scopes; it needs 1.4.7 or later");
              }
            }
            const person = ask('auth.test', {}, 'user');
            if (person.error === undefined) {
              answer.userToken = true;
              answer.userScopes = Array.isArray(person.scopes) ? person.scopes : null;
            } else if (!/no user token/.test(person.error)) {
              answer.userToken = true;
              notes.push(`Slack did not describe the user token: ${person.error}`);
            }
          }

          const user = { held: reading ? answer.userToken : null, scopes: answer.userScopes };
          const bot = { held: botHeld, scopes: answer.botScopes };
          answer.tools = NEEDS.map((need) => accessFor(need, granted, bot, user));

          const asked =
            typeof channel === 'string'
              ? channel.trim().replace(/^<#/, '').replace(/>$/, '').split('|')[0].replace(/^#/, '')
              : '';
          if (asked.length > 0) {
            if (!reading) {
              notes.push(`#${asked} cannot be looked at until SLACK_WEB_API_READ is accepted`);
            } else {
              let id = /^[CGD][A-Z0-9]+$/.test(asked) ? asked : null;
              let looked = id !== null;
              /*
               * Through the connection asked about, as everything else here is:
               * the bot's own channels first, then the directory, a page at a time.
               */
              for (const method of id === null && botHeld !== false ? ['users.conversations', 'conversations.list'] : []) {
                let cursor = '';
                for (let page = 0; page < DIRECTORY && id === null; page += 1) {
                  const listed = ask(method, {
                    types: 'public_channel,private_channel',
                    exclude_archived: 'true',
                    limit: '1000',
                    cursor: cursor,
                  });
                  if (listed.error !== undefined) {
                    notes.push(`#${asked} could not be looked for with ${method}: ${listed.error}`);
                    break;
                  }
                  looked = true;
                  const found = (at(listed.json, 'channels') ?? []).find((one) => at(one, 'name') === asked);
                  if (found !== undefined) id = at(found, 'id');
                  cursor = String(at(at(listed.json, 'response_metadata') ?? {}, 'next_cursor') ?? '');
                  if (cursor.length === 0) break;
                }
                if (id !== null) break;
              }
              if (id === null && looked) {
                notes.push(`there is no channel called #${asked} that the bot can see; a private channel is seen only once the bot is invited`);
              } else if (id !== null) {
                const info = ask('conversations.info', { channel: id });
                if (info.error !== undefined) {
                  notes.push(
                    /channel_not_found/.test(info.error)
                      ? `the bot cannot see ${asked}: a private channel needs the bot invited to it`
                      : `Slack did not describe ${asked}: ${info.error}`,
                  );
                } else {
                  const held = at(info.json, 'channel') ?? {};
                  const member = at(held, 'is_member') === true;
                  const isPrivate = at(held, 'is_private') === true;
                  const archived = at(held, 'is_archived') === true;
                  const scopes = answer.botScopes;
                  const has = (scope) => scopes !== null && scopes.includes(scope);
                  const history = isPrivate ? 'groups:history' : 'channels:history';
                  answer.channel = {
                    id: id,
                    name: at(held, 'name') ?? asked,
                    private: isPrivate,
                    archived: archived,
                    member: member,
                    canRead: scopes === null ? null : member && has(history),
                    canPost:
                      scopes === null
                        ? null
                        : !archived && has('chat:write') && (member || (!isPrivate && has('chat:write.public'))),
                  };
                  if (!member) {
                    notes.push(
                      `the bot is not in #${answer.channel.name}: invite it there (/invite @${answer.bot ?? 'the bot'}) to read it` +
                        (isPrivate ? ' or post to it' : has('chat:write.public') ? '' : ', and to post without chat:write.public'),
                    );
                  }
                }
              }
            }
          }
          return answer;
        },
      }),

      new OrknuxFunction({
        name: 'search',
        description:
          'Searches Slack messages the way the search box does. Slack\'s search syntax works: in:#channel, ' +
          'from:@name, "an exact phrase". Answers the matches - channel, ts, user, text and a permalink ' +
          'back to each - and how many the whole search holds. Pass the connection the event came in on, ' +
          'or an empty string to use the configured one. An empty string is always safe: a connection named by an older event may since have been deleted. limit caps the matches. Note: ' +
          'Slack answers search only for a user token, so the connection has to carry one in its ' +
          'User Token field.',
        params: [
          { name: 'connection', type: 'string' },
          { name: 'query', type: 'string' },
          { name: 'limit', type: 'number', required: false, default: 20 },
        ],
        returnType: 'SearchResult',
        run: (connection, query, limit) => {
          /*
           * Through the connection, with its User Token field: the server reads
           * that token and runs the search, and a connection that has none
           * answers the capability's own error rather than one invented here.
           */
          const found = through((use) => orknux.slack.search(use, query, limit), connection, this.settings.slack);
          if (found.error !== undefined) {
            throw new Error(`could not search Slack: ${found.error}`);
          }
          /*
           * The field exists on every match, whichever spelling the server
           * answered it in. Slack's own search carries the author's name
           * beside the id, so this is free here.
           */
          return {
            ...found,
            matches: (at(found, 'matches') ?? []).map((one) => ({
              ...one,
              userName: at(one, 'userName') ?? at(one, 'username') ?? null,
            })),
          };
        },
      }),

      new OrknuxFunction({
        name: 'findRecent',
        description:
          'Finds messages by reading recent history and filtering it, which is what a bot can do ' +
          'where search cannot: Slack answers search.messages for a user token only, so this runs ' +
          'on the bot token instead and reads the channels the bot has been invited to. Every word ' +
          'of the query has to appear somewhere in a message, in any order, whatever the capitals ' +
          'and the diacritics, and in any of its forms - a word is matched by its stem, so wysylka ' +
          'finds wysyłki and wysyłek, and a word inside Flash-Wysyłki counts. "Words in quotes" must ' +
          'appear together, OR between groups finds either, and -word leaves out messages that say ' +
          'it. Attachments, link previews and file names are searched as well as the text. It is ' +
          'not Slack search syntax, so in:#channel and from:@name do not work; pass the channel ' +
          'separately. channel takes a name, a #name or an id, and left empty ' +
          'reads every channel the bot is in, up to fifteen. days is how far back to read, a week ' +
          'if not given. Answers the matches newest first with a permalink each, how much was read ' +
          'to find them, and whether the window was read whole. This is a scan and not an index: ' +
          'it sees recent history rather than the archive, and nothing in a channel the bot was ' +
          'never invited to. Each match says who wrote it as a userName as well as an id, which costs ' +
          'one lookup per distinct author among the matches shown. With one channel named it reads ' +
          'further: pages of 200 messages each (five unless pages says otherwise, twenty at most; without a channel it reads one page of each, whatever pages says), ' +
          'and the replies inside threads as well as their first messages - a reply that matches says ' +
          'its threadTs. Where there is more behind what was read - older history, or threads it had no ' +
          'room to open - it answers nextCursor and says which in incompleteBecause: pass nextCursor as ' +
          'cursor, with the same channel, query, days and skipDays, to carry on from there, and keep going ' +
          'until nextCursor is null to have searched the whole window piece by piece. days is how long the ' +
          'window is, a year at most, and skipDays moves it back: days 30 with skipDays 365 reads the month ' +
          'that ended a year ago. Search older history window by window that way, as far back as the ' +
          'workspace keeps it - a free Slack workspace shows only its last 90 days.',
        params: [
          { name: 'query', type: 'string' },
          { name: 'channel', type: 'string', required: false, default: '' },
          { name: 'days', type: 'number', required: false, default: 7 },
          { name: 'limit', type: 'number', required: false, default: 20 },
          { name: 'withNames', type: 'boolean', required: false, default: true },
          { name: 'pages', type: 'number', required: false, default: 0 },
          { name: 'cursor', type: 'string', required: false, default: '' },
          { name: 'threads', type: 'boolean', required: false, default: true },
          { name: 'skipDays', type: 'number', required: false, default: 0 },
        ],
        returnType: 'RecentResult',
        run: (query, channel, days, limit, withNames, pages, cursor, threads, skipDays) => {
          const groups = parsedQuery(typeof query === 'string' ? query : '');
          if (groups.length === 0 || groups.every((group) => group.must.length === 0)) {
            throw new Error('there is nothing to look for');
          }
          const answers = matcherOf(groups);
          const back = Math.min(Math.max(Math.trunc(days), 1), 365);
          const capped = Math.min(Math.max(Math.trunc(limit), 1), 200);
          /*
           * The window, which need not end now. Asked for: "can the agent skip
           * days, to search even deeper?" - days counted back from today and
           * stopped at a year. skipDays moves the window back, so older history
           * is searched a window at a time, as deep as Slack keeps it.
           */
          const skipped = Math.max(Math.trunc(Number(skipDays) || 0), 0);
          const latest = Math.floor(Date.now() / 1000) - skipped * 86400;
          const oldest = latest - back * 86400;

          /*
           * What the bot is in, which is both the list to read and the fence
           * around it. A named channel still has to be one of these: asking
           * Slack for a channel the bot was never invited to answers
           * `not_in_channel`, and saying so here names the reason.
           */
          const memberships = joined(this.settings);
          const asked = typeof channel === 'string' ? channel.trim().replace(/^#/, '') : '';
          let reading = memberships;
          if (asked.length > 0) {
            reading = memberships.filter((one) => one.id === asked || one.name === asked);
            if (reading.length === 0) {
              throw new Error(
                `the bot is not in ${channel}, so there is nothing of it to read - invite it there, ` +
                  'or leave the channel empty to read the ones it is in',
              );
            }
          }

          const complete = reading.length <= SCANNED;
          reading = reading.slice(0, SCANNED);
          /* One channel named is the case that reads deep, pages on and threads opened. */
          const named = asked.length > 0 && reading.length === 1;
          /*
           * pages is for the one channel named, as the description says, and
           * never multiplies across all of them: it did, so a model passing
           * pages 5 with no channel read seventy-five pages in one call, and
           * twenty would have been three hundred (orknux-server #616).
           */
          const pageCap = named
            ? Math.min(Math.max(Math.trunc(Number(pages) || 0), 0), PAGES_MOST) || PAGES_NAMED
            : PAGES_ACROSS;
          /*
           * A cursor carries on through history, or - spelled threads:<ts>:<cursor> -
           * through the threads a call found and had no room to open: the same
           * pages are read again, only threads older than <ts> are opened, and
           * nothing already answered is answered twice. Reported: 2,257
           * messages read to the end, more than thirty threads in them, and
           * nothing to carry on with - so the agent said the rest was out of reach.
           */
          const handed = named && typeof cursor === 'string' ? cursor.trim() : '';
          const threadsOnly = handed.startsWith('threads:');
          const spelled = threadsOnly ? handed.slice('threads:'.length) : '';
          const threadsAfter = threadsOnly ? spelled.split(':')[0] : '';
          const carryOn = threadsOnly ? spelled.slice(threadsAfter.length + 1) : handed;
          const openThreads = named && threads !== false;
          let nextCursor = null;
          let threadsRead = 0;
          /* Why the answer is not the whole window, in words the agent can repeat. */
          const reasons = [];
          /* The channels a scan of all of them left older history in, said once rather than per channel. */
          const deeper = [];
          if (!complete) {
            reasons.push(`the bot is in more than ${SCANNED} channels and only ${SCANNED} were read - name one`);
          }

          const base = workspaceUrl(this.settings);
          const matches = [];
          let read = 0;
          let whole = complete;
          const refusals = [];

          /* A message worth keeping, from history or from inside a thread. */
          const keep = (where, one, threadTs) => {
            if (NOISE.includes(at(one, 'subtype'))) {
              return;
            }
            const text = cardOf(one);
            if (!answers(spokenIn(one))) {
              return;
            }
            const ts = at(one, 'ts');
            const link =
              base === null || typeof ts !== 'string'
                ? null
                : `${base}/archives/${where.id}/p${ts.replace('.', '')}` +
                  (threadTs === null ? '' : `?thread_ts=${threadTs}&cid=${where.id}`);
            matches.push({
              channel: where.id,
              channelName: where.name,
              ts: ts,
              threadTs: threadTs,
              user: at(one, 'user') ?? at(one, 'username'),
              text: text,
              permalink: link,
            });
          };

          for (const where of reading) {
            let atCursor = carryOn;
            let refused = false;
            const parents = [];
            for (let page = 0; page < pageCap; page += 1) {
              let messages;
              try {
                messages = readSlack(this.settings, 'conversations.history', {
                  channel: where.id,
                  oldest: String(oldest),
                  ...(skipped > 0 ? { latest: String(latest) } : {}),
                  limit: String(PAGE),
                  ...(atCursor.length > 0 ? { cursor: atCursor } : {}),
                });
              } catch (thrown) {
                /*
                 * One channel refusing is not the scan failing - a private
                 * channel needs `groups:history` where a public one needs
                 * `channels:history`, and a workspace may have granted one and
                 * not the other. Every refusal is kept, and they are only
                 * thrown if nothing at all could be read.
                 */
                refusals.push(`${where.name ?? where.id}: ${thrown.message}`);
                reasons.push(`${where.name ?? where.id} could not be read: ${thrown.message}`);
                whole = false;
                refused = true;
                break;
              }

              const held = at(messages, 'messages') ?? [];
              read += held.length;
              for (const one of held) {
                // Carrying on through threads, what these pages say was answered last time.
                if (!threadsOnly) {
                  keep(where, one, null);
                }
                const opened = Number(at(one, 'reply_count') ?? 0) > 0;
                if (openThreads && opened && (!threadsOnly || Number(at(one, 'ts')) < Number(threadsAfter))) {
                  parents.push(at(one, 'ts'));
                }
              }

              /* More behind this page than was read, and where it carries on from. */
              const more = at(messages, 'has_more') === true;
              const next = at(at(messages, 'response_metadata'), 'next_cursor');
              atCursor = more && typeof next === 'string' ? next : '';
              if (more && atCursor.length === 0) {
                whole = false;
                reasons.push(`${where.name ?? where.id} has more history than Slack would page through`);
              }
              if (atCursor.length === 0) {
                break;
              }
            }
            if (refused) {
              continue;
            }
            /* And inside the threads, whose replies history never answers. */
            const opening = parents.slice(0, THREADS_READ);
            for (const parent of opening) {
              let replies;
              try {
                replies = readSlack(this.settings, 'conversations.replies', {
                  channel: where.id,
                  ts: parent,
                  limit: String(PAGE),
                });
              } catch (thrown) {
                whole = false;
                reasons.push(`a thread at ${parent} could not be read: ${thrown.message}`);
                continue;
              }
              threadsRead += 1;
              for (const one of at(replies, 'messages') ?? []) {
                if (at(one, 'ts') === parent) {
                  continue;
                }
                read += 1;
                keep(where, one, parent);
              }
            }
            /*
             * Threads left unopened first, then older history: carrying on
             * through the threads re-reads these same pages, so the history
             * cursor rides along and is handed on once they are done.
             */
            if (parents.length > THREADS_READ) {
              whole = false;
              const left = parents.length - THREADS_READ;
              reasons.push(`${left} of the threads read were not opened yet - carry on with nextCursor`);
              if (named) {
                nextCursor = `threads:${opening[opening.length - 1]}:${carryOn}`;
              }
            } else if (atCursor.length > 0) {
              whole = false;
              if (named) {
                reasons.push('there is older history in the window - carry on with nextCursor');
                nextCursor = atCursor;
              } else {
                deeper.push(where.name ?? where.id);
              }
            }
          }
          /*
           * A scan of every channel answers no cursor, so it must not say to
           * carry on with one: it did, fifteen times over, beside a nextCursor
           * that was null - and what a model does with an instruction it cannot
           * follow is try again harder.
           */
          if (deeper.length > 0) {
            reasons.push(
              `${deeper.join(', ')} ${deeper.length === 1 ? 'has' : 'have'} older history in the window than one ` +
                'page - name one channel to read it further, page by page',
            );
          }

          if (matches.length === 0 && refusals.length === reading.length && refusals.length > 0) {
            throw new Error(`nothing could be read: ${refusals[0]}`);
          }

          /* Newest first, which is the order a person asking about last week means. */
          matches.sort((first, second) => Number(second.ts) - Number(first.ts));
          /*
           * Names for the ones actually coming back, not for everything read.
           * A scan of fifteen channels turns up authors by the dozen and
           * answers twenty of them; looking up the rest would be requests
           * spent on messages nobody is going to see.
           */
          const shown = matches.slice(0, capped);
          return {
            matches: withNames === false ? shown : withAuthors('', this.settings, shown),
            total: matches.length,
            channels: reading.length - refusals.length,
            messages: read,
            since: new Date(oldest * 1000).toISOString(),
            until: new Date(latest * 1000).toISOString(),
            complete: whole && matches.length <= capped,
            incompleteBecause:
              [...reasons, ...(matches.length > capped ? [`${matches.length} matched and ${capped} are shown`] : [])].join(
                '; ',
              ) || null,
            nextCursor: nextCursor,
            threadsRead: threadsRead,
          };
        },
      }),

      new OrknuxFunction({
        name: 'mention',
        description:
          'Turns a name into the notation Slack renders as a mention: <@U…> for a person, <!subteam^S…> ' +
          'for a user group. Use it to ping somebody in a message you are composing - put the answer in ' +
          'the message text as it is, and never write <@…> from a guessed id. Takes a display name, ' +
          'username, email, id or group handle. Pass the connection the event came in on, or an empty ' +
          'string to use the configured one. An empty string is always safe: a connection named by an older event may since have been deleted.',
        params: [
          { name: 'connection', type: 'string' },
          { name: 'name', type: 'string' },
        ],
        returnType: 'string',
        run: (connection, name) => {
          const resolved = through((use) => orknux.slack.mention(use, name), connection, this.settings.slack);
          if (resolved.error !== undefined) {
            throw new Error(`could not resolve the mention: ${resolved.error}`);
          }
          return resolved.mention;
        },
      }),

      new OrknuxFunction({
        name: 'upload',
        description:
          'Uploads text content to Slack as a file the workspace hosts - an SVG, a CSV, a log, JSON, ' +
          'markdown, source - and shares it to a channel with a message. Anything you can read is ' +
          'text and belongs here, including an SVG a renderer answered with: send it as it stands, ' +
          'never base64. Slack hosts what it is given but draws none of it - every one of these ' +
          'arrives as a file card, an SVG included - so where somebody should see a picture in ' +
          'the message, upload a PNG with uploadFromUrl instead. Pass the channel id (not a #name), a ' +
          'filename whose extension says what the content is (report.csv, diagram.mmd), the content ' +
          'itself, what the sharing message should say, and a threadTs to share inside a thread - ' +
          'This call posts a message - the comment is its text. Your own answer is posted to the same conversation as well, by the run rather than by you, so whatever you say after this call arrives as a SECOND message. Caption the file in the comment - that is your message to them, and it is sent the moment this call returns. Then END THE TURN WITH finish_answer, which stops your answer going out after it as a second message. Its own answer argument is for a later step of the workflow rather than for the reader, so leave it out unless something downstream needs it. Write a real answer instead where finish_answer is not among your tools, or where you have something the comment did not say - what to look at, what you could not do, what you would do next. Never write that you have nothing to add, and never answer with nothing at all: an empty answer is read as a failed turn and does the work again, which is how a channel ends up with the same picture twice. ' +
          'empty for the channel itself. Always pass the channel the conversation is in: a file ' +
          'uploaded with an empty channel is shared nowhere and nobody can see it. Text only - a PDF or an image cannot travel this ' +
          'way; give remoteFile its url instead. Where a tool answered a key for what it made, ' +
          'PASS THAT as contentKey and leave content empty: the bytes are taken off the server ' +
          'instead of out of what you type back, which is the one thing that stops a long file ' +
          'arriving truncated. Answers the file\'s id and permalink.',
        params: [
          { name: 'channel', type: 'string' },
          { name: 'filename', type: 'string' },
          { name: 'content', type: 'string' },
          { name: 'comment', type: 'string' },
          { name: 'threadTs', type: 'string' },
          { name: 'contentKey', type: 'string', required: false, default: '' },
        ],
        returnType: 'HostedFile',
        run: (channel, filename, content, comment, threadTs, contentKey) => {
          /*
           * The key is preferred over the content, and that is the point of it.
           *
           * Anything a tool answered with has to be written back out by the
           * model to reach the next call, and a few kilobytes of it does not
           * survive the trip - a rendered diagram went to Slack with a stray
           * character in the middle and the whole call was rejected as
           * malformed JSON. A key is a dozen characters, and what it names
           * never leaves the server.
           *
           * Preferred rather than exclusive: a caller with the text in hand
           * passes content as before, and a workflow node has no session to
           * keep anything in, so content stays the way that always works.
           */
          let said = content;
          if (typeof contentKey === 'string' && contentKey.length > 0) {
            const held = orknux.session.store.get(contentKey);
            if (typeof held !== 'string' || held.length === 0) {
              throw new Error(
                `nothing is kept under ${contentKey} in this session: pass the content itself, ` +
                  'or render it again to get a fresh key',
              );
            }
            said = held;

            /*
             * A key holding base64, which is how the server keeps anything it
             * drew or laid out. Uploaded as it stood, a PDF reached Slack as a
             * file of base64 text - the model had picked this tool for a
             * report.pdf - and an SVG drawn by charts_render, kept as base64
             * since the server stopped answering the markup, would have gone
             * the same way. Markup is decoded and sent as text; anything else
             * is bytes, and goes up as bytes.
             */
            if (said.length >= 64 && /^[A-Za-z0-9+/=\s]+$/.test(said)) {
              const decoded = orknux.encoding.decodeBase64(said);
              if (typeof decoded.text === 'string' && /^\s*</.test(decoded.text)) {
                said = decoded.text;
              } else {
                return uploadedBytes(this.settings, filename, held, channel, comment, threadTs);
              }
            }
          }

          return uploadedText(this.settings, filename, said, channel, comment, threadTs);
        },
      }),

      new OrknuxFunction({
        name: 'uploadBinary',
        description:
          'Uploads bytes to Slack as a file the workspace hosts - a PDF, a PNG, a JPEG - and ' +
          'shares them to a channel with a message. PASS contentKey, NOT base64: pdf_fromHtml and ' +
          'charts_render each answer a short key beside the bytes, and giving ' +
          'that key here takes them off the server instead of out of what you type back. A few ' +
          'kilobytes of base64 does not survive being written into a tool call - it arrives with a ' +
          'character wrong and the whole call is rejected as malformed - so copying the bytes out ' +
          'of one answer and into the next argument is the one thing that reliably fails. Only ' +
          'This call posts a message - the comment is its text. Your own answer is posted to the same conversation as well, by the run rather than by you, so whatever you say after this call arrives as a SECOND message. Caption the file in the comment - that is your message to them, and it is sent the moment this call returns. Then END THE TURN WITH finish_answer, which stops your answer going out after it as a second message. Its own answer argument is for a later step of the workflow rather than for the reader, so leave it out unless something downstream needs it. Write a real answer instead where finish_answer is not among your tools, or where you have something the comment did not say - what to look at, what you could not do, what you would do next. Never write that you have nothing to add, and never answer with nothing at all: an empty answer is read as a failed turn and does the work again, which is how a channel ends up with the same picture twice. ' +
          'Only ' +
          'pass base64 directly when the bytes came from somewhere that answered no key. Either ' +
          'way you must pass a filename whose extension says what the bytes are (report.pdf, ' +
          'chart.png), the channel id, what the sharing message should say, and a threadTs - or an ' +
          'empty channel to only upload. upload takes the same keys, text or bytes, and is the one ' +
          'to reach for. Answers the file\'s id and ' +
          'permalink.',
        params: [
          { name: 'channel', type: 'string' },
          { name: 'filename', type: 'string' },
          { name: 'base64', type: 'string' },
          { name: 'comment', type: 'string' },
          { name: 'threadTs', type: 'string' },
          { name: 'contentKey', type: 'string', required: false, default: '' },
        ],
        returnType: 'HostedFile',
        run: (channel, filename, base64, comment, threadTs, contentKey) => {
          /*
           * The key wins over the base64, for the reason upload{Q}s does: bytes
           * that reach here by being written out by a model do not survive the
           * trip. A rendered diagram is tens of kilobytes of base64, and one
           * stray character makes the whole call unparseable - which is how
           * this failed before there was a key to pass instead.
           */
          let bytes = base64;
          if (typeof contentKey === 'string' && contentKey.length > 0) {
            const held = orknux.session.store.get(contentKey);
            if (typeof held !== 'string' || held.length === 0) {
              throw new Error(
                `nothing is kept under ${contentKey} in this session: pass the base64 itself, ` +
                  'or render it again to get a fresh key',
              );
            }
            bytes = held;
          }

          return uploadedBytes(this.settings, filename, bytes, channel, comment, threadTs);
        },
      }),

      new OrknuxFunction({
        name: 'uploadFromUrl',
        description:
          'Copies a file from a url onto Slack, so the channel holds the file itself rather than a ' +
          'link: a rendered mermaid diagram\'s image, a PDF a build published. Fetches up to 5 MB; a ' +
          'bigger file wants remoteFile, which points without copying. Pass the channel id, the url, ' +
          'a filename - or empty to name it from the url and its content type - what the sharing ' +
          'message should say, and a threadTs - or an empty channel to only upload. ' +
          'This call posts a message - the comment is its text. Your own answer is posted to the same conversation as well, by the run rather than by you, so whatever you say after this call arrives as a SECOND message. Caption the file in the comment - that is your message to them, and it is sent the moment this call returns. Then END THE TURN WITH finish_answer, which stops your answer going out after it as a second message. Its own answer argument is for a later step of the workflow rather than for the reader, so leave it out unless something downstream needs it. Write a real answer instead where finish_answer is not among your tools, or where you have something the comment did not say - what to look at, what you could not do, what you would do next. Never write that you have nothing to add, and never answer with nothing at all: an empty answer is read as a failed turn and does the work again, which is how a channel ends up with the same picture twice. ' +
          'Answers the ' +
          'file\'s id and permalink.',
        params: [
          { name: 'channel', type: 'string' },
          { name: 'url', type: 'string' },
          { name: 'filename', type: 'string' },
          { name: 'comment', type: 'string' },
          { name: 'threadTs', type: 'string' },
        ],
        returnType: 'HostedFile',
        run: (channel, url, filename, comment, threadTs) =>
          uploadedFromUrl(this.settings, url, filename, channel, comment, threadTs),
      }),

      new OrknuxFunction({
        name: 'remoteFile',
        description:
          'Attaches a file that already lives at a url - a PDF, a rendered diagram image, anything ' +
          'binary - to Slack as a remote file, and shares it to a channel. ' +
          'This call posts a message - the title and comment are its text. Your own answer is posted to the same conversation as well, by the run rather than by you, so whatever you say after this call arrives as a SECOND message. Caption the file in the comment - that is your message to them, and it is sent the moment this call returns. Then END THE TURN WITH finish_answer, which stops your answer going out after it as a second message. Its own answer argument is for a later step of the workflow rather than for the reader, so leave it out unless something downstream needs it. Write a real answer instead where finish_answer is not among your tools, or where you have something the comment did not say - what to look at, what you could not do, what you would do next. Never write that you have nothing to add, and never answer with nothing at all: an empty answer is read as a failed turn and does the work again, which is how a channel ends up with the same picture twice. ' +
          'Slack keeps a pointer and ' +
          'shows a preview card; the bytes stay where they are, so the url must be reachable by ' +
          'whoever clicks. Pass the file\'s url, a title people will see, the channel id to share ' +
          'into - or empty to only register - and filetype as Slack\'s own kind string (pdf, png, ' +
          'csv), empty to let Slack guess. Answers the file\'s id and permalink. The bot needs the ' +
          'remote_files scopes.',
        params: [
          { name: 'channel', type: 'string' },
          { name: 'url', type: 'string' },
          { name: 'title', type: 'string' },
          { name: 'filetype', type: 'string' },
        ],
        returnType: 'HostedFile',
        run: (channel, url, title, filetype) => {
          if (typeof url !== 'string' || !/^https?:\/\//.test(url)) {
            throw new Error('a remote file needs the http(s) url it lives at');
          }

          /*
           * The server registers the url as its own external_id, so the same
           * document registered twice updates rather than duplicates.
           */
          return viaConnection(this.settings, '', 'remoteFile', {
            url: url,
            title: title || undefined,
            filetype: filetype || undefined,
            channel: channel || undefined,
          });
        },
      }),

      new OrknuxFunction({
        name: 'listAttachments',
        description:
          'Lists the files attached to one Slack message: id, name, title, filetype, mimetype, size ' +
          'and permalink each - readAttachment takes the id, and post\'s attachments takes the ' +
          'permalink. Pass the channel id and the message\'s own ts (an event carries both). A message ' +
          'with no files answers an empty list. The bot needs files:read and the conversation\'s ' +
          'history scope.',
        params: [
          { name: 'channel', type: 'string' },
          { name: 'ts', type: 'string' },
        ],
        returnType: 'Attachments',
        run: (channel, ts) => {
          if (typeof ts !== 'string' || ts.length === 0) {
            throw new Error('a message is named by its ts, and none was passed');
          }
          /*
           * One message, asked for by its own timestamp: latest=ts inclusive
           * with a limit of one is Slack's spelling of "exactly this one". A
           * reply is not in the channel's history, so when nothing comes back
           * the same question is asked of its thread.
           */
          let held = at(
            readSlack(this.settings, 'conversations.history', {
              channel: channel,
              latest: ts,
              inclusive: 'true',
              limit: '1',
            }),
            'messages',
          );
          if (!Array.isArray(held) || held.length === 0 || at(held[0], 'ts') !== ts) {
            const found = readSlack(this.settings, 'conversations.replies', {
              channel: channel,
              ts: ts,
              latest: ts,
              inclusive: 'true',
              limit: '1',
            });
            held = at(found, 'messages');
          }
          const message = (Array.isArray(held) ? held : []).find((one) => at(one, 'ts') === ts);
          if (message === undefined) {
            throw new Error(`no message at ${ts} in ${channel}`);
          }
          return {
            files: (at(message, 'files') ?? []).map((one) => ({
              id: at(one, 'id'),
              name: at(one, 'name'),
              title: at(one, 'title'),
              filetype: at(one, 'filetype'),
              mimetype: at(one, 'mimetype'),
              size: at(one, 'size'),
              permalink: at(one, 'permalink'),
            })),
          };
        },
      }),

      new OrknuxFunction({
        name: 'readAttachment',
        description:
          'Reads one attachment by the file id listAttachments answers. A text file - a CSV, a log, ' +
          'JSON, source - comes back as content; a binary one - a PDF, an image - as base64 bytes, up ' +
          'to the installation\'s plugin download limit (5 MB unless an administrator raised it). Answers the file\'s name, mimetype, size, and exactly one of content or base64, ' +
          'the other null - and a short key what was read is kept under for this session. Hand ' +
          'that key straight on rather than copying the content out: uploadBinary takes it as ' +
          'contentKey, which is the only thing it takes, and upload takes it the same way for ' +
          'text. The bot needs files:read.',
        params: [{ name: 'file', type: 'string' }],
        returnType: 'AttachmentContent',
        run: (file) => {
          /*
           * Through the connection: the server reads files.info and the bytes
           * behind it with the connection's own bot token, and says which of
           * text or bytes the file is by the rule chat attachments use - never
           * text read as bytes' worth of mojibake.
           */
          readable(this.settings, 'download');
          const got = orknux.slack.download(this.settings.slack, String(file));
          if (got.error !== undefined) {
            if (unread(got.error)) {
              throw new Error(ungranted('SLACK_WEB_API_READ', READING));
            }
            throw new Error(`could not read the file: ${got.error}`);
          }
          const described = at(got, 'file');
          const mimetype = at(described, 'mimetype') ?? at(got, 'contentType');
          return typeof got.text === 'string'
            ? attachmentRead(described, mimetype, at(got, 'size'), got.text, null)
            : attachmentRead(described, mimetype, at(got, 'size'), null, got.base64);
        },
      }),
    ];
  }
}
