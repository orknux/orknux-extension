/*
 * Gmail - mail sent from a Google account by a workflow or an agent, through
 * Gmail's own SMTP server: to, cc and bcc, text or HTML, files, and a reply
 * that lands in the thread it answers.
 *
 * The plugin never talks to Google. SMTP is not HTTP, so the request door
 * could not reach smtp.gmail.com even if it were granted; the server holds
 * Jakarta Mail and the account's app password, in an Email (SMTP) connection
 * of the workspace - added as Gmail (send), the preset this declares - and
 * this hands it a connection and a message under MAIL_SEND. What the plugin
 * decides is what a mail says and who it is for - never the server it leaves
 * from or the address it leaves as, which are the connection's.
 *
 * Google stopped taking an account's own password over SMTP: the connection
 * holds an app password, made at https://myaccount.google.com/apppasswords
 * once 2-Step Verification is on. README.md says how to set one up.
 *
 * Licensed under the Apache License, Version 2.0.
 * SPDX-License-Identifier: Apache-2.0
 */

/** A file's extension, by the type the session's store says it holds. */
const EXTENSIONS = {
  'application/json': 'json',
  'application/pdf': 'pdf',
  'application/zip': 'zip',
  'image/gif': 'gif',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/svg+xml': 'svg',
  'image/webp': 'webp',
  'text/csv': 'csv',
  'text/html': 'html',
  'text/markdown': 'md',
  'text/plain': 'txt',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
};

const NEEDS_SERVER = 'this Orknux server cannot send mail from a plugin; the Gmail plugin needs Orknux 1.4.14 or later';

const UNGRANTED =
  "the Gmail plugin may not send mail yet: an administrator accepts MAIL_SEND on the Gmail plugin's page in Orknux";

/**
 * The connection a call names, or the one set on the plugin's page.
 *
 * A workflow node passes an empty string for "the configured one", and an
 * agent leaves the argument out; both land here.
 */
function account(connection, settings) {
  const id = (one) => (one !== null && typeof one === 'object' ? one.id : one);
  const told = id(connection);
  if (told !== undefined && told !== null && String(told).trim().length > 0) return connection;
  const configured = settings ? settings.gmail : undefined;
  const own = id(configured);
  if (own !== undefined && own !== null && String(own).trim().length > 0) return configured;
  throw new Error(
    "no Gmail connection was given, and the Gmail plugin has none set: add one under Add Connection → Gmail (send), " +
      "or pass any Email (SMTP) connection to smtp.gmail.com, or choose one under Gmail on the workspace's Plugins page",
  );
}

/** Text, or nothing where nothing was said. */
function said(value) {
  if (value === undefined || value === null) return undefined;
  const text = String(value);
  return text.trim().length === 0 ? undefined : text;
}

/** Addresses as the door takes them: a list, each entry one or more addresses. */
function addresses(value) {
  if (value === undefined || value === null) return [];
  const listed = Array.isArray(value) ? value : [value];
  return listed.map((one) => String(one ?? '').trim()).filter((one) => one.length > 0);
}

/** Message-IDs, from a list or from text separated by spaces. */
function ids(value) {
  return addresses(value).flatMap((one) => one.split(/\s+/)).filter((one) => one.length > 0);
}

/**
 * Files a workflow hands over, as they cross: `{ filename, contentType?,
 * base64 }` or `{ filename, contentType?, text }`.
 */
function given(files) {
  if (files === undefined || files === null || files === '') return [];
  if (!Array.isArray(files)) throw new Error('attachments has to be a list of { filename, contentType, base64 } files');
  return files.map((file, at) => {
    if (file === null || typeof file !== 'object') {
      throw new Error(`attachment ${at + 1} is not a file: give { filename, contentType, base64 } or { filename, text }`);
    }
    const out = { filename: String(file.filename ?? '').trim() };
    if (out.filename.length === 0) throw new Error(`attachment ${at + 1} has no filename`);
    if (said(file.contentType) !== undefined) out.contentType = String(file.contentType).trim();
    if (typeof file.base64 === 'string' && file.base64.length > 0) out.base64 = file.base64;
    else if (file.text !== undefined && file.text !== null) out.text = String(file.text);
    else throw new Error(`${out.filename} has nothing in it: give its base64 or its text`);
    return out;
  });
}

