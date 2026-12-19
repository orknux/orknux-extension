/*
 * Microsoft Teams, as a plugin.
 *
 * Teams has no Socket Mode. Slack's websocket is what lets an installation
 * behind a firewall hear about a message without publishing a port, and there
 * is nothing on the Teams side that does the same job: the two ways Microsoft
 * delivers a message are an Azure Bot messaging endpoint and a Graph change
 * notification, and both of them are Microsoft calling a URL of ours. So the
 * receiving half here is a Teams **outgoing webhook** - the one delivery Teams
 * offers that needs no Azure application, no Graph consent and no subscription
 * to renew - pointed at one of this installation's webhook triggers.
 *
 * What makes that safe to point at the open internet is the header Teams sends
 * with it. Every request carries `Authorization: HMAC <signature>`, where the
 * signature is HMAC-SHA256 of the exact bytes of the body, keyed by the security
 * token Teams handed out when the webhook was created. Checking that is pure
 * arithmetic over the request, which is precisely what a plugin can do and what
 * a webhook trigger's `FUNCTION` authentication was built to ask - so `verify`
 * below is the gatekeeper, and the token reaches it as a secret parameter,
 * which means a workspace variable, which means the encrypted column.
 *
 * The sending half is not here at all, and that is deliberate. A plugin has no
 * network - no files, no sockets, no host - so it could not call Graph even if
 * it wanted to, and it should not want to: an outgoing call made from inside a
 * sandbox would go round the installation's proxy rules, which every other call
 * this product makes obeys. So a message is sent by an HTTP request action
 * against a connection, the way any other API is called here, and what this
 * plugin contributes is the shape of the request: `message` builds the body
 * Graph expects and `channelUrl` and `replyUrl` build the addresses, so nobody
 * has to keep Graph's spelling in their head or in a workflow's fields.
 *
 * Nothing on this file asks for a permission. Everything it does is arithmetic
 * and string handling — and the arithmetic is `orknux.crypto`'s now, which is
 * not a grant either: a digest reaches nothing, sends nothing and learns
 * nothing, so it needs no capability and no dialog. The SHA-256 that used to
 * be written out here by hand is gone, along with the statement budget it ate
 * and the constant-time comparison that a JIT was free to stop making
 * constant-time.
 *
 * Licensed under the Apache License, Version 2.0.
 * SPDX-License-Identifier: Apache-2.0
 */

/** The Graph host every address below is built on. */
const GRAPH = 'https://graph.microsoft.com/v1.0';
/** A field off something that may not be an object at all, since this is reading a request. */
function field(holder, name) {
  return holder !== null && typeof holder === 'object' ? holder[name] : undefined;
}

function textOf(holder, name) {
  const value = field(holder, name);
  return typeof value === 'string' ? value : '';
}


/*
 * The app package Teams takes for a bot: a zip holding manifest.json and two
 * icons, which an administrator uploads under Apps -> Manage your apps ->
 * Upload an app. Built here, on the Admin page this plugin adds, so nobody has
 * to keep Microsoft's manifest schema in their head.
 *
 * The zip is written out longhand, stored rather than deflated. No library
 * reaches the sandbox - a plugin has no npm at run time and no zlib - and three
 * small files need no compression: a stored zip is a header per file, a CRC and
 * a directory at the end, which is less code than any library would cost to
 * vendor. pack.mjs writes its zips the same way, for its own reasons.
 */

/*
 * Two kinds of package, one bot underneath. A Teams bot is the classic app,
 * on manifest 1.17, which every Teams client reads. An agent is what Microsoft
 * now calls a custom engine agent: the same bot, declared under
 * copilotAgents.customEngineAgents so it is offered in Microsoft 365 Copilot as
 * well as in Teams. That needs manifest 1.21 or later - 1.22 is the first with
 * the shape that has stayed since - the bot must have the personal scope, and
 * it gains the copilot one.
 */
const KINDS = {
  bot: { version: '1.17', schema: 'https://developer.microsoft.com/en-us/json-schemas/teams/v1.17/MicrosoftTeams.schema.json' },
  agent: { version: '1.22', schema: 'https://developer.microsoft.com/json-schemas/teams/v1.22/MicrosoftTeams.schema.json' },
};

