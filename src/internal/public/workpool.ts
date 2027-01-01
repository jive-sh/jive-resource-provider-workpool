import { v } from "convex/values";
import {
  defineResourceProvider,
  defineResourceType,
  OPERATION_DEFAULTS,
  segmentedId,
  type ComponentName,
  type ProviderComponentApi,
} from "jive-abstract-resource-provider";

/** Default availability TTL for a registered machine (180 seconds; 3 missed 60-second heartbeats). */
export const DEFAULT_HEARTBEAT_TTL_MS = 180_000;
/** Default claim acknowledgement deadline after a task is assigned to a machine (20 seconds). */
export const DEFAULT_CLAIM_TIMEOUT_MS = 20_000;
/** Default active step lease duration once a machine claims a task (120 seconds). */
export const DEFAULT_LEASE_MS = 120_000;
/** Default maximum assigned tasks returned per reactive watch query. */
export const DEFAULT_WATCH_LIMIT = 16;
/** Maximum number of unique warm affinity keys a registered machine may advertise. */
export const MAX_WARM_KEYS = 32;
/** Maximum character length of a soft affinity key (e.g. `<repo>#<branch>`). */
export const MAX_AFFINITY_KEY_LEN = 128;
/** Wait-age threshold (60 s) past which queued tasks take strict FIFO order so soft affinity never starves cold tasks. */
export const AFFINITY_STARVATION_GUARD_MS = 60_000;
/** Allowed ASCII character set and length for soft affinity keys: `[A-Za-z0-9._:/#-]{1,128}`. */
export const AFFINITY_KEY_PATTERN = /^[A-Za-z0-9._:/#-]{1,128}$/;

/** Checks whether a string is a valid bounded soft affinity key (such as `open-empires/aoe2-in-browser#main`). */
export const isValidAffinityKey = (key: string): boolean => AFFINITY_KEY_PATTERN.test(key);

/** Pool names: 1 to 40 lowercase ASCII letters, digits, or inner dashes. */
const POOL_NAME = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

/** Device and task identifiers inside a pool: 1 to 128 ASCII letters, digits, dots, underscores, or dashes. */
const ENTITY_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9])?$/;

/** A logical workpool ID: `<pool>`. */
export const poolId = segmentedId({
  parts: [{ name: "pool", allowed: POOL_NAME }],
  ignoresCase: false,
  reach: "pool",
});

/** A registered machine ID within a pool: `<pool>/<deviceId>`. */
export const machineId = segmentedId({
  parts: [
    { name: "pool", allowed: POOL_NAME },
    { name: "deviceId", allowed: ENTITY_ID },
  ],
  ignoresCase: false,
  reach: "pool",
});

/** A workpool task ID within a pool: `<pool>/<taskId>`. */
export const taskId = segmentedId({
  parts: [
    { name: "pool", allowed: POOL_NAME },
    { name: "taskId", allowed: ENTITY_ID },
  ],
  ignoresCase: false,
  reach: "pool",
});

/** Where a registered worker host runs. */
export const hostKind = v.union(v.literal("local"), v.literal("kubernetes"), v.literal("digitalocean"), v.literal("other"));

/** Lifecycle state of a registered machine inside a workpool. */
export const machineStatus = v.union(v.literal("online"), v.literal("draining"), v.literal("offline"));

/** Lifecycle state of a task managed by a workpool. */
export const taskStatus = v.union(
  v.literal("queued"),
  v.literal("assigned"),
  v.literal("running"),
  v.literal("completed"),
  v.literal("failed"),
  v.literal("cancelled"),
);

/** A single model offer advertised by a registered worker machine. */
export const modelOffer = v.object({
  provider: v.string(),
  model: v.string(),
  tier: v.optional(v.string()),
});

/** Capabilities advertised by a registered machine for deterministic task matching. */
export const machineCapabilities = v.object({
  /** Supported workflow or workflow@version step identifiers (e.g., `"skill-refinement@1.0.0:draft"`). */
  workflows: v.array(v.string()),
  /** Available LLM or classifier models on this machine. */
  models: v.array(modelOffer),
  /** Available local tools or runtimes (e.g., `"bun"`, `"docker"`, `"gpu"`). */
  tools: v.array(v.string()),
  /** Key-value routing labels (e.g., `{ arch: "arm64", region: "us-east" }`). */
  labels: v.record(v.string(), v.string()),
});

/** Capability requirements a queued task must match before assignment. */
export const taskRequirements = v.object({
  workflow: v.optional(v.string()),
  model: v.optional(v.object({ provider: v.string(), model: v.string() })),
  tools: v.optional(v.array(v.string())),
  labels: v.optional(v.record(v.string(), v.string())),
});

