import { expect, it, vi } from "vite-plus/test";
import { createNativeMicGate } from "./nativeMicGate";

it("closes the native epoch on mute and opens a fresh epoch only on unmute", () => {
  let next = 0;
  const audio = {
    openGate: vi.fn(() => ++next),
    closeGate: vi.fn(() => true),
    renewLease: vi.fn(() => true),
  };
  const gate = createNativeMicGate(audio, "owner");
  gate.setMuted(true);
  gate.enable();
  expect(audio.openGate).not.toHaveBeenCalled();
  gate.setMuted(false);
  expect(audio.openGate).toHaveBeenCalledWith("owner", 10);
  gate.setMuted(true);
  expect(audio.closeGate).toHaveBeenCalledWith(1);
  expect(gate.renew()).toBe(true);
  expect(audio.renewLease).not.toHaveBeenCalled();
  gate.setMuted(false);
  gate.renew();
  expect(audio.renewLease).toHaveBeenCalledWith(2, 10);
  gate.close();
  gate.setMuted(false);
  gate.enable();
  expect(audio.openGate).toHaveBeenCalledTimes(2);
  expect(audio.closeGate).toHaveBeenLastCalledWith(2);
});

it("refuses a closed native gate or expired lease", () => {
  const gate = createNativeMicGate(
    { openGate: () => 0, closeGate: () => false, renewLease: () => false },
    "owner",
  );
  expect(() => gate.enable()).toThrow("could not open");
  expect(gate.renew()).toBe(false);
});
