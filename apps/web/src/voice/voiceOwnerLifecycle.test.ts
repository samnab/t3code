import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  EnvironmentId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readVoiceOwner, voiceProviderIneligibility, watchVoiceOwner } from "./voiceOwnerLifecycle";

vi.mock("../state/threads", () => ({
  environmentThreadShells: { threadShellAtom: () => shellAtom },
  environmentThreadDetails: { stateAtom: () => detailAtom },
}));
vi.mock("../state/presentation", () => ({
  environmentPresentations: { presentationAtom: () => presentationAtom },
}));
vi.mock("../state/session", () => ({
  environmentSession: { sessionStateAtom: () => sessionAtom },
  readEnvironmentScope: () => true,
}));

const environmentId = EnvironmentId.make("voice-source");
const threadId = ThreadId.make("voice-thread");
const initialShell: Pick<
  EnvironmentThreadShell,
  "deletedAt" | "activeProviderThreadId" | "providerInstanceId" | "title" | "handoff"
> = {
  deletedAt: null,
  activeProviderThreadId: ProviderThreadId.make("voice-native-thread"),
  providerInstanceId: ProviderInstanceId.make("voice-provider"),
  title: "Voice thread",
  handoff: null,
};
const shellAtom = Atom.make(initialShell).pipe(Atom.keepAlive);
const detailAtom = Atom.make({
  status: "ready",
  error: Option.none(),
  data: Option.some({
    providerThreads: [
      {
        id: initialShell.activeProviderThreadId,
        providerSessionId: ProviderSessionId.make("voice-provider-session"),
        status: "active",
        driver: "codex",
      },
    ],
    providerSessions: [],
  }),
});
const presentationAtom = Atom.make({
  entry: { enabled: true, target: { label: "Source machine" } },
  connection: { phase: "connected" },
});
const sessionAtom = Atom.make(null);

const thread = { providerSessionId: "s1", status: "idle", driver: "codex" } as const;

describe("voiceProviderIneligibility", () => {
  it("allows an idle Codex thread whose shared session is bound to another thread", () => {
    expect(voiceProviderIneligibility(thread, undefined)).toBeNull();
  });

  it("refuses an errored session, a closed thread, a missing session id and non-Codex", () => {
    expect(voiceProviderIneligibility(thread, { status: "error", driver: "codex" })).not.toBeNull();
    expect(voiceProviderIneligibility({ ...thread, status: "closed" }, undefined)).not.toBeNull();
    expect(
      voiceProviderIneligibility({ ...thread, providerSessionId: null }, undefined),
    ).not.toBeNull();
    expect(
      voiceProviderIneligibility({ ...thread, driver: "claudeAgent" }, undefined),
    ).not.toBeNull();
  });
});

it.each(["departing", "departed"] as const)("revokes voice when its thread is %s", (state) => {
  const owner = readVoiceOwner(environmentId, threadId);
  const lost = vi.fn();
  const unwatch = watchVoiceOwner(owner, lost);
  try {
    const destination = {
      environmentId: EnvironmentId.make("voice-destination"),
      handoffId: "voice-handoff",
      label: "Destination machine",
      threadId,
    };
    appAtomRegistry.set(shellAtom, {
      ...initialShell,
      handoff: { ...destination, state: "pending" },
    });
    expect(lost).not.toHaveBeenCalled();
    appAtomRegistry.set(shellAtom, { ...initialShell, handoff: { ...destination, state } });
    expect(lost).toHaveBeenCalledExactlyOnceWith(
      "Voice ended because this thread moved to another machine.",
    );
  } finally {
    unwatch();
    appAtomRegistry.set(shellAtom, initialShell);
  }
});
