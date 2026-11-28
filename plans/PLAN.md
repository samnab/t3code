# Direct push notifications for the fork iPhone app

Canonical plan and complete backlog for this checkout. Written 2026-11-25 against `dev` at `8f95c92f3c`. Updated 2026-11-28: B-1 to B-7 merged on `dev` at `4b8bdb5974`; artifacts built; on-device proof pending. Status words: **planned**, **in progress**, **done** (with evidence), **gated** (waits on the named gate), **dropped** (with reason).

## Objective

The fork iPhone app (`com.nabeel.t3code.dev`) shows a notification when an agent on any fork environment finishes, fails, needs approval, or asks for input. Tapping it opens the thread. No T3 Connect account, no relay, no new hosted service.

## Current state (verified 2026-11-25)

- Upstream push is complete in this repo but runs through T3 Connect: the environment publishes agent activity to the relay ([`AgentAwarenessRelay.ts`](../apps/server/src/relay/AgentAwarenessRelay.ts)), and the relay ([`infra/relay`](../infra/relay/README.md)) sends APNs with upstream's key for the `com.t3tools.t3code*` apps.
- The installed fork build (`ff86850b`, 2026-11-20) cannot receive push:
  - It is built with `T3CODE_IOS_PERSONAL_TEAM=1`. [`withoutIosPersonalTeamCapabilities.cjs`](../apps/mobile/plugins/withoutIosPersonalTeamCapabilities.cjs) deletes `aps-environment`, and [`capabilities.ts`](../apps/mobile/src/features/agent-awareness/capabilities.ts) turns push off.
  - The signing script writes a fixed entitlements dictionary with no `aps-environment`.
  - Its config has no relay URL and no Clerk key, so Settings → Notifications shows "Notifications require T3 Connect in this app build."
- The app already handles a delivered alert. [`notificationNavigation.ts`](../apps/mobile/src/features/agent-awareness/notificationNavigation.ts) is installed unconditionally in `App.tsx`. It opens `data.deepLink` on tap and suppresses the banner when that thread is on screen.
- The paid Apple team (`GZWQ7BXLKR`) can sign push. The current provisioning profile does not include it.
- The phone reaches five environments over Tailscale: the Mac fork desktop (`~/.t3-fork`) and `ai-dev-01` to `ai-dev-04`.

## Decision: each environment sends APNs itself

```
iPhone app ── push.registerDevice(token) over the existing environment connection ──▶ environment server
environment server ── agent state change ──▶ alert decision ──▶ APNs (HTTP/2, .p8 key) ──▶ iPhone
```

- The app registers its APNs device token with every connected environment.
- Each environment holds the team's APNs key and sends alerts directly.
- The server reuses the existing publish pipeline. Only the last step changes: a local sink replaces the relay HTTP call.

**Rejected: self-hosting the relay.** It needs a Clerk app, a Cloudflare account with DNS zones, Workers, Queues and Durable Objects, a PlanetScale database, and Axiom. Every upstream relay migration would need a redeploy. It also needs Clerk sign-in inside the fork app. That is days of setup and a standing monthly cost to notify one phone. Revisit it only if B-13 (Live Activities) becomes a must-have.

**What this plan does not deliver:** Live Activities, the Home Screen widget, and Android. See B-13 and B-15.

## Design

### Server (`apps/server/src/push/`, all new files)

- `DirectPush.ts`: an Effect service with `isConfigured`, `publish({ threadId, state })`, `registerDevice`, `unregisterDevice`, `status`, and `sendTest`.
- Storage is two JSON values in `ServerSecretStore`: `direct-push-apns` (key ID, team ID, topic, APNs environment, private key PEM) and `direct-push-devices` (device ID, token, label, updated time).
  - `ponytail:` JSON in the secret store, not a table. Fork migrations get renumbered on every upstream merge, and one phone needs no table. Move to a table if device count or write contention ever matters.