/** Result payload reported by a worker when completing or failing a task. */
export const taskOutcome = v.object({
  endState: v.optional(v.string()),
  output: v.optional(v.string()),
  error: v.optional(v.string()),
  retryable: v.optional(v.boolean()),
  spend: v.optional(v.record(v.string(), v.number())),
});

export const poolSpec = v.object({
  pool: v.string(),
  heartbeatTtlMs: v.optional(v.number()),
  claimTimeoutMs: v.optional(v.number()),
  defaultLeaseMs: v.optional(v.number()),
});

export const poolResource = v.object({
  id: v.string(),
  pool: v.string(),
  heartbeatTtlMs: v.number(),
  claimTimeoutMs: v.number(),
  defaultLeaseMs: v.number(),
  createdAt: v.number(),
  updatedAt: v.number(),
});

export const poolChanges = v.object({
  heartbeatTtlMs: v.optional(v.number()),
  claimTimeoutMs: v.optional(v.number()),
  defaultLeaseMs: v.optional(v.number()),
});

/**
 * Whose machine it is: given by the organization's own code from the caller it verified, never by the worker. Each
 * identity that must not act for another gets its own owner, such as a person's account holder (`account:<id>`) for a
 * laptop and the cloud worker's own identity for a cloud machine. The connector keeps the owner with the machine when it
 * first registers and with each task assigned to it, and refuses every other owner's call on either.
 */
const ownedBy = { owner: v.string() };

export const machineSpec = v.object({
  pool: v.string(),
  deviceId: v.string(),
  ...ownedBy,
  /** Account owning the machine when registered by a local user daemon; absent for cloud machines. */
  accountId: v.optional(v.string()),
  hostKind,
  maxConcurrent: v.number(),
  capabilities: machineCapabilities,
  /** Bounded set of soft affinity keys (capped at MAX_WARM_KEYS unique keys) currently warm on this machine. */
  warmKeys: v.optional(v.array(v.string())),
});

export const machineResource = v.object({
  id: v.string(),
  pool: v.string(),
  deviceId: v.string(),
  accountId: v.union(v.string(), v.null()),
  ownerHolder: v.string(),
  hostKind,
  status: machineStatus,
  hasFreeSlot: v.boolean(),
  maxConcurrent: v.number(),
  activeCount: v.number(),
  assignedCount: v.number(),
  capabilities: machineCapabilities,
  warmKeys: v.array(v.string()),
  lastHeartbeatAt: v.number(),
  expiresAt: v.number(),
  lastAssignedAt: v.number(),
});

export const machineChanges = v.object({
  status: v.optional(machineStatus),
  maxConcurrent: v.optional(v.number()),
  capabilities: v.optional(machineCapabilities),
  warmKeys: v.optional(v.array(v.string())),
});

export const taskSpec = v.object({
  pool: v.string(),
  taskId: v.string(),
  workflow: v.string(),
  step: v.string(),
  flowId: v.string(),
  payload: v.optional(v.string()),
  requirements: v.optional(taskRequirements),
  /** Optional soft routing hint (e.g., workspace/repo/session key) preferring warm machines without acting as a hard requirement. */
  affinityKey: v.optional(v.string()),
  priority: v.optional(v.number()),
  maxAttempts: v.optional(v.number()),
  claimTimeoutMs: v.optional(v.number()),
  leaseMs: v.optional(v.number()),
});

export const taskResource = v.object({
  id: v.string(),
  pool: v.string(),
  taskId: v.string(),
  workflow: v.string(),
  step: v.string(),
  flowId: v.string(),
  payload: v.union(v.string(), v.null()),
  requirements: taskRequirements,
  affinityKey: v.union(v.string(), v.null()),
  status: taskStatus,
  priority: v.number(),
  attempt: v.number(),
  maxAttempts: v.number(),
  assignedDeviceId: v.union(v.string(), v.null()),
  assignedAccountId: v.union(v.string(), v.null()),
  assignedOwnerHolder: v.union(v.string(), v.null()),
  assignedAt: v.union(v.number(), v.null()),
  claimDeadlineAt: v.union(v.number(), v.null()),
  claimedAt: v.union(v.number(), v.null()),
  leaseDeadlineAt: v.union(v.number(), v.null()),
  completedAt: v.union(v.number(), v.null()),
  outcome: v.union(taskOutcome, v.null()),
  createdAt: v.number(),
  updatedAt: v.number(),
});

export const taskChanges = v.object({
  priority: v.optional(v.number()),
  requirements: v.optional(taskRequirements),
});

const workInPool = {
  ...OPERATION_DEFAULTS,
  execution: "mutation",
  requires: "work",
  authorizeOn: "createdIn",
} as const;

