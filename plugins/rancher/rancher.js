/*
 * Rancher - the Kubernetes clusters one Rancher manages, read from a workflow
 * or by an agent: which clusters there are and what state they are in, what
 * runs in a namespace and whether it is ready, why a pod keeps restarting -
 * its status, its events, the end of its log - and the three things a person
 * on call actually does about it: scale a workload, restart it, delete a pod.
 *
 * Every call is a request the server makes on the plugin's behalf under
 * NETWORK_REQUEST, to the connection's Rancher and with its API key. Rancher
 * serves two APIs and both are used: its own management API at `/v3` for the
 * clusters and projects, and each downstream cluster's Kubernetes API, which
 * Rancher proxies at `/k8s/clusters/<id>` and authenticates with the same key.
 * So nothing here needs a kubeconfig, and a cluster nobody can reach directly
 * is as reachable as Rancher is.
 *
 * ## What it will not do
 *
 * A Secret's values never leave the cluster through this plugin: describing a
 * Secret answers its type and the names of its keys, and nothing else. The
 * `kubectl.kubernetes.io/last-applied-configuration` annotation is dropped from
 * everything described, because on a Secret applied with kubectl it holds the
 * whole manifest - values included - and on anything else it is a second copy
 * of the spec. Environment variables are answered by name only, for the same
 * reason: a password typed straight into a Deployment is common enough.
 *
 * The writes are three, and each is the narrowest form of its kubectl
 * namesake: `scale` patches the scale subresource, `restart` sets the
 * annotation `kubectl rollout restart` sets, and `deletePod` deletes one pod
 * by name with its own grace period. Nothing creates, edits or deletes a
 * workload, and nothing reads or writes a Secret's data.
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

/** By namespace, then name. */
function byPlace(a, b) {
  const one = `${a.namespace ?? ''}/${a.name ?? ''}`;
  const other = `${b.namespace ?? ''}/${b.name ?? ''}`;
  return one < other ? -1 : one > other ? 1 : 0;
}

/**
 * How long ago a timestamp was, the way kubectl says it: 45s, 12m, 5h, 3d.
 * Two units where the second still says something - 3d4h, 2h15m.
 */
function ageOf(stamp) {
  const then = Date.parse(stamp ?? '');
  if (!Number.isFinite(then)) return null;
  const seconds = Math.max(0, Math.floor((Date.now() - then) / 1000));
  if (seconds < 120) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 === 0 || hours >= 10 ? `${hours}h` : `${hours}h${minutes % 60}m`;
  const days = Math.floor(hours / 24);
  return hours % 24 === 0 || days >= 10 ? `${days}d` : `${days}d${hours % 24}h`;
}

/* ------------------------------------------------------ the connection */

/**
 * The connection a call named, with its address.
 *
 * Only a connection of this plugin's own kind crosses with `url` and
 * `headers`; anything else arrives as a bare handle, so saying which it was is
 * kinder than a request to `undefined/v3/clusters`.
 */
function rancherOf(connection) {
  if (connection === undefined || connection === null || connection === '') {
    throw new Error('no Rancher connection was given, and every Rancher call needs one');
  }
  if (typeof connection !== 'object' || typeof connection.url !== 'string' || connection.url.length === 0) {
    throw new Error(
      "the rancher argument names a connection that is not a Rancher connection of this plugin's kind, " +
        'so its address never reached the plugin - pass a Rancher connection',
    );
  }
  return connection;
}

/**
 * Rancher's root, without a trailing slash - and without `/v3` either, which
 * is what somebody copying the API's address out of Rancher's own Account &
 * API Keys page pastes. Both APIs hang off the root.
 */