/**
 * Files an agent names by the key the tool that made them answered, read out
 * of the session's store with the type the store recorded. Never bytes in the
 * call: a few kilobytes of base64 written back into a tool call arrives a
 * character wrong.
 */
function kept(files) {
  if (files === undefined || files === null || files === '') return [];
  const listed = Array.isArray(files) ? files : [files];
  return listed.map((file, at) => {
    const key = typeof file === 'string' ? file.trim() : String(file?.key ?? '').trim();
    if (key.length === 0) {
      throw new Error(`attachment ${at + 1} names no key: give { "key": "...", "filename": "..." } with the key the tool that made the file answered`);
    }
    const held = orknux.session.store.get(key);
    if (typeof held !== 'string' || held.length === 0) {
      throw new Error(
        `nothing is kept under ${key} in this conversation: make the file again and pass the key that answer ` +
          'carried. A key is only good in the conversation it was made in.',
      );
    }
    const kind = typeof orknux.session.store.kind === 'function' ? orknux.session.store.kind(key) : null;
    const contentType = kind && typeof kind.contentType === 'string' ? kind.contentType : undefined;
    const bare = contentType ? contentType.split(';')[0].trim().toLowerCase() : undefined;
    const named = typeof file === 'object' && file !== null ? said(file.filename) : undefined;
    const filename = named ?? `${key.replace(/[^\w.-]+/g, '-')}${bare && EXTENSIONS[bare] && !key.endsWith(`.${EXTENSIONS[bare]}`) ? `.${EXTENSIONS[bare]}` : ''}`;
    const out = { filename };
    if (contentType) out.contentType = contentType;
    if (kind && kind.binary) out.base64 = held;
    else out.text = held;
    return out;
  });
}

/** One mail through the server's door, answered or thrown in its own words. */
function sent(connection, settings, message) {
  if (typeof orknux.mail !== 'object' || orknux.mail === null || typeof orknux.mail.send !== 'function') {
    throw new Error(NEEDS_SERVER);
  }
  const answered = orknux.mail.send(account(connection, settings), message);
  if (answered === null || typeof answered !== 'object') throw new Error('the mail came back as nothing');
  if (typeof answered.error === 'string') {
    if (/not granted MAIL_SEND/.test(answered.error)) throw new Error(UNGRANTED);
    // Gmail's own refusal of a password - 535 - is nearly always an account password where an app password belongs.
    if (/\b535\b|Username and Password not accepted|BadCredentials/i.test(answered.error)) {
      throw new Error(
        `Gmail refused the login: ${answered.error}. The connection's password has to be an app password ` +
          '(https://myaccount.google.com/apppasswords), not the account\'s own; Google takes no other over SMTP.',
      );
    }
    throw new Error(answered.permanent === false ? `${answered.error} - this may pass; try again shortly` : answered.error);
  }
  return answered;
}

/** A mail as the door takes it, from what a call said. */
function message({ to, cc, bcc, subject, text, html, replyTo, fromName, inReplyTo, references, attachments }) {
  const out = {
    to: addresses(to),
    cc: addresses(cc),
    bcc: addresses(bcc),
    subject: String(subject ?? ''),
  };
  if (out.to.length + out.cc.length + out.bcc.length === 0) {
    throw new Error('who is it for? give at least one address in to, cc or bcc');
  }
  if (out.subject.trim().length === 0) throw new Error('the mail has no subject; give one');
  if (said(text) !== undefined) out.text = String(text);
  if (said(html) !== undefined) out.html = String(html);
  if (out.text === undefined && out.html === undefined) throw new Error('the mail has no body: give text, html or both');
  if (said(replyTo) !== undefined) out.replyTo = String(replyTo).trim();
  if (said(fromName) !== undefined) out.fromName = String(fromName).trim();
  if (said(inReplyTo) !== undefined) out.inReplyTo = String(inReplyTo).trim();
  const thread = ids(references);
  if (thread.length > 0) out.references = thread;
  if (attachments.length > 0) out.attachments = attachments;
  return out;
}

