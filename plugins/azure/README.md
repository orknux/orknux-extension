# Azure

The Azure subscriptions one service principal can see, read from a workflow or
by an agent: what is there - subscriptions, resource groups, resources, and
Azure Resource Graph's KQL over all of them - whether it is running - virtual
machines with their power state, App Services and Function Apps, storage
accounts - how it behaved (Azure Monitor metrics), what was done to it (the
Activity Log) and what it costs (Cost Management). And, where the connection
allows it, what somebody on call does about it: start, stop, restart or
deallocate a VM, restart a web app, create or delete a resource group, set
tags, and a raw ARM request for anything else.

## The connection

It brings a connection kind of its own, **Azure**, which signs in as a
**service principal** with the OAuth2 client-credentials grant against
Microsoft Entra ID, and sends every call to Azure Resource Manager with the
token that buys. The token is fetched once per call and reused for every
request in it, until five minutes before it expires.

Make the service principal with the Azure CLI. To read only:

```
az ad sp create-for-rbac --name orknux-reader --role Reader --scopes /subscriptions/<subscription-id>
```

To let the changing calls work as well, give it **Contributor** - or a
narrower role, such as *Virtual Machine Contributor* - where it may change
things:

```
az ad sp create-for-rbac --name orknux-operator --role Contributor --scopes /subscriptions/<subscription-id>
```

`queryCosts` also needs **Cost Management Reader** on the subscription:

```
az role assignment create --assignee <appId> --role "Cost Management Reader" --scope /subscriptions/<subscription-id>
```

The CLI answers with `appId`, `password` and `tenant`. They go here:

| Connection form | Value |
|---|---|
| **URL** | `https://management.azure.com` - the default. A sovereign cloud gives its own ARM address: `https://management.usgovcloudapi.net`, `https://management.chinacloudapi.cn` |
| **Authentication** | *API key* |
| **Secret** | `password` - a client secret's **Value**, not its Secret ID |
| **Tenant ID** | `tenant` - the directory id, or its domain (`contoso.onmicrosoft.com`) |
| **Client ID** | `appId` - the application (client) id |
| **Default subscription** | a subscription id, used wherever a call names none. Optional |
| **Changes allowed** | `yes` to let the changing calls through this connection. Empty, they are refused |
| **Authority host** | only for a cloud the URL does not imply. The public, US Government and China clouds' sign-in addresses are known |

The secret is sent to Entra ID's token endpoint and nowhere else, and the
token goes only to the connection's own ARM host, over https - a `nextLink`
or path naming another host or port, plain http, or an address with a user
name in it is refused rather than followed with it.

Testing the connection signs in and lists the subscriptions the principal can
see, says which is the default, and whether changes are allowed.

The installation's proxy rules must allow `login.microsoftonline.com` and
`management.azure.com` (or the sovereign cloud's two), since calls run through
the server under `NETWORK_REQUEST`.

## The calls

Every call takes the connection first, `azure`. Most take a `subscription` -
an id or a display name - and fall back to the connection's default.

| Call | What it does | |
|---|---|---|
| `listSubscriptions` | The subscriptions the principal sees, with their state, and which is the default | reads |
| `listResourceGroups` | A subscription's groups with location, state and tags; by tag | reads |
| `listResources` | Resources in a subscription or group, by type and tag, with the ids the other calls take | reads |
| `getResource` | One resource by id, as ARM answers it; the api-version is found from its provider | reads |
| `listVirtualMachines` | VMs with power state (running, stopped, deallocated), size, OS, zones | reads |
| `getVirtualMachineStatus` | A VM's instance view: statuses, VM agent, disks, extensions | reads |
| `listWebApps` | App Services and Function Apps with state and host names | reads |
| `listStorageAccounts` | Storage accounts with the settings an audit asks about - never keys | reads |
| `getMetrics` | Azure Monitor metrics for a resource, or the list of them | reads |
| `getActivityLog` | Who did what to which resource, and what failed | reads |
| `queryResourceGraph` | A KQL query across every subscription - the best call for inventory | reads |
| `queryCosts` | Cost Management: month to date or a range, grouped by group, service or tag | reads |
| `startVirtualMachine` | Starts a VM | **changes** |
| `stopVirtualMachine` | Powers a VM off - still allocated and billed | **changes** |
| `restartVirtualMachine` | Restarts a VM | **changes** |
| `deallocateVirtualMachine` | Stops a VM and releases its compute | **changes** |
| `restartWebApp` | Restarts a web app or Function App, or soft-restarts it | **changes** |
| `createResourceGroup` | Creates a group; refused where one of that name exists | **changes** |
| `deleteResourceGroup` | Deletes a group and everything in it; `confirmName` repeats its name | **changes** |
| `setTags` | Merges, replaces or deletes tags on any resource, group or subscription | **changes** |
| `armRequest` | Any ARM request - **dangerous**: GET reads, anything else can change or delete anything the principal may | **changes** |

Lists are capped - 200 rows unless `limit` says otherwise, 1000 at most, and
no more than fifty pages of `nextLink` followed - and say when they were cut
and how to narrow them.

## What is off until granted

Changing things is held in two places, and both have to say yes:

- **The agent.** A plugin's tools reach an agent only where they have been
  granted to it one by one, so an agent given the reading calls cannot start,
  stop or delete anything; each changing call is a grant of its own.
- **The connection.** A workflow calls a plugin function without any agent
  grant, so every changing call - and `armRequest` with anything but GET -
  is refused before anything is sent unless the connection's **Changes
  allowed** is `yes`. Leave it empty on a connection that should only read,
  and give that service principal only Reader.

## Throttling

ARM and Cost Management answer `429` with a `Retry-After` when a principal asks
too often. The sandbox a plugin runs in has no way to wait, so the call fails
saying how long Azure asked for, and the server - which reads the same header
on its way through - waits outside the sandbox and calls again where the wait
is short.

## Why the REST calls are written by hand

Orknux's own rule is to use a vendor's SDK rather than hand-roll its
protocol. A plugin cannot: it is JavaScript run in GraalJS with no host access
and no Node, and it reaches the network only through the `orknux.http` helper
the server hands it, under the installation's proxy rules. `@azure/identity`
and the `@azure/arm-*` packages assume Node's HTTP stack, so the plugin speaks
the OAuth2 client-credentials grant and the ARM REST API directly, each call
with an `api-version` pinned in the code.

It ships a skill, *Finding things out in Azure, and changing them carefully*,
with which call answers which question and what to check before changing
anything.
