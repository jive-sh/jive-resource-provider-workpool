# jive-resource-provider-workpool

The Jive workpool resource provider defines how workflows and workers coordinate across heterogeneous fleets—local laptops, Kubernetes pods, and cloud machines—without short polling loops or shared-row write contention.

Each worker registers its own isolated device record on startup (and when its capabilities or capacity change), renews liveness with a slow heartbeat every 60–90 seconds, and subscribes to an O(1) indexed live query for tasks assigned to its device. When tasks arrive or workers finish work, the workpool assigns queued tasks deterministically to eligible online machines and reassigns expired claims or leases automatically.

## First Example

A worker registers into a pool and watches tasks assigned to its own device through Jive's standard resource-provider CLI grammar:

```sh
jive org chaine on workpool.machine register \
  --id skill-refinement \
  --device-id macbook-pro-1 \
  --host-kind local \
  --max-concurrent 2 \
  --capabilities '{"workflows":["skill-refinement@1.0.0"],"models":[],"tools":["bun"],"labels":{"arch":"arm64"}}'

jive org chaine on workpool.task watch \
  --id skill-refinement \
  --device-id macbook-pro-1
```

Neither call names an `owner`: the organization's code adds it from the signed-in caller before it calls the connector ([Permissions](#permissions)).

This package extends [`jive-abstract-resource-provider`](https://www.npmjs.com/package/jive-abstract-resource-provider) and has zero dependencies on other resource providers. The provider definition lives in [`src/internal/public/workpool.ts`](./src/internal/public/workpool.ts).

## Resource Types

| Type | Label | Module | ID Format | Purpose |
| --- | --- | --- | --- | --- |
| `pool` | Pools | `pools` | `<pool>` | Logical pool configuration (heartbeat TTL, claim deadline, default step lease) |
| `machine` | Machines | `machines` | `<pool>/<deviceId>` | Isolated per-device availability, concurrency slots, hard capabilities, bounded soft `warmKeys` (max 32 unique keys), and liveness |
| `task` | Tasks | `tasks` | `<pool>/<taskId>` | Queued, assigned, running, or terminal work item with hard capability requirements, optional soft `affinityKey`, claim deadline, and active lease |

Pool names allow `1` to `40` lowercase letters, digits, or inner dashes. Device and task IDs allow `1` to `128` ASCII letters, digits, dots, underscores, or dashes (never `*`, `/`, or `..`).

`capabilities` are strictly hard matching requirements. `affinityKey` (on tasks, matching `AFFINITY_KEY_PATTERN = /^[A-Za-z0-9._:/#-]{1,128}$/`, capped at `MAX_AFFINITY_KEY_LEN = 128` — such as `"open-empires/aoe2-in-browser#main"` mapped from a workflow's `affinityBranch`) and `warmKeys` (on machines, capped at `MAX_WARM_KEYS = 32` unique keys) are optional soft routing hints. Dispatch prefers a free eligible online machine whose `warmKeys` contains `affinityKey`, and falls back seamlessly to any other free eligible online machine when the warm peer is busy, draining, or offline.

Workers advertise `warmKeys` lazily on `machine.register`, on `task.complete` (piggybacked in the completion mutation when warming a new key or evicting one, incurring zero extra calls), or on their slow `machine.heartbeat` — never via polling. When a machine frees a slot, queued tasks that have waited longer than `AFFINITY_STARVATION_GUARD_MS` (60 seconds) take strict FIFO order so hot affinity keys never starve cold tasks.

## Permissions

Permissions separate pool administration, task submission, and worker execution so a worker cannot administer pools or enqueue work, and a workflow cannot spoof a worker:

| Resource Type | Permission | Operations Covered |
| --- | --- | --- |
| `pool` | `read` | `get`, `list` |
| `pool` | `administer` | `create`, `update`, `remove` |
| `machine` | `work` | `create`, `register`, `heartbeat`, `drain`, `unregister` |
| `machine` | `read` | `get`, `list` |
| `machine` | `administer` | `update`, `remove` |
| `task` | `enqueue` | `create`, `enqueue`, `cancel` |
| `task` | `work` | `watch`, `claim`, `renewLease`, `complete`, `fail` |
| `task` | `read` | `get`, `list` |
| `task` | `administer` | `update`, `remove`, `reassignExpired` |

A `work` permission covers every machine in the pool, so it can't say whose machine a call is about. Every call about one machine or its tasks therefore carries an `owner` string: `machine.create` (in its spec), `register`, `heartbeat`, `drain`, `unregister`, `watch`, `claim`, `renewLease`, `complete` and `fail`. The organization's own code fills `owner` from the caller it verified, never from anything the worker sends. It gives each identity that must not act for another its own owner: a person's account holder (`account:<id>`) for their laptop, and each cloud worker its own identity, never one value for every cloud worker of the organization.

Connectors keep `owner` (as `ownerHolder`) with a machine when it first registers, and with each task assigned to it (as `assignedOwnerHolder`). They refuse a call whose `owner`, `accountId` or `deviceId` differs from the stored ones. The refusal changes nothing and reads the same whether the machine or task is someone else's or doesn't exist. A `register` on a new device ID records the caller's owner. A `register` on a device ID another owner holds is refused, so only the pool's administrator (`machine.remove`) frees that ID.

## Operations and Convex Execution Modes

Every custom operation declares its native Convex `execution` mode (`"mutation"` or `"query"`) directly on its `OperationDefinition` (with `watchable: true` on `task.watch`) using `jive-abstract-resource-provider@0.13.0`:

| Resource Type | Operation | Execution | Watchable | Authorize On |
| --- | --- | --- | --- | --- |
| `machine` | `register` | `mutation` | `false` | `createdIn` (`<pool>`) |
| `machine` | `heartbeat` | `mutation` | `false` | `resource` (`<pool>/<deviceId>`) |
| `machine` | `drain` | `mutation` | `false` | `resource` (`<pool>/<deviceId>`) |
| `machine` | `unregister` | `mutation` | `false` | `resource` (`<pool>/<deviceId>`) |
| `task` | `enqueue` | `mutation` | `false` | `createdIn` (`<pool>`) |
| `task` | `watch` | `query` | `true` | `createdIn` (`<pool>`) |
| `task` | `claim` | `mutation` | `false` | `resource` (`<pool>/<taskId>`) |
| `task` | `renewLease` | `mutation` | `false` | `resource` (`<pool>/<taskId>`) |
| `task` | `complete` | `mutation` | `false` | `resource` (`<pool>/<taskId>`) |
| `task` | `fail` | `mutation` | `false` | `resource` (`<pool>/<taskId>`) |
| `task` | `cancel` | `mutation` | `false` | `resource` (`<pool>/<taskId>`) |
| `task` | `reassignExpired` | `mutation` | `false` | `createdIn` (`<pool>`) |

## Implementing a Connector

```ts
import { defineConnector } from "jive-abstract-connector";
import { workpool } from "jive-resource-provider-workpool";

export const connector = defineConnector({ providers: [workpool], system });
```

The default Convex-native implementation is [`jive-connector-workpool-convex`](../jive-connector-workpool-convex).

## Developing

```sh
bun install
bun test
bun run validate
bun run jive:cicd:build:plan
bun run jive:cicd:build
bun run jive:cicd:audit
```