/** The Orknux mark, as Teams wants it: 192 px in colour on a full-bleed ground, and 32 px white on transparent. */
const DEFAULT_COLOR_ICON = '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';
const DEFAULT_OUTLINE_ICON = 'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAACGklEQVR4nOxXuUpDURCdBDfcsBALC8ElCm5ELVwa7fUDbAVxqayE2Kq4YGnhjm3+QjsFcUEUURELxcLKSoyC8UwYyc3Nu29FYpEDh7lvMjPn5L53H0mYcoww5Rh5A//bQDKZXKCAwIx58msAGMCAY7CavAtXcy+W/RTAwDPYC55iWDO5F2/lHul9sqstIGcDjDrwBIPPyR26wQpZBzKgNleCg8r1F3gr6xaw0MWMLDjdgoRFLg5GwbJQKNTB5LXk4hb1n2SDkN2H2PI7hIhcvoHTEIw79IwibIBVkrpHj/H5CdsMmlDEv8FhJ3GG1IxIDyOCWePGeoN4KcIjWCOpFQyeIw/AjGWEmFy+gvWY8a7XmXYgpognwVXyjjVK7wLPmrUqytoBOK9FeABLJHUB513kA3Jso3LJ35534VWtsdqBRUWccUj+cais+bZmvdozDMBxG8KYzZAgBhgT0IgYDRjQR/5h1VtEJgO4P9cIO1pDlPxD790WjbSm3oEt4ieWj2CppPhN1o7Ge/IAzGlCYLHfb+zuIZSCZSXFA3bJO/Ypc7uXdPGUnlUn3PMp4KNYq6SnMGCLXAD9kwibSuoFbET/h15r+RBKof7m28TgdTFnEi4H9zRxRsxKPKVFNsCwK4Q2LX0jApfgleTawU5wBmzQ6s8g3mPScDIwhHBAwTAAA0fkx4CY4N90xeQPCTtxVwb+Gvk/JnkDPwAAAP//Cw4nIwAAAAZJREFUAwAUDKzdmtMPTgAAAABJRU5ErkJggg==';

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SEMVER = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;
const COLOUR = /^#[0-9a-f]{6}$/i;
const SCOPES = ['personal', 'team', 'groupChat'];

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function toBase64(bytes) {
  let out = '';
  for (let at = 0; at < bytes.length; at += 3) {
    const a = bytes[at], b = bytes[at + 1], c = bytes[at + 2];
    out += BASE64[a >> 2] + BASE64[((a & 3) << 4) | ((b ?? 0) >> 4)] +
      (b === undefined ? '=' : BASE64[((b & 15) << 2) | ((c ?? 0) >> 6)]) +
      (c === undefined ? '=' : BASE64[c & 63]);
  }
  return out;
}

function fromBase64(text) {
  const clean = String(text).replace(/^data:[^,]*,/, '').replace(/[^A-Za-z0-9+/]/g, '');
  const bytes = [];
  for (let at = 0; at < clean.length; at += 4) {
    const n = [0, 1, 2, 3].map((k) => (at + k < clean.length ? BASE64.indexOf(clean[at + k]) : -1));
    bytes.push((n[0] << 2) | (n[1] >> 4));
    if (n[2] >= 0) bytes.push(((n[1] & 15) << 4) | (n[2] >> 2));
    if (n[3] >= 0) bytes.push(((n[2] & 3) << 6) | n[3]);
  }
  return Uint8Array.from(bytes);
}

function utf8(text) {
  const bytes = [];
  for (const char of String(text)) {
    let code = char.codePointAt(0);
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 63));
    else if (code < 0x10000) bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    else bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
  }
  return Uint8Array.from(bytes);
}