function root(connection) {
  return connection.url.replace(/\/+$/, '').replace(/\/v3$/i, '');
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

/**
 * Why a request was refused, in whichever dialect refused it: Rancher's own
 * `{type: "error", message}`, or Kubernetes' `{kind: "Status", message}`, which
 * is what everything under `/k8s/clusters` answers with.
 */
function refusalOf(answered) {
  const json = jsonOf(answered);
  const said = at(json, 'message');
  if (typeof said === 'string' && said.length > 0) return said;
  const text = String(answered.body ?? '').trim();
  return text.length > 0 && !text.startsWith('<') ? text.slice(0, 300) : null;
}

/**
 * One request to Rancher, answered or thrown in words.
 *
 * `text: true` is for the one call that answers plain text - a pod's log - and
 * brings the body back as it came rather than parsed.
 */
function call(connection, asked) {
  const where = root(connection) + asked.path;
  const answered = orknux.http.request({
    url: where,
    method: asked.method ?? 'GET',
    headers: headers(connection, asked.headers),
    ...(asked.body === undefined ? {} : { body: asked.body }),
  });
  if (answered.error !== undefined) {
    throw new Error(`could not reach Rancher at ${root(connection)}: ${answered.error}`);
  }
  const path = asked.path.split('?')[0];
  if (answered.status === 401) {
    throw new Error(
      `Rancher refused the API key (401) for ${path} - check the connection's secret is the key's whole ` +
        'bearer token, token-xxxxx:secret, and that the key has not expired',
    );
  }
  if (answered.status >= 400) {
    const why = refusalOf(answered);
    throw Object.assign(
      new Error(`Rancher answered ${answered.status}${why === null ? '' : ': ' + why} for ${asked.method ?? 'GET'} ${path}`),
      { status: answered.status },
    );
  }
  if (asked.text === true) return String(answered.body ?? '');
  const json = jsonOf(answered);
  /*
   * A 200 that is not JSON is something else answering at that address - a
   * login page, a proxy's sign-in. Read as data it would look like an empty
   * Rancher; said, it points at the connection's url.
   */
  if (json === null || typeof json !== 'object') {
    throw new Error(
      `${root(connection)} answered ${path} with something other than Rancher's API - check the connection's ` +
        "url is Rancher's own address, as https://rancher.example.com",
    );
  }
  return json;
}

/* ----------------------------------------------------------- clusters */

/** Every cluster the key can see, as Rancher's management API lists them. */
function clusters(connection) {
  const listed = call(rancherOf(connection), { path: '/v3/clusters?limit=1000' });
  const data = at(listed, 'data');
  if (!Array.isArray(data)) {
    throw new Error(`${root(connection)} answered /v3/clusters without a list of clusters - is that Rancher's address?`);
  }
  return data;
}

/**
 * The cluster a caller meant, by its id (c-m-4x9kq, local) or by the name
 * Rancher shows it under, whatever the capitals - people and agents say
 * "production", and the API wants c-m-4x9kq.
 */
function clusterOf(connection, wanted) {
  const asked = given(wanted);
  if (asked.length === 0) throw new Error('which cluster? pass its name or its id - listClusters says which there are');
  const all = clusters(connection);
  const found =
    all.find((one) => at(one, 'id') === asked) ??
    all.find((one) => String(at(one, 'name') ?? '').toLowerCase() === asked.toLowerCase()) ??
    all.find((one) => String(at(one, 'id') ?? '').toLowerCase() === asked.toLowerCase());
  if (found === undefined) {
    const names = all.map((one) => `${at(one, 'name')} (${at(one, 'id')})`).join(', ');
    throw new Error(`Rancher has no cluster named or numbered ${asked} - the ones this key sees are ${names || 'none'}`);
  }
  return { id: String(at(found, 'id')), name: String(at(found, 'name') ?? at(found, 'id')) };
}

/** A request to one cluster's Kubernetes API, through Rancher's proxy. */
function kube(connection, cluster, asked) {
  return call(connection, Object.assign({}, asked, { path: `/k8s/clusters/${encodeURIComponent(cluster.id)}${asked.path}` }));
}

/* --------------------------------------------------------------- kinds */

/**
 * The kinds this plugin speaks of, by the name a person uses, with where each
 * lives in the Kubernetes API. `Kind` is the spelling an event's
 * `involvedObject.kind` uses.
 */
const KINDS = {
  deployment: { api: '/apis/apps/v1', plural: 'deployments', Kind: 'Deployment', namespaced: true },
  statefulset: { api: '/apis/apps/v1', plural: 'statefulsets', Kind: 'StatefulSet', namespaced: true },
  daemonset: { api: '/apis/apps/v1', plural: 'daemonsets', Kind: 'DaemonSet', namespaced: true },
  replicaset: { api: '/apis/apps/v1', plural: 'replicasets', Kind: 'ReplicaSet', namespaced: true },
  pod: { api: '/api/v1', plural: 'pods', Kind: 'Pod', namespaced: true },
  service: { api: '/api/v1', plural: 'services', Kind: 'Service', namespaced: true },
  ingress: { api: '/apis/networking.k8s.io/v1', plural: 'ingresses', Kind: 'Ingress', namespaced: true },
  configmap: { api: '/api/v1', plural: 'configmaps', Kind: 'ConfigMap', namespaced: true },
  secret: { api: '/api/v1', plural: 'secrets', Kind: 'Secret', namespaced: true },
  persistentvolumeclaim: { api: '/api/v1', plural: 'persistentvolumeclaims', Kind: 'PersistentVolumeClaim', namespaced: true },
  job: { api: '/apis/batch/v1', plural: 'jobs', Kind: 'Job', namespaced: true },
  cronjob: { api: '/apis/batch/v1', plural: 'cronjobs', Kind: 'CronJob', namespaced: true },
  node: { api: '/api/v1', plural: 'nodes', Kind: 'Node', namespaced: false },
  namespace: { api: '/api/v1', plural: 'namespaces', Kind: 'Namespace', namespaced: false },
};

/** kubectl's short names, and the plurals a model writes as readily as the singulars. */
const ALIASES = {
  deploy: 'deployment', sts: 'statefulset', ds: 'daemonset', rs: 'replicaset', po: 'pod', svc: 'service',
  ing: 'ingress', ingresses: 'ingress', cm: 'configmap', pvc: 'persistentvolumeclaim', ns: 'namespace',
  cj: 'cronjob',
};

/** The kind a caller meant, as a key of KINDS, or thrown with the ones there are. */
function kindOf(wanted, allowed) {
  const asked = given(wanted).toLowerCase().replace(/[\s_-]/g, '');
  const name = ALIASES[asked] ?? (KINDS[asked] !== undefined ? asked : KINDS[asked.replace(/s$/, '')] !== undefined ? asked.replace(/s$/, '') : null);
  const choices = allowed ?? Object.keys(KINDS);
  if (name === null || !choices.includes(name)) {
    throw new Error(`${asked.length === 0 ? 'no kind was given' : `${wanted} is not a kind this takes`} - it takes ${choices.join(', ')}`);
  }
  return name;
}

/** Where one object of a kind lives, or the collection of them. */
function pathOf(kind, namespace, name) {
  const held = KINDS[kind];
  const place = held.namespaced && namespace.length > 0 ? `/namespaces/${encodeURIComponent(namespace)}` : '';
  return `${held.api}${place}/${held.plural}${name === undefined ? '' : `/${encodeURIComponent(name)}`}`;
}

/** A namespace a call needs, given. */
function namespaceOf(value) {
  const name = given(value);
  if (name.length === 0) throw new Error('which namespace? pass its name - listNamespaces says which there are');
  return name;
}

/** An object's name, given. */
function nameOf(value, what) {
  const name = given(value);
  if (name.length === 0) throw new Error(`which ${what}? pass its name`);
  return name;
}

/**
 * Pages of a Kubernetes list, until `want` items are kept or the list ends.
 *
 * Kubernetes pages with `limit` and a `continue` token, and says how many
 * remain where it can count them. `keep` filters as the pages come; `scan`
 * caps how many items are read in all, so a filter over a cluster of ten
 * thousand pods stops rather than reading every one - and says it stopped.
 */
function listed(connection, cluster, path, query, want, keep, scan) {
  const items = [];
  let token = null;
  let read = 0;
  let remaining = null;
  let more = false;
  const most = scan ?? want;
  do {
    const size = Math.min(500, keep === undefined ? want - items.length : most - read);
    const parts = Object.keys(query)
      .filter((key) => given(query[key]).length > 0)
      .map((key) => `${key}=${encodeURIComponent(query[key])}`)
      .concat([`limit=${size}`], token === null ? [] : [`continue=${encodeURIComponent(token)}`]);
    const page = kube(connection, cluster, { path: `${path}?${parts.join('&')}` });
    const held = Array.isArray(at(page, 'items')) ? at(page, 'items') : [];
    read += held.length;
    for (const item of held) {
      if (keep === undefined || keep(item)) items.push(item);
    }
    token = dig(page, 'metadata', 'continue') || null;
    remaining = dig(page, 'metadata', 'remainingItemCount');
    more = token !== null;
  } while (more && items.length < want && read < most);
  return { items: items.slice(0, want), cut: more || items.length > want, remaining: more ? remaining : 0, read };
}

/** What a list answers beside its rows: whether it was cut, and a sentence saying so. */
function cutNote(result, shown, what, how) {
  if (!result.cut) return { cut: false };
  const rest = typeof result.remaining === 'number' && result.remaining > 0 ? ` (about ${result.remaining} more)` : '';
  return { cut: true, note: `only the first ${shown} ${what} are listed${rest} - ${how}` };
}

/* -------------------------------------------------------------- shapes */

/** Labels and annotations, without the one annotation that can carry a Secret's whole manifest. */
function annotationsOf(metadata) {
  const held = at(metadata, 'annotations') ?? {};
  const kept = {};
  for (const key of Object.keys(held)) {
    if (key === 'kubectl.kubernetes.io/last-applied-configuration') continue;
    kept[key] = clipped(held[key], 300);
  }
  return kept;
}

/** What every described object says first: where it is, how old, what owns it. */
function metadataOf(object) {
  const metadata = at(object, 'metadata');
  return {
    kind: at(object, 'kind'),
    name: at(metadata, 'name'),
    namespace: at(metadata, 'namespace'),
    created: at(metadata, 'creationTimestamp'),
    age: ageOf(at(metadata, 'creationTimestamp')),
    labels: at(metadata, 'labels') ?? {},
    annotations: annotationsOf(metadata),
    ownedBy: (at(metadata, 'ownerReferences') ?? []).map((owner) => `${at(owner, 'kind')}/${at(owner, 'name')}`),
    ...(at(metadata, 'deletionTimestamp') === null ? {} : { deleting: at(metadata, 'deletionTimestamp') }),
  };
}

/** Conditions, said as Kubernetes says them, newest change last. */
function conditionsOf(status) {
  return (at(status, 'conditions') ?? []).map((one) => ({
    type: at(one, 'type'),
    status: at(one, 'status'),
    reason: at(one, 'reason'),
    message: at(one, 'message') === null ? null : clipped(at(one, 'message'), 500),
    since: at(one, 'lastTransitionTime'),
  }));
}

/**
 * A pod template's containers: image, ports, resources, and the names of the
 * environment variables - never their values. A value from a Secret says which
 * Secret and key it comes from, which is the useful half when one is missing.
 */
function containersOf(podSpec) {
  return (at(podSpec, 'containers') ?? []).map((container) => ({
    name: at(container, 'name'),
    image: at(container, 'image'),
    ports: (at(container, 'ports') ?? []).map((port) => `${at(port, 'containerPort')}/${at(port, 'protocol') ?? 'TCP'}${at(port, 'name') ? ` (${at(port, 'name')})` : ''}`),
    requests: dig(container, 'resources', 'requests') ?? {},
    limits: dig(container, 'resources', 'limits') ?? {},
    env: (at(container, 'env') ?? []).map((variable) => {
      const secret = dig(variable, 'valueFrom', 'secretKeyRef');
      const map = dig(variable, 'valueFrom', 'configMapKeyRef');
      if (secret !== null) return `${at(variable, 'name')} (from secret ${at(secret, 'name')}/${at(secret, 'key')})`;
      if (map !== null) return `${at(variable, 'name')} (from configmap ${at(map, 'name')}/${at(map, 'key')})`;
      return String(at(variable, 'name'));
    }),
    envFrom: (at(container, 'envFrom') ?? []).map((source) =>
      at(source, 'secretRef') !== null ? `secret ${dig(source, 'secretRef', 'name')}` : `configmap ${dig(source, 'configMapRef', 'name')}`,
    ),
    probes: ['livenessProbe', 'readinessProbe', 'startupProbe'].filter((probe) => at(container, probe) !== null),
  }));
}

/** The images a workload runs, in container order. */
function imagesOf(podSpec) {
  return (at(podSpec, 'containers') ?? []).map((container) => at(container, 'image'));
}

/** One workload's line: how many it wants, how many are ready, and what it runs. */
function workloadOf(kind, object) {
  const spec = at(object, 'spec');
  const status = at(object, 'status');
  const metadata = at(object, 'metadata');
  let desired;
  let ready;
  let upToDate;
  let available;
  if (kind === 'daemonset') {
    desired = at(status, 'desiredNumberScheduled') ?? 0;
    ready = at(status, 'numberReady') ?? 0;
    upToDate = at(status, 'updatedNumberScheduled') ?? 0;
    available = at(status, 'numberAvailable') ?? 0;
  } else {
    desired = at(spec, 'replicas') ?? 1;
    ready = at(status, 'readyReplicas') ?? 0;
    upToDate = at(status, 'updatedReplicas') ?? 0;
    available = at(status, 'availableReplicas') ?? (kind === 'statefulset' ? ready : 0);
  }
  return {
    kind,
    namespace: at(metadata, 'namespace'),
    name: at(metadata, 'name'),
    desired,
    ready,
    upToDate,
    available,
    healthy: ready >= desired,
    images: imagesOf(dig(spec, 'template', 'spec')),
    age: ageOf(at(metadata, 'creationTimestamp')),
    ...(at(spec, 'paused') === true ? { paused: true } : {}),
  };
}

/**
 * What a pod is doing, the way kubectl's STATUS column says it: a container
 * waiting says why (CrashLoopBackOff, ImagePullBackOff), one that ended says
 * how (Error, OOMKilled), and a pod being deleted is Terminating whatever its
 * phase still is.
 */
function podStatusOf(pod) {
  if (dig(pod, 'metadata', 'deletionTimestamp') !== null) return 'Terminating';
  const status = at(pod, 'status');
  const reason = at(status, 'reason');
  const statuses = [...(at(status, 'initContainerStatuses') ?? []), ...(at(status, 'containerStatuses') ?? [])];
  for (const container of statuses) {
    const waiting = dig(container, 'state', 'waiting', 'reason');
    if (waiting !== null && waiting !== 'PodInitializing') return waiting;
  }
  for (const container of at(status, 'containerStatuses') ?? []) {
    const ended = dig(container, 'state', 'terminated', 'reason');
    if (ended !== null && at(status, 'phase') !== 'Succeeded') return ended;
  }
  if (reason !== null) return reason;
  return at(status, 'phase') === 'Succeeded' ? 'Completed' : at(status, 'phase') ?? 'Unknown';
}

/** One pod's line. */
function podOf(pod) {
  const status = at(pod, 'status');
  const containers = at(status, 'containerStatuses') ?? [];
  const declared = (dig(pod, 'spec', 'containers') ?? []).map((container) => at(container, 'name'));
  const ready = containers.filter((container) => at(container, 'ready') === true).length;
  return {
    namespace: dig(pod, 'metadata', 'namespace'),
    name: dig(pod, 'metadata', 'name'),
    status: podStatusOf(pod),
    ready: `${ready}/${declared.length}`,
    restarts: containers.reduce((sum, container) => sum + (Number(at(container, 'restartCount')) || 0), 0),
    node: dig(pod, 'spec', 'nodeName'),
    age: ageOf(at(status, 'startTime') ?? dig(pod, 'metadata', 'creationTimestamp')),
    containers: declared,
    ownedBy: (dig(pod, 'metadata', 'ownerReferences') ?? []).map((owner) => `${at(owner, 'kind')}/${at(owner, 'name')}`)[0] ?? null,
  };
}

/** Whether a pod is one somebody should look at: not running and not finished, or running with something not ready. */
function troubled(pod) {
  const line = podOf(pod);
  if (line.status === 'Completed') return false;
  if (line.status !== 'Running') return true;
  const [ready, of] = line.ready.split('/').map(Number);
  return ready < of;
}

/* ----------------------------------------------------------- describe */

/** The parts of an object worth reading, by kind. Never a Secret's data, never an env value. */
function described(kind, object) {
  const head = metadataOf(object);
  const spec = at(object, 'spec');
  const status = at(object, 'status');
  switch (kind) {
    case 'deployment':
    case 'statefulset':
    case 'daemonset':
    case 'replicaset': {
      const line = workloadOf(kind === 'replicaset' ? 'deployment' : kind, object);
      return {
        ...head,
        desired: line.desired,
        ready: line.ready,
        upToDate: line.upToDate,
        available: line.available,
        paused: at(spec, 'paused') === true,
        strategy: at(at(spec, 'strategy') ?? at(spec, 'updateStrategy'), 'type'),
        selector: dig(spec, 'selector', 'matchLabels') ?? {},
        restartedAt: dig(spec, 'template', 'metadata', 'annotations', 'kubectl.kubernetes.io/restartedAt'),
        containers: containersOf(dig(spec, 'template', 'spec')),
        conditions: conditionsOf(status),
      };
    }
    case 'pod':
      return {
        ...head,
        status: podStatusOf(object),
        phase: at(status, 'phase'),
        node: at(spec, 'nodeName'),
        podIP: at(status, 'podIP'),
        qosClass: at(status, 'qosClass'),
        started: at(status, 'startTime'),
        message: at(status, 'message'),
        containers: containersOf(spec).map((container) => {
          const state = (at(status, 'containerStatuses') ?? []).find((one) => at(one, 'name') === container.name);
          const now = at(state, 'state') ?? {};
          const last = dig(state, 'lastState', 'terminated');
          return {
            ...container,
            ready: at(state, 'ready') === true,
            restarts: Number(at(state, 'restartCount')) || 0,
            state: Object.keys(now)[0] ?? null,
            reason: dig(now, 'waiting', 'reason') ?? dig(now, 'terminated', 'reason'),
            message: (() => {
              const said = dig(now, 'waiting', 'message') ?? dig(now, 'terminated', 'message');
              return said === null ? null : clipped(said, 500);
            })(),
            lastTerminated: last === null ? null : {
              reason: at(last, 'reason'),
              exitCode: at(last, 'exitCode'),
              finished: at(last, 'finishedAt'),
            },
          };
        }),
        conditions: conditionsOf(status),
      };
    case 'service':
      return {
        ...head,
        type: at(spec, 'type'),
        clusterIP: at(spec, 'clusterIP'),
        externalName: at(spec, 'externalName'),
        ports: (at(spec, 'ports') ?? []).map((port) => ({
          name: at(port, 'name'),
          port: at(port, 'port'),
          targetPort: at(port, 'targetPort'),
          nodePort: at(port, 'nodePort'),
          protocol: at(port, 'protocol'),
        })),
        selector: at(spec, 'selector') ?? {},
        loadBalancer: (dig(status, 'loadBalancer', 'ingress') ?? []).map((one) => at(one, 'ip') ?? at(one, 'hostname')),
      };
    case 'ingress':
      return {
        ...head,
        className: at(spec, 'ingressClassName'),
        rules: (at(spec, 'rules') ?? []).map((rule) => ({
          host: at(rule, 'host'),
          paths: (dig(rule, 'http', 'paths') ?? []).map((one) => {
            const backend = dig(one, 'backend', 'service');
            const port = at(backend, 'port');
            return `${at(one, 'path') ?? '/'} -> ${at(backend, 'name')}:${at(port, 'number') ?? at(port, 'name')}`;
          }),
        })),
        tls: (at(spec, 'tls') ?? []).map((one) => ({ hosts: at(one, 'hosts') ?? [], secretName: at(one, 'secretName') })),
        loadBalancer: (dig(status, 'loadBalancer', 'ingress') ?? []).map((one) => at(one, 'ip') ?? at(one, 'hostname')),
      };
    case 'configmap': {
      /* Not secret, and the point of reading one - but held to a size a model can read. */
      const data = at(object, 'data') ?? {};
      const shown = {};
      let budget = 16000;
      for (const key of Object.keys(data).sort()) {
        const value = clipped(data[key], Math.max(0, Math.min(2000, budget)));
        budget -= value.length;
        shown[key] = value;
      }
      return { ...head, data: shown, binaryKeys: Object.keys(at(object, 'binaryData') ?? {}) };
    }
    case 'secret':
      /* The names of its keys and nothing that is in them. */
      return {
        ...head,
        type: at(object, 'type'),
        keys: Object.keys(at(object, 'data') ?? {}).concat(Object.keys(at(object, 'stringData') ?? {})).sort(),
        note: "a Secret's values are never returned by this plugin",
      };
    case 'persistentvolumeclaim':
      return {
        ...head,
        phase: at(status, 'phase'),
        storageClass: at(spec, 'storageClassName'),
        requested: dig(spec, 'resources', 'requests', 'storage'),
        capacity: dig(status, 'capacity', 'storage'),
        accessModes: at(spec, 'accessModes') ?? [],
        volume: at(spec, 'volumeName'),
      };
    case 'job':
      return {
        ...head,
        completions: at(spec, 'completions'),
        active: at(status, 'active') ?? 0,
        succeeded: at(status, 'succeeded') ?? 0,
        failed: at(status, 'failed') ?? 0,
        started: at(status, 'startTime'),
        completed: at(status, 'completionTime'),
        containers: containersOf(dig(spec, 'template', 'spec')),
        conditions: conditionsOf(status),
      };
    case 'cronjob':
      return {
        ...head,
        schedule: at(spec, 'schedule'),
        suspended: at(spec, 'suspend') === true,
        lastScheduled: at(status, 'lastScheduleTime'),
        lastSucceeded: at(status, 'lastSuccessfulTime'),
        active: (at(status, 'active') ?? []).map((one) => at(one, 'name')),
        containers: containersOf(dig(spec, 'jobTemplate', 'spec', 'template', 'spec')),
      };
    case 'node': {
      const info = at(status, 'nodeInfo');
      const labels = dig(object, 'metadata', 'labels') ?? {};
      return {
        ...head,
        ready: (at(status, 'conditions') ?? []).find((one) => at(one, 'type') === 'Ready')?.status ?? null,
        roles: Object.keys(labels).filter((key) => key.startsWith('node-role.kubernetes.io/')).map((key) => key.split('/')[1]),
        unschedulable: at(spec, 'unschedulable') === true,
        taints: (at(spec, 'taints') ?? []).map((taint) => `${at(taint, 'key')}${at(taint, 'value') ? '=' + at(taint, 'value') : ''}:${at(taint, 'effect')}`),
        kubeletVersion: at(info, 'kubeletVersion'),
        osImage: at(info, 'osImage'),
        containerRuntime: at(info, 'containerRuntimeVersion'),
        capacity: at(status, 'capacity') ?? {},
        allocatable: at(status, 'allocatable') ?? {},
        conditions: conditionsOf(status),
      };
    }
    case 'namespace':
      return {
        ...head,
        phase: at(status, 'phase'),
        project: dig(object, 'metadata', 'annotations', 'field.cattle.io/projectId'),
      };
    default:
      return head;
  }
}

/* --------------------------------------------------------------- logs */

/** The most a log answer carries, in characters: about sixteen thousand tokens. */
const LOG_CHARS = 64000;
/** What Kubernetes is asked to stop at, so a log of long lines cannot fill the server's answer. */
const LOG_BYTES = 1024 * 1024;

function logsOf(connection, clusterName, namespace, pod, container, tailLines, sinceSeconds, previous) {
  const cluster = clusterOf(connection, clusterName);
  const ns = namespaceOf(namespace);
  const name = nameOf(pod, 'pod');
  const tail = capped(tailLines, 200, 5000);
  const query = [`tailLines=${tail}`, `limitBytes=${LOG_BYTES}`];
  if (given(container).length > 0) query.push(`container=${encodeURIComponent(given(container))}`);
  const since = Math.trunc(Number(sinceSeconds));
  if (Number.isFinite(since) && since > 0) query.push(`sinceSeconds=${since}`);
  if (previous === true) query.push('previous=true');
  const text = kube(connection, cluster, {
    path: `/api/v1/namespaces/${encodeURIComponent(ns)}/pods/${encodeURIComponent(name)}/log?${query.join('&')}`,
    headers: { accept: '*/*' },
    text: true,
  });

  /*
   * The newest lines are the ones wanted, so a log too long to answer whole is
   * cut from its start, at a line - never mid-line, and never from the end
   * where the error usually is.
   */
  let kept = text;
  let cut = false;
  if (kept.length > LOG_CHARS) {
    kept = kept.slice(kept.length - LOG_CHARS);
    const first = kept.indexOf('\n');
    if (first >= 0 && first < kept.length - 1) kept = kept.slice(first + 1);
    cut = true;
  }
  const lines = kept.length === 0 ? 0 : kept.replace(/\n$/, '').split('\n').length;
  const answer = {
    cluster: cluster.name,
    namespace: ns,
    pod: name,
    container: given(container).length > 0 ? given(container) : null,
    previous: previous === true,
    lines,
    text: kept,
    cut,
  };
  if (cut) {
    answer.note = `the log was longer than ${LOG_CHARS} characters, so only its newest ${lines} lines are here - ask for fewer tailLines or a shorter sinceSeconds to read a window`;
  } else if (text.length >= LOG_BYTES) {
    answer.note = 'Kubernetes stopped at 1 MB, so the newest lines may be missing - ask for fewer tailLines';
  } else if (lines === 0) {
    answer.note = previous === true
      ? 'the previous container left no log - it may never have started'
      : 'the container has written nothing in that window';
  }
  return answer;
}

/* ------------------------------------------------------------- events */

function eventsOf(connection, clusterName, namespace, kind, name, warningsOnly, limit) {
  const cluster = clusterOf(connection, clusterName);
  const ns = given(namespace);
  const most = capped(limit, 50, 200);
  const selectors = [];
  if (given(name).length > 0) selectors.push(`involvedObject.name=${given(name)}`);
  if (given(kind).length > 0) selectors.push(`involvedObject.kind=${KINDS[kindOf(kind)].Kind}`);
  if (warningsOnly === true) selectors.push('type=Warning');
  const path = ns.length > 0 ? `/api/v1/namespaces/${encodeURIComponent(ns)}/events` : '/api/v1/events';
  /* Read up to a thousand and keep the newest: Kubernetes lists events in no useful order. */
  const read = listed(connection, cluster, path, { fieldSelector: selectors.join(',') }, 1000);
  const when = (event) => at(event, 'lastTimestamp') ?? at(event, 'eventTime') ?? dig(event, 'series', 'lastObservedTime') ?? at(event, 'firstTimestamp') ?? dig(event, 'metadata', 'creationTimestamp');
  const events = read.items
    .map((event) => ({
      time: when(event),
      age: ageOf(when(event)),
      type: at(event, 'type'),
      reason: at(event, 'reason'),
      object: `${dig(event, 'involvedObject', 'kind')}/${dig(event, 'involvedObject', 'name')}`,
      namespace: dig(event, 'involvedObject', 'namespace') ?? dig(event, 'metadata', 'namespace'),
      message: clipped(at(event, 'message') ?? '', 500),
      count: at(event, 'count') ?? dig(event, 'series', 'count') ?? 1,
    }))
    .sort((a, b) => (Date.parse(b.time ?? '') || 0) - (Date.parse(a.time ?? '') || 0));
  const shown = events.slice(0, most);
  return {
    cluster: cluster.name,
    events: shown,
    total: events.length,
    ...(events.length > most || read.cut
      ? { cut: true, note: `only the newest ${shown.length} of ${read.cut ? 'at least ' : ''}${events.length} events are listed - narrow by namespace, name or warningsOnly` }
      : { cut: false }),
  };
}

/* ------------------------------------------------------------- writes */

/** The workload a write names, read first: it says whether it exists, and what it was. */
function workloadAt(connection, cluster, kind, namespace, name) {
  try {
    return kube(connection, cluster, { path: pathOf(kind, namespace, name) });
  } catch (failed) {
    if (failed.status === 404) {
      throw new Error(`there is no ${kind} named ${name} in namespace ${namespace} on ${cluster.name} - listWorkloads says which there are`);
    }
    throw failed;
  }
}

function scaled(connection, clusterName, namespace, kind, name, replicas) {
  const cluster = clusterOf(connection, clusterName);
  const which = kindOf(kind, ['deployment', 'statefulset']);
  const ns = namespaceOf(namespace);
  const named = nameOf(name, which);
  const to = Number(replicas);
  if (!Number.isInteger(to) || to < 0) throw new Error(`replicas is a whole number, 0 or more, and ${replicas} is not`);
  if (to > 1000) throw new Error(`${to} replicas is more than this plugin will ask for in one call; 1000 at most`);

  const before = workloadAt(connection, cluster, which, ns, named);
  /* The scale subresource, as `kubectl scale` patches it: only the count, nothing else of the spec. */
  kube(connection, cluster, {
    method: 'PATCH',
    path: `${pathOf(which, ns, named)}/scale`,
    headers: { 'content-type': 'application/merge-patch+json' },
    body: { spec: { replicas: to } },
  });
  return {
    cluster: cluster.name,
    namespace: ns,
    kind: which,
    name: named,
    from: dig(before, 'spec', 'replicas') ?? 1,
    to,
    note: 'Kubernetes now works towards that count - listWorkloads or listPods shows how far it got',
  };
}

function restarted(connection, clusterName, namespace, kind, name) {
  const cluster = clusterOf(connection, clusterName);
  const which = kindOf(kind, ['deployment', 'statefulset', 'daemonset']);
  const ns = namespaceOf(namespace);
  const named = nameOf(name, which);

  const before = workloadAt(connection, cluster, which, ns, named);
  if (dig(before, 'spec', 'paused') === true) {
    throw new Error(`${which} ${named} is paused, so a restart would not roll out - resume it first, as kubectl rollout restart also insists`);
  }
  /*
   * What `kubectl rollout restart` does: a new value for one annotation on the
   * pod template, which changes the template and so rolls every pod by the
   * workload's own update strategy. RFC 3339 to the second, as kubectl writes it.
   */
  const stamp = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  kube(connection, cluster, {
    method: 'PATCH',
    path: pathOf(which, ns, named),
    headers: { 'content-type': 'application/strategic-merge-patch+json' },
    body: { spec: { template: { metadata: { annotations: { 'kubectl.kubernetes.io/restartedAt': stamp } } } } },
  });
  return {
    cluster: cluster.name,
    namespace: ns,
    kind: which,
    name: named,
    restartedAt: stamp,
    note: `its pods are replaced by its ${dig(before, 'spec', 'strategy', 'type') ?? dig(before, 'spec', 'updateStrategy', 'type') ?? 'update'} strategy - listWorkloads shows the rollout as upToDate and ready catch up`,
  };
}

function podDeleted(connection, clusterName, namespace, pod) {
  const cluster = clusterOf(connection, clusterName);
  const ns = namespaceOf(namespace);
  const name = nameOf(pod, 'pod');
  let before;
  try {
    before = kube(connection, cluster, { path: pathOf('pod', ns, name) });
  } catch (failed) {
    if (failed.status === 404) throw new Error(`there is no pod named ${name} in namespace ${ns} on ${cluster.name} - listPods says which there are`);
    throw failed;
  }
  kube(connection, cluster, { method: 'DELETE', path: pathOf('pod', ns, name) });
  const owner = (dig(before, 'metadata', 'ownerReferences') ?? []).find((one) => at(one, 'controller') === true)
    ?? (dig(before, 'metadata', 'ownerReferences') ?? [])[0];
  const ownedBy = owner === undefined ? null : `${at(owner, 'kind')}/${at(owner, 'name')}`;
  return {
    cluster: cluster.name,
    namespace: ns,
    pod: name,
    ownedBy,
    note: ownedBy === null
      ? 'nothing owns this pod, so nothing will make it again'
      : `${ownedBy} will make a replacement - listPods shows it`,
  };
}

/* --------------------------------------------------------------- lists */

function clustersListed(connection) {
  const rows = clusters(connection).map((one) => ({
    id: at(one, 'id'),
    name: at(one, 'name'),
    state: at(one, 'state'),
    kubernetesVersion: dig(one, 'version', 'gitVersion'),
    provider: at(one, 'provider') ?? at(one, 'driver'),
    ...(at(one, 'transitioning') !== null && at(one, 'transitioning') !== 'no' && at(one, 'transitioningMessage')
      ? { message: clipped(at(one, 'transitioningMessage'), 300) }
      : {}),
  }));
  /* By name as a person reads a list, whatever the capitals. */
  rows.sort((a, b) => (String(a.name).toLowerCase() < String(b.name).toLowerCase() ? -1 : 1));
  return { clusters: rows, total: rows.length };
}

function namespacesListed(connection, clusterName, project, limit) {
  const cluster = clusterOf(connection, clusterName);
  const most = capped(limit, 200, 1000);
  /* Projects are Rancher's own idea, read from its management API; a namespace says which it is in by annotation. */
  const projects = (at(call(connection, { path: `/v3/projects?clusterId=${encodeURIComponent(cluster.id)}&limit=1000` }), 'data') ?? [])
    .map((one) => ({ id: String(at(one, 'id')), name: at(one, 'name'), state: at(one, 'state') }));
  const projectNamed = (id) => projects.find((one) => one.id === id)?.name ?? null;

  let only = null;
  const asked = given(project);
  if (asked.length > 0) {
    only = projects.find((one) => one.id === asked || one.id.endsWith(`:${asked}`))
      ?? projects.find((one) => String(one.name).toLowerCase() === asked.toLowerCase())
      ?? null;
    if (only === null) {
      throw new Error(`${cluster.name} has no project named ${asked} - its projects are ${projects.map((one) => one.name).join(', ') || 'none'}`);
    }
  }
  const read = listed(connection, cluster, '/api/v1/namespaces', {}, only === null ? most : 5000, undefined);
  const rows = read.items
    .map((namespace) => {
      const id = dig(namespace, 'metadata', 'annotations', 'field.cattle.io/projectId');
      return {
        name: dig(namespace, 'metadata', 'name'),
        status: dig(namespace, 'status', 'phase'),
        project: id === null ? null : projectNamed(id) ?? id,
        projectId: id,
        age: ageOf(dig(namespace, 'metadata', 'creationTimestamp')),
      };
    })
    .filter((row) => only === null || row.projectId === only.id)
    .sort((a, b) => (a.name < b.name ? -1 : 1));
  const shown = rows.slice(0, most);
  return {
    cluster: cluster.name,
    projects: projects.map((one) => ({ ...one, namespaces: rows.filter((row) => row.projectId === one.id).length })),
    namespaces: shown,
    shown: shown.length,
    ...cutNote({ cut: read.cut || rows.length > most, remaining: read.remaining }, shown.length, 'namespaces', 'pass a project to narrow them'),
  };
}

function workloadsListed(connection, clusterName, namespace, kind, labelSelector, limit) {
  const cluster = clusterOf(connection, clusterName);
  const ns = given(namespace);
  const most = capped(limit, 100, 500);
  const kinds = given(kind).length === 0 || given(kind).toLowerCase() === 'all'
    ? ['deployment', 'statefulset', 'daemonset']
    : [kindOf(kind, ['deployment', 'statefulset', 'daemonset'])];
  let rows = [];
  let cut = false;
  let remaining = 0;
  for (const which of kinds) {
    const read = listed(connection, cluster, pathOf(which, ns), { labelSelector: given(labelSelector) }, most);
    rows = rows.concat(read.items.map((item) => workloadOf(which, item)));
    cut = cut || read.cut;
    remaining += typeof read.remaining === 'number' ? read.remaining : 0;
  }
  rows.sort(byPlace);
  const shown = rows.slice(0, most);
  return {
    cluster: cluster.name,
    workloads: shown,
    shown: shown.length,
    unhealthy: shown.filter((row) => !row.healthy).length,
    ...cutNote({ cut: cut || rows.length > most, remaining }, shown.length, 'workloads', 'pass a namespace, a kind or a labelSelector to narrow them'),
  };
}

function podsListed(connection, clusterName, namespace, labelSelector, problemsOnly, limit) {
  const cluster = clusterOf(connection, clusterName);
  const ns = given(namespace);
  const most = capped(limit, 100, 500);
  const read = problemsOnly === true
    /* Trouble is a filter only the pods themselves can answer, so read through up to 5000 of them to find it. */
    ? listed(connection, cluster, pathOf('pod', ns), { labelSelector: given(labelSelector) }, most, troubled, 5000)
    : listed(connection, cluster, pathOf('pod', ns), { labelSelector: given(labelSelector) }, most);
  const rows = read.items.map(podOf).sort(byPlace);
  return {
    cluster: cluster.name,
    pods: rows,
    shown: rows.length,
    ...(problemsOnly === true && read.cut && rows.length < most
      ? { cut: true, note: `only the first ${read.read} pods were looked through for trouble - pass a namespace or a labelSelector to look at the rest` }
      : cutNote(read, rows.length, 'pods', 'pass a namespace, a labelSelector or problemsOnly to narrow them')),
  };
}

function describeOne(connection, clusterName, namespace, kind, name) {
  const cluster = clusterOf(connection, clusterName);
  const which = kindOf(kind);
  const ns = KINDS[which].namespaced ? namespaceOf(namespace) : '';
  const named = nameOf(name, which);
  let object;
  try {
    object = kube(connection, cluster, { path: pathOf(which, ns, named) });
  } catch (failed) {
    if (failed.status === 404) {
      throw new Error(`there is no ${which} named ${named}${ns ? ` in namespace ${ns}` : ''} on ${cluster.name}`);
    }
    throw failed;
  }
  return { cluster: cluster.name, ...described(which, object) };
}

/* ------------------------------------------------------- declarations */

const CONNECTION = {
  name: 'rancher',
  type: 'connection',
  description: 'Which Rancher to ask: a Rancher connection, which carries its address and API key.',
};

const CLUSTER = {
  name: 'cluster',
  type: 'string',
  description: 'The cluster, by the name Rancher shows (production) or its id (c-m-4x9kq, local).',
};

const NAMESPACE = { name: 'namespace', type: 'string', description: 'The namespace the object is in.' };

const GUIDE = `
**URL** is Rancher's own address - where its dashboard opens - such as
\`https://rancher.example.com\`. Every cluster Rancher manages is reached
through it: the management API at \`/v3\` and each cluster's Kubernetes API,
which Rancher proxies at \`/k8s/clusters/<id>\`. Nothing needs a kubeconfig.

**Signing in.** Create an API key in Rancher under your avatar, **Account & API
Keys**, then **Create API Key**. Take **Bearer token** here and paste the
key's **Bearer Token** - \`token-xxxxx:secret\`, the access key and the secret
key joined by a colon - as the secret. Leave the key's scope as *no scope*: a
key scoped to one cluster cannot list the others.

The key acts as the user who made it, with that user's roles. A read-only user
gives a connection that can only read - \`scale\`, \`restart\` and
\`deletePod\` will be refused by Rancher, which is a sound choice for an agent
that should look and not touch.

A Rancher with a certificate from a private authority needs that authority
added on the server's **Networking** page, under trusted certificates; there is
no switch here to stop checking it.
`.trim();

const ON_CALL_SKILL = `# Looking into a workload on Rancher

Work from the outside in, and read before you change anything.

1. **Name the cluster.** \`rancher_listClusters\` answers every cluster with its
   state and Kubernetes version. A cluster not \`active\` is the problem before
   anything in it is. Every other call takes the cluster by name or id.
2. **Find the workload.** \`rancher_listWorkloads\` with the namespace answers
   desired, ready and upToDate for each deployment, statefulset and daemonset.
   \`healthy: false\` is ready short of desired. upToDate short of desired is a
   rollout still going, or stuck.
3. **Find the pods in trouble.**

       rancher_listPods {"rancher": 3, "cluster": "production", "namespace": "shop", "problemsOnly": true}

   status says what kubectl's STATUS column says: CrashLoopBackOff,
   ImagePullBackOff, OOMKilled, Pending. restarts climbing is a crash loop
   even where the pod reads Running.
4. **Read why.** \`rancher_listEvents\` for the pod or the workload says what
   the scheduler and kubelet saw - failed scheduling, failed image pulls,
   failing probes. \`rancher_describe\` on the pod answers each container's
   state, its last exit code and reason. \`rancher_podLogs\` reads the end of
   the log; for a container that crashed and restarted, ask with
   \`"previous": true\` - the log of the crash is the previous container's,
   and the current one has often written nothing yet.

## Before changing anything

\`rancher_scale\`, \`rancher_restart\` and \`rancher_deletePod\` change a running
system. Say what you found and what you are about to do, and do it only when
the person asked for it or the instructions you are working under allow it.

- A restart does not fix a crash loop caused by configuration or a bad image:
  the new pods crash the same way. Restart for a stuck process, a lost
  connection, a changed ConfigMap or Secret the pods read only at start.
- Scaling a statefulset down removes its highest-numbered pods first, and
  their volumes stay. Scaling to 0 is an outage.
- Deleting a pod owned by a ReplicaSet, StatefulSet or DaemonSet makes a new
  one; deleting one nothing owns is final - the answer says which it was.

After any of the three, check it took: \`rancher_listWorkloads\` again until
ready and upToDate match desired.

A Secret's values are never readable here - describing one answers its key
names only. Do not go looking for them another way.
`;

export default class Rancher extends OrknuxPlugin {

  id() {
    return 'rancher';
  }

  apiVersion() {
    return 1;
  }

  connectionTypes() {
    return [
      {
        name: 'rancher',
        label: 'Rancher',
        description: 'A Rancher server, and every Kubernetes cluster it manages, by an API key.',
        urlPlaceholder: 'https://rancher.example.com',
        guide: GUIDE,
        /*
         * Testing a connection is asking Rancher its version, then how many
         * clusters the key can see - so a working key that sees nothing reads
         * as exactly that, rather than as a Rancher with no clusters.
         */
        check: (connection) => {
          const version = call(rancherOf(connection), { path: '/v3/settings/server-version' });
          if (at(version, 'id') !== 'server-version') {
            return { ok: false, message: `${root(connection)} answered, but not as Rancher does - is that Rancher's address?` };
          }
          const seen = clusters(connection).length;
          return { ok: true, message: `Rancher ${at(version, 'value') ?? ''} - ${seen} cluster${seen === 1 ? '' : 's'} this key can see`.replace(/\s+/g, ' ') };
        },
      },
    ];
  }

  permissions() {
    return [];
  }

  capabilities() {
    // Every request goes to the connection's url: Rancher, and the clusters behind its proxy.
    return ['NETWORK_REQUEST'];
  }

  skills() {
    return [
      new OrknuxSkill({
        id: 'rancher-looking-into-a-workload',
        name: 'Looking into an unhealthy workload on Rancher',
        description:
          'Which calls to make, in which order, when a deployment or pod on a Rancher cluster is not well - and what to check before scaling, restarting or deleting.',
        content: ON_CALL_SKILL,
      }),
    ];
  }

  objects() {
    return [
      new OrknuxObject({
        name: 'Cluster',
        description: 'One cluster Rancher manages.',
        properties: [
          { name: 'id', kind: 'string', description: 'What Rancher calls it: c-m-4x9kq, or local for its own.' },
          { name: 'name', kind: 'string' },
          { name: 'state', kind: 'string', description: 'active when it is working; provisioning, updating, unavailable otherwise.' },
          { name: 'kubernetesVersion', kind: 'string' },
          { name: 'provider', kind: 'string', description: 'rke2, k3s, eks, aks, gke, imported…' },
          { name: 'message', kind: 'string', description: 'What Rancher says about a cluster that is not settled, where it says anything.' },
        ],
      }),
      new OrknuxObject({
        name: 'Clusters',
        properties: [
          { name: 'clusters', kind: 'array', of: 'Cluster', description: 'By name.' },
          { name: 'total', kind: 'number' },
        ],
      }),
      new OrknuxObject({
        name: 'Project',
        description: "A Rancher project: a group of a cluster's namespaces.",
        properties: [
          { name: 'id', kind: 'string', description: 'cluster:project, as c-m-4x9kq:p-7vb2n.' },
          { name: 'name', kind: 'string' },
          { name: 'state', kind: 'string' },
          { name: 'namespaces', kind: 'number', description: 'How many of the namespaces listed are in it.' },
        ],
      }),
      new OrknuxObject({
        name: 'Namespace',
        properties: [
          { name: 'name', kind: 'string' },
          { name: 'status', kind: 'string', description: 'Active, or Terminating.' },
          { name: 'project', kind: 'string', description: 'The project it is in, by name; null where it is in none.' },
          { name: 'projectId', kind: 'string' },
          { name: 'age', kind: 'string' },
        ],
      }),
      new OrknuxObject({
        name: 'Namespaces',
        properties: [
          { name: 'cluster', kind: 'string' },
          { name: 'projects', kind: 'array', of: 'Project' },
          { name: 'namespaces', kind: 'array', of: 'Namespace', description: 'By name, capped by limit.' },
          { name: 'shown', kind: 'number' },
          { name: 'cut', kind: 'boolean', description: 'Whether there were more than are listed.' },
          { name: 'note', kind: 'string', description: 'Where cut, what was left out and how to narrow.' },
        ],
      }),
      new OrknuxObject({
        name: 'Workload',
        description: 'A deployment, statefulset or daemonset, and whether it is all there.',
        properties: [
          { name: 'kind', kind: 'string' },
          { name: 'namespace', kind: 'string' },
          { name: 'name', kind: 'string' },
          { name: 'desired', kind: 'number', description: 'Replicas it should have - for a daemonset, nodes it should run on.' },
          { name: 'ready', kind: 'number' },
          { name: 'upToDate', kind: 'number', description: 'Running the current template; short of desired is a rollout in progress or stuck.' },
          { name: 'available', kind: 'number' },
          { name: 'healthy', kind: 'boolean', description: 'ready is at least desired.' },
          { name: 'images', kind: 'array', of: 'string' },
          { name: 'age', kind: 'string' },
          { name: 'paused', kind: 'boolean', description: 'Present, and true, on a paused deployment.' },
        ],
      }),
      new OrknuxObject({
        name: 'Workloads',
        properties: [
          { name: 'cluster', kind: 'string' },
          { name: 'workloads', kind: 'array', of: 'Workload', description: 'By namespace and name.' },
          { name: 'shown', kind: 'number' },
          { name: 'unhealthy', kind: 'number', description: 'How many of those shown are not all ready.' },
          { name: 'cut', kind: 'boolean' },
          { name: 'note', kind: 'string' },
        ],
      }),
      new OrknuxObject({
        name: 'Pod',
        properties: [
          { name: 'namespace', kind: 'string' },
          { name: 'name', kind: 'string' },
          { name: 'status', kind: 'string', description: "As kubectl's STATUS column: Running, Pending, CrashLoopBackOff, OOMKilled, Completed, Terminating…" },
          { name: 'ready', kind: 'string', description: 'Ready containers of all, as 1/2.' },
          { name: 'restarts', kind: 'number', description: 'Over all its containers.' },
          { name: 'node', kind: 'string' },
          { name: 'age', kind: 'string' },
          { name: 'containers', kind: 'array', of: 'string', description: 'Their names - what podLogs takes as container.' },
          { name: 'ownedBy', kind: 'string', description: 'What made it, as ReplicaSet/shop-7d9f8; null for a bare pod.' },
        ],
      }),
      new OrknuxObject({
        name: 'Pods',
        properties: [
          { name: 'cluster', kind: 'string' },
          { name: 'pods', kind: 'array', of: 'Pod', description: 'By namespace and name.' },
          { name: 'shown', kind: 'number' },
          { name: 'cut', kind: 'boolean' },
          { name: 'note', kind: 'string' },
        ],
      }),
      new OrknuxObject({
        name: 'Logs',
        description: 'The end of one container\'s log.',
        properties: [
          { name: 'cluster', kind: 'string' },
          { name: 'namespace', kind: 'string' },
          { name: 'pod', kind: 'string' },
          { name: 'container', kind: 'string' },
          { name: 'previous', kind: 'boolean', description: 'Whether this is the log of the container before the last restart.' },
          { name: 'lines', kind: 'number' },
          { name: 'text', kind: 'string', description: 'Oldest line first.' },
          { name: 'cut', kind: 'boolean', description: 'Whether older lines were dropped to fit.' },
          { name: 'note', kind: 'string' },
        ],
      }),
      new OrknuxObject({
        name: 'Event',
        properties: [
          { name: 'time', kind: 'string' },
          { name: 'age', kind: 'string' },
          { name: 'type', kind: 'string', description: 'Normal or Warning.' },
          { name: 'reason', kind: 'string', description: 'BackOff, FailedScheduling, Unhealthy, Killing, Pulled…' },
          { name: 'object', kind: 'string', description: 'What it is about, as Pod/shop-7d9f8-x2k4l.' },
          { name: 'namespace', kind: 'string' },
          { name: 'message', kind: 'string' },
          { name: 'count', kind: 'number', description: 'How many times it happened.' },
        ],
      }),
      new OrknuxObject({
        name: 'Events',
        properties: [
          { name: 'cluster', kind: 'string' },
          { name: 'events', kind: 'array', of: 'Event', description: 'Newest first.' },
          { name: 'total', kind: 'number' },
          { name: 'cut', kind: 'boolean' },
          { name: 'note', kind: 'string' },
        ],
      }),
      new OrknuxObject({
        name: 'Scaled',
        properties: [
          { name: 'cluster', kind: 'string' },
          { name: 'namespace', kind: 'string' },
          { name: 'kind', kind: 'string' },
          { name: 'name', kind: 'string' },
          { name: 'from', kind: 'number' },
          { name: 'to', kind: 'number' },
          { name: 'note', kind: 'string' },
        ],
      }),
      new OrknuxObject({
        name: 'Restarted',
        properties: [
          { name: 'cluster', kind: 'string' },
          { name: 'namespace', kind: 'string' },
          { name: 'kind', kind: 'string' },
          { name: 'name', kind: 'string' },
          { name: 'restartedAt', kind: 'string', description: 'The value set on kubectl.kubernetes.io/restartedAt.' },
          { name: 'note', kind: 'string' },
        ],
      }),
      new OrknuxObject({
        name: 'PodDeleted',
        properties: [
          { name: 'cluster', kind: 'string' },
          { name: 'namespace', kind: 'string' },
          { name: 'pod', kind: 'string' },
          { name: 'ownedBy', kind: 'string', description: 'The controller that will replace it; null where nothing will.' },
          { name: 'note', kind: 'string' },
        ],
      }),
    ];
  }

  /* The agents' surface: every call, fronted, so each stays its function's own. */
  tools() {
    return [
      new OrknuxFunctionTool({ function: 'listClusters' }),
      new OrknuxFunctionTool({ function: 'listNamespaces' }),
      new OrknuxFunctionTool({ function: 'listWorkloads' }),
      new OrknuxFunctionTool({ function: 'listPods' }),
      new OrknuxFunctionTool({ function: 'podLogs' }),
      new OrknuxFunctionTool({ function: 'describe' }),
      new OrknuxFunctionTool({ function: 'listEvents' }),
      new OrknuxFunctionTool({ function: 'scale' }),
      new OrknuxFunctionTool({ function: 'restart' }),
      new OrknuxFunctionTool({ function: 'deletePod' }),
    ];
  }

  functions() {
    return [
      new OrknuxFunction({
        name: 'listClusters',
        description:
          'Lists every Kubernetes cluster this Rancher manages that the API key can see: id, name, state ' +
          '(active when working), Kubernetes version and provider. The first thing to ask; every other ' +
          'call takes a cluster by the name or id this answers. Reads only.',
        params: [CONNECTION],
        returnType: 'Clusters',
        run: (rancher) => clustersListed(rancher),
      }),

      new OrknuxFunction({
        name: 'listNamespaces',
        description:
          "Lists a cluster's namespaces, each with its status and the Rancher project it is in, and the " +
          'projects with how many namespaces each holds. project narrows to one project, by name or id. ' +
          'limit caps the namespaces, 200 unless given. Reads only.',
        params: [
          CONNECTION,
          CLUSTER,
          { name: 'project', type: 'string', required: false, default: '' },
          { name: 'limit', type: 'number', required: false, default: 200 },
        ],
        returnType: 'Namespaces',
        run: (rancher, cluster, project, limit) => namespacesListed(rancher, cluster, project, limit),
      }),

      new OrknuxFunction({
        name: 'listWorkloads',
        description:
          'Lists deployments, statefulsets and daemonsets with desired, ready, upToDate and available ' +
          'replicas, healthy (ready is at least desired), images and age. namespace narrows to one; left ' +
          'out it lists every namespace. kind narrows to deployment, statefulset or daemonset. ' +
          'labelSelector is Kubernetes\' own (app=shop,tier!=cache). limit caps it, 100 unless given; ' +
          'cut and note say when there were more. Reads only.',
        params: [
          CONNECTION,
          CLUSTER,
          { name: 'namespace', type: 'string', required: false, default: '' },
          { name: 'kind', type: 'string', required: false, default: '' },
          { name: 'labelSelector', type: 'string', required: false, default: '' },
          { name: 'limit', type: 'number', required: false, default: 100 },
        ],
        returnType: 'Workloads',
        run: (rancher, cluster, namespace, kind, labelSelector, limit) =>
          workloadsListed(rancher, cluster, namespace, kind, labelSelector, limit),
      }),

      new OrknuxFunction({
        name: 'listPods',
        description:
          "Lists pods with status as kubectl's STATUS column says it (Running, CrashLoopBackOff, " +
          'ImagePullBackOff, OOMKilled, Pending), ready containers, restarts, node, age, container names ' +
          'and what owns each. namespace narrows to one; left out it lists every namespace. ' +
          'labelSelector is Kubernetes\' own (app=shop). problemsOnly keeps the pods that are not ' +
          'running and ready - the ones worth looking at. limit caps it, 100 unless given. Reads only.',
        params: [
          CONNECTION,
          CLUSTER,
          { name: 'namespace', type: 'string', required: false, default: '' },
          { name: 'labelSelector', type: 'string', required: false, default: '' },
          { name: 'problemsOnly', type: 'boolean', required: false, default: false },
          { name: 'limit', type: 'number', required: false, default: 100 },
        ],
        returnType: 'Pods',
        run: (rancher, cluster, namespace, labelSelector, problemsOnly, limit) =>
          podsListed(rancher, cluster, namespace, labelSelector, problemsOnly, limit),
      }),

      new OrknuxFunction({
        name: 'podLogs',
        description:
          "Reads the end of a pod's log, oldest line first. container is needed where the pod has more " +
          'than one (listPods names them). tailLines is how many lines from the end, 200 unless given, ' +
          '5000 at most; sinceSeconds keeps only what was written in that many seconds. previous reads ' +
          'the container before its last restart - the log of a crash, where the current container has ' +
          'barely started. At most 64000 characters come back; cut says older lines were dropped. Reads only.',
        params: [
          CONNECTION,
          CLUSTER,
          NAMESPACE,
          { name: 'pod', type: 'string' },
          { name: 'container', type: 'string', required: false, default: '' },
          { name: 'tailLines', type: 'number', required: false, default: 200 },
          { name: 'sinceSeconds', type: 'number', required: false, default: 0 },
          { name: 'previous', type: 'boolean', required: false, default: false },
        ],
        returnType: 'Logs',
        run: (rancher, cluster, namespace, pod, container, tailLines, sinceSeconds, previous) =>
          logsOf(rancher, cluster, namespace, pod, container, tailLines, sinceSeconds, previous),
      }),

      new OrknuxFunction({
        name: 'describe',
        description:
          'Describes one object: its labels, annotations, owner and age, and what matters for its kind - ' +
          "a workload's replicas, containers, images, resources and conditions; a pod's containers with " +
          'state, restarts and last exit; a service\'s ports and selector; an ingress\'s hosts and paths; ' +
          "a configmap's data. kind is deployment, statefulset, daemonset, replicaset, pod, service, " +
          'ingress, configmap, secret, persistentvolumeclaim, job, cronjob, node or namespace (kubectl\'s ' +
          'short names work too). namespace is ignored for node and namespace. Environment variables come ' +
          "back by name only, and a secret's values never: only its type and key names. Reads only.",
        params: [
          CONNECTION,
          CLUSTER,
          { name: 'namespace', type: 'string', description: 'The namespace the object is in; empty for a node or a namespace.' },
          { name: 'kind', type: 'string' },
          { name: 'name', type: 'string' },
        ],
        returnType: 'map',
        run: (rancher, cluster, namespace, kind, name) => describeOne(rancher, cluster, namespace, kind, name),
      }),

      new OrknuxFunction({
        name: 'listEvents',
        description:
          'Lists recent Kubernetes events, newest first: failed scheduling, image pulls, failing probes, ' +
          'back-offs, kills. namespace narrows to one; left out it reads every namespace. name and kind ' +
          'narrow to one object (a pod, or a deployment - whose rollouts are reported on its replicaset). ' +
          'warningsOnly keeps the Warning ones. limit caps it, 50 unless given. Kubernetes keeps events ' +
          'for about an hour. Reads only.',
        params: [
          CONNECTION,
          CLUSTER,
          { name: 'namespace', type: 'string', required: false, default: '' },
          { name: 'kind', type: 'string', required: false, default: '' },
          { name: 'name', type: 'string', required: false, default: '' },
          { name: 'warningsOnly', type: 'boolean', required: false, default: false },
          { name: 'limit', type: 'number', required: false, default: 50 },
        ],
        returnType: 'Events',
        run: (rancher, cluster, namespace, kind, name, warningsOnly, limit) =>
          eventsOf(rancher, cluster, namespace, kind, name, warningsOnly, limit),
      }),

      new OrknuxFunction({
        name: 'scale',
        description:
          'Changes how many replicas a deployment or statefulset runs - a write, to a running system. ' +
          'kind is deployment or statefulset. 0 stops every pod of it. Answers the count it had and the ' +
          'one asked for; Kubernetes then works towards it, which listWorkloads shows.',
        params: [
          CONNECTION,
          CLUSTER,
          NAMESPACE,
          { name: 'kind', type: 'string' },
          { name: 'name', type: 'string' },
          { name: 'replicas', type: 'number' },
        ],
        returnType: 'Scaled',
        run: (rancher, cluster, namespace, kind, name, replicas) => scaled(rancher, cluster, namespace, kind, name, replicas),
      }),

      new OrknuxFunction({
        name: 'restart',
        description:
          'Restarts a deployment, statefulset or daemonset the way kubectl rollout restart does - a write: ' +
          'every pod is replaced by its update strategy, so a workload with more than one replica stays ' +
          'up. Refused on a paused deployment. It does not fix a crash loop caused by its configuration ' +
          'or image; the new pods crash the same way.',
        params: [
          CONNECTION,
          CLUSTER,
          NAMESPACE,
          { name: 'kind', type: 'string' },
          { name: 'name', type: 'string' },
        ],
        returnType: 'Restarted',
        run: (rancher, cluster, namespace, kind, name) => restarted(rancher, cluster, namespace, kind, name),
      }),

      new OrknuxFunction({
        name: 'deletePod',
        description:
          'Deletes one pod - a write. It stops with its own grace period. A pod owned by a deployment, ' +
          'statefulset or daemonset is made again by it, which is the usual reason to delete one; a pod ' +
          'nothing owns is gone for good. Answers which it was.',
        params: [CONNECTION, CLUSTER, NAMESPACE, { name: 'pod', type: 'string' }],
        returnType: 'PodDeleted',
        run: (rancher, cluster, namespace, pod) => podDeleted(rancher, cluster, namespace, pod),
      }),
    ];
  }
}
