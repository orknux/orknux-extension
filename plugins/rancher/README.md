# Rancher

The Kubernetes clusters one Rancher manages, read from a workflow or by an
agent: which clusters there are and what state they are in, what runs in a
namespace and whether it is ready, why a pod keeps restarting - its status, its
events, the end of its log - and the three things somebody on call actually
does about it: scale a workload, restart it, delete a pod.

Rancher serves two APIs and both are used through one address: its management
API at `/v3` for the clusters and projects, and each cluster's Kubernetes API,
which Rancher proxies at `/k8s/clusters/<id>` under the same API key. Nothing
needs a kubeconfig, and a cluster nobody can reach directly is as reachable as
Rancher is.

It brings a connection kind of its own, **Rancher**. Add one with Rancher's
address as its URL, `https://rancher.example.com`, and **Bearer token** with an
API key's bearer token - `token-xxxxx:secret`, made under *Account & API Keys*
with no scope - as the secret. Testing the connection says Rancher's version
and how many clusters the key can see. The key acts as the user who made it, so
a read-only user makes a connection that can only read.

Every call takes the connection first, `rancher`, and then the cluster - by the
name Rancher shows (`production`) or by its id (`c-m-4x9kq`, `local`).

| Call | What it does | |
|---|---|---|
| `listClusters` | Each cluster's id, name, state, Kubernetes version and provider | reads |
| `listNamespaces` | A cluster's namespaces with their Rancher project, and the projects | reads |
| `listWorkloads` | Deployments, statefulsets and daemonsets: desired, ready, up to date, images | reads |
| `listPods` | Pods with kubectl's status, ready containers, restarts, node and age; `problemsOnly` for the ones in trouble | reads |
| `podLogs` | The end of a container's log - `tailLines`, `sinceSeconds`, `previous` - at most 64,000 characters, newest kept | reads |
| `describe` | One object of fourteen kinds, the parts that matter for its kind | reads |
| `listEvents` | Recent events for a namespace or one object, newest first | reads |
| `scale` | A deployment's or statefulset's replica count | **writes** |
| `restart` | A deployment, statefulset or daemonset, as `kubectl rollout restart` does | **writes** |
| `deletePod` | One pod, which its controller makes again | **writes** |

Lists are capped - 100 workloads or pods, 200 namespaces, 50 events unless a
limit is given - and say when they were cut and how to narrow them.

**A Secret's values never come back.** Describing a Secret answers its type and
the names of its keys. The `kubectl.kubernetes.io/last-applied-configuration`
annotation is dropped from everything, because on a Secret applied with kubectl
it is the whole manifest, values included; and environment variables are named
but never shown.

The writes are the narrowest form of their kubectl namesakes: `scale` patches
the scale subresource and nothing else, `restart` sets the
`kubectl.kubernetes.io/restartedAt` annotation on the pod template and is
refused on a paused deployment, and `deletePod` deletes one pod with its own
grace period and says whether anything will replace it. Nothing creates, edits
or deletes a workload.

It ships a skill, *Looking into an unhealthy workload on Rancher*, with the
order to read things in and what to check before changing anything.

Calls run through the server under `NETWORK_REQUEST`, so the installation's
proxy rules govern where they may go. A Rancher with a certificate from a
private authority needs that authority added on the server's Networking page;
there is no switch here to stop checking it.
