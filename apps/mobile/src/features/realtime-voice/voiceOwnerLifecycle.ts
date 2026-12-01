import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { shouldEndVoiceForHandoff, type VoiceOwner } from "@t3tools/client-runtime/realtime-voice";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { msg } from "gt-react-native";
import { m, type MessageResolver } from "../../i18n/messages";

import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { environmentSession, readEnvironmentScope } from "../../state/session";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";

// Mirrors apps/web/src/voice/voiceOwnerLifecycle.ts against the mobile atom registry.
export function readVoiceOwner(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  resolve: MessageResolver = m,
): VoiceOwner {
  return readCurrentVoiceOwner(environmentId, threadId, resolve, true);
}

function readCurrentVoiceOwner(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  resolve: MessageResolver,
  requireReady: boolean,
): VoiceOwner {
  const thread = appAtomRegistry.get(
    environmentThreadShells.threadShellAtom({ environmentId, threadId }),
  );
  const environment = appAtomRegistry.get(environmentPresentations.presentationAtom(environmentId));
  if (
    thread === null ||
    thread.deletedAt !== null ||
    environment === null ||
    !environment.entry.enabled ||
    environment.connection.phase !== "connected" ||
    !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
  ) {
    throw new Error(
      resolve(
        msg("Voice needs a connected environment and permission to operate this conversation."),
      ),
    );
  }
  if (thread.activeProviderThreadId === null) {
    throw new Error(resolve(msg("Send a message in this conversation before starting voice.")));
  }
  const detail = appAtomRegistry.get(
    environmentThreadDetails.stateAtom({ environmentId, threadId }),
  );
  const projection = Option.getOrNull(detail.data);
  if (detail.status === "deleted" || Option.isSome(detail.error)) {
    throw new Error(resolve(msg("The voice conversation is unavailable.")));
  }
  const providerThread = projection?.providerThreads.find(
    (provider) => provider.id === thread.activeProviderThreadId,
  );
  const providerSessionId = providerThread?.providerSessionId;
  const session = projection?.providerSessions.find(
    (candidate) => candidate.id === providerSessionId,
  );
  if (session && session.driver !== "codex") {
    throw new Error(resolve(msg("Voice conversations are available for Codex threads only.")));
  }
  if (
    !providerSessionId ||
    !session ||
    (session.status !== "ready" &&
      (requireReady || (session.status !== "running" && session.status !== "waiting"))) ||
    (providerThread?.status !== "idle" && providerThread?.status !== "active")
  ) {
    throw new Error(
      resolve(
        msg("Voice needs a loaded provider session. Send a message in this conversation first."),
      ),
    );
  }
  return {
    environmentId,
    threadId,
    providerInstanceId: thread.providerInstanceId,
    providerThreadId: thread.activeProviderThreadId,
    providerSessionId,
    threadTitle: thread.title || resolve(msg("Untitled conversation")),
    environmentLabel: environment.entry.target.label,
    accountId: appAtomRegistry.get(managedRelaySessionAtom)?.accountId ?? null,
  };
}

export function validateVoiceOwner(owner: VoiceOwner): void {
  const current = readVoiceOwner(owner.environmentId, owner.threadId);
  if (
    current.providerInstanceId !== owner.providerInstanceId ||
    current.providerThreadId !== owner.providerThreadId ||
    current.providerSessionId !== owner.providerSessionId ||
    current.accountId !== owner.accountId
  ) {
    throw new Error(
      m(
        msg(
          "The conversation's provider or account changed. Select it again before starting voice.",
        ),
      ),
    );
  }
}

/** Keep subscriptions on the originating environment even when its screen is gone. */
export function watchVoiceOwner(owner: VoiceOwner, lost: (reason: string) => void): () => void {
  const accountId = owner.accountId;
  const threadAtom = environmentThreadShells.threadShellAtom(owner);
  const validate = () => {
    if (shouldEndVoiceForHandoff(appAtomRegistry.get(threadAtom)?.handoff)) {
      lost(m(msg("Voice ended because this thread moved to another machine.")));
      return;
    }
    try {
      const current = readCurrentVoiceOwner(owner.environmentId, owner.threadId, m, false);
      if (
        current.providerInstanceId !== owner.providerInstanceId ||
        current.providerThreadId !== owner.providerThreadId ||
        current.providerSessionId !== owner.providerSessionId
      ) {
        lost(m(msg("Voice ended because the conversation's provider changed.")));
      }
      if ((appAtomRegistry.get(managedRelaySessionAtom)?.accountId ?? null) !== accountId) {
        lost(m(msg("Voice ended because the signed-in account changed.")));
      }
    } catch {
      lost(
        m(msg("Voice ended because its conversation, connection, or permission is unavailable.")),
      );
    }
  };
  const cleanups = [
    appAtomRegistry.subscribe(environmentThreadDetails.stateAtom(owner), validate),
    appAtomRegistry.subscribe(threadAtom, validate),
    appAtomRegistry.subscribe(
      environmentPresentations.presentationAtom(owner.environmentId),
      validate,
    ),
    appAtomRegistry.subscribe(environmentSession.sessionStateAtom(owner.environmentId), validate),
    appAtomRegistry.subscribe(managedRelaySessionAtom, validate),
  ];
  validate();
  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}
