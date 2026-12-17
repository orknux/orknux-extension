/*
 * Grafana - what a Grafana shows, read from a workflow or by an agent: which
 * dashboards there are and what their panels ask, the numbers behind a panel
 * or behind any query of a data source Grafana knows, a panel as a picture,
 * which alerts are firing and why, and the annotations on a timeline - and the
 * three things somebody on call does there: mark a moment with an annotation,
 * silence an alert while it is being worked on, and lift the silence again.
 *
 * Every call is a request the server makes on the plugin's behalf under
 * NETWORK_REQUEST, to the connection's Grafana and with its service account
 * token. Grafana is asked as its own pages ask it: the search API for
 * dashboards, `/api/ds/query` for data - so a data source Grafana reaches is
 * reached, whether or not this server could reach it directly, and with
 * Grafana's credentials for it, which never leave Grafana - its Alertmanager
 * API for alerts and silences, and its image renderer for pictures.
 *
 * The other half faces the other way: a Grafana contact point of type Webhook
 * pointed at a webhook trigger, `verify` as the trigger's function, and
 * `describeNotification` turning what arrived into one flat answer a condition
 * or an agent can read.
 *
 * ## What it will not do
 *
 * Nothing here changes a dashboard, a data source, an alert rule or a contact
 * point. The writes are the three a person on call makes without changing how
 * anything is configured: an annotation, a silence, and expiring a silence.
 * What a data source's credentials are is never asked: queries go through
 * Grafana, which keeps them.
 *
 * Licensed under the Apache License, Version 2.0.
 * SPDX-License-Identifier: Apache-2.0
 */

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

/** A count a caller gave, held to something sensible. */
function capped(limit, otherwise, most) {
  const asked = Math.trunc(Number(limit));
  return Number.isFinite(asked) && asked > 0 ? Math.min(asked, most) : otherwise;
}

/** Text a caller gave, trimmed, or the empty string. */
function given(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

/** Text held to a length, saying where it was cut. */
function clipped(text, most) {
  const held = String(text ?? '');
  return held.length <= most ? held : `${held.slice(0, most)}… (${held.length - most} more characters)`;
}

/** A query string from pairs, each value encoded; an array value repeats its name, as Grafana's APIs take a list. */
function queryOf(pairs) {
  const parts = [];
  for (const [name, value] of pairs) {
    const values = Array.isArray(value) ? value : [value];
    for (const one of values) {
      if (one === undefined || one === null || one === '') continue;
      parts.push(`${encodeURIComponent(name)}=${encodeURIComponent(String(one))}`);
    }
  }
  return parts.length === 0 ? '' : `?${parts.join('&')}`;
}

/** A comma-separated list a caller gave, as its parts. */
function listOf(text) {
  return given(text).split(',').map((one) => one.trim()).filter((one) => one.length > 0);
}

/** An instant in milliseconds as ISO-8601, or null. */
function iso(ms) {
  const n = Number(ms);
  return Number.isFinite(n) && n > 0 ? new Date(n).toISOString() : null;
}

/**
 * How long ago a timestamp was, as Grafana's alert list says it: 45s, 12m,
 * 5h, 3d. Two units where the second still says something - 3d4h, 2h15m.
 */
function ageOf(stamp) {
  const then = Date.parse(stamp ?? '');
  if (!Number.isFinite(then) || then <= 0) return null;
  const seconds = Math.max(0, Math.floor((Date.now() - then) / 1000));
  if (seconds < 120) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 === 0 || hours >= 10 ? `${hours}h` : `${hours}h${minutes % 60}m`;
  const days = Math.floor(hours / 24);
  return hours % 24 === 0 || days >= 10 ? `${days}d` : `${days}d${hours % 24}h`;
}

/* --------------------------------------------------------------- time */

const UNIT_MS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000, M: 2_592_000_000, y: 31_536_000_000 };

/**
 * An instant as Grafana's time picker writes one - `now`, `now-6h`,
 * `now-7d/d` - or as a date (`2026-12-01T10:00:00Z`) or epoch milliseconds,
 * in milliseconds. A rounding suffix rounds down to the unit's start in UTC,
 * which is what a person asking for "today" means here.
 */
function instant(text, label) {
  const asked = given(text);
  if (/^\d+$/.test(asked)) {
    const n = Number(asked);
    return n < 100_000_000_000 ? n * 1000 : n;
  }
  const relative = asked.match(/^now((?:[+-]\d+[smhdwMy])*)(?:\/([smhdwMy]))?$/);
  if (relative !== null) {
    let moment = Date.now();
    for (const step of relative[1].match(/[+-]\d+[smhdwMy]/g) ?? []) {
      const sign = step[0] === '-' ? -1 : 1;
      moment += sign * Number(step.slice(1, -1)) * UNIT_MS[step.slice(-1)];
    }
    if (relative[2] !== undefined) {
      const unit = relative[2] === 'M' || relative[2] === 'y' || relative[2] === 'w' ? 'd' : relative[2];
      moment = Math.floor(moment / UNIT_MS[unit]) * UNIT_MS[unit];
    }
    return moment;
  }
  const parsed = Date.parse(asked);
  if (Number.isFinite(parsed)) return parsed;
  throw new Error(`${label} is ${asked}, which is not a time this reads - now, now-6h, now-7d, a date such as 2026-12-01T10:00:00Z, or epoch milliseconds`);
}

/** A range a caller gave, as milliseconds, with what to say it was; from before to. */
function rangeOf(from, to, fallbackFrom, fallbackTo) {
  const start = instant(given(from) || fallbackFrom, 'from');
  const end = instant(given(to) || fallbackTo, 'to');
  if (start >= end) throw new Error(`from (${iso(start)}) is not before to (${iso(end)})`);
  return { from: start, to: end };
}

/** A duration as `30m`, `2h`, `1d`, `1h30m`, in milliseconds. */
function durationOf(text) {
  const asked = given(text);
  const parts = asked.match(/\d+[smhdw]/g);
  if (asked.length === 0 || parts === null || parts.join('') !== asked) {
    throw new Error(`${asked || 'an empty duration'} is not a duration this reads - write it as 30m, 2h, 1d or 1h30m`);
  }
  return parts.reduce((sum, part) => sum + Number(part.slice(0, -1)) * UNIT_MS[part.slice(-1)], 0);
}

/* ------------------------------------------------------ the connection */

/**
 * The connection a call named, with its address.
 *
 * Only a connection of this plugin's own kind crosses with `url` and
 * `headers`; anything else arrives as a bare handle, so saying which it was is
 * kinder than a request to `undefined/api/search`.
 */
function grafanaOf(connection) {
  if (connection === undefined || connection === null || connection === '') {
    throw new Error('no Grafana connection was given, and every Grafana call needs one');
  }
  if (typeof connection !== 'object' || typeof connection.url !== 'string' || connection.url.length === 0) {
    throw new Error(
      "the grafana argument names a connection that is not a Grafana connection of this plugin's kind, " +
        'so its address never reached the plugin - pass a Grafana connection',
    );
  }
  return connection;
}

/**
 * Grafana's root, without a trailing slash - and without whatever page of it
 * somebody copied the address from: a dashboard's link, the alert list, the
 * sign-in page. A Grafana served under a path (`/grafana`) keeps it.
 */
