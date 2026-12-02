/*
 * ActiveMQ - a message broker's queues and topics, read from a workflow or by
 * an agent: how deep each queue is and whether anything consumes it, what is
 * waiting on one, and a message sent to a queue or a topic.
 *
 * Both brokers that carry the name are spoken to: ActiveMQ Classic (5.x and
 * 6.x) and ActiveMQ Artemis, which Amazon MQ and Red Hat AMQ are built on.
 * They share nothing on the wire a plugin can reach except their management
 * API, Jolokia - JMX over HTTP - which each serves beside its web console. So
 * every call here is a Jolokia request the server makes on the plugin's behalf
 * under NETWORK_REQUEST, to the connection's address and with its login, and
 * which broker answered is worked out from where its Jolokia lives.
 *
 * Nothing is consumed: browsing a queue reads what is waiting without taking
 * it, which is what a person looking at a dead-letter queue wants. Nothing is
 * deleted, purged or moved; sending is the one write.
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

/** A count, or null where the broker did not give one. */
function count(value) {
  const number = Number(value);
  return value === null || value === undefined || !Number.isFinite(number) ? null : number;
}

/**
 * The connection a call named, with its address.
 *
 * Only a connection of this plugin's own kind crosses with `url` and
 * `headers`; anything else arrives as a bare handle, so saying which it was is
 * kinder than a request to `undefined/api/jolokia`.
 */
function broker(connection) {
  if (connection === undefined || connection === null || connection === '') {
    throw new Error('no ActiveMQ connection was given, and every ActiveMQ call needs one');
  }
  if (typeof connection !== 'object' || typeof connection.url !== 'string' || connection.url.length === 0) {
    throw new Error(
      "the activemq argument names a connection that is not an ActiveMQ connection of this plugin's kind, " +
        'so its address never reached the plugin - pass an ActiveMQ connection',
    );
  }
  return connection;
}

/** The address without its trailing slash. */
function root(connection) {
  return connection.url.replace(/\/+$/, '');
}

/** scheme://host:port of the address: what the broker's own console sends as its Origin. */
function originOf(address) {
  const found = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]+/i.exec(address);
  return found === null ? address : found[0];
}

/*
 * Classic's Jolokia refuses a request that carries no Origin - "Origin null is
 * not allowed to call this agent" - as a guard against a page in somebody's
 * browser posting to it. A request from here is not that, and the broker's own
 * address is the Origin its own console sends, so that is the one given.
 */
function headers(connection, extra) {
  return Object.assign(
    { accept: 'application/json', origin: originOf(root(connection)) },
    connection.headers ?? {},
    extra ?? {},
  );
}

/**
 * Where a connection's Jolokia is, and which broker it belongs to.
 *
 * The connection's URL is the web console's root - http://activemq:8161 - and
 * the two brokers serve Jolokia at different paths under it: Classic at
 * /api/jolokia, Artemis at /console/jolokia. A URL that already names a
 * Jolokia path is taken as it is. Each candidate is asked which of the two
 * brokers' MBeans it holds, in one bulk request, and the first that answers is
 * the one used.
 */