- `directPushAlerts.ts`: a pure function `decideDirectPushAlert({ previousPhase, state, startedAtMs, nowMs })`. It mirrors the relay rules in [`agentActivityAlerts.ts`](../infra/relay/src/agentActivity/agentActivityAlerts.ts):
  - `waiting_for_approval` or `waiting_for_input`: alert when the previous phase was not one of those two and `state.updatedAt` is at or after server start. The start check stops a restart from re-alerting old requests.
  - `completed` or `failed`: alert when a previous phase was seen, it was not terminal, and `state.updatedAt` is within 2 minutes.
  - Anything else, or `state === null`: no alert.
- `apnsHttp2.ts`: an ES256 token from `node:crypto` (`dsaEncoding: "ieee-p1363"`), cached for 50 minutes, and one POST over `node:http2`. No new dependency. Do not use `fetch`: APNs requires HTTP/2 and Node's `fetch` may not negotiate it.
- APNs request, copied from the relay's alert path in [`ApnsClient.ts`](../infra/relay/src/agentActivity/ApnsClient.ts) so the app's tap handling works unchanged:

  ```
  POST https://api.sandbox.push.apple.com/3/device/<token>
  apns-push-type: alert     apns-priority: 10     apns-topic: com.nabeel.t3code.dev
  { "aps":  { "alert": { "title": <threadTitle>, "body": "<headline>: <projectTitle>" },
              "sound": "default", "thread-id": "<environmentId>/<threadId>" },
    "body": { "environmentId", "threadId", "deepLink" } }
  ```

- A `410 Unregistered` or `400 BadDeviceToken` response removes that device record.
- Seam in `AgentAwarenessRelay.ts`: when direct push is configured, skip the relay-link gates in `publishThreadUnsafe` and `publishActiveThreadsUnsafe`, and have `publishState` call `DirectPush.publish` instead of the relay client. The completion hold, snooze, subagent-wait and retry logic above it stays untouched.
  - `ponytail:` direct push replaces relay publishing when configured. Sending to both is B-14.
- CLI in `apps/server/src/cli/push.ts`, registered in [`binCli.ts`](../apps/server/src/binCli.ts): `t3 push configure --key-file … --key-id … --team-id … --topic … --environment sandbox|production`, `t3 push status`, `t3 push test`, `t3 push clear`. It writes secrets from a second process, as `t3 connect publish` already does.

### Wire contract

- `packages/contracts/src/directPush.ts`: register input `{ deviceId, pushToken, apsEnvironment, bundleId, label }`, unregister input `{ deviceId }`, result `{ configured: boolean }`.
- Two RPCs, `push.registerDevice` and `push.unregisterDevice`, guarded by `orchestration:read`. A device that can read threads gains nothing new by being told about them, and every existing pairing already holds that scope, so no environment needs re-pairing.
- Capability flag `directPush` on `ExecutionEnvironmentCapabilities`, so the app skips environments that predate the RPC.
- The same six wiring points the fork's completion-audio RPC used (commit `4d14c5e12d`): `rpc.ts`, `clientRpcPermissions.ts`, `RpcAuthorization.ts`, `RpcInstrumentation.ts`, `ws.ts`, and `client-runtime/src/state/server.ts`.

### Mobile

- Build flag `T3CODE_IOS_DIRECT_PUSH=1` in [`app.config.ts`](../apps/mobile/app.config.ts). It keeps `aps-environment` in a personal-team build and sets `extra.directPush`. Widgets, the share extension, Apple sign-in and App Groups stay off.
- `supportsDirectPush()` in `capabilities.ts`. `supportsAgentAwarenessPush()` stays as it is, so the relay path stays off.
- `directPushRegistration.ts` (new): reads the token with `Notifications.getDevicePushTokenAsync()`, then registers or unregisters on every connected environment that has the capability. It runs on app start, when the set of connected environments changes, when the token changes, and when the toggle changes.
- A new `directPushEnabled` preference in `mobile-preferences.ts`.
- Settings → Notifications: when `supportsDirectPush()` is true, replace the "requires T3 Connect" message with a **Device Notifications** switch and one status line per environment (registered, no push key, or offline).
- Removing a connection unregisters the device first, best effort.

## Backlog

