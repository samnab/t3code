import type { VoiceSnapshot } from "@t3tools/client-runtime/realtime-voice";
import { useGT, useMessages } from "gt-react-native";
import { useState, useSyncExternalStore } from "react";
import { Alert, Platform, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { FullWindowOverlay } from "react-native-screens";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { useRealtimeVoice } from "./RealtimeVoiceProvider";

import { rootNavigationRef } from "../../lib/rootNavigation";
import { showVoiceReturn, voiceStatus } from "./voicePresentation";

const subscribeRoute = (changed: () => void) => rootNavigationRef.addListener("state", changed);
const readRoute = () =>
  rootNavigationRef.isReady() ? rootNavigationRef.getCurrentRoute() : undefined;

/** Shows which thread owns realtime voice from any screen, with Return and End. A call that
 * ended with a reason stays visible until dismissed so a revocation is never silent. */
export function GlobalRealtimeVoiceControl() {
  const gt = useGT();
  const { snapshot, canRetryRelease, end, pause, resume, setMicMuted, returnToOwner } =
    useRealtimeVoice();
  const route = useSyncExternalStore(subscribeRoute, readRoute);
  const [dismissed, setDismissed] = useState<VoiceSnapshot | null>(null);
  if (snapshot === dismissed) return null;
  if (snapshot.mode === "off" && snapshot.reason === null && !snapshot.replacementBlocked) {
    return null;
  }
  const control = (
    <RealtimeVoiceBanner
      snapshot={snapshot}
      canRetryRelease={canRetryRelease}
      onEnd={end}
      onPause={pause}
      onResume={() => {
        void resume().catch((error: unknown) =>
          Alert.alert(
            gt("Voice conversation"),
            error instanceof Error ? error.message : String(error),
          ),
        );
      }}
      onMute={() => setMicMuted(!snapshot.micMuted)}
      onReturn={
        snapshot.owner && showVoiceReturn(snapshot.owner, route?.params)
          ? () => returnToOwner(snapshot.owner)
          : null
      }
      onDismiss={() => setDismissed(snapshot)}
    />
  );
  return Platform.OS === "ios" ? (
    <FullWindowOverlay unstable_accessibilityContainerViewIsModal={false}>
      {control}
    </FullWindowOverlay>
  ) : (
    control
  );
}

function RealtimeVoiceBanner(props: {
  readonly snapshot: VoiceSnapshot;
  readonly canRetryRelease: boolean;
  readonly onEnd: () => void;
  readonly onPause: () => void;
  readonly onResume: () => void;
  readonly onMute: () => void;
  readonly onReturn: (() => void) | null;
  readonly onDismiss: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const insets = useSafeAreaInsets();
  const [expanded, setExpanded] = useState(false);
  const { snapshot } = props;
  const label = voiceStatus(snapshot, resolve);
  const sending = snapshot.mode === "transmitting" && !snapshot.micMuted;
  const owner = snapshot.owner;
  const off = snapshot.mode === "off";
  const dismiss = off && !props.canRetryRelease;
  const stopping = props.canRetryRelease
    ? gt("Retry microphone release")
    : dismiss
      ? gt("Dismiss")
      : snapshot.mode === "connecting"
        ? gt("Cancel")
        : gt("Stop session");
  return (
    <View pointerEvents="box-none" className="absolute inset-x-0 top-0 items-center px-3">
      <View
        className="w-full max-w-[420px] rounded-2xl border border-border bg-card px-3 shadow-md shadow-black/10"
        style={{ marginTop: insets.top + 4 }}
      >
        <View className="flex-row flex-wrap items-center gap-2">
          <View className="min-w-0 flex-1 basis-56 flex-row items-center gap-2">
            <SymbolView
              name="waveform"
              accessibilityLabel={gt(
                "Voice status. Live audio levels are unavailable on this device.",
              )}
              size={16}
              tintColorClassName={sending ? "accent-icon" : "accent-icon-muted"}
              type="monochrome"
            />
            <View className="min-w-0 flex-1" accessibilityLiveRegion="polite">
              <Text className="text-xs font-t3-medium text-foreground" numberOfLines={2}>
                {label}
              </Text>
              {snapshot.reason ? (
                <Text className="text-xs text-foreground-muted" numberOfLines={2}>
                  {snapshot.reason}
                </Text>
              ) : null}
            </View>
          </View>
          <BannerAction
            label={expanded ? gt("Hide voice controls") : gt("Voice controls")}
            text={expanded ? gt("Less", { $context: "hide voice controls" }) : gt("Controls")}
            onPress={() => setExpanded(!expanded)}
          />
          <BannerAction
            danger
            text={
              dismiss || props.canRetryRelease || snapshot.mode === "connecting"
                ? stopping
                : gt("Stop")
            }
            label={stopping}
            onPress={dismiss ? props.onDismiss : props.onEnd}
          />
        </View>
        {expanded ? (
          <ScrollView style={{ maxHeight: 220 }} contentContainerStyle={{ paddingBottom: 8 }}>
            <View accessibilityLabel={gt("Voice conversation")} className="gap-2 py-2">
              {owner ? (
                <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                  {owner.threadTitle} · {owner.environmentLabel}
                </Text>
              ) : null}
              {snapshot.expiresAt ? (
                <Text className="text-xs text-foreground-muted">
                  {gt("Ends by {time}", {
                    time: new Date(snapshot.expiresAt).toLocaleTimeString([], {
                      hour: "2-digit",
                      minute: "2-digit",
                    }),
                  })}
                </Text>
              ) : null}
              {snapshot.mode === "paused" ? (
                <Text className="text-xs text-foreground-muted">
                  {gt(
                    "Tap Resume to start a fresh call. Hands-free resume is unavailable on mobile.",
                  )}
                </Text>
              ) : null}
              <View className="flex-row flex-wrap items-center gap-2">
                {snapshot.mode === "transmitting" ? (
                  <>
                    <BannerAction
                      label={snapshot.micMuted ? gt("Unmute microphone") : gt("Mute microphone")}
                      onPress={props.onMute}
                    />
                    <BannerAction label={gt("Pause conversation")} onPress={props.onPause} />
                  </>
                ) : null}
                {snapshot.mode === "paused" && !snapshot.replacementBlocked ? (
                  <BannerAction label={gt("Resume conversation")} onPress={props.onResume} />
                ) : null}
                {props.onReturn ? (
                  <BannerAction
                    label={gt("Return", { $context: "return to voice conversation" })}
                    onPress={props.onReturn}
                  />
                ) : null}
              </View>
            </View>
          </ScrollView>
        ) : null}
      </View>
    </View>
  );
}

function BannerAction(props: {
  readonly label: string;
  readonly text?: string;
  readonly onPress: () => void;
  readonly danger?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      className="min-h-11 min-w-0 max-w-full shrink justify-center px-2 active:opacity-70"
      hitSlop={6}
      onPress={props.onPress}
    >
      <Text
        className={cn(
          "text-xs font-t3-medium",
          props.danger ? "text-danger-foreground" : "text-foreground",
        )}
      >
        {props.text ?? props.label}
      </Text>
    </Pressable>
  );
}