function endpoint(connection) {
  const base = root(connection);
  const candidates = /\/jolokia$/i.test(base) ? [base] : [`${base}/api/jolokia`, `${base}/console/jolokia`];
  const tried = [];
  for (const where of candidates) {
    const answered = orknux.http.post(
      `${where}/`,
      [
        { type: 'search', mbean: 'org.apache.activemq.artemis:broker=*' },
        { type: 'search', mbean: 'org.apache.activemq:type=Broker,brokerName=*' },
      ],
      headers(connection),
    );
    if (answered.error !== undefined) {
      throw new Error(`could not reach ActiveMQ at ${base}: ${answered.error}`);
    }
    if (answered.status === 401 || answered.status === 403) {
      throw new Error(
        `ActiveMQ at ${base} refused the login (${answered.status}) - check the connection's user and password, ` +
          'and that the user may use the management console',
      );
    }
    const replies = Array.isArray(answered.json) ? answered.json : null;
    if (answered.status !== 200 || replies === null) {
      tried.push(`${where} (${answered.status})`);
      continue;
    }
    const refused = replies.find((one) => at(one, 'status') === 403);
    if (refused !== undefined) {
      throw new Error(`ActiveMQ's Jolokia at ${where} refused the request: ${at(refused, 'error') ?? 'forbidden'}`);
    }
    const artemis = at(replies[0], 'value');
    const classic = at(replies[1], 'value');
    if (Array.isArray(artemis) && artemis.length > 0) {
      return { url: where, product: 'Artemis', mbean: artemis[0] };
    }
    if (Array.isArray(classic) && classic.length > 0) {
      return { url: where, product: 'Classic', mbean: classic[0] };
    }
    tried.push(`${where} (Jolokia, but no ActiveMQ broker in it)`);
  }
  throw new Error(
    `no ActiveMQ management API answered at ${base} - tried ${tried.join(', ')}. The URL is the web ` +
      "console's root, as http://activemq:8161",
  );
}

/**
 * Jolokia requests, answered as their values in order, or thrown in Jolokia's
 * own words. Jolokia answers 200 for the whole and puts each request's own
 * status inside, so a refused one is found there rather than in the HTTP code.
 */
function jolokia(connection, at_, requests) {
  const answered = orknux.http.post(`${at_.url}/`, requests, headers(connection));
  if (answered.error !== undefined) {
    throw new Error(`could not reach ActiveMQ: ${answered.error}`);
  }
  const replies = Array.isArray(answered.json) ? answered.json : null;
  if (answered.status !== 200 || replies === null) {
    throw new Error(`ActiveMQ's Jolokia answered ${answered.status} at ${at_.url}`);
  }
  return replies.map((reply) => {
    if (at(reply, 'status') !== 200) {
      const error = String(at(reply, 'error') ?? `status ${at(reply, 'status')}`);
      throw Object.assign(new Error(error.replace(/^[\w.]+Exception : /, '')), { jolokia: error });
    }
    return at(reply, 'value');
  });
}

/** One request's value. */
function one(connection, place, request) {
  return jolokia(connection, place, [request])[0];
}

/** A destination's name, given. */
function named(value, what) {
  const name = String(value ?? '').trim();
  if (name.length === 0) throw new Error(`which ${what}? pass its name`);
  return name;
}