const CRC_TABLE = (() => {
  const table = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table.push(c >>> 0);
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let at = 0; at < bytes.length; at++) crc = CRC_TABLE[(crc ^ bytes[at]) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** A stored zip of `files`, each { name, bytes }, with one fixed timestamp so the same input gives the same bytes. */
function zip(files) {
  const out = [];
  const central = [];
  let offset = 0;
  const push16 = (into, v) => into.push(v & 255, (v >> 8) & 255);
  const push32 = (into, v) => into.push(v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255);
  const TIME = 0, DATE = (2026 - 1980) << 9 | 1 << 5 | 1;
  for (const file of files) {
    const name = utf8(file.name);
    const crc = crc32(file.bytes);
    const local = [];
    push32(local, 0x04034b50); push16(local, 20); push16(local, 0x0800); push16(local, 0);
    push16(local, TIME); push16(local, DATE); push32(local, crc);
    push32(local, file.bytes.length); push32(local, file.bytes.length);
    push16(local, name.length); push16(local, 0);
    const entry = [];
    push32(entry, 0x02014b50); push16(entry, 20); push16(entry, 20); push16(entry, 0x0800); push16(entry, 0);
    push16(entry, TIME); push16(entry, DATE); push32(entry, crc);
    push32(entry, file.bytes.length); push32(entry, file.bytes.length);
    push16(entry, name.length); push16(entry, 0); push16(entry, 0); push16(entry, 0); push16(entry, 0);
    push32(entry, 0); push32(entry, offset);
    central.push(...entry, ...name);
    out.push(...local, ...name, ...file.bytes);
    offset += local.length + name.length + file.bytes.length;
  }
  const end = [];
  push32(end, 0x06054b50); push16(end, 0); push16(end, 0); push16(end, files.length); push16(end, files.length);
  push32(end, central.length); push32(end, offset); push16(end, 0);
  return Uint8Array.from([...out, ...central, ...end]);
}

/** A PNG's width and height, or null for bytes that are not one. */
function pngSize(bytes) {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < 24 || signature.some((b, at) => bytes[at] !== b)) return null;
  const read = (at) => ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
  return { width: read(16), height: read(20) };
}

/** The manifest for `form`, or the first thing wrong with it, in words. */
function manifestOf(form) {
  const text = (name) => (typeof form?.[name] === 'string' ? form[name].trim() : '');
  const problems = [];
  const botId = text('botId');
  if (!GUID.test(botId)) problems.push('The bot\'s app ID is a GUID, as Azure shows it under the bot\'s Configuration: Microsoft App ID.');
  const shortName = text('shortName');
  if (shortName === '' || shortName.length > 30) problems.push('The name is 1 to 30 characters.');
  const fullName = text('fullName') || shortName;
  if (fullName.length > 100) problems.push('The full name is at most 100 characters.');
  const shortDescription = text('shortDescription');
  if (shortDescription === '' || shortDescription.length > 80) problems.push('The short description is 1 to 80 characters.');
  const fullDescription = text('fullDescription') || shortDescription;
  if (fullDescription.length > 4000) problems.push('The full description is at most 4000 characters.');
  const developer = text('developerName');
  if (developer === '' || developer.length > 32) problems.push('The developer\'s name is 1 to 32 characters.');
  for (const [name, said] of [['websiteUrl', 'website'], ['privacyUrl', 'privacy statement'], ['termsUrl', 'terms of use']]) {
    if (!/^https:\/\/[^\s]+$/.test(text(name))) problems.push('The ' + said + ' is an https:// address.');
  }
  const version = text('version') || '1.0.0';
  if (!SEMVER.test(version)) problems.push('The version is three numbers, such as 1.0.0; raise it to update an app already uploaded.');
  const accentColor = text('accentColor') || '#09090B';
  if (!COLOUR.test(accentColor)) problems.push('The accent colour is #RRGGBB.');
  const kind = text('kind') || 'bot';
  if (!(kind in KINDS)) problems.push('The package is a Teams bot or an agent for Copilot and Teams.');
  const chosen = Array.isArray(form?.scopes) ? form.scopes.filter((one) => SCOPES.includes(one)) : [];
  // An agent is a bot with the personal scope, which Microsoft requires, and is talked to in Copilot too.
  const scopes = kind === 'agent' ? ['copilot', ...new Set(['personal', ...chosen])] : chosen;
  if (scopes.length === 0) problems.push('Choose at least one place the bot can be talked to.');
  if (problems.length > 0) return { problems };
  const agent = kind === 'agent' ? { copilotAgents: { customEngineAgents: [{ type: 'bot', id: botId.toLowerCase() }] } } : {};
  return {
    manifest: {
      $schema: KINDS[kind].schema,
      manifestVersion: KINDS[kind].version,
      version,
      // The bot's id doubles as the app's: uploading again with it updates the app rather than adding a second.
      id: botId.toLowerCase(),
      developer: { name: developer, websiteUrl: text('websiteUrl'), privacyUrl: text('privacyUrl'), termsOfUseUrl: text('termsUrl') },
      name: { short: shortName, full: fullName },
      description: { short: shortDescription, full: fullDescription },
      icons: { color: 'color.png', outline: 'outline.png' },
      accentColor: accentColor.toUpperCase(),
      bots: [{ botId: botId.toLowerCase(), scopes, supportsFiles: false, isNotificationOnly: false }],
      ...agent,
      permissions: ['identity', 'messageTeamMembers'],
      validDomains: [],
    },
  };
}

/** One uploaded icon, checked for the size Teams refuses anything but; null where none was given. */
function iconOf(given, width, said) {
  if (typeof given !== 'string' || given === '') return { bytes: null };
  const bytes = fromBase64(given);
  const size = pngSize(bytes);
  if (size === null) return { problem: 'The ' + said + ' icon is not a PNG.' };
  if (size.width !== width || size.height !== width) {
    return { problem: 'The ' + said + ' icon is ' + size.width + ' x ' + size.height + ' pixels; Teams takes ' + width + ' x ' + width + '.' };
  }
  return { bytes };
}

/** The package: manifest.json and the two icons, as Teams reads them from the top of the zip. */
function teamsPackage(form) {
  const made = manifestOf(form);
  if (made.problems) return { problems: made.problems };
  const color = iconOf(form.colorIcon, 192, 'colour');
  const outline = iconOf(form.outlineIcon, 32, 'outline');
  const problems = [color.problem, outline.problem].filter(Boolean);
  if (problems.length > 0) return { problems };
  const manifest = JSON.stringify(made.manifest, null, 2);
  const bytes = zip([
    { name: 'manifest.json', bytes: utf8(manifest) },
    { name: 'color.png', bytes: color.bytes ?? fromBase64(DEFAULT_COLOR_ICON) },
    { name: 'outline.png', bytes: outline.bytes ?? fromBase64(DEFAULT_OUTLINE_ICON) },
  ]);
  const slug = made.manifest.name.short.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'bot';
  return {
    manifest,
    file: { filename: slug + (made.manifest.copilotAgents ? '-agent-' : '-teams-') + made.manifest.version + '.zip', base64: toBase64(bytes), contentType: 'application/zip' },
  };
}

/** The Admin page: a form whose answers become the package. Drawn in the interface's card, with its look. */
const PACKAGE_PAGE = `
<style>
  .page{width:100%}
  .section{border:1px solid var(--color-border);border-radius:8px;padding:20px;margin:0 0 16px;background:var(--color-surface-raised)}
  .section > h2{margin:0 0 4px}
  .section > .about{color:var(--color-text-secondary);font-size:13px;margin:0 0 16px}
  .steps{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:10px;counter-reset:step}
  .steps li{counter-increment:step;display:flex;gap:12px;align-items:baseline}
  .steps li::before{content:counter(step);flex:none;width:22px;height:22px;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;
    font-size:12px;font-weight:600;color:var(--color-text-primary);background:var(--color-surface-hover);transform:translateY(-1px)}
  .two{display:grid;grid-template-columns:1fr 1fr;gap:0 20px}
  @media (max-width:640px){.two{grid-template-columns:1fr}}
  .hint{font-size:12px;color:var(--color-text-secondary);margin:6px 0 0}
  .mono{font-family:var(--font-mono);font-size:13px}
  .kinds{display:grid;grid-template-columns:1fr 1fr;gap:12px}
  @media (max-width:640px){.kinds{grid-template-columns:1fr}}
  .kind{display:flex;gap:10px;align-items:flex-start;margin:0;padding:14px;border:1px solid var(--color-border);border-radius:8px;cursor:pointer;font-weight:400;background:var(--color-surface)}
  .kind:has(input:checked){border-color:var(--color-accent-brand);box-shadow:0 0 0 1px var(--color-accent-brand)}
  .kind input{margin-top:3px}
  .kind b{display:block;color:var(--color-text-primary);font-weight:600;margin-bottom:2px}
  .kind span{display:block;font-size:12px;color:var(--color-text-secondary)}
  .badge{display:inline-block;margin-left:6px;padding:0 6px;border-radius:999px;font-size:11px;font-weight:500;color:var(--color-text-secondary);border:1px solid var(--color-border)}
  .colour{display:flex;gap:8px}
  .colour input[type=color]{flex:none;width:38px;height:34px;padding:2px;cursor:pointer}
  fieldset{border:0;padding:0;margin:0}
  legend{color:var(--color-text-primary);font-size:13px;font-weight:500;margin-bottom:8px;padding:0}
  .scopes{display:flex;flex-wrap:wrap;gap:8px}
  .scopes label{display:inline-flex;gap:8px;align-items:center;margin:0;padding:6px 12px;border:1px solid var(--color-border);border-radius:999px;font-weight:400;cursor:pointer;background:var(--color-surface)}
  .scopes label:has(input:disabled){opacity:.7;cursor:default}
  .icon{display:flex;gap:16px;align-items:center;padding:14px;border:1px solid var(--color-border);border-radius:8px;background:var(--color-surface)}
  .icon .well{flex:none;width:72px;height:72px;border-radius:8px;display:flex;align-items:center;justify-content:center;background:var(--color-bg);border:1px solid var(--color-border)}
  .icon .about{min-width:0;flex:1}
  .icon .about b{display:block;color:var(--color-text-primary);font-weight:600}
  .icon .about span{display:block;font-size:12px;color:var(--color-text-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .icon .buttons{display:flex;gap:8px;margin-top:8px}
  .icon input[type=file]{position:absolute;width:1px;height:1px;opacity:0;pointer-events:none}
  .pick{display:inline-block;margin:0;font-size:13px;font-weight:500;border-radius:6px;padding:5px 12px;cursor:pointer;border:1px solid var(--color-border);background:var(--color-surface-raised);color:var(--color-text-primary)}
  .pick:hover{background:var(--color-surface-hover)}
  .pick:focus-within{border-color:var(--color-text-secondary)}
  .actions{display:flex;gap:12px;align-items:center;margin:4px 0 16px}
  .actions button{padding:8px 18px}
  .done{color:var(--color-text-secondary)}
  .error p{margin:0 0 4px}
  #after ol{margin:0 0 12px;padding-left:20px}
  #after li{margin:0 0 6px}
  summary{cursor:pointer;color:var(--color-text-secondary)}
  .section > .field:last-child{margin-bottom:0}
</style>
<div class="page">
<section class="section">
  <h2>Before you start</h2>
  <p class="about">Teams talks to Orknux through an Azure Bot, which you make once.</p>
  <ol class="steps">
    <li><span>In the Azure portal, create an <b>Azure Bot</b> - single tenant, in your organisation's tenant. The free tier covers Teams.</span></li>
    <li><span>Under its <b>Configuration</b>, copy the <b>Microsoft App ID</b>; that is the bot's app ID below.</span></li>
    <li><span>Under <b>Channels</b>, add <b>Microsoft Teams</b>.</span></li>
  </ol>
</section>
<form id="form" novalidate>
  <section class="section">
    <h2>Package type</h2>
    <p class="about">What Teams is handed: both are the same bot.</p>
    <div class="kinds">
      <label class="kind"><input type="radio" name="kind" value="bot" checked><span><b>Teams bot</b><span>The classic Teams app: the bot in direct messages, channels and group chats. Every Teams client reads it.</span></span></label>
      <label class="kind"><input type="radio" name="kind" value="agent"><span><b>Agent for Copilot and Teams<em class="badge">Preview</em></b><span>Also offered in Microsoft 365 Copilot, as Microsoft now recommends. Always takes direct messages; your tenant may not offer it in Copilot yet.</span></span></label>
    </div>
  </section>
  <section class="section">
    <h2>The app</h2>
    <p class="about">What people see in Teams.</p>
    <div class="field"><label for="botId">Bot's app ID</label><input id="botId" name="botId" class="mono" placeholder="00000000-0000-0000-0000-000000000000" required>
      <p class="hint">The Microsoft App ID from the Azure Bot. It is the app's own ID too, so a package made again updates the app instead of adding another.</p></div>
    <div class="two">
      <div class="field"><label for="shortName">Name</label><input id="shortName" name="shortName" maxlength="30" value="Orknux">
        <p class="hint">What people type after @. Up to 30 characters.</p></div>
      <div class="field"><label for="fullName">Full name</label><input id="fullName" name="fullName" maxlength="100" placeholder="The name, if left empty">
        <p class="hint">Shown in the app's details. Up to 100 characters.</p></div>
      <div class="field"><label for="version">Version</label><input id="version" name="version" class="mono" value="1.0.0">
        <p class="hint">Raise it each time you upload the app again.</p></div>
      <div class="field"><label for="accentColor">Accent colour</label><div class="colour"><input type="color" id="accentPicker" value="#09090b" aria-label="Pick the accent colour"><input id="accentColor" name="accentColor" class="mono" value="#09090B"></div>
        <p class="hint">Behind the icon in Teams.</p></div>
    </div>
    <div class="field"><label for="shortDescription">Short description</label><input id="shortDescription" name="shortDescription" maxlength="80" value="Your Orknux agents, in Teams.">
      <p class="hint">Up to 80 characters.</p></div>
    <div class="field"><label for="fullDescription">Full description</label><textarea id="fullDescription" name="fullDescription" maxlength="4000" placeholder="The short description, if left empty"></textarea></div>
    <fieldset><legend>Where it can be talked to</legend>
      <div class="scopes">
        <label><input type="checkbox" name="scopes" value="personal" id="personal" checked> Direct messages</label>
        <label><input type="checkbox" name="scopes" value="team" checked> Team channels</label>
        <label><input type="checkbox" name="scopes" value="groupChat" checked> Group chats</label>
      </div>
    </fieldset>
  </section>
  <section class="section">
    <h2>Who publishes it</h2>
    <p class="about">Teams shows these in the app's details and requires all four; your organisation's own pages will do.</p>
    <div class="two">
      <div class="field"><label for="developerName">Developer</label><input id="developerName" name="developerName" maxlength="32" placeholder="Your organisation"></div>
      <div class="field"><label for="websiteUrl">Website</label><input id="websiteUrl" name="websiteUrl" placeholder="https://"></div>
      <div class="field"><label for="privacyUrl">Privacy statement</label><input id="privacyUrl" name="privacyUrl" placeholder="https://"></div>
      <div class="field"><label for="termsUrl">Terms of use</label><input id="termsUrl" name="termsUrl" placeholder="https://"></div>
    </div>
  </section>
  <section class="section">
    <h2>Icons</h2>
    <p class="about">The Orknux mark unless you choose your own.</p>
    <div class="two">
      <div class="icon"><div class="well"><img id="colorPreview" width="56" height="56" alt="" src="data:image/png;base64,${DEFAULT_COLOR_ICON}"></div>
        <div class="about"><b>Colour icon</b><span>192 x 192 PNG, in colour</span><span id="colorName">The Orknux mark</span>
          <div class="buttons"><label class="pick">Choose PNG<input id="colorIcon" type="file" accept="image/png"></label><button type="button" class="reset" data-icon="colorIcon" hidden>Use the Orknux mark</button></div></div></div>
      <div class="icon"><div class="well"><img id="outlinePreview" width="32" height="32" alt="" src="data:image/png;base64,${DEFAULT_OUTLINE_ICON}"></div>
        <div class="about"><b>Outline icon</b><span>32 x 32 PNG, white on transparent</span><span id="outlineName">The Orknux mark</span>
          <div class="buttons"><label class="pick">Choose PNG<input id="outlineIcon" type="file" accept="image/png"></label><button type="button" class="reset" data-icon="outlineIcon" hidden>Use the Orknux mark</button></div></div></div>
    </div>
  </section>
  <div class="actions"><button type="submit" id="make">Download package</button><span id="said" class="done"></span></div>
  <div id="problems" class="error"></div>
</form>
<section id="after" class="section" hidden>
  <h2>Then</h2>
  <ol>
    <li>In Teams, open <b>Apps</b> -> <b>Manage your apps</b> -> <b>Upload an app</b> -> <b>Upload an app to your organisation's app catalogue</b>, and choose the file.</li>
    <li>If it is not offered, allow custom apps in the Teams admin centre: Teams apps -> Manage apps -> Actions -> Org-wide app settings.</li>
    <li>To put it in front of everybody, add it to a setup policy under Teams apps -> Setup policies.</li>
  </ol>
  <details><summary>manifest.json</summary><pre id="manifest"></pre></details>
</section>
</div>
<script>
  const personal = document.getElementById('personal');
  const shown = () => {
    const agent = document.querySelector('input[name=kind]:checked').value === 'agent';
    if (agent) personal.checked = true;
    personal.disabled = agent;
  };
  for (const one of document.querySelectorAll('input[name=kind]')) one.addEventListener('change', shown);
  shown();
  // The picker and the text say the same colour: either may be changed.
  const picker = document.getElementById('accentPicker');
  const accent = document.getElementById('accentColor');
  picker.addEventListener('input', () => { accent.value = picker.value.toUpperCase(); });
  accent.addEventListener('input', () => { if (/^#[0-9a-fA-F]{6}$/.test(accent.value)) picker.value = accent.value.toLowerCase(); });
  const icons = { colorIcon: '', outlineIcon: '' };
  const ICONS = { colorIcon: ['colorPreview', 'colorName'], outlineIcon: ['outlinePreview', 'outlineName'] };
  const marks = {};
  for (const [input, [preview, name]] of Object.entries(ICONS)) {
    marks[input] = document.getElementById(preview).src;
    const reset = document.querySelector('.reset[data-icon=' + input + ']');
    document.getElementById(input).addEventListener('change', (event) => {
      const file = event.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        icons[input] = String(reader.result);
        document.getElementById(preview).src = String(reader.result);
        document.getElementById(name).textContent = file.name;
        reset.hidden = false;
      };
      reader.readAsDataURL(file);
    });
    reset.addEventListener('click', () => {
      icons[input] = '';
      document.getElementById(input).value = '';
      document.getElementById(preview).src = marks[input];
      document.getElementById(name).textContent = 'The Orknux mark';
      reset.hidden = true;
    });
  }
  const form = document.getElementById('form');
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const said = document.getElementById('said');
    const problems = document.getElementById('problems');
    const button = document.getElementById('make');
    problems.textContent = '';
    said.textContent = 'Making it...';
    button.disabled = true;
    const values = Object.fromEntries(new FormData(form));
    values.scopes = [...form.querySelectorAll('input[name=scopes]:checked')].map((box) => box.value);
    Object.assign(values, icons);
    try {
      const answer = await orknux.call('package', values);
      if (answer.problems) {
        said.textContent = '';
        problems.innerHTML = answer.problems.map((one) => '<p>' + one.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]) + '</p>').join('');
        return;
      }
      orknux.download(answer.file);
      said.textContent = 'Saved ' + answer.file.filename + '.';
      document.getElementById('manifest').textContent = answer.manifest;
      document.getElementById('after').hidden = false;
    } catch (failure) {
      said.textContent = '';
      problems.textContent = failure.message;
    } finally {
      button.disabled = false;
    }
  });
</script>
`;

export default class Teams extends OrknuxPlugin {

  id() {
    return 'teams';
  }

  apiVersion() {
    return 1;
  }

  parameters() {
    return [
      new OrknuxParameter({
        name: 'webhookSecret',
        description: 'The security token Teams showed when the outgoing webhook was created.',
        type: 'string',
        required: true,
        // Refuses a typed-in value, so the only way to answer it is to point at
        // one of the workspace's variables - which is the encrypted column.
        secret: true,
      }),
      new OrknuxParameter({
        name: 'webhookName',
        description: 'What the outgoing webhook is called in Teams, so its mention can be taken off the text.',
        type: 'string',
        required: false,
      }),
    ];
  }

  /* The one shape this plugin answers; everything else here is a string. */
  objects() {
    return [
      new OrknuxObject({
        name: 'Sender',
        description: 'Who said it and where — the fields a reply has to be addressed with.',
        properties: [
          { name: 'user', kind: 'string', description: 'Their display name.' },
          {
            name: 'userId',
            kind: 'string',
            description: 'The id Teams knows them by, which a mention in a reply must name.',
          },
          { name: 'aadObjectId', kind: 'string', description: 'Their directory object id, where Teams sent one.' },
          { name: 'conversationId', kind: 'string', description: 'The conversation the activity arrived in.' },
          { name: 'teamId', kind: 'string', description: 'What channelUrl and replyUrl take.' },
          { name: 'channelId', kind: 'string', description: 'What channelUrl and replyUrl take.' },
          { name: 'tenantId', kind: 'string', description: 'Which tenant it came from.' },
          { name: 'messageId', kind: 'string', description: 'What replyUrl threads a reply onto.' },
        ],
      }),
    ];
  }

  /*
   * The Admin page that makes the app package for a Teams bot. Admin because
   * an app goes into the organisation's catalogue, which is an
   * administrator's, and because nothing on it belongs to one workspace.
   */
  pages() {
    return [
      {
        name: 'teamsPackage',
        title: 'Teams',
        description: 'The app package Teams takes for a bot: fill this in, download it, and upload it to your organisation\'s app catalogue.',
        perspective: 'Admin',
        render: () => PACKAGE_PAGE,
        handle: (call) => {
          if (call.action === 'package') return teamsPackage(call.data);
          return { problems: ['The page asked for ' + call.action + ', which it does not have.'] };
        },
      },
    ];
  }

  functions() {
    return [
      new OrknuxFunction({
        name: 'verify',
        description: 'Whether this request really came from the Teams outgoing webhook it claims to.',
        // Named to match what a webhook trigger hands its gatekeeper. The
        // signature is over the bytes that arrived, so it is `rawBody` and not
        // the parsed body that is hashed: re-serialising the JSON would reorder
        // a key or drop a space and every request would be refused.
        params: [{ name: 'headers', type: 'map' }, { name: 'rawBody', type: 'string' }],
        returnType: 'boolean',
        run: (headers, rawBody) => {
          const secret = this.settings.webhookSecret;
          if (typeof secret !== 'string' || secret.length === 0) {
            // Required, so a workspace that has not answered it is already
            // marked as needing to. Refusing everybody is the safe reading.
            return false;
          }
          // Teams sends "HMAC <signature>". The headers arrive lower-cased,
          // which is the one thing about them that can be relied on.
          const authorization = textOf(headers, 'authorization');
          const marker = authorization.indexOf(' ');
          if (marker < 0 || authorization.slice(0, marker).toUpperCase() !== 'HMAC') {
            return false;
          }

          /*
           * The secret arrives base64 and the signature goes back as base64,
           * which is exactly the shape `orknux.crypto` speaks — so the key
           * crosses as it was given and nothing here decodes anything.
           */
          const body = typeof rawBody === 'string' ? rawBody : '';
          const mine = orknux.crypto.hmac('sha256', { base64: secret }, { text: body });
          if (mine.error !== undefined) {
            // A refusal is data, and "could not compute the signature" reads
            // as a request this will not vouch for.
            return false;
          }

          const sent = authorization.slice(marker + 1).trim();
          const same = orknux.crypto.timingSafeEqual({ base64: mine.base64 }, { base64: sent });
          return same.equal === true;
        },
      }),

      new OrknuxFunction({
        name: 'text',
        description: 'What was said, with the mention of the webhook and any markup taken off.',
        params: [{ name: 'activity', type: 'map' }],
        returnType: 'string',
        run: (activity) => {
          let said = textOf(activity, 'text');
          if (said.length === 0) {
            return '';
          }

          // Teams writes a mention as `<at>Name</at>`, and the name is the
          // webhook's own - so what is left is the instruction somebody typed
          // rather than the address they typed it to.
          const name = this.settings.webhookName;
          if (typeof name === 'string' && name.length > 0) {
            said = said.split('<at>' + name + '</at>').join(' ');
          }

          return said.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
        },
      }),

      new OrknuxFunction({
        name: 'sender',
        description: 'Who said it and where, as the fields a reply has to be addressed with.',
        params: [{ name: 'activity', type: 'map' }],
        returnType: 'Sender',
        run: (activity) => {
          const channelData = field(activity, 'channelData');
          return {
            user: textOf(field(activity, 'from'), 'name'),
            // Teams' own id for the person, which is what a mention in a reply
            // has to name; the display name is not addressable.
            userId: textOf(field(activity, 'from'), 'id'),
            aadObjectId: textOf(field(activity, 'from'), 'aadObjectId'),
            conversationId: textOf(field(activity, 'conversation'), 'id'),
            teamId: textOf(channelData, 'teamsTeamId'),
            channelId: textOf(channelData, 'teamsChannelId'),
            tenantId: textOf(field(channelData, 'tenant'), 'id'),
            messageId: textOf(activity, 'id'),
          };
        },
      }),

      new OrknuxFunction({
        name: 'message',
        description: 'The body of a Graph request that posts this text to a channel.',
        params: [{ name: 'text', type: 'string' }, { name: 'html', type: 'boolean' }],
        // A string and not a map, because this is the body of a request and a
        // request body is bytes. Handing back a map would leave whoever wired
        // the node guessing how it was going to be serialised.
        returnType: 'string',
        run: (text, html) => JSON.stringify({
          body: {
            contentType: html === true ? 'html' : 'text',
            content: typeof text === 'string' ? text : String(text ?? ''),
          },
        }),
      }),

      new OrknuxFunction({
        name: 'channelUrl',
        description: 'Where a new message in a channel is posted.',
        params: [{ name: 'teamId', type: 'string' }, { name: 'channelId', type: 'string' }],
        returnType: 'string',
        run: (teamId, channelId) =>
          GRAPH + '/teams/' + encodeURIComponent(teamId) + '/channels/' + encodeURIComponent(channelId) + '/messages',
      }),

      new OrknuxFunction({
        name: 'replyUrl',
        description: 'Where a reply under an existing message is posted.',
        params: [
          { name: 'teamId', type: 'string' },
          { name: 'channelId', type: 'string' },
          { name: 'messageId', type: 'string' },
        ],
        returnType: 'string',
        run: (teamId, channelId, messageId) =>
          GRAPH + '/teams/' + encodeURIComponent(teamId) + '/channels/' + encodeURIComponent(channelId) +
          '/messages/' + encodeURIComponent(messageId) + '/replies',
      }),
    ];
  }
}
