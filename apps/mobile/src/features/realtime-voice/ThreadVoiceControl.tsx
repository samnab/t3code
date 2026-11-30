import { useAtomValue } from "@effect/atom-react";
import { HeaderHeightContext } from "@react-navigation/elements";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { use, useEffect, useState, type ReactNode } from "react";
import { Alert, AppState, Pressable, View } from "react-native";
import { getRecordingPermissionsAsync } from "expo-audio";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { useBarOverlap } from "../../components/ui/useBarInset";
import { environmentPresentations } from "../../state/presentation";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";
import { useRealtimeVoice } from "./RealtimeVoiceProvider";
import { readVoiceOwner } from "./voiceOwnerLifecycle";
import { voiceStartReason } from "./voicePresentation";

type VoiceTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

/** Reserves the native bar above the voice row before laying out the thread body. */
export function ThreadVoiceControl(props: {
  readonly target: VoiceTarget | null;
  readonly children: ReactNode;
}) {
  const voice = useRealtimeVoice();
  const headerHeight = use(HeaderHeightContext);
  const target = voice.available ? props.target : null;
  return (
    <>
      {target ? <AvailableThreadVoiceControl {...target} voice={voice} /> : null}
      <HeaderHeightContext value={target ? 0 : headerHeight}>{props.children}</HeaderHeightContext>
    </>
  );
}

function AvailableThreadVoiceControl({
  environmentId,
  threadId,
  voice,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly voice: ReturnType<typeof useRealtimeVoice>;
}) {
  const gt = useGT();
  const resolve = useMessages();
  useAtomValue(environmentPresentations.presentationAtom(environmentId));
  useAtomValue(environmentThreadDetails.stateAtom({ environmentId, threadId }));
  useAtomValue(environmentThreadShells.threadShellAtom({ environmentId, threadId }));
  const [permissionDenied, setPermissionDenied] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes native microphone permission when returning from system Settings
  useEffect(() => {
    let mounted = true;
    const refresh = () => {
      void getRecordingPermissionsAsync().then(
        (permission) => {
          if (mounted) setPermissionDenied(!permission.granted && !permission.canAskAgain);
        },
        () => {},
      );
    };
    refresh();
    const subscription = AppState.addEventListener("change", refresh);
    return () => {
      mounted = false;
      subscription.remove();
    };
  }, []);
  let ownerError: string | null = null;
  try {
    readVoiceOwner(environmentId, threadId, resolve);
  } catch (error) {
    ownerError = error instanceof Error ? error.message : String(error);
  }
  const reason = voiceStartReason(
    {
      ownerError,
      available: voice.available,
      permissionDenied,
      mode: voice.snapshot.mode,
      replacementBlocked: voice.snapshot.replacementBlocked,
    },
    resolve,
  );
  return (
    <VoiceConversationButton
      reason={reason}
      onStart={() => {
        void voice.start(environmentId, threadId).catch(async (error: unknown) => {
          Alert.alert(
            gt("Voice conversation"),
            error instanceof Error ? error.message : String(error),
          );
          const permission = await getRecordingPermissionsAsync().catch(() => null);
          if (permission) setPermissionDenied(!permission.granted && !permission.canAskAgain);
        });
      }}
    />
  );
}

function VoiceConversationButton({
  reason,
  onStart,
}: {
  readonly reason: string | null;
  readonly onStart: () => void;
}) {
  const gt = useGT();
  const barOverlap = useBarOverlap();
  const explain = () =>
    Alert.alert(
      gt("Voice conversation"),
      reason ??
        gt("Talk with Codex in this conversation. The composer microphone is for dictation."),
    );
  return (
    <View
      className="flex-row justify-end border-b border-border px-3 py-1"
      style={{ marginTop: barOverlap }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt("Start voice conversation")}
        accessibilityState={{ disabled: reason !== null }}
        accessibilityHint={reason ?? gt("Start a realtime call with Codex")}
        className="min-h-11 flex-row items-center gap-2 px-2"
        style={{ opacity: reason ? 0.5 : 1, minHeight: 44, minWidth: 44 }}
        onLongPress={explain}
        onPress={() => {
          if (reason) {
            explain();
            return;
          }
          onStart();
        }}
      >
        <SymbolView name="waveform" size={18} tintColorClassName="accent-icon" />
        <Text className="text-sm text-foreground">{gt("Voice conversation")}</Text>
      </Pressable>
    </View>
  );
}