const workOnMachine = {
  ...OPERATION_DEFAULTS,
  execution: "mutation",
  requires: "work",
  authorizeOn: "resource",
} as const;

const workOnTask = {
  ...OPERATION_DEFAULTS,
  execution: "mutation",
  requires: "work",
  authorizeOn: "resource",
} as const;

/**
 * Workpool coordinates worker registration, slow per-device heartbeats, reactive per-device task assignment,
 * and claim-timeout / active-lease failover without short polling loops or cross-provider dependencies.
 */
export const workpool = defineResourceProvider({
  kind: "workpool",
  resourceTypes: {
    pool: defineResourceType({
      module: "pools",
      label: "Pools",
      description: "Logical worker pools that configure availability TTL, claim deadlines, and active step leases",
      spec: poolSpec,
      resource: poolResource,
      changes: poolChanges,
      parent: v.object({}),
      id: poolId,
      createdIn: {
        id: poolId,
        readId: ({ pool }) => poolId.fromParts({ pool }),
        write: (spec, { parts }) => ({ ...spec, pool: parts.pool }),
      },
      listedIn: "everything",
      idAfterChanges: () => "unchanged",
      permissions: ["read", "administer"],
      permissionCapabilities: {
        read: ["Read pool configuration (heartbeat TTL, claim timeout, and default lease)", "List available workpools"],
        administer: ["Create and delete workpools", "Update pool heartbeat TTL, claim deadline, and default lease settings"],
      },
      requires: { create: "administer", get: "read", list: "read", update: "administer", remove: "administer" },
      operations: {},
      events: {},
    }),
    machine: defineResourceType({
      module: "machines",
      label: "Machines",
      description: "Registered worker devices in a pool with isolated per-device availability and slow heartbeats",
      spec: machineSpec,
      resource: machineResource,
      changes: machineChanges,
      parent: v.object({ pool: v.string(), status: v.optional(machineStatus), limit: v.optional(v.number()) }),
      id: machineId,
      createdIn: {
        id: poolId,
        readId: ({ pool }) => poolId.fromParts({ pool }),
        write: (spec, { parts }) => ({ ...spec, pool: parts.pool }),
      },
      listedIn: {
        id: poolId,
        readId: ({ pool }) => poolId.fromParts({ pool }),
        write: (parent, { parts }) => ({ ...parent, pool: parts.pool }),
      },
      idAfterChanges: () => "unchanged",
      permissions: ["work", "read", "administer"],
      permissionCapabilities: {
        work: [
          "Register worker machines in a pool and advertise capabilities and warm affinity keys",
          "Send liveness heartbeats and drain or unregister the machine",
        ],
        read: ["Read machine status, capacity, capabilities, and liveness", "List registered machines in a pool"],
        administer: ["Update machine status, concurrency limits, capabilities, or warm keys", "Remove machine records from a pool"],
      },
      requires: { create: "work", get: "read", list: "read", update: "administer", remove: "administer" },
      operations: {
        register: {
          ...workInPool,
          args: {
            deviceId: v.string(),
            ...ownedBy,
            accountId: v.optional(v.string()),
            hostKind,
            maxConcurrent: v.number(),
            capabilities: machineCapabilities,
            warmKeys: v.optional(v.array(v.string())),
          },
          returns: v.object({
            status: v.literal("registered"),
            machine: machineResource,
            assignedTaskIds: v.array(v.string()),
          }),
        },
        heartbeat: {
          ...workOnMachine,
          args: {
            ...ownedBy,
            accountId: v.optional(v.string()),
            hostKind: v.optional(hostKind),
            maxConcurrent: v.optional(v.number()),
            capabilities: v.optional(machineCapabilities),
            warmKeys: v.optional(v.array(v.string())),
            status: v.optional(machineStatus),
          },
          returns: v.object({
            status: v.literal("ok"),
            machine: machineResource,
            assignedTaskIds: v.array(v.string()),
          }),
        },
        drain: {
          ...workOnMachine,
          args: { ...ownedBy, accountId: v.optional(v.string()) },
          returns: v.object({
            status: v.literal("draining"),
            machine: machineResource,
          }),
        },
        unregister: {
          ...workOnMachine,
          args: { ...ownedBy, accountId: v.optional(v.string()) },
          returns: v.object({
            status: v.literal("offline"),
            machine: machineResource,
            reassignedTaskIds: v.array(v.string()),
          }),
        },
      },
      events: {},
    }),
    task: defineResourceType({
      module: "tasks",
      label: "Tasks",
      description: "Queued and assigned workflow tasks dispatched reactively to eligible registered machines",
      spec: taskSpec,
      resource: taskResource,
      changes: taskChanges,
      parent: v.object({ pool: v.string(), status: v.optional(taskStatus), limit: v.optional(v.number()) }),
      id: taskId,
      createdIn: {
        id: poolId,
        readId: ({ pool }) => poolId.fromParts({ pool }),
        write: (spec, { parts }) => ({ ...spec, pool: parts.pool }),
      },
      listedIn: {
        id: poolId,
        readId: ({ pool }) => poolId.fromParts({ pool }),
        write: (parent, { parts }) => ({ ...parent, pool: parts.pool }),
      },
      idAfterChanges: () => "unchanged",
      permissions: ["enqueue", "work", "read", "administer"],
      permissionCapabilities: {
        enqueue: ["Enqueue new workflow tasks into a pool", "Cancel queued or in-progress tasks"],
        work: ["Watch for tasks assigned to a worker device", "Claim assigned tasks, renew active leases, and report task completion or failure"],
        read: ["Read task state, assignment, lease deadlines, and outcomes", "List tasks in a pool"],
        administer: ["Update task priority or requirements and remove task records", "Reassign tasks with expired claims, leases, or offline machines"],
      },
      requires: { create: "enqueue", get: "read", list: "read", update: "administer", remove: "administer" },
      operations: {
        enqueue: {
          ...OPERATION_DEFAULTS,
          execution: "mutation",
          requires: "enqueue",
          authorizeOn: "createdIn",
          args: { spec: taskSpec },
          returns: v.object({
            status: v.literal("enqueued"),
            task: taskResource,
          }),
        },
        watch: {
          ...OPERATION_DEFAULTS,
          execution: "query",
          watchable: true,
          requires: "work",
          authorizeOn: "createdIn",
          args: {
            deviceId: v.string(),
            ...ownedBy,
            accountId: v.optional(v.string()),
            limit: v.optional(v.number()),
          },
          returns: v.object({
            status: v.literal("assigned"),
            tasks: v.array(taskResource),
          }),
        },
        claim: {
          ...workOnTask,
          args: {
            deviceId: v.string(),
            ...ownedBy,
            accountId: v.optional(v.string()),
            leaseMs: v.optional(v.number()),
          },
          returns: v.union(v.object({ status: v.literal("claimed"), task: taskResource }), v.object({ status: v.literal("notAssigned"), reason: v.string() })),
        },
        renewLease: {
          ...workOnTask,
          args: {
            deviceId: v.string(),
            ...ownedBy,
            accountId: v.optional(v.string()),
            leaseMs: v.optional(v.number()),
          },
          returns: v.union(v.object({ status: v.literal("renewed"), task: taskResource }), v.object({ status: v.literal("lostLease"), reason: v.string() })),
        },
        complete: {
          ...workOnTask,
          args: {
            deviceId: v.string(),
            ...ownedBy,
            accountId: v.optional(v.string()),
            outcome: taskOutcome,
            /** Optional updated bounded warm-key set (sent only when membership changed on this machine). */
            warmKeys: v.optional(v.array(v.string())),
          },
          returns: v.object({
            status: v.literal("completed"),
            task: taskResource,
            nextAssignedTaskId: v.union(v.string(), v.null()),
          }),
        },
        fail: {
          ...workOnTask,
          args: {
            deviceId: v.string(),
            ...ownedBy,
            accountId: v.optional(v.string()),
            error: v.string(),
            retryable: v.optional(v.boolean()),
            spend: v.optional(v.record(v.string(), v.number())),
          },
          returns: v.object({
            status: v.union(v.literal("requeued"), v.literal("failed")),
            task: taskResource,
            nextAssignedTaskId: v.union(v.string(), v.null()),
          }),
        },
        cancel: {
          ...OPERATION_DEFAULTS,
          execution: "mutation",
          requires: "enqueue",
          args: { reason: v.optional(v.string()) },
          returns: v.object({
            status: v.literal("cancelled"),
            task: taskResource,
            nextAssignedTaskId: v.union(v.string(), v.null()),
          }),
        },
        reassignExpired: {
          ...OPERATION_DEFAULTS,
          execution: "mutation",
          requires: "administer",
          authorizeOn: "createdIn",
          args: { limit: v.optional(v.number()), now: v.optional(v.number()) },
          returns: v.object({
            expiredClaims: v.number(),
            expiredLeases: v.number(),
            markedOffline: v.number(),
            reassigned: v.number(),
          }),
        },
      },
      events: {},
    }),
  },
});

/** The Convex component API contract every workpool connector implements. */
export type WorkpoolComponentApi<Name extends ComponentName = ComponentName> = ProviderComponentApi<typeof workpool, Name>;
