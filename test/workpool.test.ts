import { describe, expect, expectTypeOf, test } from "bun:test";
import type { FunctionArgs, FunctionReference, FunctionReturnType } from "convex/server";
import type { Infer } from "convex/values";
import { Array as Arr, Option, Result, Schema } from "effect";
import {
  extractResourceProviderManifest,
  isWatchableOperation,
  operationExecutionOf,
  ResourceProviderManifestSchema,
  validateResourceProvider,
} from "jive-abstract-resource-provider";
import * as providerModule from "../src/index";
import {
  AFFINITY_KEY_PATTERN,
  AFFINITY_STARVATION_GUARD_MS,
  DEFAULT_CLAIM_TIMEOUT_MS,
  DEFAULT_HEARTBEAT_TTL_MS,
  DEFAULT_LEASE_MS,
  isValidAffinityKey,
  MAX_AFFINITY_KEY_LEN,
  MAX_WARM_KEYS,
  workpool,
  type WorkpoolComponentApi,
} from "../src/index";

const { pool, machine, task } = workpool.resourceTypes;

const placeListed = <Place extends object>(listed: Place | "everything"): Place =>
  listed === "everything" ? expect.unreachable("the type is listed under a pool") : listed;

const defaultPool = { id: "skill-refinement", reach: "skill-refinement", parts: { pool: "skill-refinement" } };

describe("workpool ID formats", () => {
  test.each([
    { name: "single-word pool", text: "default", parsed: { id: "default", reach: "default", parts: { pool: "default" } } },
    { name: "kebab-case pool", text: "skill-refinement", parsed: defaultPool },
    { name: "single character pool", text: "a", parsed: { id: "a", reach: "a", parts: { pool: "a" } } },
  ])("pool ID parses $name", ({ text, parsed }) => {
    expect(pool.id.parseId(text)).toEqual(Option.some(parsed));
    expect(pool.id.fromParts(parsed.parts)).toEqual(Option.some(parsed));
  });

  test.each([
    {
      name: "laptop device",
      text: "skill-refinement/macbook-pro-1",
      parsed: {
        id: "skill-refinement/macbook-pro-1",
        reach: "skill-refinement",
        parts: { pool: "skill-refinement", deviceId: "macbook-pro-1" },
      },
    },
    {
      name: "k8s pod with dots and underscores",
      text: "skill-refinement/k8s_pod.01",
      parsed: {
        id: "skill-refinement/k8s_pod.01",
        reach: "skill-refinement",
        parts: { pool: "skill-refinement", deviceId: "k8s_pod.01" },
      },
    },
  ])("machine ID parses $name", ({ text, parsed }) => {
    expect(machine.id.parseId(text)).toEqual(Option.some(parsed));
    expect(machine.id.fromParts(parsed.parts)).toEqual(Option.some(parsed));
  });

  test.each([
    {
      name: "task ID",
      text: "skill-refinement/task-001",
      parsed: {
        id: "skill-refinement/task-001",
        reach: "skill-refinement",
        parts: { pool: "skill-refinement", taskId: "task-001" },
      },
    },
  ])("task ID parses $name", ({ text, parsed }) => {
    expect(task.id.parseId(text)).toEqual(Option.some(parsed));
    expect(task.id.fromParts(parsed.parts)).toEqual(Option.some(parsed));
  });

  test.each([
    { name: "empty", text: "" },
    { name: "wildcard", text: "*" },
    { name: "uppercase pool", text: "Main" },
    { name: "leading dash", text: "-pool" },
    { name: "trailing dash", text: "pool-" },
    { name: "slash in pool", text: "a/b" },
    { name: "41 character pool", text: "a".repeat(41) },
  ])("pool ID refuses $name", ({ text }) => {
    expect(pool.id.parseId(text)).toEqual(Option.none());
  });

  test.each([
    { name: "missing device segment", text: "skill-refinement" },
    { name: "extra segment", text: "skill-refinement/dev/extra" },
    { name: "wildcard entity", text: "skill-refinement/*" },
    { name: "dot traversal", text: "skill-refinement/.." },
    { name: "leading dot", text: "skill-refinement/.hidden" },
    { name: "uppercase pool prefix", text: "Skill/dev-1" },
    { name: "129 character entity", text: `skill-refinement/${"x".repeat(129)}` },
  ])("machine and task IDs refuse $name", ({ text }) => {
    expect(machine.id.parseId(text)).toEqual(Option.none());
    expect(task.id.parseId(text)).toEqual(Option.none());
  });
});

