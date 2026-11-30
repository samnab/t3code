import { msg } from "gt-react-native";
import { m } from "../../i18n/messages";
import type { RealtimeVoiceAudio } from "../../native/realtimeVoiceAudio";

/** Mute changes only the native send epoch. Reopening discards pre-unmute input. */
export function createNativeMicGate(
  audio: Pick<RealtimeVoiceAudio, "openGate" | "closeGate" | "renewLease">,
  owner: string,
) {
  let epoch = 0;
  let enabled = false;
  let muted = false;
  let closed = false;
  const shut = () => {
    if (epoch !== 0) audio.closeGate(epoch);
    epoch = 0;
  };
  const open = () => {
    if (closed || !enabled || muted) return;
    epoch = audio.openGate(owner, 10);
    if (epoch === 0)
      throw new Error(m(msg("Microphone off. Native audio could not open the send gate.")));
  };
  return {
    enable: () => {
      enabled = true;
      open();
    },
    setMuted: (value: boolean) => {
      if (closed || muted === value) return;
      muted = value;
      shut();
      open();
    },
    renew: () => closed || muted || !enabled || (epoch !== 0 && audio.renewLease(epoch, 10)),
    close: () => {
      closed = true;
      shut();
    },
  };
}
