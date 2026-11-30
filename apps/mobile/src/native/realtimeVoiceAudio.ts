/** Native capture/playout owner. iOS feeds WebRTC only through a default-deny send gate.
 * Prepare before creating the peer; require adoption before attaching audio. Only fresh,
 * leased epochs send input. Await end before giving another audio user the microphone.
 */
export interface RealtimeVoiceAudioSnapshot {
  readonly installed: boolean;
  readonly adopted: boolean;
  readonly owned: boolean;
  /** Generation of the current owner, 0 when unowned. */
  readonly generation: number;
  readonly armed: boolean;
  /** Opaque. 0 when the gate is closed. */
  readonly epoch: number;
}

export interface RealtimeVoiceAudioRevoked {
  readonly reason: string;
  readonly owner: string;
  /** Matches the value `prepare` resolved with; reject events from older owners. */
  readonly generation: number;
}

export interface RealtimeVoiceAudio {
  /** Stamps the explicit Start before the OS permission prompt can suspend it. */
  readonly beginStartup: () => number;
  /**
   * Resolves with the owner generation. Rejects `interrupted`
   * (`ERR_REALTIME_VOICE_INTERRUPTED`) when native code ended the owner; prepare again only on
   * a new user action.
   */
  readonly prepare: (owner: string, startup: number) => Promise<number>;
  /** Returns an opaque epoch, or 0 when the gate could not open. */
  readonly openGate: (owner: string, leaseSeconds: number) => number;
  /** Extends an open epoch. Never reopens a closed or expired one. */
  readonly renewLease: (epoch: number, leaseSeconds: number) => boolean;
  readonly closeGate: (epoch: number) => boolean;
  /** Resolves only after native capture teardown and audio-session deactivation finish. */
  readonly end: (owner: string) => Promise<boolean>;
  readonly snapshot: () => RealtimeVoiceAudioSnapshot;
  /** Terminal fault notification, stamped with owner and generation. Native capture and
   * audio-session release have already finished. Deliberate ends resolve `end` instead.
   * A new capture always requires a new user action.
   */
  readonly addRevokedListener: (listener: (event: RealtimeVoiceAudioRevoked) => void) => {
    remove: () => void;
  };
}

export function getRealtimeVoiceAudio(): RealtimeVoiceAudio | null {
  return null;
}

export function realtimeVoiceOwnsAudio(): boolean {
  return false;
}
