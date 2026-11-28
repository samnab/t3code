import type { RelayAgentActivityState, RelayAgentAwarenessPhase } from "@t3tools/contracts/relay";

const terminalFreshnessMs = 2 * 60 * 1_000;

function isAttention(phase: RelayAgentAwarenessPhase | null): boolean {
  return phase === "waiting_for_approval" || phase === "waiting_for_input";
}

function isTerminal(phase: RelayAgentAwarenessPhase | null): boolean {
  return phase === "completed" || phase === "failed";
}

function truncateText(value: string, maxLength: number): string {
  const trimmed = value.trim();
  return trimmed.length <= maxLength ? trimmed : trimmed.slice(0, maxLength - 3).trimEnd() + "...";
}

export function decideDirectPushAlert(input: {
  readonly previousPhase: RelayAgentAwarenessPhase | null;
  readonly state: Pick<
    RelayAgentActivityState,
    "phase" | "updatedAt" | "threadTitle" | "headline" | "projectTitle"
  > | null;
  readonly startedAtMs: number;
  readonly nowMs: number;
}): { readonly title: string; readonly body: string } | null {
  const { previousPhase, state, startedAtMs, nowMs } = input;
  if (state === null) return null;
  const updatedAtMs = Date.parse(state.updatedAt);
  const needsAttention =
    isAttention(state.phase) && !isAttention(previousPhase) && updatedAtMs >= startedAtMs;
  const finished =
    isTerminal(state.phase) &&
    !isTerminal(previousPhase) &&
    (previousPhase !== null || updatedAtMs >= startedAtMs) &&
    nowMs - updatedAtMs <= terminalFreshnessMs;
  if (!needsAttention && !finished) return null;
  return {
    title: truncateText(state.threadTitle, 120),
    body: truncateText(`${truncateText(state.headline, 40)}: ${state.projectTitle.trim()}`, 120),
  };
}