/**
 * What an answer to a mail carries: Re: on the subject once, In-Reply-To the
 * mail answered, and References the thread so far with that mail at its end -
 * which is what Gmail, Outlook and every other program thread by.
 */
function answering(subject, inReplyTo, references) {
  const parent = String(inReplyTo ?? '').trim();
  if (parent.length === 0) {
    throw new Error("which mail does this answer? give its messageId as inReplyTo - reading a mail answers it");
  }
  const thread = ids(references);
  if (thread[thread.length - 1] !== parent) thread.push(parent);
  const title = String(subject ?? '').trim();
  return {
    subject: /^re:/i.test(title) ? title : `Re: ${title}`,
    inReplyTo: parent,
    references: thread,
  };
}

const GMAIL = {
  name: 'gmail',
  type: 'connection',
  required: false,
  description:
    'Which Gmail account to send as: a Gmail (send) connection - an Email (SMTP) one to smtp.gmail.com - holding an app password. ' +
    'Left out, the one chosen on the Gmail plugin\'s page.',
};

/** Beside the Gmail (send) form: the one thing about Gmail nobody guesses is the app password. */
const SEND_GUIDE = [
  'Google takes an **app password** here, not the account\'s own password.',
  '',
  '1. Turn on **2-Step Verification** for the account, if it is not on: ' +
    '[myaccount.google.com/security](https://myaccount.google.com/security).',
  '2. Make an app password at [myaccount.google.com/apppasswords](https://myaccount.google.com/apppasswords) - ' +
    'name it Orknux - and copy the 16 letters it shows once.',
  '3. **Username** is your Google address, and **Password** the app password, spaces or not. **From Address** ' +
    'is the same address unless you type one added under *Send mail as* in Gmail\'s settings.',
  '',
  'The server is filled in: smtp.gmail.com, port 587 with STARTTLS. Port 465 with TLS works too, where a ' +
    'firewall lets only that out. **Test Connection** signs in without sending anything.',
  '',
  'Then choose this connection under **Gmail** on the workspace\'s **Plugins** page, and accept `MAIL_SEND`. ' +
    'A Google Workspace account whose administrator turned app passwords off cannot sign in this way.',
].join('\n');

/** Beside the Gmail (inbox) form. */
const INBOX_GUIDE = [
  'Agents granted this connection read the mailbox with **mail_list** and **mail_read** - read only; nothing is ' +
    'marked, moved or deleted - and the plugin\'s **gmail_reply** answers a mail in its thread.',
  '',
  '1. In Gmail, **Settings → See all settings → Forwarding and POP/IMAP**: make sure **IMAP access** is on.',
  '2. An **app password**, as for sending - [myaccount.google.com/apppasswords](https://myaccount.google.com/apppasswords), ' +
    'with 2-Step Verification on. One can serve both connections.',
  '3. **Username** is your Google address, and **Password** the app password.',
  '',
  'The server is filled in: imap.gmail.com, port 993 with TLS. **Folder** starts at INBOX; `[Gmail]/All Mail` ' +
    'reads everything, archived mail included.',
].join('\n');

const SENT_DESCRIPTION =
  'Answers the Message-ID it was sent with - what a reply to it names as inReplyTo - and who it went to.';

export default class Gmail extends OrknuxPlugin {

  id() {
    return 'gmail';
  }

  apiVersion() {
    return 1;
  }