function root(connection) {
  return connection.url
    .replace(/[?#].*$/, '')
    .replace(/\/(d|d-solo|dashboards|dashboard|explore|alerting|login|connections|admin|a|render)(\/.*)?$/, '')
    .replace(/\/+$/, '');
}

/** Scheme and host alone, which the links Grafana answers - already carrying any sub-path - are put after. */
function origin(connection) {
  const found = root(connection).match(/^https?:\/\/[^/]+/i);
  return found === null ? root(connection) : found[0];
}

/** A link Grafana answered as a path, made absolute; a link already absolute is kept. */
function linked(connection, path) {
  const held = given(path);
  if (held.length === 0) return null;
  return /^https?:\/\//i.test(held) ? held : origin(connection) + (held.startsWith('/') ? held : `/${held}`);
}

/** What a request goes out with: the connection's own headers - its Authorization among them - and json asked for. */
function headers(connection, extra) {
  return Object.assign({ accept: 'application/json' }, connection.headers ?? {}, extra ?? {});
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

/** Why a request was refused: Grafana's `{message}`, or the Alertmanager's plain text. */
function refusalOf(answered) {
  const json = jsonOf(answered);
  const said = at(json, 'message') ?? at(json, 'error');
  if (typeof said === 'string' && said.length > 0) return said;
  const text = String(answered.body ?? '').trim();
  return text.length > 0 && !text.startsWith('<') ? text.slice(0, 300) : null;
}

/**
 * One request to Grafana, answered or thrown in words.
 *
 * `tolerate` names statuses whose body is still the answer - `/api/ds/query`
 * says a query failed as a 400 or 207 that carries each query's own error,
 * which is worth more than the status.
 */
function call(connection, asked) {
  const where = root(connection) + asked.path;
  const method = asked.method ?? 'GET';
  const answered = orknux.http.request({
    url: where,
    method,
    headers: headers(connection, asked.body === undefined ? asked.headers : Object.assign({ 'content-type': 'application/json' }, asked.headers)),
    ...(asked.body === undefined ? {} : { body: typeof asked.body === 'string' ? asked.body : JSON.stringify(asked.body) }),
  });
  if (answered.error !== undefined) {
    throw new Error(`could not reach Grafana at ${root(connection)}: ${answered.error}`);
  }
  const path = asked.path.split('?')[0];
  if (answered.status === 401) {
    throw new Error(
      `Grafana refused the token (401) for ${path} - check the connection's secret is a service account token ` +
        '(glsa_...) of this Grafana, and that it has not expired or been revoked',
    );
  }
  if (answered.status === 403) {
    const why = refusalOf(answered);
    throw Object.assign(
      new Error(
        `Grafana would not let the service account do that (403) for ${method} ${path}${why === null ? '' : ': ' + why}` +
          (asked.role === undefined ? '' : ` - it needs ${asked.role}`),
      ),
      { status: 403 },
    );
  }
  const tolerated = (asked.tolerate ?? []).includes(answered.status);
  if (answered.status >= 400 && !tolerated) {
    const why = refusalOf(answered);
    throw Object.assign(
      new Error(`Grafana answered ${answered.status}${why === null ? '' : ': ' + why} for ${method} ${path}`),
      { status: answered.status },
    );
  }
  if (asked.empty === true) return null;
  const json = jsonOf(answered);
  /*
   * A 200 that is not JSON is something else answering at that address - a
   * proxy's sign-in, Grafana's own login page when the token was not sent at
   * all. Read as data it would look like an empty Grafana; said, it points at
   * the connection.
   */
  if (json === null || typeof json !== 'object') {
    throw new Error(
      `${root(connection)} answered ${path} with something other than Grafana's API - check the connection's ` +
        "url is Grafana's own address, as https://grafana.example.com, and that it signs in with a token",
    );
  }
  return json;
}

/* ------------------------------------------------------- data sources */

/**
 * The data sources this token may query, by name, from the settings
 * Grafana's own pages start with - which any signed-in viewer is given,
 * where `/api/datasources` is for administrators. Grafana's built-in
 * pseudo-sources (`-- Grafana --`, `-- Mixed --`, `-- Dashboard --`) are left
 * out: nobody queries them by name.
 */
function settingsOf(connection) {
  return call(connection, { path: '/api/frontend/settings' });
}

function datasourcesOf(connection) {
  const settings = settingsOf(connection);
  const listed = at(settings, 'datasources') ?? {};
  const found = [];
  for (const name of Object.keys(listed)) {
    const one = listed[name];
    const uid = at(one, 'uid');
    const type = at(one, 'type');
    if (typeof uid !== 'string' || ['grafana', 'datasource', 'dashboard', '__expr__'].includes(type) || uid.startsWith('-- ')) continue;
    found.push({
      uid,
      name: at(one, 'name') ?? name,
      type,
      typeName: dig(one, 'meta', 'name') ?? type,
      isDefault: at(one, 'isDefault') === true,
    });
  }
  found.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { sources: found, defaultName: at(settings, 'defaultDatasource') };
}

/**
 * The data source a caller meant, by its name (`Prometheus`) or its uid -
 * or, left out, the one Grafana marks as its default.
 */
function datasourceOf(connection, wanted) {
  const asked = given(wanted);
  const { sources, defaultName } = datasourcesOf(connection);
  if (asked.length === 0) {
    const chosen = sources.find((one) => one.isDefault) ?? sources.find((one) => one.name === defaultName);
    if (chosen === undefined) throw new Error('which data source? this Grafana has no default - listDatasources says which there are');
    return chosen;
  }
  const found =
    sources.find((one) => one.uid === asked) ??
    sources.find((one) => one.name === asked) ??
    sources.find((one) => one.name.toLowerCase() === asked.toLowerCase());
  if (found === undefined) {
    const names = sources.map((one) => `${one.name} (${one.type})`).join(', ');
    throw new Error(`Grafana has no data source named or with the uid ${asked} - the ones this token may query are ${names || 'none'}`);
  }
  return found;
}

/** Which family of query language a data source type speaks, which decides the query's field and how a list is written into it. */
function flavourOf(type) {
  const kind = String(type ?? '').toLowerCase();
  if (kind.includes('prometheus') || kind === 'loki' || kind.includes('loki') || kind.includes('victoria')) return 'regex';
  if (['postgres', 'grafana-postgresql-datasource', 'mysql', 'mssql'].includes(kind) || kind.includes('clickhouse')) return 'sql';
  return 'plain';
}

/**
 * The query object `/api/ds/query` takes, for an expression written in the
 * data source's own language - PromQL, LogQL, SQL, InfluxQL or Flux - placed
 * in the field that data source reads it from.
 */
function queryFor(source, expression, refId, maxPoints, intervalMs) {
  const kind = String(source.type ?? '').toLowerCase();
  const base = { refId, datasource: { uid: source.uid, type: source.type }, maxDataPoints: maxPoints, intervalMs };
  if (kind === 'loki' || kind.includes('loki')) return Object.assign(base, { expr: expression, queryType: 'range', editorMode: 'code' });
  if (flavourOf(kind) === 'regex') return Object.assign(base, { expr: expression, range: true, instant: false, editorMode: 'code' });
  if (flavourOf(kind) === 'sql') return Object.assign(base, { rawSql: expression, format: kind.includes('clickhouse') ? 1 : 'table', rawQuery: true, editorMode: 'code' });
  if (kind === 'influxdb') return Object.assign(base, { query: expression, rawQuery: true, resultFormat: 'time_series' });
  return Object.assign(base, { query: expression, expr: expression });
}

/* ------------------------------------------------------------- frames */

/** A labelled series' name as Grafana's legend writes it when nothing else is set: metric{label="value", ...}. */
function seriesName(field, frame) {
  const shown = dig(field, 'config', 'displayNameFromDS') ?? dig(field, 'config', 'displayName');
  if (typeof shown === 'string' && shown.length > 0) return shown;
  const labels = at(field, 'labels');
  if (labels !== null && typeof labels === 'object' && Object.keys(labels).length > 0) {
    const metric = labels.__name__ ?? '';
    const rest = Object.keys(labels).filter((name) => name !== '__name__').sort().map((name) => `${name}="${labels[name]}"`);
    return `${metric}{${rest.join(', ')}}`;
  }
  const named = dig(frame, 'schema', 'name');
  return typeof named === 'string' && named.length > 0 && at(field, 'name') === 'Value' ? named : String(at(field, 'name') ?? 'value');
}

/**
 * What one query answered, read out of Grafana's data frames into three
 * shapes a model or a condition can use without knowing frames exist: series
 * (time and a number - a graph), log lines (Loki), and tables (everything
 * else - SQL rows, an instant result). A series too long to hand over is
 * thinned evenly, keeping its last point, and summed up over every point
 * whatever was kept: min, max, mean and the last value are what a person
 * reads off a graph first.
 */
function framesRead(frames, maxPoints) {
  const series = [];
  const tables = [];
  const logs = [];
  for (const frame of Array.isArray(frames) ? frames : []) {
    const fields = dig(frame, 'schema', 'fields') ?? [];
    const values = dig(frame, 'data', 'values') ?? [];
    const timeAt = fields.findIndex((field) => at(field, 'type') === 'time');
    const lineAt = fields.findIndex((field) => ['line', 'body'].includes(String(at(field, 'name') ?? '').toLowerCase()) && at(field, 'type') === 'string');
    const rows = Math.max(0, ...values.map((column) => (Array.isArray(column) ? column.length : 0)));
    // A frame with no fields is how a failed query's answer is shaped; its error is said beside it.
    if (fields.length === 0) continue;

    if (lineAt >= 0) {
      const labelsAt = fields.findIndex((field) => ['labels', 'attributes'].includes(String(at(field, 'name') ?? '').toLowerCase()));
      for (let row = 0; row < rows; row += 1) {
        logs.push({
          time: timeAt >= 0 ? iso(values[timeAt]?.[row]) : null,
          line: clipped(values[lineAt]?.[row] ?? '', 2000),
          labels: labelsAt >= 0 ? values[labelsAt]?.[row] ?? null : null,
        });
      }
      continue;
    }

    const numbers = fields.map((field, index) => ({ field, index })).filter(({ field }) => at(field, 'type') === 'number');
    if (timeAt >= 0 && numbers.length > 0) {
      for (const { field, index } of numbers) {
        const times = values[timeAt] ?? [];
        const column = values[index] ?? [];
        const all = [];
        for (let row = 0; row < rows; row += 1) {
          const value = column[row];
          all.push({ time: iso(times[row]), value: typeof value === 'number' && Number.isFinite(value) ? value : null });
        }
        const real = all.map((point) => point.value).filter((value) => value !== null);
        const step = all.length > maxPoints ? Math.ceil(all.length / maxPoints) : 1;
        const kept = step === 1 ? all : all.filter((_, row) => row % step === 0 || row === all.length - 1);
        const last = [...all].reverse().find((point) => point.value !== null) ?? null;
        series.push({
          name: seriesName(field, frame),
          labels: at(field, 'labels') ?? {},
          unit: dig(field, 'config', 'unit'),
          points: kept,
          count: all.length,
          ...(step === 1 ? {} : { thinned: `every ${step}th of ${all.length} points, and the last` }),
          last: last === null ? null : last.value,
          lastTime: last === null ? null : last.time,
          min: real.length === 0 ? null : Math.min(...real),
          max: real.length === 0 ? null : Math.max(...real),
          mean: real.length === 0 ? null : Math.round((real.reduce((sum, value) => sum + value, 0) / real.length) * 1e6) / 1e6,
        });
      }
      continue;
    }

    const columns = fields.map((field) => String(at(field, 'name') ?? ''));
    const table = [];
    for (let row = 0; row < Math.min(rows, 200); row += 1) {
      const one = {};
      fields.forEach((field, index) => {
        const value = values[index]?.[row];
        one[columns[index]] = at(field, 'type') === 'time' ? iso(value) : value ?? null;
      });
      table.push(one);
    }
    tables.push({ name: dig(frame, 'schema', 'name'), columns, rows: table, count: rows, cut: rows > 200 });
  }
  return { series, tables, logs };
}

/**
 * Asks `/api/ds/query` and reads each query's answer. Grafana answers a
 * query that failed inside a 200, 207 or 400, with the data source's own
 * words under that query's refId - which is the part worth passing on.
 */
function dsQuery(connection, queries, range, maxPoints, hidden) {
  const answered = call(connection, {
    method: 'POST',
    path: '/api/ds/query',
    body: { queries, from: String(range.from), to: String(range.to) },
    tolerate: [207, 400, 500],
    role: 'the Viewer role, or query permission on the data source',
  });
  const results = at(answered, 'results');
  if (results === null) {
    const why = at(answered, 'message') ?? at(answered, 'error');
    throw new Error(`Grafana did not run the query${why === null ? '' : ': ' + why}`);
  }
  const read = [];
  for (const query of queries) {
    if ((hidden ?? []).includes(query.refId)) continue;
    const one = at(results, query.refId);
    const frames = framesRead(at(one, 'frames'), maxPoints);
    const error = at(one, 'error');
    read.push({
      refId: query.refId,
      ...(error === null ? {} : { error: String(error) }),
      series: frames.series.slice(0, 50),
      tables: frames.tables.slice(0, 10),
      logs: frames.logs.slice(0, 200),
      ...(frames.series.length > 50 || frames.logs.length > 200
        ? { note: `${frames.series.length} series and ${frames.logs.length} log lines came back; the first 50 and 200 are shown - narrow the query` }
        : error === null && frames.series.length + frames.tables.length + frames.logs.length === 0
          ? { note: 'no data over that range - nothing matched, or the step (range / maxPoints) is longer than the data there is' }
          : {}),
    });
  }
  return read;
}

/* --------------------------------------------------------- dashboards */

/**
 * A dashboard's uid, from the uid itself or from a link to it - anything
 * with `/d/<uid>` in it, which is every link Grafana writes.
 */
function uidIn(text) {
  const found = given(text).match(/\/d(?:-solo)?\/([A-Za-z0-9_-]+)/);
  return found === null ? given(text) : found[1];
}

/**
 * The dashboard a caller meant, whole, as Grafana keeps it: by uid, by a
 * link to it, or by its title when nothing has that uid - the way people and
 * agents say "the API dashboard".
 */
function dashboardOf(connection, wanted) {
  const asked = given(wanted);
  if (asked.length === 0) throw new Error('which dashboard? pass its uid, a link to it, or its title - searchDashboards finds them');
  const uid = uidIn(asked);
  if (/^[A-Za-z0-9_-]{1,40}$/.test(uid)) {
    try {
      return call(connection, { path: `/api/dashboards/uid/${encodeURIComponent(uid)}` });
    } catch (failed) {
      if (failed.status !== 404) throw failed;
    }
  }
  const found = call(connection, { path: `/api/search${queryOf([['type', 'dash-db'], ['query', asked], ['limit', 20]])}` });
  const hits = Array.isArray(found) ? found : [];
  const exact = hits.filter((one) => String(at(one, 'title') ?? '').toLowerCase() === asked.toLowerCase());
  const chosen = exact.length === 1 ? exact[0] : hits.length === 1 ? hits[0] : null;
  if (chosen === null) {
    if (hits.length === 0) throw new Error(`Grafana has no dashboard with the uid or title ${asked} that this token can see`);
    throw new Error(`${asked} could be any of ${hits.slice(0, 10).map((one) => `${at(one, 'title')} (${at(one, 'uid')})`).join(', ')} - pass the uid`);
  }
  return call(connection, { path: `/api/dashboards/uid/${encodeURIComponent(at(chosen, 'uid'))}` });
}

/** A dashboard's panels in reading order, rows opened, each with the row it is under. */
function panelsOf(model) {
  const flat = [];
  let row = null;
  for (const panel of at(model, 'panels') ?? []) {
    if (at(panel, 'type') === 'row') {
      /*
       * An open row's panels follow it in the list; a collapsed one holds
       * them inside itself, and what follows it is under no row of its own.
       */
      const nested = at(panel, 'panels') ?? [];
      for (const inner of nested) flat.push({ panel: inner, row: at(panel, 'title') });
      row = at(panel, 'collapsed') === true ? null : at(panel, 'title');
      continue;
    }
    flat.push({ panel, row });
  }
  return flat;
}

/**
 * A panel as it will be queried: a library panel's model is kept apart from
 * the dashboard, so it is fetched, and its grid place stays the dashboard's.
 */
function resolvedPanel(connection, panel) {
  const library = dig(panel, 'libraryPanel', 'uid');
  if (typeof library !== 'string' || Array.isArray(at(panel, 'targets'))) return panel;
  const element = call(connection, { path: `/api/library-elements/${encodeURIComponent(library)}` });
  const model = dig(element, 'result', 'model');
  return model === null ? panel : Object.assign({}, model, { id: at(panel, 'id'), gridPos: at(panel, 'gridPos') });
}

/** A panel's title - a library panel placed on a dashboard may carry only the library's name for one. */
function titleOf(panel) {
  return String(at(panel, 'title') || dig(panel, 'libraryPanel', 'name') || '');
}

/** The panel a caller meant, by its id or its title, whatever the capitals; a unique part of a title is enough. */
function panelOf(model, wanted) {
  const asked = given(wanted);
  const panels = panelsOf(model);
  if (asked.length === 0) throw new Error('which panel? pass its id or its title - getDashboard lists them');
  const byId = /^\d+$/.test(asked) ? panels.find(({ panel }) => String(at(panel, 'id')) === asked) : undefined;
  if (byId !== undefined) return byId.panel;
  const lower = asked.toLowerCase();
  const exact = panels.filter(({ panel }) => titleOf(panel).toLowerCase() === lower);
  if (exact.length === 1) return exact[0].panel;
  const partly = panels.filter(({ panel }) => titleOf(panel).toLowerCase().includes(lower));
  if (exact.length === 0 && partly.length === 1) return partly[0].panel;
  const choices = (exact.length > 1 ? exact : partly.length > 0 ? partly : panels)
    .slice(0, 20)
    .map(({ panel }) => `${titleOf(panel) || '(untitled)'} (${at(panel, 'id')})`)
    .join(', ');
  throw new Error(
    exact.length > 1 || partly.length > 1
      ? `more than one panel is called ${asked}: ${choices} - pass its id`
      : `the dashboard has no panel ${asked} - its panels are ${choices || 'none'}`,
  );
}

/** What a query of a panel says, whatever its data source calls the field. */
function expressionOf(target) {
  for (const field of ['expr', 'rawSql', 'query', 'expression', 'queryText', 'target']) {
    const held = at(target, field);
    if (typeof held === 'string' && held.trim().length > 0) return held;
  }
  return null;
}

/* ---------------------------------------------------------- variables */

/** Characters a regular expression would read as more than themselves, escaped. */
function regexEscaped(text) {
  return String(text).replace(/[\\^$.|?*+()[\]{}]/g, '\\$&');
}

/**
 * A dashboard's variables as they stand, by name: their current values, and
 * whether All is chosen - with anything a caller set laid over them. Grafana
 * puts these into a query in the browser, before it is sent, so asking for a
 * panel's data here has to do the same or the data source is handed
 * `$instance` and answers nothing.
 */
function variablesOf(model, overrides) {
  const held = {};
  for (const variable of dig(model, 'templating', 'list') ?? []) {
    const name = at(variable, 'name');
    if (typeof name !== 'string') continue;
    const current = dig(variable, 'current', 'value');
    const values = (Array.isArray(current) ? current : current === null ? [] : [current]).map((one) => String(one));
    const options = (at(variable, 'options') ?? []).map((one) => at(one, 'value')).filter((one) => typeof one === 'string' && one !== '$__all');
    held[name] = {
      type: at(variable, 'type'),
      multi: at(variable, 'multi') === true || at(variable, 'includeAll') === true,
      all: values.includes('$__all'),
      allValue: at(variable, 'allValue'),
      values: values.filter((one) => one !== '$__all'),
      options,
    };
  }
  const laid = overrides !== null && typeof overrides === 'object' ? overrides : {};
  for (const name of Object.keys(laid)) {
    const value = laid[name];
    const values = (Array.isArray(value) ? value : [value]).map((one) => String(one));
    held[name] = Object.assign({}, held[name] ?? { type: 'custom', multi: values.length > 1, options: [] }, {
      all: values.includes('$__all') || values.includes('All'),
      values: values.filter((one) => one !== '$__all' && one !== 'All'),
    });
  }
  return held;
}

/** One variable's value written as a query of the given flavour, or in the format `${name:format}` asked for. */
function written(variable, flavour, format) {
  let values = variable.values;
  if (variable.all) {
    if (typeof variable.allValue === 'string' && variable.allValue.length > 0 && format === undefined) return variable.allValue;
    values = variable.options.length > 0 ? variable.options : null;
    if (values === null) return flavour === 'sql' ? "''" : '.*';
  }
  switch (format) {
    case 'raw':
    case 'text':
      return values.join(',');
    case 'csv':
      return values.join(',');
    case 'pipe':
      return values.join('|');
    case 'regex':
      return values.length === 1 ? regexEscaped(values[0]) : `(${values.map(regexEscaped).join('|')})`;
    case 'singlequote':
      return values.map((one) => `'${one.replace(/'/g, "\\'")}'`).join(',');
    case 'doublequote':
      return values.map((one) => `"${one.replace(/"/g, '\\"')}"`).join(',');
    case 'json':
      return JSON.stringify(values);
    default:
      break;
  }
  if (flavour === 'regex') return values.length === 1 && !variable.all ? values[0] : `(${values.map(regexEscaped).join('|')})`;
  if (flavour === 'sql') return variable.multi || variable.all ? values.map((one) => `'${one.replace(/'/g, "''")}'`).join(',') : values.join(',');
  return values.join(',');
}

/**
 * A query with the dashboard's variables written in - `$name`, `${name}`,
 * `${name:format}` and `[[name]]` - leaving Grafana's own `$__interval`,
 * `$__range` and `$__timeFilter` to the data source, which fills them in.
 * Answers what is still unknown too, so a query sent half-written says so.
 */
function interpolated(text, variables, flavour) {
  const unknown = new Set();
  const replace = (whole, name, format) => {
    if (name.startsWith('__')) return whole;
    const variable = variables[name];
    if (variable === undefined) {
      unknown.add(name);
      return whole;
    }
    return written(variable, flavour, format);
  };
  const out = String(text)
    .replace(/\$\{([A-Za-z0-9_]+)(?::([A-Za-z]+))?\}/g, (whole, name, format) => replace(whole, name, format))
    .replace(/\[\[([A-Za-z0-9_]+)(?::([A-Za-z]+))?\]\]/g, (whole, name, format) => replace(whole, name, format))
    .replace(/\$([A-Za-z0-9_]+)/g, (whole, name) => replace(whole, name, undefined));
  return { text: out, unknown: [...unknown] };
}

/**
 * The data source a panel's query goes to: the query's own, else the
 * panel's, else the default - by uid, by the old style of naming it, or
 * through a data source variable.
 */
function panelSource(connection, reference, variables, sources) {
  let wanted = reference;
  if (typeof wanted === 'object' && wanted !== null) {
    if (at(wanted, 'type') === '__expr__' || at(wanted, 'uid') === '__expr__') return { uid: '__expr__', type: '__expr__', name: 'Expression' };
    wanted = at(wanted, 'uid') ?? at(wanted, 'type');
  }
  if (typeof wanted === 'string') {
    const named = wanted.match(/^\$\{?([A-Za-z0-9_]+)\}?$/);
    if (named !== null && variables[named[1]] !== undefined) wanted = variables[named[1]].values[0] ?? '';
  }
  const asked = given(wanted);
  if (asked.length === 0 || asked === 'default') return sources.sources.find((one) => one.isDefault) ?? null;
  return sources.sources.find((one) => one.uid === asked) ?? sources.sources.find((one) => one.name === asked) ?? null;
}

/* -------------------------------------------------------- the readers */

function dashboardsSearched(grafana, query, tag, folder, limit) {
  const connection = grafanaOf(grafana);
  const most = capped(limit, 50, 500);
  let folderUid = null;
  if (given(folder).length > 0) {
    const folders = call(connection, { path: `/api/search${queryOf([['type', 'dash-folder'], ['query', given(folder)], ['limit', 50]])}` });
    const lower = given(folder).toLowerCase();
    const match = (Array.isArray(folders) ? folders : []).find((one) => String(at(one, 'title') ?? '').toLowerCase() === lower) ??
      (Array.isArray(folders) ? folders : []).find((one) => at(one, 'uid') === given(folder));
    if (match === undefined) throw new Error(`Grafana has no folder called ${given(folder)} that this token can see`);
    folderUid = at(match, 'uid');
  }
  const found = call(connection, {
    path: `/api/search${queryOf([['type', 'dash-db'], ['query', given(query)], ['tag', listOf(tag)], ['folderUIDs', folderUid], ['limit', most + 1]])}`,
  });
  let hits = Array.isArray(found) ? found : [];
  /*
   * Grafana's search matches titles, so a uid or a link asked for - what an
   * agent holds after reading one - found nothing, and the agent was told
   * there was no such dashboard. Tried as a uid before saying so.
   */
  if (hits.length === 0 && given(query).length > 0) {
    const uid = uidIn(given(query));
    if (/^[A-Za-z0-9_-]{1,40}$/.test(uid)) {
      try {
        const one = call(connection, { path: `/api/dashboards/uid/${encodeURIComponent(uid)}` });
        const meta = at(one, 'meta') ?? {};
        const board = at(one, 'dashboard') ?? {};
        hits = [{ uid: at(board, 'uid') ?? uid, title: at(board, 'title'), folderTitle: at(meta, 'folderTitle'), tags: at(board, 'tags') ?? [], isStarred: at(meta, 'isStarred'), url: at(meta, 'url') }];
      } catch (failed) {
        if (failed.status !== 404 && failed.status !== 403) throw failed;
      }
    }
  }
  /*
   * Grafana answers a search by a token whose service account has no role
   * with 200 and an empty list, not a refusal - so "no dashboards" was said
   * where the token was the trouble. An empty answer asks whether this token
   * may read anything at all before it is believed.
   */
  if (hits.length === 0) {
    try {
      call(connection, { path: '/api/org' });
    } catch (failed) {
      if (failed.status === 403) {
        throw Object.assign(
          new Error(
            "Grafana answered the search with no dashboards, and refuses this token even its own organisation (403) - " +
              "the token's service account has no role, so Grafana shows it nothing. Give the service account the Viewer role " +
              '(Administration -> Users and access -> Service accounts), or use a token of one that has it',
          ),
          { status: 403 },
        );
      }
      throw failed;
    }
  }
  const dashboards = hits.slice(0, most).map((one) => ({
    uid: at(one, 'uid'),
    title: at(one, 'title'),
    folder: at(one, 'folderTitle') ?? 'General',
    tags: at(one, 'tags') ?? [],
    starred: at(one, 'isStarred') === true,
    url: linked(connection, at(one, 'url')),
  }));
  return {
    dashboards,
    shown: dashboards.length,
    cut: hits.length > most,
    ...(hits.length > most ? { note: `there were more than ${most} - narrow by query, tag or folder, or raise limit` } : {}),
    ...(hits.length === 0 && given(query).length > 0
      ? { note: `no dashboard title contains ${given(query)}, and it is no dashboard's uid - Grafana's search matches titles; leave query out to list every dashboard this token can see` }
      : {}),
  };
}

function dashboardRead(grafana, dashboard) {
  const connection = grafanaOf(grafana);
  const whole = dashboardOf(connection, dashboard);
  const model = at(whole, 'dashboard') ?? {};
  const meta = at(whole, 'meta') ?? {};
  const panels = panelsOf(model).map(({ panel, row }) => {
    const shown = resolvedPanel(connection, panel);
    const source = at(shown, 'datasource');
    return {
      id: at(shown, 'id'),
      title: titleOf(shown) || '(untitled)',
      type: at(shown, 'type'),
      row,
      description: at(shown, 'description') || null,
      datasource: typeof source === 'object' && source !== null ? at(source, 'uid') ?? at(source, 'type') : source,
      library: dig(panel, 'libraryPanel', 'name') ?? null,
      queries: (at(shown, 'targets') ?? []).map((target) => ({
        refId: at(target, 'refId'),
        expression: expressionOf(target),
        ...(at(target, 'hide') === true ? { hidden: true } : {}),
        ...(at(target, 'datasource') !== null && typeof at(target, 'datasource') === 'object' ? { datasource: dig(target, 'datasource', 'uid') } : {}),
      })),
    };
  });
  const variables = (dig(model, 'templating', 'list') ?? []).map((variable) => ({
    name: at(variable, 'name'),
    label: at(variable, 'label') || null,
    type: at(variable, 'type'),
    current: dig(variable, 'current', 'text') ?? dig(variable, 'current', 'value'),
    multi: at(variable, 'multi') === true,
    query: typeof at(variable, 'query') === 'string' ? at(variable, 'query') : dig(variable, 'query', 'query'),
  }));
  return {
    uid: at(model, 'uid'),
    title: at(model, 'title'),
    folder: at(meta, 'folderTitle') ?? 'General',
    tags: at(model, 'tags') ?? [],
    url: linked(connection, at(meta, 'url')),
    time: { from: dig(model, 'time', 'from'), to: dig(model, 'time', 'to') },
    refresh: at(model, 'refresh') || null,
    version: at(model, 'version'),
    updated: at(meta, 'updated'),
    updatedBy: at(meta, 'updatedBy'),
    variables,
    panels,
  };
}

function datasourcesListed(grafana) {
  const { sources } = datasourcesOf(grafanaOf(grafana));
  return { datasources: sources, total: sources.length };
}

function queried(grafana, datasource, expression, from, to, maxPoints) {
  const connection = grafanaOf(grafana);
  const text = given(expression);
  if (text.length === 0) throw new Error('what to ask? pass the query in the data source\'s own language - PromQL, LogQL, SQL...');
  const source = datasourceOf(connection, datasource);
  const range = rangeOf(from, to, 'now-1h', 'now');
  const points = capped(maxPoints, 100, 1000);
  const intervalMs = Math.max(1000, Math.floor((range.to - range.from) / points));
  const [result] = dsQuery(connection, [queryFor(source, text, 'A', points, intervalMs)], range, points);
  return Object.assign({ datasource: source.name, type: source.type, from: iso(range.from), to: iso(range.to) }, result);
}

function panelQueried(grafana, dashboard, panel, from, to, variables, maxPoints) {
  const connection = grafanaOf(grafana);
  const whole = dashboardOf(connection, dashboard);
  const model = at(whole, 'dashboard') ?? {};
  const shown = resolvedPanel(connection, panelOf(model, panel));
  const held = variablesOf(model, variables);
  const range = rangeOf(from, to, dig(model, 'time', 'from') ?? 'now-6h', dig(model, 'time', 'to') ?? 'now');
  const points = capped(maxPoints, 100, 1000);
  const intervalMs = Math.max(1000, Math.floor((range.to - range.from) / points));
  const sources = datasourcesOf(connection);
  const unknown = new Set();
  const queries = [];
  const hidden = [];
  const asked = [];
  for (const target of at(shown, 'targets') ?? []) {
    const refId = at(target, 'refId') ?? String.fromCharCode(65 + queries.length);
    const reference = at(target, 'datasource') ?? at(shown, 'datasource');
    const source = panelSource(connection, reference, held, sources);
    if (source === null) {
      throw new Error(`the query ${refId} of ${at(shown, 'title')} goes to a data source this token cannot see (${JSON.stringify(reference)})`);
    }
    // The whole target goes, as Grafana sends it: a query has fields besides its text (a format, a legend, a step).
    const query = JSON.parse(JSON.stringify(target));
    if (source.type === '__expr__') {
      query.datasource = { uid: '__expr__', type: '__expr__' };
    } else {
      query.datasource = { uid: source.uid, type: source.type };
      for (const field of ['expr', 'rawSql', 'query', 'expression', 'queryText', 'target']) {
        if (typeof query[field] === 'string') {
          const done = interpolated(query[field], held, flavourOf(source.type));
          done.unknown.forEach((name) => unknown.add(name));
          query[field] = done.text;
        }
      }
    }
    /*
     * What the browser fills in for a target saved before these fields
     * existed: a Prometheus query asked neither for a range nor an instant
     * answers nothing at all.
     */
    const kind = String(source.type ?? '').toLowerCase();
    if (flavourOf(kind) === 'regex' && !kind.includes('loki') && query.range !== true && query.instant !== true) query.range = true;
    if (kind.includes('loki') && typeof query.queryType !== 'string') query.queryType = 'range';
    query.refId = refId;
    query.maxDataPoints = points;
    query.intervalMs = intervalMs;
    if (at(target, 'hide') === true) hidden.push(refId);
    queries.push(query);
    asked.push({ refId, datasource: source.name, expression: expressionOf(query) });
  }
  if (queries.length === 0) throw new Error(`${at(shown, 'title') || 'that panel'} has no queries - it is a ${at(shown, 'type')} panel`);
  return {
    dashboard: at(model, 'title'),
    panel: at(shown, 'title'),
    panelId: at(shown, 'id'),
    type: at(shown, 'type'),
    unit: dig(shown, 'fieldConfig', 'defaults', 'unit'),
    from: iso(range.from),
    to: iso(range.to),
    queries: asked,
    results: dsQuery(connection, queries, range, points, hidden),
    url: panelLink(connection, whole, shown, range, held),
    ...(unknown.size > 0 ? { note: `the dashboard has no variable ${[...unknown].join(', ')}, so it was sent as written - set it in variables` } : {}),
  };
}

/** A link to one panel, viewed alone over a range, with the variables as they were. */
function panelLink(connection, whole, panel, range, variables) {
  const base = linked(connection, dig(whole, 'meta', 'url')) ?? `${root(connection)}/d/${dig(whole, 'dashboard', 'uid')}`;
  const vars = Object.keys(variables).map((name) => [`var-${name}`, variables[name].all ? '$__all' : variables[name].values]);
  return base + queryOf([['viewPanel', at(panel, 'id')], ['from', range.from], ['to', range.to], ...vars]);
}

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
 * A panel as Grafana draws it, through its image renderer, kept in the
 * session's store under the key a model looks at a picture by and any tool
 * that uploads a file takes. Outside a session - a workflow step - the
 * picture comes back as base64 instead.
 */
function panelRendered(grafana, dashboard, panel, from, to, variables, width, height) {
  const connection = grafanaOf(grafana);
  const whole = dashboardOf(connection, dashboard);
  const model = at(whole, 'dashboard') ?? {};
  const shown = panelOf(model, panel);
  const held = variablesOf(model, variables);
  const range = rangeOf(from, to, dig(model, 'time', 'from') ?? 'now-6h', dig(model, 'time', 'to') ?? 'now');
  const wide = Math.min(Math.max(capped(width, 1000, 3000), 200), 3000);
  const tall = Math.min(Math.max(capped(height, 500, 3000), 150), 3000);
  const vars = Object.keys(held).map((name) => [`var-${name}`, held[name].all ? '$__all' : held[name].values]);
  /*
   * Without a renderer Grafana still answers 200, with a picture of a notice
   * saying it has none - which is worse than a refusal, since it looks like
   * the panel. Its settings say whether there is one.
   */
  if (at(settingsOf(connection), 'rendererAvailable') === false) {
    throw new Error(
      'this Grafana has no image renderer, so it cannot draw a panel - drawing needs the Grafana Image Renderer plugin, ' +
        'or a remote renderer service, set up on that Grafana; panelData reads the same numbers without it',
    );
  }
  const uid = at(model, 'uid');
  const address = `${root(connection)}/render/d-solo/${encodeURIComponent(uid)}/_` +
    queryOf([['panelId', at(shown, 'id')], ['from', range.from], ['to', range.to], ['width', wide], ['height', tall], ['tz', 'UTC'], ['theme', 'light'], ...vars]);
  const fetched = orknux.http.download(address, headers(connection, { accept: 'image/png' }));
  if (fetched.error !== undefined) throw new Error(`could not reach Grafana's renderer at ${root(connection)}: ${fetched.error}`);
  if (fetched.status >= 400 || !String(fetched.base64 ?? '').startsWith('iVBOR')) {
    const said = orknux.encoding.decodeBase64(fetched.base64 ?? '');
    const text = said.error === undefined ? said.text : '';
    let why = text;
    try {
      why = JSON.parse(text).message ?? text;
    } catch {
      /* plain text, or a page */
    }
    if (/renderer|rendering/i.test(why) || fetched.status === 500) {
      throw new Error(
        `Grafana could not draw the panel (${fetched.status}${why ? ': ' + clipped(why, 200) : ''}) - drawing needs the Grafana Image ` +
          'Renderer plugin, or a remote renderer service, set up on that Grafana; panelData reads the same numbers without it',
      );
    }
    if (fetched.status === 401 || fetched.status === 403) throw new Error(`Grafana refused to draw the panel (${fetched.status}) for this token`);
    throw new Error(`Grafana answered ${fetched.status} when asked to draw the panel${why ? ': ' + clipped(why, 200) : ''}`);
  }
  const key = `picture.grafana.${hashOf(`${uid}|${at(shown, 'id')}|${range.from}|${range.to}|${wide}x${tall}|${JSON.stringify(vars)}`)}.png`;
  const kept = orknux.session.store.put(key, fetched.base64, { contentType: 'image/png', binary: true });
  return {
    dashboard: at(model, 'title'),
    panel: at(shown, 'title'),
    from: iso(range.from),
    to: iso(range.to),
    width: wide,
    height: tall,
    bytes: fetched.size ?? null,
    contentKey: kept.error === undefined ? key : null,
    ...(kept.error === undefined ? {} : { base64: fetched.base64, note: `kept nowhere: ${kept.error}` }),
    url: panelLink(connection, whole, shown, range, held),
  };
}

/* --------------------------------------------------------------- alerts */

/** Annotations Grafana adds for itself, read separately or not at all. */
const OWN = /^__.*__$/;

/**
 * Label matchers as people write them, in Prometheus's spelling:
 * `alertname="HighCPU", severity=~"crit.*", team!=db` - the braces optional,
 * the quotes too.
 */
function matchersOf(text) {
  const asked = given(text).replace(/^\{/, '').replace(/\}$/, '').trim();
  if (asked.length === 0) return [];
  const parts = [];
  let current = '';
  let quoted = false;
  for (const char of asked) {
    if (char === '"' && !current.endsWith('\\')) quoted = !quoted;
    if (char === ',' && !quoted) {
      parts.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter((part) => part.length > 0).map((part) => {
    const found = part.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*(=~|!~|!=|=)\s*(.*)$/);
    if (found === null) throw new Error(`${part} is not a matcher - write it as name="value", name=~"regex", name!="value" or name!~"regex"`);
    const value = found[3].trim().replace(/^"(.*)"$/s, '$1').replace(/\\"/g, '"');
    return { name: found[1], value, isRegex: found[2].includes('~'), isEqual: !found[2].startsWith('!') };
  });
}

/** A matcher as Alertmanager's filter and a person both read it. */
function matcherText(matcher) {
  const op = matcher.isEqual === false ? (matcher.isRegex ? '!~' : '!=') : matcher.isRegex ? '=~' : '=';
  return `${matcher.name}${op}"${String(matcher.value).replace(/"/g, '\\"')}"`;
}

/** The labels worth showing: Grafana's own bookkeeping left out. */
function labelsShown(labels) {
  const shown = {};
  for (const name of Object.keys(labels ?? {})) if (!OWN.test(name)) shown[name] = labels[name];
  return shown;
}

/** One alert instance, from the Alertmanager or a webhook, as one flat thing. */
function alertRead(connection, alert) {
  const labels = at(alert, 'labels') ?? {};
  const notes = at(alert, 'annotations') ?? {};
  const dashboard = notes.__dashboardUid__ ?? null;
  const panelId = notes.__panelId__ ?? null;
  return {
    name: labels.alertname ?? null,
    folder: labels.grafana_folder ?? null,
    severity: labels.severity ?? null,
    state: dig(alert, 'status', 'state') ?? at(alert, 'status') ?? null,
    silencedBy: dig(alert, 'status', 'silencedBy') ?? [],
    startsAt: at(alert, 'startsAt'),
    age: ageOf(at(alert, 'startsAt')),
    summary: notes.summary ?? null,
    description: notes.description ?? null,
    runbook: notes.runbook_url ?? null,
    value: notes.__value_string__ ?? at(alert, 'valueString') ?? null,
    dashboardUid: dashboard,
    panelId: panelId === null ? null : Number(panelId),
    labels: labelsShown(labels),
    fingerprint: at(alert, 'fingerprint'),
    link: connection === null ? at(alert, 'generatorURL') : linked(connection, at(alert, 'generatorURL')),
  };
}

function alertsListed(grafana, matchers, includeSilenced, limit) {
  const connection = grafanaOf(grafana);
  const most = capped(limit, 100, 1000);
  const filters = matchersOf(matchers).map(matcherText);
  const quiet = includeSilenced === true;
  const found = call(connection, {
    path: `/api/alertmanager/grafana/api/v2/alerts${queryOf([['active', 'true'], ['silenced', String(quiet)], ['inhibited', String(quiet)], ['filter', filters]])}`,
    role: 'alert.instances:read, which Viewer has',
  });
  const all = (Array.isArray(found) ? found : []).map((alert) => alertRead(connection, alert));
  all.sort((a, b) => Date.parse(b.startsAt ?? 0) - Date.parse(a.startsAt ?? 0));
  const alerts = all.slice(0, most);
  return {
    alerts,
    shown: alerts.length,
    total: all.length,
    cut: all.length > most,
    ...(all.length > most ? { note: `${all.length} alerts are active; the newest ${most} are shown - narrow with matchers` } : {}),
  };
}

const RULE_STATES = ['firing', 'pending', 'inactive', 'error', 'nodata'];

function rulesListed(grafana, state, folder, query, limit) {
  const connection = grafanaOf(grafana);
  const most = capped(limit, 100, 1000);
  const wanted = given(state).toLowerCase().replace(/^normal$/, 'inactive').replace(/^alerting$/, 'firing');
  if (wanted.length > 0 && !RULE_STATES.includes(wanted)) {
    throw new Error(`${state} is not a state an alert rule is in - it is one of ${RULE_STATES.join(', ')}`);
  }
  const answered = call(connection, { path: '/api/prometheus/grafana/api/v1/rules', role: 'alert.rules:read, which Viewer has' });
  const rules = [];
  for (const group of dig(answered, 'data', 'groups') ?? []) {
    const folderTitle = at(group, 'file');
    if (given(folder).length > 0 && String(folderTitle ?? '').toLowerCase() !== given(folder).toLowerCase()) continue;
    for (const rule of at(group, 'rules') ?? []) {
      if (at(rule, 'type') === 'recording') continue;
      const ruleState = at(rule, 'state');
      const health = at(rule, 'health');
      const matches =
        wanted === '' ||
        (wanted === 'error' && health === 'error') ||
        (wanted === 'nodata' && health === 'nodata') ||
        wanted === ruleState;
      if (!matches) continue;
      if (given(query).length > 0 && !String(at(rule, 'name') ?? '').toLowerCase().includes(given(query).toLowerCase())) continue;
      const instances = at(rule, 'alerts') ?? [];
      rules.push({
        name: at(rule, 'name'),
        uid: at(rule, 'uid'),
        folder: folderTitle,
        group: at(group, 'name'),
        state: ruleState,
        health,
        lastError: at(rule, 'lastError') || null,
        lastEvaluation: at(rule, 'lastEvaluation'),
        for: at(rule, 'duration') ?? null,
        summary: dig(rule, 'annotations', 'summary') ?? null,
        labels: labelsShown(at(rule, 'labels')),
        query: clipped(at(rule, 'query') ?? '', 1000),
        instances: instances.length,
        firing: instances.filter((one) => /^alerting/i.test(String(at(one, 'state')))).length,
        examples: instances.slice(0, 10).map((one) => ({
          state: at(one, 'state'),
          activeAt: at(one, 'activeAt'),
          value: at(one, 'value'),
          labels: labelsShown(at(one, 'labels')),
        })),
      });
    }
  }
  const order = { firing: 0, pending: 1, inactive: 2 };
  rules.sort((a, b) => (order[a.state] ?? 3) - (order[b.state] ?? 3) || String(a.name).localeCompare(String(b.name)));
  const shown = rules.slice(0, most);
  return {
    rules: shown,
    shown: shown.length,
    total: rules.length,
    firing: rules.filter((one) => one.state === 'firing').length,
    cut: rules.length > most,
    ...(rules.length > most ? { note: `${rules.length} rules match; the first ${most} are shown - narrow by state, folder or query` } : {}),
  };
}

function silencesListed(grafana, includeExpired) {
  const connection = grafanaOf(grafana);
  const found = call(connection, { path: '/api/alertmanager/grafana/api/v2/silences', role: 'alert.silences:read, which Viewer has' });
  const all = (Array.isArray(found) ? found : [])
    .map((one) => ({
      id: at(one, 'id'),
      state: dig(one, 'status', 'state'),
      matchers: (at(one, 'matchers') ?? []).map(matcherText),
      comment: at(one, 'comment'),
      createdBy: at(one, 'createdBy'),
      startsAt: at(one, 'startsAt'),
      endsAt: at(one, 'endsAt'),
    }))
    .filter((one) => includeExpired === true || one.state !== 'expired');
  all.sort((a, b) => Date.parse(b.startsAt ?? 0) - Date.parse(a.startsAt ?? 0));
  return { silences: all.slice(0, 200), total: all.length };
}

function silenced(grafana, matchers, duration, comment) {
  const connection = grafanaOf(grafana);
  const parsed = matchersOf(matchers);
  if (parsed.length === 0) throw new Error('which alerts? pass at least one matcher, as alertname="HighCPU" - listAlerts shows their labels');
  if (parsed.every((one) => one.isRegex && /^\.?\*?$/.test(one.value))) throw new Error('those matchers match every alert - name the alerts to silence');
  const length = durationOf(given(duration) || '2h');
  if (length > 30 * UNIT_MS.d) throw new Error('a silence here lasts 30 days at most - a longer one belongs in the alert rule');
  const why = given(comment);
  if (why.length === 0) throw new Error('say why, in comment - Grafana keeps it with the silence, and whoever sees the alert silenced reads it');
  const now = Date.now();
  const answered = call(connection, {
    method: 'POST',
    path: '/api/alertmanager/grafana/api/v2/silences',
    body: { matchers: parsed, startsAt: iso(now), endsAt: iso(now + length), createdBy: 'Orknux', comment: why },
    role: 'alert.silences:create, which Editor has',
  });
  const id = at(answered, 'silenceID') ?? at(answered, 'id');
  return {
    id,
    matchers: parsed.map(matcherText),
    startsAt: iso(now),
    endsAt: iso(now + length),
    comment: why,
    note: 'listAlerts with includeSilenced shows which alerts it now covers; expireSilence lifts it early',
  };
}

function silenceExpired(grafana, id) {
  const connection = grafanaOf(grafana);
  const asked = given(id);
  if (!/^[A-Za-z0-9-]+$/.test(asked)) throw new Error('which silence? pass its id - listSilences says them');
  try {
    call(connection, { method: 'DELETE', path: `/api/alertmanager/grafana/api/v2/silence/${encodeURIComponent(asked)}`, empty: true, role: 'alert.silences:write, which Editor has' });
  } catch (failed) {
    if (failed.status === 404) throw new Error(`Grafana has no silence ${asked} - listSilences says which there are`);
    throw failed;
  }
  return { id: asked, expired: true };
}

/* ---------------------------------------------------------- annotations */

function annotationsListed(grafana, dashboard, from, to, tags, limit) {
  const connection = grafanaOf(grafana);
  const most = capped(limit, 50, 1000);
  const range = rangeOf(from, to, 'now-24h', 'now');
  const uid = given(dashboard).length === 0 ? null : at(at(dashboardOf(connection, dashboard), 'dashboard'), 'uid');
  const found = call(connection, {
    path: `/api/annotations${queryOf([['from', range.from], ['to', range.to], ['limit', most], ['dashboardUID', uid], ['tags', listOf(tags)], ['type', 'annotation']])}`,
  });
  const annotations = (Array.isArray(found) ? found : []).map((one) => ({
    id: at(one, 'id'),
    time: iso(at(one, 'time')),
    timeEnd: at(one, 'timeEnd') !== at(one, 'time') ? iso(at(one, 'timeEnd')) : null,
    text: clipped(at(one, 'text') ?? '', 2000),
    tags: at(one, 'tags') ?? [],
    dashboardUid: at(one, 'dashboardUID') || null,
    panelId: at(one, 'panelId') || null,
    by: at(one, 'login') || at(one, 'email') || null,
  }));
  return { annotations, shown: annotations.length, from: iso(range.from), to: iso(range.to) };
}

function annotated(grafana, text, tags, dashboard, panel, time, timeEnd) {
  const connection = grafanaOf(grafana);
  const said = given(text);
  if (said.length === 0) throw new Error('what to say? an annotation needs its text');
  const body = { text: said, tags: listOf(tags) };
  const start = given(time).length === 0 ? Date.now() : instant(time, 'time');
  body.time = start;
  if (given(timeEnd).length > 0) {
    body.timeEnd = instant(timeEnd, 'timeEnd');
    if (body.timeEnd < start) throw new Error('timeEnd is before time');
  }
  let where = 'every dashboard showing annotations of its tags';
  if (given(dashboard).length > 0) {
    const whole = dashboardOf(connection, dashboard);
    const model = at(whole, 'dashboard') ?? {};
    body.dashboardUID = at(model, 'uid');
    where = `the dashboard ${at(model, 'title')}`;
    if (given(panel).length > 0) {
      const shown = panelOf(model, panel);
      body.panelId = at(shown, 'id');
      where = `the panel ${at(shown, 'title')} of ${at(model, 'title')}`;
    }
  } else if (given(panel).length > 0) {
    throw new Error('a panel is on a dashboard - pass the dashboard too');
  }
  const answered = call(connection, { method: 'POST', path: '/api/annotations', body, role: 'annotations:create, which Editor has' });
  return { id: at(answered, 'id'), time: iso(start), timeEnd: body.timeEnd === undefined ? null : iso(body.timeEnd), tags: body.tags, on: where };
}

/* --------------------------------------------------------- the webhook */

/** A header, whatever its capitals. */
function header(headers, name) {
  if (headers === null || typeof headers !== 'object') return null;
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === name) {
      const value = headers[key];
      return Array.isArray(value) ? String(value[0] ?? '') : value === null || value === undefined ? null : String(value);
    }
  }
  return null;
}

/** Hex as base64, for comparing with what crypto answers; null for something that is not hex. */
function hexToBase64(hex) {
  const clean = String(hex).trim().toLowerCase();
  if (!/^([0-9a-f]{2})+$/.test(clean)) return null;
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const bytes = [];
  for (let index = 0; index < clean.length; index += 2) bytes.push(parseInt(clean.slice(index, index + 2), 16));
  let out = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const [a, b, c] = [bytes[index], bytes[index + 1], bytes[index + 2]];
    const n = (a << 16) | ((b ?? 0) << 8) | (c ?? 0);
    out += alphabet[(n >> 18) & 63] + alphabet[(n >> 12) & 63] + (b === undefined ? '=' : alphabet[(n >> 6) & 63]) + (c === undefined ? '=' : alphabet[n & 63]);
  }
  return out;
}

/** Two texts compared in constant time, as the bytes they are. */
function sameText(one, other) {
  const same = orknux.crypto.timingSafeEqual({ text: one }, { text: other });
  return same.equal === true;
}

/**
 * Whether a notification came from the Grafana holding the secret. Grafana's
 * webhook contact point proves itself one of two ways, and either is taken:
 * an HMAC-SHA256 of the body in `X-Grafana-Alerting-Signature` (Grafana 12
 * and later, its HMAC settings), or the secret as a bearer token in
 * Authorization (every version, its Authorization header settings).
 */
function verified(secret, headers, rawBody) {
  if (typeof secret !== 'string' || secret.length === 0 || typeof rawBody !== 'string') return false;
  const signature = header(headers, 'x-grafana-alerting-signature');
  if (signature !== null && signature.length > 0) {
    const timestamp = header(headers, 'x-grafana-alerting-signature-timestamp');
    const signed = timestamp === null ? rawBody : `${timestamp}:${rawBody}`;
    const mine = orknux.crypto.hmac('sha256', { text: secret }, { text: signed });
    if (mine.error !== undefined) return false;
    const theirs = hexToBase64(signature.replace(/^sha256=/i, ''));
    if (theirs === null) return false;
    return orknux.crypto.timingSafeEqual({ base64: mine.base64 }, { base64: theirs }).equal === true;
  }
  const authorization = header(headers, 'authorization');
  if (authorization === null) return false;
  const token = authorization.replace(/^Bearer\s+/i, '');
  return token !== authorization && sameText(token, secret);
}

/** What one Grafana notification is about, flattened so a condition can read it and an agent can start from it. */
function notificationRead(body) {
  const alerts = (at(body, 'alerts') ?? []).map((alert) => {
    const read = alertRead(null, alert);
    return Object.assign(read, {
      state: at(alert, 'status'),
      endsAt: String(at(alert, 'endsAt') ?? '').startsWith('0001') ? null : at(alert, 'endsAt'),
      dashboardUrl: at(alert, 'dashboardURL') || null,
      panelUrl: at(alert, 'panelURL') || null,
      silenceUrl: at(alert, 'silenceURL') || null,
      values: at(alert, 'values') ?? null,
    });
  });
  return {
    status: at(body, 'status'),
    receiver: at(body, 'receiver'),
    title: at(body, 'title'),
    message: clipped(at(body, 'message') ?? '', 4000),
    firing: alerts.filter((one) => one.state === 'firing').length,
    resolved: alerts.filter((one) => one.state === 'resolved').length,
    groupLabels: at(body, 'groupLabels') ?? {},
    commonLabels: labelsShown(at(body, 'commonLabels')),
    commonAnnotations: labelsShown(at(body, 'commonAnnotations')),
    grafana: at(body, 'externalURL'),
    alerts: alerts.slice(0, 50),
  };
}

/* -------------------------------------------------------------- prose */

const GUIDE = `
**URL** is Grafana's own address - where it opens in a browser - such as
\`https://grafana.example.com\` or a Grafana Cloud stack's
\`https://example.grafana.net\`. One served under a path keeps it:
\`https://tools.example.com/grafana\`. A dashboard's link pasted here is cut back
to the address itself.

**Signing in.** In Grafana, under **Administration -> Users and access ->
Service accounts**, add a service account, then **Add service account token**.
Take **Bearer token** here and paste the token (\`glsa_...\`) as the secret.

The account's role is what this connection may do. **Viewer** reads everything
here - dashboards, panel data, any query of a data source it may query, alerts,
rules, silences and annotations. **Editor** may also add annotations and make
and lift silences. Nothing here edits a dashboard, a data source or a rule, so
there is no reason to give it **Admin**.

Queries go through Grafana, with Grafana's own credentials for each data
source; this server never sees them and needs no route to the data sources.
Pictures of panels need Grafana's image renderer set up there.

A Grafana with a certificate from a private authority needs that authority
added on the server's **Networking** page, under trusted certificates.
`.trim();

const ON_CALL_SKILL = `# Looking into a Grafana alert

Read before you change anything, and change as little as you can.

1. **What is firing.** \`grafana_listAlerts\` - newest first, with the summary,
   the value that tripped it, and the dashboard and panel it belongs to. Pass
   matchers (\`alertname="HighLatency"\`) to stay on one alert.
2. **What the rule says.** \`grafana_listAlertRules\` with \`state: firing\`, or
   the rule's name as \`query\`: its query, how long it waits (\`for\`), its last
   error. A rule in \`error\` or \`nodata\` is a broken rule or a silent source,
   not a broken service - say which.
3. **The numbers behind it.** Where the alert names a dashboard and panel,
   \`grafana_panelData\` with them reads what that panel shows, with the
   dashboard's own variables; set \`variables\` to look at the one instance that
   fired (\`{"instance": "web-3"}\`). Otherwise \`grafana_query\` with the rule's
   query. Look at a range from well before it started: when did it change,
   all at once or slowly, alone or with something else?
4. **What else happened then.** \`grafana_listAnnotations\` over the same range -
   a deploy marked there is the first suspect.
5. **Show it.** \`grafana_renderPanel\` draws the panel, for a person or a chat;
   where it is refused, Grafana has no renderer, and the numbers from step 3
   are the answer instead.

Then, and only if it is yours to do:

- \`grafana_createAnnotation\` to mark what you found or did, on the dashboard
  the alert belongs to, tagged so it can be found again (\`incident\`, the
  service's name).
- \`grafana_createSilence\` only while somebody is working on the cause, with
  the narrowest matchers that cover it, the shortest duration that will do,
  and a comment saying who and why. Never silence a whole severity or every
  alert of a folder. \`grafana_expireSilence\` lifts it once it is fixed.

A silence hides an alert from everybody, not just from you: say that you made
one, and when it ends.
`;

/* ----------------------------------------------------------- the plugin */

const CONNECTION = {
  name: 'grafana',
  type: 'connection',
  description: 'Which Grafana to ask: a Grafana connection, which carries its address and service account token.',
};

const DASHBOARD = {
  name: 'dashboard',
  type: 'string',
  description: 'The dashboard: its uid, a link to it, or its title.',
};

const PANEL = {
  name: 'panel',
  type: 'string',
  description: 'The panel, by its id or its title - getDashboard lists both.',
};

export default class Grafana extends OrknuxPlugin {

  id() {
    return 'grafana';
  }

  apiVersion() {
    return 1;
  }

  parameters() {
    return [
      new OrknuxParameter({
        name: 'webhookSecret',
        description:
          "The secret a Grafana webhook contact point proves itself with - its HMAC secret, or the credentials of its Authorization header. Only the webhook trigger's verify needs it.",
        type: 'string',
        required: false,
        // A secret, so it is answered by pointing at a workspace variable and never typed into the plugins page.
        secret: true,
      }),
    ];
  }

  connectionTypes() {
    return [
      {
        name: 'grafana',
        label: 'Grafana',
        description: 'A Grafana, and every data source it queries, by a service account token.',
        urlPlaceholder: 'https://grafana.example.com',
        guide: GUIDE,
        /*
         * Testing a connection is asking Grafana what it is, then something
         * only a signed-in account may ask - so a wrong address, a token
         * Grafana does not take and a working connection each read as what
         * they are.
         */
        check: (connection) => {
          const settings = settingsOf(grafanaOf(connection));
          const version = dig(settings, 'buildInfo', 'version');
          if (version === null) {
            return { ok: false, message: `${root(connection)} answered, but not as Grafana does - is that Grafana's address?` };
          }
          const org = call(connection, { path: '/api/org' });
          const { sources } = datasourcesOf(connection);
          return {
            ok: true,
            message: `Grafana ${version} - ${at(org, 'name') ?? 'its organisation'}, ${sources.length} data source${sources.length === 1 ? '' : 's'} this token may query`,
          };
        },
      },
    ];
  }

  permissions() {
    return [];
  }

  capabilities() {
    // Every request goes to the connection's url: Grafana, which asks its data sources itself.
    return ['NETWORK_REQUEST'];
  }

  skills() {
    return [
      new OrknuxSkill({
        id: 'grafana-looking-into-an-alert',
        name: 'Looking into a Grafana alert',
        description:
          'Which calls to make, in which order, when a Grafana alert fires - and what to check before annotating or silencing anything.',
        content: ON_CALL_SKILL,
      }),
    ];
  }

  objects() {
    return [
      new OrknuxObject({
        name: 'DashboardHit',
        properties: [
          { name: 'uid', kind: 'string', description: 'What every other call takes as dashboard.' },
          { name: 'title', kind: 'string' },
          { name: 'folder', kind: 'string' },
          { name: 'tags', kind: 'array', of: 'string' },
          { name: 'starred', kind: 'boolean' },
          { name: 'url', kind: 'string' },
        ],
      }),
      new OrknuxObject({
        name: 'Dashboards',
        properties: [
          { name: 'dashboards', kind: 'array', of: 'DashboardHit' },
          { name: 'shown', kind: 'number' },
          { name: 'cut', kind: 'boolean', description: 'Whether there were more than are listed.' },
          { name: 'note', kind: 'string' },
        ],
      }),
      new OrknuxObject({
        name: 'Datasource',
        properties: [
          { name: 'uid', kind: 'string' },
          { name: 'name', kind: 'string', description: 'What query takes as datasource.' },
          { name: 'type', kind: 'string', description: 'prometheus, loki, postgres, influxdb... - which says what language its queries are in.' },
          { name: 'typeName', kind: 'string' },
          { name: 'isDefault', kind: 'boolean' },
        ],
      }),
      new OrknuxObject({
        name: 'Datasources',
        properties: [
          { name: 'datasources', kind: 'array', of: 'Datasource' },
          { name: 'total', kind: 'number' },
        ],
      }),
      new OrknuxObject({
        name: 'Point',
        properties: [
          { name: 'time', kind: 'string' },
          { name: 'value', kind: 'number', description: 'null where there was none.' },
        ],
      }),
      new OrknuxObject({
        name: 'Series',
        description: 'One line of a graph.',
        properties: [
          { name: 'name', kind: 'string', description: 'As a legend would say it: metric{label="value"}. Its labels come beside it as a map, labels.' },
          { name: 'unit', kind: 'string' },
          { name: 'points', kind: 'array', of: 'Point', description: 'Oldest first.' },
          { name: 'count', kind: 'number', description: 'Points there were, before any thinning.' },
          { name: 'thinned', kind: 'string', description: 'Present where not every point is listed.' },
          { name: 'last', kind: 'number' },
          { name: 'lastTime', kind: 'string' },
          { name: 'min', kind: 'number', description: 'Over every point, thinned or not.' },
          { name: 'max', kind: 'number' },
          { name: 'mean', kind: 'number' },
        ],
      }),
      new OrknuxObject({
        name: 'Table',
        description: 'Rows a query answered as a table - its rows come beside these as a list of maps, at most 200.',
        properties: [
          { name: 'name', kind: 'string' },
          { name: 'columns', kind: 'array', of: 'string' },
          { name: 'count', kind: 'number', description: 'Rows there were.' },
          { name: 'cut', kind: 'boolean' },
        ],
      }),
      new OrknuxObject({
        name: 'LogLine',
        description: 'One log line - its labels come beside it as a map.',
        properties: [
          { name: 'time', kind: 'string' },
          { name: 'line', kind: 'string' },
        ],
      }),
      new OrknuxObject({
        name: 'SentQuery',
        properties: [
          { name: 'refId', kind: 'string' },
          { name: 'datasource', kind: 'string' },
          { name: 'expression', kind: 'string' },
        ],
      }),
      new OrknuxObject({
        name: 'AlertInstance',
        properties: [
          { name: 'state', kind: 'string', description: 'Alerting, Pending, Normal, NoData or Error.' },
          { name: 'activeAt', kind: 'string' },
          { name: 'value', kind: 'string' },
        ],
      }),
      new OrknuxObject({
        name: 'QueryResult',
        description: "One query's answer: series for a graph, rows for a table, lines for logs - whichever it gave.",
        properties: [
          { name: 'refId', kind: 'string' },
          { name: 'error', kind: 'string', description: "The data source's own words, where the query failed." },
          { name: 'series', kind: 'array', of: 'Series' },
          { name: 'tables', kind: 'array', of: 'Table' },
          { name: 'logs', kind: 'array', of: 'LogLine', description: 'As the data source ordered them.' },
          { name: 'note', kind: 'string' },
        ],
      }),
      new OrknuxObject({
        name: 'Query',
        properties: [
          { name: 'datasource', kind: 'string' },
          { name: 'type', kind: 'string' },
          { name: 'from', kind: 'string' },
          { name: 'to', kind: 'string' },
          { name: 'refId', kind: 'string' },
          { name: 'error', kind: 'string' },
          { name: 'series', kind: 'array', of: 'Series' },
          { name: 'tables', kind: 'array', of: 'Table' },
          { name: 'logs', kind: 'array', of: 'LogLine' },
          { name: 'note', kind: 'string' },
        ],
      }),
      new OrknuxObject({
        name: 'PanelData',
        properties: [
          { name: 'dashboard', kind: 'string' },
          { name: 'panel', kind: 'string' },
          { name: 'panelId', kind: 'number' },
          { name: 'type', kind: 'string', description: 'timeseries, stat, table, logs...' },
          { name: 'unit', kind: 'string', description: "The panel's unit, as Grafana names it: percent, s, bytes, reqps..." },
          { name: 'from', kind: 'string' },
          { name: 'to', kind: 'string' },
          { name: 'queries', kind: 'array', of: 'SentQuery', description: 'Each query as it was sent, variables written in.' },
          { name: 'results', kind: 'array', of: 'QueryResult' },
          { name: 'url', kind: 'string', description: 'The panel in Grafana, over the same range.' },
          { name: 'note', kind: 'string' },
        ],
      }),
      new OrknuxObject({
        name: 'PanelPicture',
        properties: [
          { name: 'dashboard', kind: 'string' },
          { name: 'panel', kind: 'string' },
          { name: 'from', kind: 'string' },
          { name: 'to', kind: 'string' },
          { name: 'width', kind: 'number' },
          { name: 'height', kind: 'number' },
          { name: 'bytes', kind: 'number' },
          { name: 'contentKey', kind: 'string', description: 'The picture in the session store - what a tool that uploads or attaches a file takes.' },
          { name: 'base64', kind: 'string', description: 'The PNG itself, where there was no session to keep it in.' },
          { name: 'url', kind: 'string' },
          { name: 'note', kind: 'string' },
        ],
      }),
      new OrknuxObject({
        name: 'Alert',
        description: 'One firing alert instance.',
        properties: [
          { name: 'name', kind: 'string', description: 'Its alertname.' },
          { name: 'folder', kind: 'string' },
          { name: 'severity', kind: 'string' },
          { name: 'state', kind: 'string', description: 'active, or suppressed where a silence covers it; firing or resolved in a notification.' },
          { name: 'silencedBy', kind: 'array', of: 'string' },
          { name: 'startsAt', kind: 'string' },
          { name: 'age', kind: 'string' },
          { name: 'summary', kind: 'string' },
          { name: 'description', kind: 'string' },
          { name: 'runbook', kind: 'string' },
          { name: 'value', kind: 'string', description: 'What the rule saw, as Grafana wrote it: [ var=\'A\' labels={...} value=97.2 ].' },
          { name: 'dashboardUid', kind: 'string', description: 'The dashboard the rule belongs to - what panelData takes.' },
          { name: 'panelId', kind: 'number' },
          { name: 'fingerprint', kind: 'string', description: 'Its labels come beside it as a map, labels.' },
          { name: 'link', kind: 'string', description: 'The rule in Grafana.' },
        ],
      }),
      new OrknuxObject({
        name: 'Alerts',
        properties: [
          { name: 'alerts', kind: 'array', of: 'Alert', description: 'Newest first.' },
          { name: 'shown', kind: 'number' },
          { name: 'total', kind: 'number' },
          { name: 'cut', kind: 'boolean' },
          { name: 'note', kind: 'string' },
        ],
      }),
      new OrknuxObject({
        name: 'AlertRule',
        properties: [
          { name: 'name', kind: 'string' },
          { name: 'uid', kind: 'string' },
          { name: 'folder', kind: 'string' },
          { name: 'group', kind: 'string' },
          { name: 'state', kind: 'string', description: 'firing, pending or inactive.' },
          { name: 'health', kind: 'string', description: 'ok, error (the query failed) or nodata (it answered nothing).' },
          { name: 'lastError', kind: 'string' },
          { name: 'lastEvaluation', kind: 'string' },
          { name: 'for', kind: 'number', description: 'Seconds a condition must hold before it fires.' },
          { name: 'summary', kind: 'string' },
          { name: 'query', kind: 'string' },
          { name: 'instances', kind: 'number' },
          { name: 'firing', kind: 'number' },
          { name: 'examples', kind: 'array', of: 'AlertInstance', description: 'Up to ten, each with its labels as a map too.' },
        ],
      }),
      new OrknuxObject({
        name: 'AlertRules',
        properties: [
          { name: 'rules', kind: 'array', of: 'AlertRule', description: 'Firing first, then pending, then the rest, by name.' },
          { name: 'shown', kind: 'number' },
          { name: 'total', kind: 'number' },
          { name: 'firing', kind: 'number' },
          { name: 'cut', kind: 'boolean' },
          { name: 'note', kind: 'string' },
        ],
      }),
      new OrknuxObject({
        name: 'Silence',
        properties: [
          { name: 'id', kind: 'string' },
          { name: 'state', kind: 'string', description: 'active, pending or expired.' },
          { name: 'matchers', kind: 'array', of: 'string' },
          { name: 'comment', kind: 'string' },
          { name: 'createdBy', kind: 'string' },
          { name: 'startsAt', kind: 'string' },
          { name: 'endsAt', kind: 'string' },
        ],
      }),
      new OrknuxObject({
        name: 'Silences',
        properties: [
          { name: 'silences', kind: 'array', of: 'Silence', description: 'Newest first, at most 200.' },
          { name: 'total', kind: 'number' },
        ],
      }),
      new OrknuxObject({
        name: 'Silenced',
        properties: [
          { name: 'id', kind: 'string', description: 'What expireSilence takes.' },
          { name: 'matchers', kind: 'array', of: 'string' },
          { name: 'startsAt', kind: 'string' },
          { name: 'endsAt', kind: 'string' },
          { name: 'comment', kind: 'string' },
          { name: 'note', kind: 'string' },
        ],
      }),
      new OrknuxObject({
        name: 'SilenceExpired',
        properties: [
          { name: 'id', kind: 'string' },
          { name: 'expired', kind: 'boolean' },
        ],
      }),
      new OrknuxObject({
        name: 'Annotation',
        properties: [
          { name: 'id', kind: 'number' },
          { name: 'time', kind: 'string' },
          { name: 'timeEnd', kind: 'string', description: 'Present for a region.' },
          { name: 'text', kind: 'string' },
          { name: 'tags', kind: 'array', of: 'string' },
          { name: 'dashboardUid', kind: 'string' },
          { name: 'panelId', kind: 'number' },
          { name: 'by', kind: 'string' },
        ],
      }),
      new OrknuxObject({
        name: 'Annotations',
        properties: [
          { name: 'annotations', kind: 'array', of: 'Annotation', description: 'Newest first.' },
          { name: 'shown', kind: 'number' },
          { name: 'from', kind: 'string' },
          { name: 'to', kind: 'string' },
        ],
      }),
      new OrknuxObject({
        name: 'Annotated',
        properties: [
          { name: 'id', kind: 'number' },
          { name: 'time', kind: 'string' },
          { name: 'timeEnd', kind: 'string' },
          { name: 'tags', kind: 'array', of: 'string' },
          { name: 'on', kind: 'string', description: 'Where it shows.' },
        ],
      }),
      new OrknuxObject({
        name: 'Notification',
        description: 'What one Grafana webhook notification is about.',
        properties: [
          { name: 'status', kind: 'string', description: 'firing, or resolved once every alert in it has.' },
          { name: 'receiver', kind: 'string', description: 'The contact point it was sent to.' },
          { name: 'title', kind: 'string' },
          { name: 'message', kind: 'string' },
          { name: 'firing', kind: 'number' },
          { name: 'resolved', kind: 'number', description: 'groupLabels, commonLabels and commonAnnotations come beside these as maps.' },
          { name: 'grafana', kind: 'string', description: "The Grafana it came from, by its own address." },
          { name: 'alerts', kind: 'array', of: 'Alert', description: 'At most 50, each with endsAt, dashboardUrl, panelUrl, silenceUrl and values as well.' },
        ],
      }),
    ];
  }

  /*
   * The agents' surface: every API call, fronted. `verify` and
   * `describeNotification` are not here - they are the webhook trigger's
   * machinery, and a model has no delivery to check.
   */
  tools() {
    return [
      new OrknuxFunctionTool({ function: 'searchDashboards' }),
      new OrknuxFunctionTool({ function: 'getDashboard' }),
      new OrknuxFunctionTool({ function: 'listDatasources' }),
      new OrknuxFunctionTool({ function: 'query' }),
      new OrknuxFunctionTool({ function: 'panelData' }),
      new OrknuxFunctionTool({ function: 'renderPanel' }),
      new OrknuxFunctionTool({ function: 'listAlerts' }),
      new OrknuxFunctionTool({ function: 'listAlertRules' }),
      new OrknuxFunctionTool({ function: 'listSilences' }),
      new OrknuxFunctionTool({ function: 'listAnnotations' }),
      new OrknuxFunctionTool({ function: 'createAnnotation' }),
      new OrknuxFunctionTool({ function: 'createSilence' }),
      new OrknuxFunctionTool({ function: 'expireSilence' }),
    ];
  }

  functions() {
    return [
      new OrknuxFunction({
        name: 'searchDashboards',
        description:
          'Finds dashboards: uid, title, folder, tags and link. query matches the title; tag (several ' +
          'comma-separated, all must be on it) and folder (by title) narrow it. Left empty, lists every ' +
          'dashboard the token can see. limit caps it, 50 unless given. Reads only.',
        params: [
          CONNECTION,
          { name: 'query', type: 'string', required: false, default: '' },
          { name: 'tag', type: 'string', required: false, default: '' },
          { name: 'folder', type: 'string', required: false, default: '' },
          { name: 'limit', type: 'number', required: false, default: 50 },
        ],
        returnType: 'Dashboards',
        run: (grafana, query, tag, folder, limit) => dashboardsSearched(grafana, query, tag, folder, limit),
      }),

      new OrknuxFunction({
        name: 'getDashboard',
        description:
          "Reads one dashboard: its time range, its variables with their current values, and every panel " +
          '(rows opened) with its id, title, type, data source and queries - PromQL, LogQL, SQL, as ' +
          'written, variables and all. What panelData and renderPanel take a panel from. Reads only.',
        params: [CONNECTION, DASHBOARD],
        returnType: 'map',
        run: (grafana, dashboard) => dashboardRead(grafana, dashboard),
      }),

      new OrknuxFunction({
        name: 'listDatasources',
        description:
          'Lists the data sources this token may query: name, uid, type (prometheus, loki, postgres, ' +
          "influxdb...) - which says the language query takes - and which is the default. Reads only.",
        params: [CONNECTION],
        returnType: 'Datasources',
        run: (grafana) => datasourcesListed(grafana),
      }),

      new OrknuxFunction({
        name: 'query',
        description:
          "Runs a query through Grafana against one of its data sources, in that data source's own " +
          'language: PromQL for Prometheus or Mimir, LogQL for Loki, SQL for PostgreSQL, MySQL or SQL ' +
          'Server, InfluxQL or Flux for InfluxDB. datasource is a name or uid; left empty, the default. ' +
          'from and to are as Grafana writes them (now-1h, now-7d, now) or dates; the last hour unless ' +
          'given. Answers series with min, max, mean and last over every point, at most maxPoints points ' +
          'each (100 unless given); table rows; or log lines. Reads only.',
        params: [
          CONNECTION,
          { name: 'datasource', type: 'string', description: 'A data source by name or uid; empty for the default.' },
          { name: 'expression', type: 'string', description: "The query, in the data source's own language." },
          { name: 'from', type: 'string', required: false, default: 'now-1h' },
          { name: 'to', type: 'string', required: false, default: 'now' },
          { name: 'maxPoints', type: 'number', required: false, default: 100 },
        ],
        returnType: 'Query',
        run: (grafana, datasource, expression, from, to, maxPoints) => queried(grafana, datasource, expression, from, to, maxPoints),
      }),

      new OrknuxFunction({
        name: 'panelData',
        description:
          'Reads the numbers behind one panel: runs its queries as the dashboard would, with its variables ' +
          "written in at their current values - or as variables sets them, {\"instance\": \"web-3\"}, a list " +
          "for several - over the dashboard's own range unless from and to are given. Answers each query " +
          'as sent and its series (min, max, mean, last), rows or log lines, and a link to the panel. ' +
          'Reads only.',
        params: [
          CONNECTION,
          DASHBOARD,
          PANEL,
          { name: 'from', type: 'string', required: false, default: '' },
          { name: 'to', type: 'string', required: false, default: '' },
          { name: 'variables', type: 'map', required: false, default: {} },
          { name: 'maxPoints', type: 'number', required: false, default: 100 },
        ],
        returnType: 'PanelData',
        run: (grafana, dashboard, panel, from, to, variables, maxPoints) =>
          panelQueried(grafana, dashboard, panel, from, to, variables, maxPoints),
      }),

      new OrknuxFunction({
        name: 'renderPanel',
        description:
          'Draws one panel as a PNG, as Grafana shows it, and keeps it in the session: the answer\'s ' +
          'contentKey is what a tool that posts or attaches a file takes. from, to and variables as ' +
          'panelData. width and height in pixels, 1000 by 500 unless given. Needs the Grafana Image ' +
          'Renderer on that Grafana; where it is missing the refusal says so, and panelData reads the ' +
          'same numbers. Reads only.',
        params: [
          CONNECTION,
          DASHBOARD,
          PANEL,
          { name: 'from', type: 'string', required: false, default: '' },
          { name: 'to', type: 'string', required: false, default: '' },
          { name: 'variables', type: 'map', required: false, default: {} },
          { name: 'width', type: 'number', required: false, default: 1000 },
          { name: 'height', type: 'number', required: false, default: 500 },
        ],
        returnType: 'PanelPicture',
        run: (grafana, dashboard, panel, from, to, variables, width, height) =>
          panelRendered(grafana, dashboard, panel, from, to, variables, width, height),
      }),

      new OrknuxFunction({
        name: 'listAlerts',
        description:
          "Lists the alerts firing now in Grafana's alerting, newest first: name, severity, how long, the " +
          'summary and description, the value that tripped it, its labels, a runbook, and the dashboard ' +
          'uid and panel id it belongs to - what panelData takes. matchers narrows by labels, as ' +
          'alertname="HighCPU", severity=~"crit.*". Silenced ones are left out unless includeSilenced. ' +
          'limit caps it, 100 unless given. Reads only.',
        params: [
          CONNECTION,
          { name: 'matchers', type: 'string', required: false, default: '' },
          { name: 'includeSilenced', type: 'boolean', required: false, default: false },
          { name: 'limit', type: 'number', required: false, default: 100 },
        ],
        returnType: 'Alerts',
        run: (grafana, matchers, includeSilenced, limit) => alertsListed(grafana, matchers, includeSilenced, limit),
      }),

      new OrknuxFunction({
        name: 'listAlertRules',
        description:
          "Lists Grafana's alert rules with their state (firing, pending, inactive), health (ok, error, " +
          'nodata), last error, query, how long a condition must hold, and up to ten instances each. ' +
          'state narrows to firing, pending, inactive, error or nodata; folder to one folder by title; ' +
          'query to rules whose name contains it. limit caps it, 100 unless given. Reads only.',
        params: [
          CONNECTION,
          { name: 'state', type: 'string', required: false, default: '' },
          { name: 'folder', type: 'string', required: false, default: '' },
          { name: 'query', type: 'string', required: false, default: '' },
          { name: 'limit', type: 'number', required: false, default: 100 },
        ],
        returnType: 'AlertRules',
        run: (grafana, state, folder, query, limit) => rulesListed(grafana, state, folder, query, limit),
      }),

      new OrknuxFunction({
        name: 'listSilences',
        description:
          'Lists the silences in Grafana\'s alerting: id, state, the matchers it covers, who made it, why, ' +
          'and when it ends. Expired ones only with includeExpired. Reads only.',
        params: [CONNECTION, { name: 'includeExpired', type: 'boolean', required: false, default: false }],
        returnType: 'Silences',
        run: (grafana, includeExpired) => silencesListed(grafana, includeExpired),
      }),

      new OrknuxFunction({
        name: 'listAnnotations',
        description:
          'Lists annotations - the marks on a dashboard\'s timeline: deploys, incidents, notes - newest ' +
          'first, with time, text, tags and who made them. dashboard narrows to one (uid, link or title); ' +
          'tags to those carrying every tag given, comma-separated. The last 24 hours unless from and to ' +
          'are given. limit caps it, 50 unless given. Reads only.',
        params: [
          CONNECTION,
          { name: 'dashboard', type: 'string', required: false, default: '' },
          { name: 'from', type: 'string', required: false, default: 'now-24h' },
          { name: 'to', type: 'string', required: false, default: 'now' },
          { name: 'tags', type: 'string', required: false, default: '' },
          { name: 'limit', type: 'number', required: false, default: 50 },
        ],
        returnType: 'Annotations',
        run: (grafana, dashboard, from, to, tags, limit) => annotationsListed(grafana, dashboard, from, to, tags, limit),
      }),

      new OrknuxFunction({
        name: 'createAnnotation',
        description:
          'Marks a moment on Grafana\'s timelines - a write. text says what happened; tags, ' +
          'comma-separated, are how it is found and which dashboards show it. With a dashboard it is on ' +
          'that dashboard, and with a panel too on that panel only; without, it is the organisation\'s, ' +
          'shown wherever a dashboard shows annotations of its tags. time is now unless given; timeEnd ' +
          'makes it a region. Needs an Editor token.',
        params: [
          CONNECTION,
          { name: 'text', type: 'string' },
          { name: 'tags', type: 'string', required: false, default: '' },
          { name: 'dashboard', type: 'string', required: false, default: '' },
          { name: 'panel', type: 'string', required: false, default: '' },
          { name: 'time', type: 'string', required: false, default: '' },
          { name: 'timeEnd', type: 'string', required: false, default: '' },
        ],
        returnType: 'Annotated',
        run: (grafana, text, tags, dashboard, panel, time, timeEnd) => annotated(grafana, text, tags, dashboard, panel, time, timeEnd),
      }),

      new OrknuxFunction({
        name: 'createSilence',
        description:
          'Silences alerts - a write, and one everybody is affected by: notifications for every alert ' +
          'the matchers cover stop until it ends. matchers are label matchers, as alertname="HighCPU", ' +
          'instance="web-3" - all must match; one that matches everything is refused. duration as 30m, ' +
          '2h or 1d, 2h unless given, 30 days at most. comment says who and why. Answers its id, ' +
          'which expireSilence takes. Needs an Editor token.',
        params: [
          CONNECTION,
          { name: 'matchers', type: 'string' },
          { name: 'comment', type: 'string', description: 'Who is silencing it and why; Grafana shows it with the silence.' },
          { name: 'duration', type: 'string', required: false, default: '2h' },
        ],
        returnType: 'Silenced',
        run: (grafana, matchers, comment, duration) => silenced(grafana, matchers, duration, comment),
      }),

      new OrknuxFunction({
        name: 'expireSilence',
        description:
          'Lifts a silence before it ends - a write: the alerts it covered notify again. id as ' +
          'listSilences or createSilence answered it. Needs an Editor token.',
        params: [CONNECTION, { name: 'id', type: 'string' }],
        returnType: 'SilenceExpired',
        run: (grafana, id) => silenceExpired(grafana, id),
      }),

      new OrknuxFunction({
        name: 'verify',
        description:
          'Whether a webhook delivery came from a Grafana holding the webhookSecret: its HMAC signature, or ' +
          'the secret as a bearer token. For a webhook trigger\'s function authentication.',
        params: [
          { name: 'headers', type: 'map' },
          { name: 'rawBody', type: 'string' },
        ],
        returnType: 'boolean',
        run: (headers, rawBody) => verified(this.settings?.webhookSecret, headers, rawBody),
      }),

      new OrknuxFunction({
        name: 'describeNotification',
        description:
          "What a Grafana webhook notification is about: firing or resolved, how many of each, the common " +
          'labels, and each alert flattened - name, severity, summary, value, dashboard and panel links.',
        params: [{ name: 'body', type: 'map' }],
        returnType: 'Notification',
        run: (body) => notificationRead(body),
      }),
    ];
  }
}