describe("permissions and authorization separation", () => {
  test("pool separates read and administer with no cross-provider dependencies", () => {
    expect(pool.permissions).toEqual(["read", "administer"]);
    expect(pool.requires).toEqual({
      create: "administer",
      get: "read",
      list: "read",
      update: "administer",
      remove: "administer",
    });
    expect(Option.isNone(pool.setup)).toBe(true);
    expect(pool.operations).toEqual({});
  });

  test("machine separates worker execution from read and administer", () => {
    expect(machine.permissions).toEqual(["work", "read", "administer"]);
    expect(machine.requires).toEqual({
      create: "work",
      get: "read",
      list: "read",
      update: "administer",
      remove: "administer",
    });
    expect(machine.operations.register).toMatchObject({ requires: "work", authorizeOn: "createdIn" });
    expect(machine.operations.heartbeat).toMatchObject({ requires: "work", authorizeOn: "resource" });
    expect(machine.operations.drain).toMatchObject({ requires: "work", authorizeOn: "resource" });
    expect(machine.operations.unregister).toMatchObject({ requires: "work", authorizeOn: "resource" });
  });

  test("task separates enqueue, worker execution, read, and administer", () => {
    expect(task.permissions).toEqual(["enqueue", "work", "read", "administer"]);
    expect(task.requires).toEqual({
      create: "enqueue",
      get: "read",
      list: "read",
      update: "administer",
      remove: "administer",
    });
    expect(task.operations.enqueue).toMatchObject({ requires: "enqueue", authorizeOn: "createdIn" });
    expect(task.operations.cancel).toMatchObject({ requires: "enqueue", authorizeOn: "resource" });
    expect(task.operations.watch).toMatchObject({ requires: "work", authorizeOn: "createdIn" });
    expect(task.operations.claim).toMatchObject({ requires: "work", authorizeOn: "resource" });
    expect(task.operations.renewLease).toMatchObject({ requires: "work", authorizeOn: "resource" });
    expect(task.operations.complete).toMatchObject({ requires: "work", authorizeOn: "resource" });
    expect(task.operations.fail).toMatchObject({ requires: "work", authorizeOn: "resource" });
    expect(task.operations.reassignExpired).toMatchObject({ requires: "administer", authorizeOn: "createdIn" });
  });

  test.each([
    { name: "machine.register", args: machine.operations.register.args },
    { name: "machine.heartbeat", args: machine.operations.heartbeat.args },
    { name: "machine.drain", args: machine.operations.drain.args },
    { name: "machine.unregister", args: machine.operations.unregister.args },
    { name: "task.watch", args: task.operations.watch.args },
    { name: "task.claim", args: task.operations.claim.args },
    { name: "task.renewLease", args: task.operations.renewLease.args },
    { name: "task.complete", args: task.operations.complete.args },
    { name: "task.fail", args: task.operations.fail.args },
    { name: "machine.create's spec", args: machine.spec.fields },
  ])("$name takes the machine's owner as a required string", ({ args }) => {
    expect(args.owner).toMatchObject({ kind: "string", isOptional: "required" });
  });

  test("only calls about a machine or its tasks take an owner", () => {
    expect(Object.keys(task.operations.enqueue.args)).toEqual(["spec"]);
    expect(Object.keys(task.operations.cancel.args)).toEqual(["reason"]);
    expect(Object.keys(task.operations.reassignExpired.args).sort()).toEqual(["limit", "now"]);
    expect(Object.keys(task.spec.fields)).not.toContain("owner");
  });

  test("every resource type declares non-empty permissionCapabilities covering all of its permissions and empty events", () => {
    for (const resourceType of Object.values(workpool.resourceTypes)) {
      const capabilities: Readonly<Record<string, ReadonlyArray<string>>> = resourceType.permissionCapabilities;
      const entries = Object.entries(capabilities);
      expect(entries.map(([permission]) => permission)).toEqual([...resourceType.permissions]);
      for (const [, bullets] of entries) {
        expect(bullets.length).toBeGreaterThan(0);
        for (const bullet of bullets) expect(bullet.trim().length).toBeGreaterThan(0);
      }
      expect(resourceType.events).toEqual({});
    }

    expect(pool.permissionCapabilities).toEqual({
      read: ["Read pool configuration (heartbeat TTL, claim timeout, and default lease)", "List available workpools"],
      administer: ["Create and delete workpools", "Update pool heartbeat TTL, claim deadline, and default lease settings"],
    });
    expect(machine.permissionCapabilities).toEqual({
      work: [
        "Register worker machines in a pool and advertise capabilities and warm affinity keys",
        "Send liveness heartbeats and drain or unregister the machine",
      ],
      read: ["Read machine status, capacity, capabilities, and liveness", "List registered machines in a pool"],
      administer: ["Update machine status, concurrency limits, capabilities, or warm keys", "Remove machine records from a pool"],
    });
    expect(task.permissionCapabilities).toEqual({
      enqueue: ["Enqueue new workflow tasks into a pool", "Cancel queued or in-progress tasks"],
      work: ["Watch for tasks assigned to a worker device", "Claim assigned tasks, renew active leases, and report task completion or failure"],
      read: ["Read task state, assignment, lease deadlines, and outcomes", "List tasks in a pool"],
      administer: ["Update task priority or requirements and remove task records", "Reassign tasks with expired claims, leases, or offline machines"],
    });
  });
});

