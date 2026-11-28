import { describe, it } from "@effect/vitest";
import type { RelayAgentActivityState, RelayAgentAwarenessPhase } from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";
import { expect } from "vite-plus/test";

import { decideDirectPushAlert } from "./directPushAlerts.ts";

const startedAtMs = 1_000;
const nowMs = 180_000;
const alert = { title: "Thread", body: "Status: Project" };

describe("decideDirectPushAlert", () => {
  const phases: ReadonlyArray<RelayAgentAwarenessPhase | null> = [
    null,
    "starting",
    "running",
    "waiting_for_approval",
    "waiting_for_input",
    "completed",
    "failed",
    "stale",
  ];
  const attention = ["waiting_for_approval", "waiting_for_input"];
  const terminal = ["completed", "failed"];
  const cases = phases.flatMap((previousPhase) =>
    phases.map((phase) => ({
      previousPhase,
      phase,
      updatedAtMs: nowMs,
      expected:
        phase !== null &&
        ((attention.includes(phase) &&
          (previousPhase === null || !attention.includes(previousPhase))) ||
          (terminal.includes(phase) &&
            (previousPhase === null || !terminal.includes(previousPhase))))
          ? alert
          : null,
    })),
  );
  it.each([
    ...cases,
    {
      previousPhase: null,
      phase: "waiting_for_approval",
      updatedAtMs: startedAtMs - 1,
      expected: null,
    },
    { previousPhase: null, phase: "waiting_for_input", updatedAtMs: startedAtMs, expected: alert },
    { previousPhase: "running", phase: "completed", updatedAtMs: nowMs - 120_001, expected: null },
    { previousPhase: "running", phase: "failed", updatedAtMs: nowMs - 120_000, expected: alert },
  ] satisfies ReadonlyArray<{
    previousPhase: RelayAgentAwarenessPhase | null;
    phase: RelayAgentAwarenessPhase | null;
    updatedAtMs: number;
    expected: typeof alert | null;
  }>)(
    "decides $previousPhase → $phase at $updatedAtMs",
    ({ previousPhase, phase, updatedAtMs, expected }) => {
      const state: Pick<
        RelayAgentActivityState,
        "phase" | "updatedAt" | "threadTitle" | "headline" | "projectTitle"
      > | null =
        phase === null
          ? null
          : {
              phase,
              updatedAt: DateTime.formatIso(DateTime.makeUnsafe(updatedAtMs)),
              threadTitle: "Thread",
              headline: "Status",
              projectTitle: "Project",
            };
      expect(decideDirectPushAlert({ previousPhase, state, startedAtMs, nowMs })).toEqual(expected);
    },
  );
});
