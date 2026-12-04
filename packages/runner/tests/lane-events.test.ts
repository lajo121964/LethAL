// Lane events on the progress stream: `mutant-lane-started`, `mutant-lane-finished` and the `lane` of
// `mutant-scored`. The backend is a small scripted fake with lane views (the pattern of
// `r766-parallel-v3.test.ts`); "time" is a count of event-loop turns.
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initParser } from "@lethal/engine";
import type {
  BackendCapabilities,
  BackendStatus,
  ExecutionBackend,
  TestMethodRef,
  TestVerdict,
} from "../src/backend";
import type { RunEvent } from "../src/events";
import { type SessionConfig, runSession } from "../src/orchestrator";
import type { SessionReport } from "../src/report";
import { ResultsStore } from "../src/store";
import { type Schema, conformsTo } from "./helpers/json-schema-subset";
import { removeScratchDirs } from "./helpers/scratch";

// Four procedures, two comparisons each. The procedure of a mutant is read from its source line:
// P1 on lines 3-6, P2 on 8-11, P3 on 13-16, P4 on 18-21. The stub's coverage leaves P4 out, so
// its mutants are uncovered and no lane runs them.
const TARGET_AL = `codeunit 79000 "Sandbox Logic"
{
    procedure P1(Amount: Decimal; Budget: Decimal): Boolean
    begin
        exit((Amount > Budget) and (Budget > 0));
    end;

    procedure P2(Amount: Decimal; Budget: Decimal): Boolean
    begin
        exit((Amount < Budget) or (Budget < 0));
    end;

    procedure P3(Amount: Decimal; Budget: Decimal): Boolean
    begin
        exit((Amount >= Budget) and (Budget >= 1));
    end;

    procedure P4(Amount: Decimal; Budget: Decimal): Boolean
    begin
        exit((Amount <= Budget) or (Budget <= -1));
    end;
}
`;
const TESTS_AL = `codeunit 79100 "Par Tests"
{
    Subtype = Test;

    [Test]
    procedure T1()
    begin
    end;

    [Test]
    procedure T2()
    begin
    end;
}
`;
const APP_JSON = JSON.stringify({
  id: "6d0f4a2e-1c3b-4a8d-9f10-2b7c5e4d3a94",
  name: "Sandbox Lane Events Fixture",
  publisher: "LethAL",
  version: "1.0.0.0",
  idRanges: [{ from: 79000, to: 79199 }],
});
const TEST_APP_JSON = JSON.stringify({
  id: "11111111-2222-3333-4444-555555555558",
  name: "t",
  publisher: "x",
  version: "1.0.0.0",
});

const ticks = async (n: number) => {
  for (let i = 0; i < n; i++) await new Promise<void>((r) => setImmediate(r));
};

class LaneStub implements ExecutionBackend {
  readonly killsMustReproduce = true;
  readonly inRunStopIsBudget = false;
  /** Event-loop turns a run under this mutant takes. */
  delay: (code: string) => number = () => 1;
  private views: LaneView[] = [];
  private readonly root: LaneView;
  constructor() {
    this.root = new LaneView(this, 0);
  }
  capabilities(): BackendCapabilities {
    return {
      coverage: "procedure",
      deploy: "publish",
      isolation: "session",
      kind: "al-runner-v3",
      authoritative: false,
    };
  }
  async status(): Promise<BackendStatus> {
    return { ok: true, details: "stub" };
  }
  async runnerBuild(): Promise<{ version: string; binarySha256: string }> {
    return { version: "al-runner 3.0.0-test", binarySha256: "c".repeat(64) };
  }
  async deploy(): Promise<null> {
    return null;
  }
  async compileCheck(): Promise<void> {}
  parallelRefusal(): string | undefined {
    return undefined;
  }
  laneMayStart(): boolean {
    return true;
  }
  lanes(n: number): ExecutionBackend[] {
    this.views = Array.from({ length: n }, (_, k) => new LaneView(this, k));
    return this.views;
  }
  latched(): undefined {
    return undefined;
  }
  async mayStartGroup(): Promise<boolean> {
    return true;
  }
  activate = (id: string | null) => this.root.activate(id);
  run = (ref: TestMethodRef) => this.root.run(ref);
  baselineVerdict(ref: TestMethodRef): TestVerdict {
    return {
      ref,
      outcome: "pass",
      durationMs: 5,
      measuredDurationMs: 5,
      coverage: {
        granularity: "procedure" as const,
        entries: ["P1", "P2", "P3"].map((procedure) => ({
          objectType: "Codeunit",
          objectId: 79000,
          procedure,
        })),
      },
    };
  }
}

