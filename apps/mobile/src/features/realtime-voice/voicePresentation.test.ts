import { expect, it } from "vite-plus/test";
import { showVoiceReturn, voiceStartReason } from "./voicePresentation";

it("reports eligibility failures without offering a start", () => {
  const ready = {
    ownerError: null,
    available: true,
    permissionDenied: false,
    mode: "off",
    replacementBlocked: false,
  } as const;
  expect(voiceStartReason(ready)).toBeNull();
  expect(voiceStartReason({ ...ready, ownerError: "Codex only" })).toBe("Codex only");
  expect(voiceStartReason({ ...ready, ownerError: "Environment disconnected" })).toBe(
    "Environment disconnected",
  );
  expect(voiceStartReason({ ...ready, available: false })).toContain("native gated WebRTC");
  expect(voiceStartReason({ ...ready, permissionDenied: true })).toContain("permission denied");
  expect(voiceStartReason({ ...ready, mode: "paused" })).toContain("already active");
  expect(voiceStartReason({ ...ready, replacementBlocked: true })).toContain("blocked");
});

it("shows Return only outside the owner environment and thread", () => {
  const owner = { environmentId: "a", threadId: "one" };
  expect(showVoiceReturn(owner, owner)).toBe(false);
  expect(showVoiceReturn(owner, { ...owner, environmentId: "b" })).toBe(true);
  expect(showVoiceReturn(owner, { ...owner, threadId: "two" })).toBe(true);
  expect(showVoiceReturn(owner, undefined)).toBe(true);
  expect(showVoiceReturn(null, owner)).toBe(false);
});