| ID   | Item                                                                                                                                                         | Status                            | Depends on    |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------- | ------------- |
| B-1  | Contracts: `directPush.ts`, two RPCs, capability flag, permission and instrumentation entries                                                                | done: `540714fe4f`                | none          |
| B-2  | Server: `DirectPush` service, alert decision, APNs HTTP/2 client, device store, token pruning                                                                | done: `84bf7bc680`, `b8aa55f271`  | B-1           |
| B-3  | Server: seam in `AgentAwarenessRelay.ts`, layer wiring in `server.ts`, `ws.ts` handlers                                                                      | done: `65a9bcb68d`                | B-2           |
| B-4  | Server: `t3 push configure / status / test / clear`                                                                                                          | done: `8420ffbe5b`                | B-2           |
| B-5  | Mobile build: `T3CODE_IOS_DIRECT_PUSH` flag, plugin keeps `aps-environment`, `supportsDirectPush()`                                                          | done: `f7e94861ad`                | none          |
| B-6  | Mobile: client-runtime commands, `directPushRegistration.ts`, preference, unregister on connection removal                                                   | done: `63c8fdab27`                | B-1           |
| B-7  | Mobile: settings section and translations (`vp run i18n:generate`, then every locale)                                                                        | done: `237021d2d3`                | B-6           |
| B-8  | Signed build with the new profile and the `aps-environment` entitlement, installed in place on the iPhone                                                    | built, install gated on G3        | B-5, B-6, B-7 |
| B-9  | Mac fork environment: rebuild and install the fork desktop, then `t3 push configure` against `~/.t3-fork`                                                    | key configured; install pending   | B-3, B-4      |
| B-10 | End-to-end proof on the Mac environment (see Definition of done)                                                                                             | planned                           | B-8, B-9      |
| B-11 | Docs: add a direct-push section to [`mobile-notifications.md`](../docs/user/mobile-notifications.md) and correct its claim that push always needs T3 Connect | planned                           | B-10          |
| B-12 | Roll out to `ai-dev-01` to `ai-dev-04`: update each server, configure the key, confirm one alert from each                                                   | gated on G4                       | B-10          |
| B-13 | Live Activities and widget. Needs App Groups, a signed widget extension, and a port of the relay's Live Activity delivery                                    | not planned                       | B-10          |
| B-14 | Publish to the relay and direct push at the same time                                                                                                        | not planned                       | B-3           |
| B-15 | Android direct push through FCM                                                                                                                              | dropped: no Android device in use | none          |

## Execution waves

1. **Wave 0, Nabeel, about 15 minutes, can start now:** G1.
2. **Wave 1, two parallel lanes after B-1 lands:** server lane (B-2, B-3, B-4) and mobile lane (B-5, B-6, B-7). About half a day each.
3. **Wave 2, root, about 1.5 hours:** integrate, then B-8 and B-9, then B-10. The entitlement change needs a fresh prebuild and pod install.
4. **Wave 3:** B-11, then B-12 after G4. About 1 hour.

File ownership for Wave 1, so the lanes do not collide:

- Server lane: `apps/server/src/push/**`, `apps/server/src/cli/push.ts`, `apps/server/src/binCli.ts`, `apps/server/src/relay/AgentAwarenessRelay.ts` and its test, `apps/server/src/server.ts`, `apps/server/src/ws.ts`, `apps/server/src/auth/RpcAuthorization.ts`, `apps/server/src/observability/RpcInstrumentation.ts`, `apps/server/src/environment/ServerEnvironment.ts`.
- Mobile lane: `apps/mobile/**`, `packages/client-runtime/src/state/server.ts`.
- B-1 owns `packages/contracts/src/**` and finishes before either lane starts.

## Gates