class LaneView implements ExecutionBackend {
  readonly killsMustReproduce = true;
  readonly inRunStopIsBudget = false;
  private active: string | null = null;
  constructor(
    private readonly b: LaneStub,
    readonly laneIndex: number,
  ) {}
  capabilities(): BackendCapabilities {
    return this.b.capabilities();
  }
  status(): Promise<BackendStatus> {
    return this.b.status();
  }
  deploy(): Promise<null> {
    throw new Error("owner-only: deploy");
  }
  compileCheck(): Promise<void> {
    throw new Error("owner-only: compileCheck");
  }
  latched(): undefined {
    return undefined;
  }
  mayStartGroup(): Promise<boolean> {
    return this.b.mayStartGroup();
  }
  async activate(id: string | null): Promise<void> {
    this.active = id;
  }
  async run(ref: TestMethodRef): Promise<TestVerdict> {
    const code = this.active;
    if (code === null) return this.b.baselineVerdict(ref);
    await ticks(this.b.delay(code));
    return { ref, outcome: "fail", durationMs: 5, failureMessage: `Assert failed under ${code}` };
  }
}

beforeAll(async () => {
  await initParser();
});
const roots: string[] = [];
afterEach(() => {
  removeScratchDirs(roots.splice(0));
});

async function project(): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), "lethal-lane-events-"));
  roots.push(root);
  await Bun.write(join(root, "app", "SandboxLogic.Codeunit.al"), TARGET_AL);
  await Bun.write(join(root, "app", "app.json"), APP_JSON);
  await Bun.write(join(root, "tests", "ParTests.Codeunit.al"), TESTS_AL);
  await Bun.write(join(root, "tests", "app.json"), TEST_APP_JSON);
  return root;
}

let n = 0;
const session = (
  root: string,
  backend: LaneStub,
  extra: Partial<SessionConfig>,
  events: RunEvent[],
): Promise<SessionReport> =>
  runSession({
    backend,
    store: new ResultsStore(":memory:"),
    projectDir: join(root, "app"),
    testDir: join(root, "tests"),
    instrumentedDir: join(root, `instr-${++n}`),
    selectorIds: { selectorId: 50147, controlId: 50148, tableId: 50149 },
    emit: [(e) => events.push(e)],
    ...extra,
  });

type Started = Extract<RunEvent, { type: "mutant-lane-started" }>;
type Finished = Extract<RunEvent, { type: "mutant-lane-finished" }>;
type Scored = Extract<RunEvent, { type: "mutant-scored" }>;
const startedOf = (events: RunEvent[]): Started[] =>
  events.flatMap((e) => (e.type === "mutant-lane-started" ? [e] : []));
const finishedOf = (events: RunEvent[]): Finished[] =>
  events.flatMap((e) => (e.type === "mutant-lane-finished" ? [e] : []));
const scoredOf = (events: RunEvent[]): Scored[] =>
  events.flatMap((e) => (e.type === "mutant-scored" ? [e] : []));
/** The scored events of mutants a lane ran: P4's are uncovered. */
const coveredScored = (events: RunEvent[]): Scored[] =>
  scoredOf(events).filter((e) => e.mutant.procedureName !== "P4");