  parameters() {
    return [
      new OrknuxParameter({
        name: 'gmail',
        description:
          'The Gmail account mail goes out from when a call does not name one: a connection added as ' +
          'Gmail (send), which fills in smtp.gmail.com and leaves your Google address and an app password to ' +
          'type - Google no longer takes an account\'s own password over SMTP; make one at ' +
          'myaccount.google.com/apppasswords with 2-Step Verification on. Any Email (SMTP) connection to ' +
          'smtp.gmail.com does as well.',
        type: 'connection',
        connectionType: 'SMTP',
        required: false,
      }),
    ];
  }

  permissions() {
    return [];
  }

  capabilities() {
    // The server sends; the plugin says what.
    return ['MAIL_SEND'];
  }

  /*
   * Gmail's two servers, as presets of the built-in kinds rather than kinds of
   * our own: Add Connection offers "Gmail (send)" and "Gmail (inbox)", opens
   * the ordinary SMTP or IMAP form with the server filled in, and saves an
   * ordinary connection - so this plugin's own calls, the mail action and the
   * mail_list and mail_read tools all take it. Only the account and its app
   * password are left to type.
   */
  connectionTypes() {
    return [
      {
        name: 'gmail_smtp',
        label: 'Gmail (send)',
        description: 'Send mail as a Google account, through smtp.gmail.com.',
        basedOn: 'SMTP',
        preset: { url: 'smtp.gmail.com', smtpPort: 587, smtpSecurity: 'STARTTLS' },
        guide: SEND_GUIDE,
      },
      {
        name: 'gmail_imap',
        label: 'Gmail (inbox)',
        description: 'Let agents read a Google account\'s mailbox, through imap.gmail.com.',
        basedOn: 'IMAP',
        preset: { url: 'imap.gmail.com', smtpPort: 993, smtpSecurity: 'TLS', mailFolder: 'INBOX' },
        guide: INBOX_GUIDE,
      },
    ];
  }

  objects() {
    return [
      new OrknuxObject({
        name: 'SentMail',
        description: 'A mail Gmail accepted.',
        properties: [
          { name: 'messageId', kind: 'string', description: 'Its Message-ID: what a reply names as inReplyTo, and what Gmail can be searched by (rfc822msgid:).' },
          { name: 'to', kind: 'array', of: 'string' },
          { name: 'cc', kind: 'array', of: 'string' },
          { name: 'bcc', kind: 'array', of: 'string' },
          { name: 'subject', kind: 'string' },
          { name: 'attachments', kind: 'number', description: 'How many files it carried.' },
        ],
      }),
    ];
  }

  functions() {
    return [
      new OrknuxFunction({
        name: 'send',
        description:
          'Sends a mail from a Gmail account. to, cc and bcc are addresses separated by commas ' +
          '("Jane Doe" <jane@example.com>, bob@example.com); bcc is sent to and named to nobody. text is the ' +
          'body; html, where given, is what mail programs show, with text as the fallback. attachments is a list ' +
          'of { filename, contentType, base64 } or { filename, text }. ' + SENT_DESCRIPTION,
        params: [
          { name: 'to', type: 'string' },
          { name: 'subject', type: 'string' },
          { name: 'text', type: 'string' },
          { name: 'html', type: 'string', required: false, default: '' },
          { name: 'cc', type: 'string', required: false, default: '' },
          { name: 'bcc', type: 'string', required: false, default: '' },
          { name: 'replyTo', type: 'string', required: false, default: '' },
          { name: 'fromName', type: 'string', required: false, default: '' },
          { name: 'attachments', type: 'array', required: false, default: [] },
          GMAIL,
        ],
        returnType: 'SentMail',
        run: (to, subject, text, html, cc, bcc, replyTo, fromName, attachments, gmail) => {
          return sent(gmail, this.settings, message({ to, cc, bcc, subject, text, html, replyTo, fromName, attachments: given(attachments) }));
        },
      }),

      new OrknuxFunction({
        name: 'reply',
        description:
          'Answers a mail from a Gmail account, in its thread: inReplyTo is the Message-ID of the mail answered, ' +
          'references the thread before it; Re: is put on the subject once. to is who the answer goes to - the ' +
          "mail's Reply-To where it has one, otherwise its sender. " + SENT_DESCRIPTION,
        params: [
          { name: 'to', type: 'string' },
          { name: 'subject', type: 'string' },
          { name: 'text', type: 'string' },
          { name: 'inReplyTo', type: 'string' },
          { name: 'references', type: 'string', required: false, default: '' },
          { name: 'html', type: 'string', required: false, default: '' },
          { name: 'cc', type: 'string', required: false, default: '' },
          { name: 'attachments', type: 'array', required: false, default: [] },
          GMAIL,
        ],
        returnType: 'SentMail',
        run: (to, subject, text, inReplyTo, references, html, cc, attachments, gmail) => {
          const thread = answering(subject, inReplyTo, references);
          return sent(gmail, this.settings, message({ to, cc, text, html, ...thread, attachments: given(attachments) }));
        },
      }),
    ];
  }