/** An ObjectName value quoted as Artemis writes them. */
function quoted(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** Whether a name holds every word of a query, in any case. */
function matches(name, query) {
  const words = String(query ?? '').toLowerCase().split(/\s+/).filter((word) => word.length > 0);
  const held = String(name).toLowerCase();
  return words.every((word) => held.includes(word));
}

/** A count a caller gave, held to something sensible. */
function capped(limit, otherwise, most) {
  const asked = Math.trunc(Number(limit));
  return Number.isFinite(asked) && asked > 0 ? Math.min(asked, most) : otherwise;
}

/** The broker's own: Classic's advisory topics, Artemis's internal and $sys addresses. */
function system(name, internal) {
  return internal === true || /^ActiveMQ\.Advisory\./.test(name) || /^\$sys\./.test(name) || name === 'activemq.notifications';
}

/** Rows sorted by name, filtered, capped, and how many there were. */
function listed(rows, query, limit, key) {
  const kept = rows.filter((row) => matches(row.name, query)).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { [key]: kept.slice(0, capped(limit, 200, 1000)), total: kept.length };
}

/** A map of property names to values, as name/value rows. */
function propertyRows(holder) {
  const rows = [];
  for (const group of ['StringProperties', 'IntProperties', 'LongProperties', 'ShortProperties', 'ByteProperties', 'DoubleProperties', 'FloatProperties', 'BooleanProperties']) {
    const held = at(holder, group);
    if (held === null || typeof held !== 'object') continue;
    Object.keys(held).forEach((name) => rows.push({ name, value: String(held[name]) }));
  }
  return rows.sort((a, b) => (a.name < b.name ? -1 : 1));
}

/** Properties a caller gave, as text, or an empty object. */
function propertiesOf(given) {
  if (given === undefined || given === null || typeof given !== 'object' || Array.isArray(given)) return {};
  const out = {};
  Object.keys(given).forEach((name) => {
    out[String(name)] = String(given[name]);
  });
  return out;
}

/** 'queue' or 'topic', from what a caller wrote. */
function kindOf(given) {
  const kind = String(given ?? 'queue').trim().toLowerCase();
  if (kind === '' || kind === 'queue') return 'queue';
  if (kind === 'topic') return 'topic';
  throw new Error(`a destination is a queue or a topic, not ${given}`);
}

/* ------------------------------------------------------------ Classic */

const CLASSIC_QUEUE = ['Name', 'QueueSize', 'ConsumerCount', 'ProducerCount', 'EnqueueCount', 'DequeueCount', 'ExpiredCount', 'DLQ'];
const CLASSIC_TOPIC = ['Name', 'ConsumerCount', 'ProducerCount', 'EnqueueCount', 'DequeueCount'];

function classicDestinations(connection, place, type, attributes) {
  const values = one(connection, place, {
    type: 'read',
    mbean: `${place.mbean},destinationType=${type},destinationName=*`,
    attribute: attributes,
  });
  // A pattern matching one MBean answers it bare rather than keyed; none at all answers an empty map.
  if (values === null || typeof values !== 'object') return [];
  return Object.keys(values).some((key) => key.includes(':')) ? Object.values(values) : [values];
}

/* ---------------------------------------------------------- the calls */

function describe(connection) {
  const place = endpoint(broker(connection));
  if (place.product === 'Classic') {
    const held = one(connection, place, {
      type: 'read',
      mbean: place.mbean,
      attribute: ['BrokerName', 'BrokerVersion', 'Uptime', 'Queues', 'Topics', 'TotalMessageCount', 'TotalConsumerCount', 'MemoryPercentUsage', 'StorePercentUsage'],
    });
    return {
      product: 'ActiveMQ Classic',
      name: at(held, 'BrokerName'),
      version: at(held, 'BrokerVersion'),
      uptime: at(held, 'Uptime'),
      queues: Array.isArray(at(held, 'Queues')) ? at(held, 'Queues').length : null,
      topics: Array.isArray(at(held, 'Topics'))
        ? at(held, 'Topics').filter((topic) => !String(at(topic, 'objectName')).includes('ActiveMQ.Advisory.')).length
        : null,
      messages: count(at(held, 'TotalMessageCount')),
      consumers: count(at(held, 'TotalConsumerCount')),
      memoryPercent: count(at(held, 'MemoryPercentUsage')),
      storePercent: count(at(held, 'StorePercentUsage')),
    };
  }
  const held = one(connection, place, {
    type: 'read',
    mbean: place.mbean,
    attribute: ['Name', 'Version', 'Uptime', 'QueueNames', 'AddressNames', 'TotalMessageCount', 'TotalConsumerCount', 'AddressMemoryUsagePercentage', 'DiskStoreUsage'],
  });
  const topics = artemisTopics(connection, place, '', 1000, false).total;
  return {
    product: 'ActiveMQ Artemis',
    name: at(held, 'Name'),
    version: at(held, 'Version'),
    uptime: at(held, 'Uptime'),
    queues: Array.isArray(at(held, 'QueueNames')) ? at(held, 'QueueNames').filter((name) => !system(name)).length : null,
    topics,
    messages: count(at(held, 'TotalMessageCount')),
    consumers: count(at(held, 'TotalConsumerCount')),
    memoryPercent: count(at(held, 'AddressMemoryUsagePercentage')),
    storePercent: at(held, 'DiskStoreUsage') === null ? null : Math.round(Number(at(held, 'DiskStoreUsage')) * 100),
  };
}

function queues(connection, query, limit, withSystem) {
  const place = endpoint(broker(connection));
  let rows;
  if (place.product === 'Classic') {
    rows = classicDestinations(connection, place, 'Queue', CLASSIC_QUEUE).map((held) => ({
      name: at(held, 'Name'),
      address: at(held, 'Name'),
      messages: count(at(held, 'QueueSize')),
      consumers: count(at(held, 'ConsumerCount')),
      producers: count(at(held, 'ProducerCount')),
      enqueued: count(at(held, 'EnqueueCount')),
      dequeued: count(at(held, 'DequeueCount')),
      expired: count(at(held, 'ExpiredCount')),
      deadLetter: at(held, 'DLQ') === true || /^ActiveMQ\.DLQ$|DLQ/.test(String(at(held, 'Name'))),
    }));
  } else {
    const values = one(connection, place, {
      type: 'read',
      mbean: `${place.mbean},component=addresses,address=*,subcomponent=queues,routing-type=*,queue=*`,
      attribute: ['Name', 'Address', 'RoutingType', 'MessageCount', 'ConsumerCount', 'MessagesAdded', 'MessagesAcknowledged', 'MessagesExpired', 'Temporary', 'Internal'],
    });
    const held = values !== null && typeof values === 'object'
      ? (Object.keys(values).some((key) => key.includes(':')) ? Object.values(values) : [values])
      : [];
    // A queue on a multicast address is one subscription to a topic, listed with the topic.
    rows = held.filter((queue) => at(queue, 'RoutingType') === 'ANYCAST').map((queue) => ({
      name: at(queue, 'Name'),
      address: at(queue, 'Address'),
      messages: count(at(queue, 'MessageCount')),
      consumers: count(at(queue, 'ConsumerCount')),
      producers: null,
      enqueued: count(at(queue, 'MessagesAdded')),
      dequeued: count(at(queue, 'MessagesAcknowledged')),
      expired: count(at(queue, 'MessagesExpired')),
      deadLetter: /DLQ/.test(String(at(queue, 'Name'))),
      internal: at(queue, 'Internal') === true,
    }));
  }
  const kept = rows.filter((row) => withSystem === true || !system(row.name, row.internal)).map((row) => {
    const { internal, ...shown } = row;
    return shown;
  });
  return listed(kept, query, limit, 'queues');
}

function artemisTopics(connection, place, query, limit, withSystem) {
  const values = one(connection, place, {
    type: 'read',
    mbean: `${place.mbean},component=addresses,address=*`,
    attribute: ['Address', 'RoutingTypes', 'QueueCount', 'RoutedMessageCount', 'UnRoutedMessageCount', 'MessageCount', 'Internal'],
  });
  const held = values !== null && typeof values === 'object'
    ? (Object.keys(values).some((key) => key.includes(':')) ? Object.values(values) : [values])
    : [];
  const rows = held
    .filter((address) => Array.isArray(at(address, 'RoutingTypes')) && at(address, 'RoutingTypes').includes('MULTICAST'))
    .filter((address) => withSystem === true || !system(String(at(address, 'Address')), at(address, 'Internal')))
    .map((address) => ({
      name: at(address, 'Address'),
      subscribers: count(at(address, 'QueueCount')),
      enqueued: count(at(address, 'RoutedMessageCount')),
      unrouted: count(at(address, 'UnRoutedMessageCount')),
      waiting: count(at(address, 'MessageCount')),
    }));
  return listed(rows, query, limit, 'topics');
}

function topics(connection, query, limit, withSystem) {
  const place = endpoint(broker(connection));
  if (place.product === 'Artemis') return artemisTopics(connection, place, query, limit, withSystem);
  const rows = classicDestinations(connection, place, 'Topic', CLASSIC_TOPIC)
    .filter((held) => withSystem === true || !system(String(at(held, 'Name'))))
    .map((held) => ({
      name: at(held, 'Name'),
      subscribers: count(at(held, 'ConsumerCount')),
      enqueued: count(at(held, 'EnqueueCount')),
      unrouted: null,
      waiting: null,
    }));
  return listed(rows, query, limit, 'topics');
}

function browse(connection, queue, limit) {
  const name = named(queue, 'queue');
  const most = capped(limit, 20, 200);
  const place = endpoint(broker(connection));
  let held;
  try {
    if (place.product === 'Classic') {
      held = one(connection, place, {
        type: 'exec',
        mbean: `${place.mbean},destinationType=Queue,destinationName=${name}`,
        operation: 'browse()',
      });
    } else {
      const found = one(connection, place, {
        type: 'search',
        mbean: `${place.mbean},component=addresses,address=*,subcomponent=queues,routing-type=*,queue=${quoted(name)}`,
      });
      if (!Array.isArray(found) || found.length === 0) throw new Error(`no queue named ${name}`);
      held = one(connection, place, { type: 'exec', mbean: found[0], operation: 'browse(int,int)', arguments: [1, most] });
    }
  } catch (failed) {
    // Jolokia's own words carry the exception's name, which the message shown drops.
    if (/InstanceNotFound|No MBean|no queue named/i.test(`${failed.jolokia ?? ''} ${failed.message}`)) {
      throw new Error(`ActiveMQ has no queue named ${name} - listQueues says which there are`);
    }
    throw failed;
  }
  const messages = (Array.isArray(held) ? held : []).slice(0, most).map((message) => {
    const classic = place.product === 'Classic';
    const stamp = classic ? at(message, 'JMSTimestamp') : at(message, 'timestamp');
    return {
      id: String(classic ? at(message, 'JMSMessageID') : at(message, 'messageID')),
      timestamp: typeof stamp === 'number' ? new Date(stamp).toISOString() : stamp,
      persistent: classic ? at(message, 'JMSDeliveryMode') === 'PERSISTENT' : at(message, 'durable') === true,
      priority: count(classic ? at(message, 'JMSPriority') : at(message, 'priority')),
      redelivered: (classic ? at(message, 'JMSRedelivered') : at(message, 'redelivered')) === true,
      correlationId: classic ? at(message, 'JMSCorrelationID') : at(at(message, 'StringProperties'), '_AMQ_CORRELATION_ID'),
      text: classic ? at(message, 'Text') : at(message, 'text'),
      properties: propertyRows(message),
    };
  });
  return { queue: name, messages, shown: messages.length };
}

function send(connection, destination, body, properties, type) {
  const name = named(destination, 'queue or topic');
  const kind = kindOf(type);
  const text = body === undefined || body === null ? '' : typeof body === 'string' ? body : JSON.stringify(body);
  const props = propertiesOf(properties);
  const place = endpoint(broker(connection));

  if (place.product === 'Classic') {
    /*
     * Classic's management send is non-persistent and says so in its own
     * code, so a broker restart would lose what was sent. Its REST API sends
     * persistent, so that goes first; the management send is for a broker
     * whose REST API is switched off, and the answer says what was lost.
     */
    const query = [`type=${kind}`, 'JMSDeliveryMode=persistent']
      .concat(Object.keys(props).map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(props[key])}`))
      .join('&');
    const rest = `${root(connection)}/api/message/${encodeURIComponent(name)}?${query}`;
    const posted = orknux.http.post(rest, `body=${encodeURIComponent(text)}`, headers(connection, {
      'content-type': 'application/x-www-form-urlencoded',
    }));
    if (posted.error === undefined && posted.status >= 200 && posted.status < 300) {
      return { destination: name, type: kind, product: 'ActiveMQ Classic', messageId: null, persistent: true };
    }
    if (posted.error === undefined && posted.status !== 404) {
      throw new Error(`ActiveMQ refused the message (${posted.status}): ${String(posted.body ?? '').trim().slice(0, 200)}`);
    }
    if (kind === 'queue') {
      one(connection, place, { type: 'exec', mbean: place.mbean, operation: 'addQueue(java.lang.String)', arguments: [name] });
    } else {
      one(connection, place, { type: 'exec', mbean: place.mbean, operation: 'addTopic(java.lang.String)', arguments: [name] });
    }
    const id = one(connection, place, {
      type: 'exec',
      mbean: `${place.mbean},destinationType=${kind === 'queue' ? 'Queue' : 'Topic'},destinationName=${name}`,
      operation: 'sendTextMessage(java.util.Map,java.lang.String,java.lang.String,java.lang.String)',
      arguments: [props, text, null, null],
    });
    return { destination: name, type: kind, product: 'ActiveMQ Classic', messageId: id === null ? null : String(id), persistent: false };
  }

  /*
   * Artemis sends to an address, and the address's routing decides who gets
   * it: anycast is a queue, multicast a topic. One that does not exist yet is
   * made with the routing asked for, as a client sending to it would.
   */
  const address = `${place.mbean},component=addresses,address=${quoted(name)}`;
  const exists = one(connection, place, { type: 'search', mbean: address });
  if (!Array.isArray(exists) || exists.length === 0) {
    one(connection, place, {
      type: 'exec',
      mbean: place.mbean,
      operation: 'createAddress(java.lang.String,java.lang.String)',
      arguments: [name, kind === 'queue' ? 'ANYCAST' : 'MULTICAST'],
    });
    if (kind === 'queue') {
      one(connection, place, {
        type: 'exec',
        mbean: place.mbean,
        operation: 'createQueue(java.lang.String,java.lang.String,java.lang.String)',
        arguments: [name, name, 'ANYCAST'],
      });
    }
  }
  const id = one(connection, place, {
    type: 'exec',
    mbean: address,
    // 3 is a text message; true is durable, which is what persistent means to Artemis.
    operation: 'sendMessage(java.util.Map,int,java.lang.String,boolean,java.lang.String,java.lang.String)',
    arguments: [props, 3, text, true, null, null],
  });
  return { destination: name, type: kind, product: 'ActiveMQ Artemis', messageId: id === null ? null : String(id), persistent: true };
}

const CONNECTION = {
  name: 'activemq',
  type: 'connection',
  description: 'Which broker to ask: an ActiveMQ connection, which carries its web console address and login.',
};

const GUIDE = `
**URL** is the broker's web console - where its management page opens - such
as \`http://activemq:8161\`. Both ActiveMQ Classic and ActiveMQ Artemis are
spoken to; which one it is, is found out from the address. A URL ending in a
Jolokia path, \`http://activemq:8161/api/jolokia\`, is taken as it is.

**Signing in.** Take **Basic**, with \`user:password\` as the secret - a user
of the web console: \`admin:admin\` on a fresh Classic, the user given when an
Artemis instance was created. On Artemis the user needs a role named in
\`management.xml\` and \`hawtio.role\`, as the console itself does.

Everything goes through the broker's management API, Jolokia, so nothing here
needs a port other than the console's. A Classic broker whose console listens
only on 127.0.0.1 - the default in \`jetty.xml\` - has to be told to listen on
an address this server can reach.

Listing and browsing read; browsing does not take a message off its queue.
Sending is the one write: persistent, as a text message, with string
properties.
`.trim();

export default class ActiveMQ extends OrknuxPlugin {

  id() {
    return 'activemq';
  }

  apiVersion() {
    return 1;
  }

  connectionTypes() {
    return [
      {
        name: 'broker',
        label: 'ActiveMQ',
        description: 'An ActiveMQ Classic or Artemis broker, by its web console - Amazon MQ and Red Hat AMQ included.',
        urlPlaceholder: 'http://activemq:8161',
        guide: GUIDE,
        /* Testing a connection is asking the broker who it is. */
        check: (connection) => {
          const said = describe(connection);
          return { ok: true, message: `${said.product} ${said.version ?? ''} - broker ${said.name ?? '(unnamed)'}`.replace(/\s+/g, ' ') };
        },
      },
    ];
  }

  permissions() {
    return [];
  }

  capabilities() {
    // Every request goes to the connection's url: the broker's own console.
    return ['NETWORK_REQUEST'];
  }

  objects() {
    return [
      new OrknuxObject({
        name: 'Broker',
        description: 'Which broker a connection reaches, and how full it is.',
        properties: [
          { name: 'product', kind: 'string', description: 'ActiveMQ Classic or ActiveMQ Artemis.' },
          { name: 'name', kind: 'string' },
          { name: 'version', kind: 'string' },
          { name: 'uptime', kind: 'string', description: 'As the broker says it: "3 days 2 hours".' },
          { name: 'queues', kind: 'number', description: 'Not counting the broker\'s own.' },
          { name: 'topics', kind: 'number', description: 'Not counting the broker\'s own.' },
          { name: 'messages', kind: 'number', description: 'Waiting, over every queue.' },
          { name: 'consumers', kind: 'number' },
          { name: 'memoryPercent', kind: 'number', description: 'How much of its memory limit is used.' },
          { name: 'storePercent', kind: 'number', description: 'How much of its message store is used.' },
        ],
      }),
      new OrknuxObject({
        name: 'Queue',
        description: 'One queue: how many messages wait on it, and whether anything consumes it.',
        properties: [
          { name: 'name', kind: 'string' },
          { name: 'address', kind: 'string', description: 'The address it is on - the same as its name on Classic.' },
          { name: 'messages', kind: 'number', description: 'Waiting now: its depth.' },
          { name: 'consumers', kind: 'number', description: 'None, with messages waiting, is a queue nobody reads.' },
          { name: 'producers', kind: 'number', description: 'Classic only; null on Artemis.' },
          { name: 'enqueued', kind: 'number', description: 'Added since the broker started.' },
          { name: 'dequeued', kind: 'number', description: 'Consumed and acknowledged since the broker started.' },
          { name: 'expired', kind: 'number' },
          { name: 'deadLetter', kind: 'boolean', description: 'Whether it is a dead-letter queue.' },
        ],
      }),
      new OrknuxObject({
        name: 'Queues',
        properties: [
          { name: 'queues', kind: 'array', of: 'Queue', description: 'By name, capped by limit.' },
          { name: 'total', kind: 'number', description: 'How many matched, before limit.' },
        ],
      }),
      new OrknuxObject({
        name: 'Topic',
        description: 'One topic: who is subscribed and how much has gone through it.',
        properties: [
          { name: 'name', kind: 'string' },
          { name: 'subscribers', kind: 'number', description: 'Consumers on Classic; subscription queues on Artemis.' },
          { name: 'enqueued', kind: 'number', description: 'Published since the broker started.' },
          { name: 'unrouted', kind: 'number', description: 'Artemis only: published with nobody subscribed, and so dropped.' },
          { name: 'waiting', kind: 'number', description: 'Artemis only: waiting in its subscriptions.' },
        ],
      }),
      new OrknuxObject({
        name: 'Topics',
        properties: [
          { name: 'topics', kind: 'array', of: 'Topic', description: 'By name, capped by limit.' },
          { name: 'total', kind: 'number', description: 'How many matched, before limit.' },
        ],
      }),
      new OrknuxObject({
        name: 'MessageProperty',
        properties: [
          { name: 'name', kind: 'string' },
          { name: 'value', kind: 'string' },
        ],
      }),
      new OrknuxObject({
        name: 'Message',
        description: 'One message waiting on a queue, read without taking it.',
        properties: [
          { name: 'id', kind: 'string' },
          { name: 'timestamp', kind: 'string', description: 'When it was sent.' },
          { name: 'persistent', kind: 'boolean' },
          { name: 'priority', kind: 'number' },
          { name: 'redelivered', kind: 'boolean', description: 'Delivered before and not acknowledged - a consumer failed on it.' },
          { name: 'correlationId', kind: 'string' },
          { name: 'text', kind: 'string', description: 'Its body, for a text message; null for any other kind.' },
          { name: 'properties', kind: 'array', of: 'MessageProperty', description: 'Its properties, by name.' },
        ],
      }),
      new OrknuxObject({
        name: 'Browsed',
        properties: [
          { name: 'queue', kind: 'string' },
          { name: 'messages', kind: 'array', of: 'Message', description: 'Oldest first, capped by limit.' },
          { name: 'shown', kind: 'number' },
        ],
      }),
      new OrknuxObject({
        name: 'Sent',
        description: 'What a send put on the broker.',
        properties: [
          { name: 'destination', kind: 'string' },
          { name: 'type', kind: 'string', description: 'queue or topic.' },
          { name: 'product', kind: 'string' },
          { name: 'messageId', kind: 'string', description: 'The id the broker gave it, where it said one.' },
          { name: 'persistent', kind: 'boolean', description: 'Whether it survives a broker restart.' },
        ],
      }),
    ];
  }

  /* The agents' surface: every call, fronted, so each stays its function's own. */
  tools() {
    return [
      new OrknuxFunctionTool({ function: 'broker' }),
      new OrknuxFunctionTool({ function: 'listQueues' }),
      new OrknuxFunctionTool({ function: 'listTopics' }),
      new OrknuxFunctionTool({ function: 'browseQueue' }),
      new OrknuxFunctionTool({ function: 'send' }),
    ];
  }

  functions() {
    return [
      new OrknuxFunction({
        name: 'broker',
        description:
          'Says which ActiveMQ broker a connection reaches - Classic or Artemis, its name and version, how ' +
          'long it has been up - with how many queues, topics, waiting messages and consumers it has, and ' +
          'how full its memory and store are. The first thing to ask of a broker.',
        params: [CONNECTION],
        returnType: 'Broker',
        run: (activemq) => describe(activemq),
      }),

      new OrknuxFunction({
        name: 'listQueues',
        description:
          "Lists a broker's queues by name, each with how many messages wait on it, how many consumers " +
          'read it, and how many were added and consumed since the broker started. A queue with messages ' +
          'and no consumers is one nothing is reading. query narrows them to names containing every word ' +
          "of it (\"orders dlq\"); withSystem includes the broker's own. Answers total, the count before limit.",
        params: [
          CONNECTION,
          { name: 'query', type: 'string', required: false, default: '' },
          { name: 'limit', type: 'number', required: false, default: 200 },
          { name: 'withSystem', type: 'boolean', required: false, default: false },
        ],
        returnType: 'Queues',
        run: (activemq, query, limit, withSystem) => queues(activemq, query, limit, withSystem),
      }),

      new OrknuxFunction({
        name: 'listTopics',
        description:
          "Lists a broker's topics by name, each with how many subscribers it has and how many messages " +
          "were published to it. query narrows them to names containing every word of it; withSystem " +
          "includes the broker's own, such as Classic's advisory topics. Answers total, the count before limit.",
        params: [
          CONNECTION,
          { name: 'query', type: 'string', required: false, default: '' },
          { name: 'limit', type: 'number', required: false, default: 200 },
          { name: 'withSystem', type: 'boolean', required: false, default: false },
        ],
        returnType: 'Topics',
        run: (activemq, query, limit, withSystem) => topics(activemq, query, limit, withSystem),
      }),

      new OrknuxFunction({
        name: 'browseQueue',
        description:
          'Reads the messages waiting on a queue, oldest first, without taking them off it - each with its ' +
          'id, when it was sent, its text, its properties and whether it was redelivered. What a dead-letter ' +
          'queue holds, and why, is usually in those. limit is how many, 20 unless given, at most 200.',
        params: [
          CONNECTION,
          { name: 'queue', type: 'string' },
          { name: 'limit', type: 'number', required: false, default: 20 },
        ],
        returnType: 'Browsed',
        run: (activemq, queue, limit) => browse(activemq, queue, limit),
      }),

      new OrknuxFunction({
        name: 'send',
        description:
          'Sends one persistent text message to a queue or a topic. type is queue unless given as topic. ' +
          'properties is a map of property names to values, sent as strings ({"orderId": "42"}). A ' +
          "destination that does not exist yet is made, as a client's send would. Answers the message's id " +
          'where the broker gives one, and whether it was kept persistent.',
        params: [
          CONNECTION,
          { name: 'destination', type: 'string' },
          { name: 'body', type: 'string' },
          { name: 'properties', type: 'map', required: false, default: {} },
          { name: 'type', type: 'string', required: false, default: 'queue' },
        ],
        returnType: 'Sent',
        run: (activemq, destination, body, properties, type) => send(activemq, destination, body, properties, type),
      }),
    ];
  }
}