describe("lane events", () => {
  test("serial run emits lane 0 started and finished for each covered mutant", async () => {
    const root = await project();
    const events: RunEvent[] = [];
    const report = await session(root, new LaneStub(), {}, events);
    expect(report.mutants.length).toBeGreaterThan(0);
    const ids = coveredScored(events).map((e) => e.mutant.mutantId);
    expect(ids.length).toBeGreaterThan(0);
    expect(startedOf(events).map((e) => e.mutantId)).toEqual(ids);
    expect(finishedOf(events).map((e) => e.mutantId)).toEqual(ids);
    for (const e of [...startedOf(events), ...finishedOf(events)]) expect(e.lane).toBe(0);
    for (const id of ids) {
      const at = (type: string) =>
        events.findIndex((e) => e.type === type && "mutantId" in e && e.mutantId === id);
      const scoredAt = events.findIndex(
        (e) => e.type === "mutant-scored" && e.mutant.mutantId === id,
      );
      expect(at("mutant-lane-started")).toBeLessThan(at("mutant-lane-finished"));
      expect(at("mutant-lane-finished")).toBeLessThan(scoredAt);
    }
    // The started event names the procedure and the codeunit from the manifest entry.
    const first = startedOf(events)[0];
    expect(first?.procedureName).toBe("P1");
    expect(first?.codeunitName).toBe("Sandbox Logic");
    for (const e of finishedOf(events)) expect(e.durationMs).toBeGreaterThanOrEqual(0);
  });

  test("N = 2 emits finished events in finishing order, before the ordered mutant-scored", async () => {
    const root = await project();
    const learnEvents: RunEvent[] = [];
    const first = await session(root, new LaneStub(), {}, learnEvents);
    const slow = first.mutants[0]?.mutantCode;
    if (slow === undefined) throw new Error("no mutants");
    const stub = new LaneStub();
    // The first mutant is slow; every other one is quick, so the other lane finishes several before it.
    stub.delay = (code) => (code === slow ? 60 : 1);
    const events: RunEvent[] = [];
    await session(root, stub, { workers: 2 }, events);
    const slowLane = startedOf(events).find((e) => e.mutantId === slow)?.lane;
    expect(slowLane).toBeDefined();
    const slowScoredAt = events.findIndex(
      (e) => e.type === "mutant-scored" && e.mutant.mutantId === slow,
    );
    const slowFinishedAt = events.findIndex(
      (e) => e.type === "mutant-lane-finished" && e.mutantId === slow,
    );
    expect(slowFinishedAt).toBeGreaterThan(-1);
    expect(slowFinishedAt).toBeLessThan(slowScoredAt);
    const otherLaneFinishedBefore = events
      .slice(0, slowScoredAt)
      .filter((e) => e.type === "mutant-lane-finished" && e.lane !== slowLane);
    expect(otherLaneFinishedBefore.length).toBeGreaterThan(0);
    // The ordered commit is unchanged: scored events stay in manifest order.
    expect(scoredOf(events).map((e) => e.mutant.mutantId)).toEqual(
      scoredOf(learnEvents).map((e) => e.mutant.mutantId),
    );
  });

  test("mutant-scored carries the lane that ran it", async () => {
    const root = await project();
    const events: RunEvent[] = [];
    await session(root, new LaneStub(), { workers: 2 }, events);
    const laneOf = new Map(startedOf(events).map((e) => [e.mutantId, e.lane]));
    const scored = coveredScored(events);
    expect(scored.length).toBeGreaterThan(0);
    for (const e of scored) {
      expect(e.lane).toBeDefined();
      expect(e.lane).toBe(laneOf.get(e.mutant.mutantId));
    }
    // Serial: lane 0.
    const serial: RunEvent[] = [];
    await session(root, new LaneStub(), {}, serial);
    for (const e of coveredScored(serial)) expect(e.lane).toBe(0);
  });

  test.each([1, 2])(
    "an uncovered mutant has no lane and no lane events (workers %d)",
    async (workers) => {
      const root = await project();
      const events: RunEvent[] = [];
      await session(root, new LaneStub(), { workers }, events);
      const scored = scoredOf(events);
      const uncovered = scored.filter((e) => e.mutant.procedureName === "P4");
      expect(uncovered.length).toBeGreaterThan(0);
      const ids = new Set(uncovered.map((e) => e.mutant.mutantId));
      for (const e of uncovered) expect("lane" in e).toBe(false);
      expect(startedOf(events).filter((e) => ids.has(e.mutantId))).toEqual([]);
      expect(finishedOf(events).filter((e) => ids.has(e.mutantId))).toEqual([]);
      // The covered mutants still have their lane.
      expect(scored.filter((e) => !ids.has(e.mutant.mutantId)).every((e) => "lane" in e)).toBe(
        true,
      );
    },
  );

  test("schema accepts the new events and field", async () => {
    const schema = JSON.parse(
      readFileSync(
        join(import.meta.dir, "..", "..", "..", "schemas", "stream-v1.schema.json"),
        "utf8",
      ),
    ) as Schema;
    const root = await project();
    const events: RunEvent[] = [];
    await session(root, new LaneStub(), { workers: 2 }, events);
    const lines = [...startedOf(events), ...finishedOf(events), ...scoredOf(events)].map(
      (e) => JSON.parse(JSON.stringify(e)) as Record<string, unknown>,
    );
    expect(lines.some((l) => l.type === "mutant-lane-started")).toBe(true);
    expect(lines.some((l) => l.type === "mutant-lane-finished")).toBe(true);
    expect(lines.some((l) => l.type === "mutant-scored" && typeof l.lane === "number")).toBe(true);
    for (const line of lines) expect(conformsTo(schema, line), String(line.type)).toEqual([]);
    // A trigger mutant has no procedureName: both names are optional.
    const bare = { type: "mutant-lane-started", seq: 1, lane: 0, mutantId: "M1", batchIndex: 0 };
    expect(conformsTo(schema, bare)).toEqual([]);
    // The lane is a number, not a string.
    expect(conformsTo(schema, { ...bare, lane: "0" }).length).toBeGreaterThan(0);
  });
});