  /*
   * Not the functions as they stand, for one argument: a workflow node hands
   * a file over as base64 because it has no conversation to keep one in, and
   * a model holds a key to a file some other tool made. Bytes written back
   * into a tool call arrive a character wrong, so the agents' surface takes
   * the key and reads the bytes itself.
   */
  tools() {
    const files = {
      name: 'attachments',
      type: 'array',
      required: false,
      default: [],
      description:
        'Files, by the key the tool that made or kept them answered: [{ "key": "picture.1k3af9", "filename": "chart.png" }]. ' +
        'The filename is what the reader sees; left out, it is made from the key.',
    };
    const sending =
      'This sends a real mail the moment it is called, from the Gmail account, to every address given - ' +
      'send only what you were asked to, to whom you were asked to, and say in your answer what went where. ';
    return [
      new OrknuxTool({
        name: 'send',
        description:
          'Sends a mail from a Gmail account. ' + sending +
          'to, cc and bcc are lists of addresses ("Jane Doe <jane@example.com>"); bcc is named to nobody. ' +
          'text is the body; html, where given, is what mail programs show. ' + SENT_DESCRIPTION,
        params: [
          { name: 'to', type: 'array', description: '["jane@example.com"]' },
          { name: 'subject', type: 'string' },
          { name: 'text', type: 'string' },
          { name: 'html', type: 'string', required: false, default: '' },
          { name: 'cc', type: 'array', required: false, default: [] },
          { name: 'bcc', type: 'array', required: false, default: [] },
          { name: 'replyTo', type: 'string', required: false, default: '' },
          files,
          GMAIL,
        ],
        returnType: 'SentMail',
        run: (to, subject, text, html, cc, bcc, replyTo, attachments, gmail) => {
          return sent(gmail, this.settings, message({ to, cc, bcc, subject, text, html, replyTo, attachments: kept(attachments) }));
        },
      }),

      new OrknuxTool({
        name: 'reply',
        description:
          'Answers a mail from a Gmail account, in its thread. ' + sending +
          'inReplyTo is the messageId of the mail answered and references the thread before it, as reading the ' +
          "mail answers them; Re: is put on the subject once. to is the mail's replyTo where it has one, " +
          'otherwise its sender. ' + SENT_DESCRIPTION,
        params: [
          { name: 'to', type: 'array', description: '["jane@example.com"]' },
          { name: 'subject', type: 'string' },
          { name: 'text', type: 'string' },
          { name: 'inReplyTo', type: 'string' },
          { name: 'references', type: 'array', required: false, default: [] },
          { name: 'html', type: 'string', required: false, default: '' },
          { name: 'cc', type: 'array', required: false, default: [] },
          files,
          GMAIL,
        ],
        returnType: 'SentMail',
        run: (to, subject, text, inReplyTo, references, html, cc, attachments, gmail) => {
          const thread = answering(subject, inReplyTo, references);
          return sent(gmail, this.settings, message({ to, cc, text, html, ...thread, attachments: kept(attachments) }));
        },
      }),
    ];
  }
}