describe("createdIn, listedIn, and idAfterChanges", () => {
  test("pool, machine, and task bind to their verified pool segment", () => {
    const samplePoolSpec = { pool: "skill-refinement" };
    expect(pool.createdIn.readId(samplePoolSpec)).toEqual(Option.some(defaultPool));
    expect(pool.createdIn.write({ pool: "other" }, defaultPool)).toEqual(samplePoolSpec);
    expect(pool.idAfterChanges(defaultPool, { heartbeatTtlMs: 240_000 })).toBe("unchanged");

    const sampleMachineSpec = {
      pool: "skill-refinement",
      deviceId: "macbook-1",
      owner: "account:alex",
      hostKind: "local" as const,
      maxConcurrent: 2,
      capabilities: { workflows: ["skill-refinement@1.0.0"], models: [], tools: ["bun"], labels: {} },
    };
    expect(machine.createdIn.readId(sampleMachineSpec)).toEqual(Option.some(defaultPool));
    expect(machine.createdIn.write({ ...sampleMachineSpec, pool: "other" }, defaultPool)).toEqual(sampleMachineSpec);
    expect(placeListed(machine.listedIn).readId({ pool: "skill-refinement" })).toEqual(Option.some(defaultPool));
    expect(placeListed(machine.listedIn).write({ pool: "other" }, defaultPool)).toEqual({ pool: "skill-refinement" });
    expect(
      machine.idAfterChanges(
        { id: "skill-refinement/macbook-1", reach: "skill-refinement", parts: { pool: "skill-refinement", deviceId: "macbook-1" } },
        { maxConcurrent: 4 },
      ),
    ).toBe("unchanged");

    const sampleTaskSpec = {
      pool: "skill-refinement",
      taskId: "task-1",
      workflow: "skill-refinement",
      step: "draft",
      flowId: "flow-1",
    };
    expect(task.createdIn.readId(sampleTaskSpec)).toEqual(Option.some(defaultPool));
    expect(task.createdIn.write({ ...sampleTaskSpec, pool: "other" }, defaultPool)).toEqual(sampleTaskSpec);
    expect(placeListed(task.listedIn).readId({ pool: "skill-refinement" })).toEqual(Option.some(defaultPool));
    expect(placeListed(task.listedIn).write({ pool: "other" }, defaultPool)).toEqual({ pool: "skill-refinement" });
    expect(
      task.idAfterChanges(
        { id: "skill-refinement/task-1", reach: "skill-refinement", parts: { pool: "skill-refinement", taskId: "task-1" } },
        { priority: 10 },
      ),
    ).toBe("unchanged");
  });
});