- **G1, Apple Developer portal (Nabeel).** Enable Push Notifications on the App ID `com.nabeel.t3code.dev`. Create one APNs auth key and download the `.p8`; Apple offers the download once. Regenerate the development provisioning profile and download it. Hand over the key ID and both file paths.
- **G2, key storage (Nabeel confirms).** The `.p8` goes in the SOPS secrets repo through the `project-secrets` skill. It is never committed here and never pasted into a thread. Deferred to B-12: SOPS and age are not installed on the Mac and no secrets repo exists. Until then the key lives at `~/.config/t3code-fork-push/` (0700/0600) and in `~/.t3-fork` secrets.
- **G3, phone (Nabeel).** Phone connected and unlocked for the install. Tap Allow on the notification prompt.
- **G4, VM rollout (Nabeel says go).** Updating four shared VM servers changes running state for other sessions. Back up each VM's T3 home first.

## Definition of done

Checks while building:

- `vp test run apps/server/src/push apps/server/src/relay/AgentAwarenessRelay.test.ts`
  - A table test for `decideDirectPushAlert`: each phase transition, the restart case, and the stale-terminal case.
  - A device-store test: register, replace token, unregister, prune on 410.
  - One added case in the existing relay test: direct push configured and no relay link, so the publish reaches the sink.
- `vp run typecheck`, `vp run i18n:check`, and `vp run check:changed` before any push.
- `codesign -d --entitlements :- <signed app>` shows `aps-environment = development`.

Proof (B-10), all on the real phone:

1. `t3 push status` on the Mac environment lists the iPhone after the app's switch is turned on.
2. `t3 push test` shows a notification on the locked phone. Keep the APNs status and `apns-id` as the transcript.
3. A `Replay (dev)` turn finishes with the phone locked. The alert arrives within about 10 seconds. The server holds a completion for 5 seconds before publishing.
4. Tapping the alert opens that thread.
5. With that thread open in the foreground, a second finish shows no banner.
6. Turning the switch off removes the device from `t3 push status`, and a further finish sends nothing.

## Risks and open questions

- **HTTP/2 from the server.** Unproven until step 2 of the proof. The Mac has no IPv6 route; if `http2.connect` stalls, force IPv4.
- **Profile regeneration.** Enabling push invalidates the current profile in the portal. The installed app keeps running. The signing script pins the old profile's hash and UUID and asserts the entitlements match the old app, so both checks need updating for this one build.
- **Sandbox only.** A development-signed build uses the APNs sandbox. The `--environment` setting covers a later move to ad hoc or TestFlight.
- **Mac asleep means no alerts from the Mac.** The environment must be running to send. The VMs are always on.
- **The key lives on five machines.** A team APNs key can push to any app on the team. Limit it to the secret store and SOPS, and revoke it in the portal if a VM is compromised.
- **Stale device records.** If a connection is removed while that environment is offline, its record stays. `t3 push clear` removes it by hand.
- **App Store app.** An environment with direct push configured stops publishing to the relay, so the App Store app would get no alerts from it. None of the fork environments are linked today.
- **Open:** should alerts also fire for subagent threads? This plan keeps upstream behavior: only top-level threads alert, and a waiting subagent alerts through its parent.

## Fork seams to carry through upstream merges

Each is a small hunk in an upstream-owned file. Tell the upstream-sync lanes about them.

- `apps/server/src/relay/AgentAwarenessRelay.ts`: about four hunks, the gates and `publishState`.
- `apps/server/src/server.ts`, `ws.ts`, `binCli.ts`, `auth/RpcAuthorization.ts`, `observability/RpcInstrumentation.ts`, `environment/ServerEnvironment.ts`: one or two lines each.
- `packages/contracts/src/rpc.ts`, `clientRpcPermissions.ts`, `environment.ts`: one or two lines each.
- `packages/client-runtime/src/state/server.ts`: two commands.
- `apps/mobile/app.config.ts`, `plugins/withoutIosPersonalTeamCapabilities.cjs`, `features/agent-awareness/capabilities.ts`, `features/settings/SettingsNotificationsRouteScreen.tsx`, `persistence/mobile-preferences.ts`.

## Plan inventory

This is the first `plans/PLAN.md` on `dev`, so no earlier backlog IDs carry forward. The gitignored `.plans/` directory holds September and October research and audit files for other objectives. They are left in place and are not part of this plan.