describe("native operation execution and affinity metadata", () => {
  test("declares execution directly on every OperationDefinition with watchable strictly on task.watch", () => {
    const mutationOperations = [
      machine.operations.register,
      machine.operations.heartbeat,
      machine.operations.drain,
      machine.operations.unregister,
      task.operations.enqueue,
      task.operations.claim,
      task.operations.renewLease,
      task.operations.complete,
      task.operations.fail,
      task.operations.cancel,
      task.operations.reassignExpired,
    ];

    for (const operation of mutationOperations) {
      expect(operationExecutionOf(operation)).toBe("mutation");
      expect(isWatchableOperation(operation)).toBe(false);
    }

    expect(operationExecutionOf(task.operations.watch)).toBe("query");
    expect(isWatchableOperation(task.operations.watch)).toBe(true);
    expect(DEFAULT_HEARTBEAT_TTL_MS).toBe(180_000);
    expect(DEFAULT_CLAIM_TIMEOUT_MS).toBe(20_000);
    expect(DEFAULT_LEASE_MS).toBe(120_000);
    expect(MAX_WARM_KEYS).toBe(32);
    expect(MAX_AFFINITY_KEY_LEN).toBe(128);
    expect(AFFINITY_STARVATION_GUARD_MS).toBe(60_000);
  });

  test("validates bounded soft affinityKey characters and length", () => {
    expect(isValidAffinityKey("open-empires/aoe2-in-browser#main")).toBe(true);
    expect(isValidAffinityKey("jive-sh/workflow-platform#feat/affinity-branch")).toBe(true);
    expect(isValidAffinityKey("repo:chaine")).toBe(true);
    expect(isValidAffinityKey("a".repeat(MAX_AFFINITY_KEY_LEN))).toBe(true);
    expect(AFFINITY_KEY_PATTERN.test("jive-sh/synced-skills#v1.2.3")).toBe(true);

    expect(isValidAffinityKey("")).toBe(false);
    expect(isValidAffinityKey("a".repeat(MAX_AFFINITY_KEY_LEN + 1))).toBe(false);
    expect(isValidAffinityKey("open-empires/aoe2 main")).toBe(false);
    expect(isValidAffinityKey("repo#branch\n")).toBe(false);
    expect(isValidAffinityKey("repo#branch?x=1")).toBe(false);
  });

  test("exposes optional soft affinityKey on task validators and bounded warmKeys on machine and complete validators", () => {
    expect(task.spec.fields.affinityKey.isOptional).toBe("optional");
    expect(task.resource.fields.affinityKey.kind).toBe("union");
    expect(machine.spec.fields.warmKeys.isOptional).toBe("optional");
    expect(machine.resource.fields.warmKeys.kind).toBe("array");
    expect(machine.changes.fields.warmKeys.isOptional).toBe("optional");
    expect(machine.operations.register.args.warmKeys.isOptional).toBe("optional");
    expect(machine.operations.heartbeat.args.warmKeys.isOptional).toBe("optional");
    expect(task.operations.complete.args.warmKeys.isOptional).toBe("optional");
  });
});

describe("jive-abstract-resource-provider contract validation", () => {
  const source = { packageName: "jive-resource-provider-workpool", maybeConfiguredKind: Option.none() };

  test("extractResourceProviderManifest discovers workpool execution modes and round-trips through ResourceProviderManifestSchema", () => {
    const manifest = Result.getOrThrow(extractResourceProviderManifest({ ...source, entry: providerModule }));
    expect(manifest.kind).toBe("workpool");
    expect(manifest.exportName).toBe("workpool");
    expect(manifest.resourceTypes.map(({ name, module, idParts }) => ({ name, module, idParts }))).toEqual([
      { name: "pool", module: "pools", idParts: Option.some(["pool"]) },
      { name: "machine", module: "machines", idParts: Option.some(["pool", "deviceId"]) },
      { name: "task", module: "tasks", idParts: Option.some(["pool", "taskId"]) },
    ]);

    const maybeTaskManifest = Arr.findFirst(manifest.resourceTypes, (rt) => rt.name === "task");
    const maybeWatchManifest = Option.flatMap(maybeTaskManifest, (rt) => Arr.findFirst(rt.operations, (op) => op.name === "watch"));
    expect(Option.flatMap(maybeWatchManifest, (op) => op.execution)).toEqual(Option.some("query"));
    expect(Option.flatMap(maybeWatchManifest, (op) => op.watchable)).toEqual(Option.some(true));
    const maybeEnqueueManifest = Option.flatMap(maybeTaskManifest, (rt) => Arr.findFirst(rt.operations, (op) => op.name === "enqueue"));
    expect(Option.flatMap(maybeEnqueueManifest, (op) => op.execution)).toEqual(Option.some("mutation"));
    expect(Option.flatMap(maybeEnqueueManifest, (op) => op.watchable)).toEqual(Option.none());

    const published = Schema.encodeSync(ResourceProviderManifestSchema)(manifest);
    expect(Schema.decodeUnknownSync(ResourceProviderManifestSchema, { onExcessProperty: "error" })(published)).toEqual(manifest);

    expect(manifest.resourceTypes.map(({ name, permissionCapabilities, events }) => ({ name, permissionCapabilities, events }))).toEqual([
      { name: "pool", permissionCapabilities: Option.some(pool.permissionCapabilities), events: Option.none() },
      { name: "machine", permissionCapabilities: Option.some(machine.permissionCapabilities), events: Option.none() },
      { name: "task", permissionCapabilities: Option.some(task.permissionCapabilities), events: Option.none() },
    ]);
    const publishedCapabilities = published.resourceTypes.map((rt) => ({
      name: rt.name,
      permissionCapabilities: Option.fromUndefinedOr(rt.permissionCapabilities),
      events: Option.fromUndefinedOr(rt.events),
    }));
    expect(publishedCapabilities).toEqual([
      { name: "pool", permissionCapabilities: Option.some(pool.permissionCapabilities), events: Option.none() },
      { name: "machine", permissionCapabilities: Option.some(machine.permissionCapabilities), events: Option.none() },
      { name: "task", permissionCapabilities: Option.some(task.permissionCapabilities), events: Option.none() },
    ]);
  });

  test("validateResourceProvider succeeds directly on workpool", () => {
    const validated = validateResourceProvider({ ...source, provider: workpool, exportName: "workpool" });
    expect(Result.isSuccess(validated)).toBe(true);
  });

  test("WorkpoolComponentApi compiles native Convex mutation and query references", () => {
    type Machines = WorkpoolComponentApi["machines"];
    type Tasks = WorkpoolComponentApi["tasks"];
    type Caller = { holder: string; organization: string };
    type UnregisterArgs = Infer<typeof machine.operations.unregister.args.accountId>;

    expectTypeOf<Machines["register"]>().toExtend<FunctionReference<"mutation", "internal", Record<string, unknown>, unknown>>();
    expectTypeOf<Machines["heartbeat"]>().toExtend<FunctionReference<"mutation", "internal", Record<string, unknown>, unknown>>();
    expectTypeOf<Machines["drain"]>().toExtend<FunctionReference<"mutation", "internal", Record<string, unknown>, unknown>>();
    expectTypeOf<Machines["unregister"]>().toExtend<FunctionReference<"mutation", "internal", Record<string, unknown>, unknown>>();
    expectTypeOf<Tasks["enqueue"]>().toExtend<FunctionReference<"mutation", "internal", Record<string, unknown>, unknown>>();
    expectTypeOf<Tasks["watch"]>().toExtend<FunctionReference<"query", "internal", Record<string, unknown>, unknown>>();
    expectTypeOf<Tasks["claim"]>().toExtend<FunctionReference<"mutation", "internal", Record<string, unknown>, unknown>>();
    expectTypeOf<Tasks["renewLease"]>().toExtend<FunctionReference<"mutation", "internal", Record<string, unknown>, unknown>>();
    expectTypeOf<Tasks["complete"]>().toExtend<FunctionReference<"mutation", "internal", Record<string, unknown>, unknown>>();
    expectTypeOf<Tasks["fail"]>().toExtend<FunctionReference<"mutation", "internal", Record<string, unknown>, unknown>>();
    expectTypeOf<Tasks["cancel"]>().toExtend<FunctionReference<"mutation", "internal", Record<string, unknown>, unknown>>();
    expectTypeOf<Tasks["reassignExpired"]>().toExtend<FunctionReference<"mutation", "internal", Record<string, unknown>, unknown>>();

    expectTypeOf<FunctionArgs<Machines["unregister"]>["connection"]>().toEqualTypeOf<string>();
    expectTypeOf<FunctionArgs<Machines["unregister"]>["caller"]>().toEqualTypeOf<Caller>();
    expectTypeOf<FunctionArgs<Machines["unregister"]>["id"]>().toEqualTypeOf<string>();
    expectTypeOf<FunctionArgs<Machines["unregister"]>["accountId"]>().toEqualTypeOf<UnregisterArgs>();
    expectTypeOf<FunctionArgs<Machines["unregister"]>["owner"]>().toEqualTypeOf<string>();
    expectTypeOf<FunctionArgs<Machines["register"]>["owner"]>().toEqualTypeOf<string>();
    expectTypeOf<FunctionArgs<Machines["create"]>["spec"]["owner"]>().toEqualTypeOf<string>();
    expectTypeOf<FunctionArgs<Tasks["watch"]>["owner"]>().toEqualTypeOf<string>();
    expectTypeOf<FunctionArgs<Tasks["claim"]>["owner"]>().toEqualTypeOf<string>();
    expectTypeOf<FunctionArgs<Tasks["complete"]>["owner"]>().toEqualTypeOf<string>();
    expectTypeOf<FunctionArgs<Tasks["watch"]>["deviceId"]>().toEqualTypeOf<string>();
    expectTypeOf<FunctionArgs<Tasks["reassignExpired"]>["id"]>().toEqualTypeOf<string>();
    expectTypeOf<FunctionReturnType<Tasks["cancel"]>>().toMatchTypeOf<{ status: "cancelled" } | { status: "refused"; reason: string }>();
  });
});
