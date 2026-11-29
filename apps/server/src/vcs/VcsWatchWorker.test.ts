import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { VcsStatusLocalResult, VcsStatusStreamEvent } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as VcsStatusBroadcaster from "./VcsStatusBroadcaster.ts";
import * as VcsWatchWorker from "./VcsWatchWorker.ts";

type StartWorker = NonNullable<Parameters<typeof VcsWatchWorker.make>[0]>;
type WorkerHandlers = Parameters<StartWorker>[1];
type Command = Parameters<ReturnType<StartWorker>["postMessage"]>[0];

it.effect("VCS subscriptions release and recover across a stalled watch worker", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const scratch = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const repo = path.join(scratch, "repo");
    const other = path.join(scratch, "other");
    for (const cwd of [repo, other]) {
      yield* fs.makeDirectory(path.join(cwd, ".git"), { recursive: true });
    }

    const commands = yield* Queue.unbounded<Command>();
    const generations: Array<WorkerHandlers> = [];
    let holdShutdown = false;
    const startWorker: StartWorker = (_, handlers) => {
      generations.push(handlers);
      return {
        ref() {},
        unref() {},
        postMessage(command) {
          Queue.offerUnsafe(commands, command);
          if (command.type === "shutdown" && !holdShutdown) handlers.onExit(0);
        },
      };
    };
    const workerScope = yield* Scope.make();
    yield* Effect.addFinalizer(() => Scope.close(workerScope, Exit.void));
    const worker = yield* VcsWatchWorker.make(startWorker).pipe(Scope.provide(workerScope));
    const main: VcsStatusLocalResult = {
      isRepo: true,
      hasPrimaryRemote: false,
      isDefaultRef: true,
      refName: "main",
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
    };
    const statusByCwd = new Map<string, VcsStatusLocalResult>();
    const headLookups = yield* Queue.unbounded<string>();
    const broadcaster = yield* VcsStatusBroadcaster.make.pipe(
      Effect.provideService(VcsWatchWorker.VcsWatchWorker, worker),
      Effect.provide(
        Layer.merge(
          Layer.mock(BackgroundPolicy.BackgroundPolicy)({}),
          Layer.mock(GitWorkflowService.GitWorkflowService)({
            headPath: (cwd) =>
              Queue.offer(headLookups, cwd).pipe(Effect.as(path.join(cwd, ".git", "HEAD"))),
            currentBranch: (cwd) => Effect.sync(() => (statusByCwd.get(cwd) ?? main).refName),
            invalidateLocalStatus: () => Effect.void,
            localStatus: ({ cwd }) => Effect.sync(() => statusByCwd.get(cwd) ?? main),
          }),
        ),
      ),
    );
    const subscribe = Effect.fnUntraced(function* (cwd: string) {
      const seen = yield* Queue.unbounded<VcsStatusStreamEvent>();
      const snapshot = yield* Deferred.make<VcsStatusLocalResult>();
      const subscription = yield* broadcaster.streamStatus({ cwd, includeRemote: false }).pipe(
        Stream.runForEach((event) =>
          event._tag === "snapshot"
            ? Deferred.succeed(snapshot, event.local)
            : Queue.offer(seen, event),
        ),
        Effect.forkScoped({ startImmediately: true }),
      );
      assert.equal(yield* Queue.take(headLookups), cwd);
      return { seen, snapshot, subscription };
    });
    const nextOpen = Effect.fnUntraced(function* (cwd: string) {
      const command = yield* Queue.take(commands);
      assert(command.type === "open");
      assert.equal(command.path, path.join(cwd, ".git"));
      return command.id;
    });

    assert.lengthOf(generations, 0);
    const otherWatch = yield* subscribe(other);
    const otherId = yield* nextOpen(other);
    const first = generations[0];
    assert(first);
    first.onMessage({ type: "opened", id: otherId });
    assert.deepEqual(yield* Deferred.await(otherWatch.snapshot), main);

    const abandoned = yield* subscribe(repo);
    const abandonedId = yield* nextOpen(repo);
    yield* Fiber.interrupt(abandoned.subscription);
    assert.isFalse(yield* Deferred.isDone(abandoned.snapshot));
    yield* broadcaster.refreshLocalStatus(repo);
    const replacement = yield* subscribe(repo);
    first.onMessage({ type: "opened", id: abandonedId });
    assert.deepEqual(yield* Queue.take(commands), { type: "close", id: abandonedId });
    first.onMessage({ type: "event", id: abandonedId, event: "change", filename: "HEAD" });

    const target = path.join(repo, ".git");
    const stat = yield* fs.stat(target);
    const extra = Option.getOrThrow(worker.backend.register(target, stat));
    for (let index = 0; index < 8; index += 1) {
      const transient = yield* Stream.runDrain(extra).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Fiber.interrupt(transient);
    }
    const dirty = { ...main, hasWorkingTreeChanges: true };
    statusByCwd.set(repo, dirty);
    yield* TestClock.adjust("1999 millis");
    assert.isFalse(yield* Deferred.isDone(replacement.snapshot));
    yield* TestClock.adjust("1 millis");
    assert.deepEqual(yield* Deferred.await(replacement.snapshot), dirty);
    assert.deepEqual(yield* Queue.take(replacement.seen), { _tag: "localUpdated", local: dirty });
    assert.isUndefined(worker.watchEpoch());
    assert.equal(yield* Queue.size(commands), 0);

    statusByCwd.set(repo, { ...main, refName: "late-ready" });
    statusByCwd.set(other, { ...main, refName: "missed-during-close" });
    first.onMessage({ type: "closed", id: abandonedId });
    const replacementId = yield* nextOpen(repo);
    assert.notEqual(replacementId, abandonedId);
    first.onMessage({ type: "opened", id: abandonedId });
    assert.isUndefined(worker.watchEpoch());
    first.onMessage({ type: "opened", id: replacementId });
    assert.equal(worker.watchEpoch(), 1);
    const lateReady = yield* Queue.take(replacement.seen);
    assert.equal(lateReady._tag === "localUpdated" && lateReady.local.refName, "late-ready");
    const recovered = yield* Queue.take(otherWatch.seen);
    assert.equal(
      recovered._tag === "localUpdated" && recovered.local.refName,
      "missed-during-close",
    );
    assert.equal(yield* Queue.size(commands), 0);

    first.onExit(1);
    yield* Fiber.interrupt(otherWatch.subscription);
    yield* TestClock.adjust("999 millis");
    assert.lengthOf(generations, 1);
    yield* TestClock.adjust("1 millis");
    assert.equal(yield* nextOpen(repo), replacementId);
    const second = generations[1];
    assert(second);
    second.onExit(1);
    yield* TestClock.adjust("1999 millis");
    assert.lengthOf(generations, 2);
    yield* TestClock.adjust("1 millis");
    assert.equal(yield* nextOpen(repo), replacementId);
    const third = generations[2];
    assert(third);
    first.onMessage({ type: "opened", id: replacementId });
    first.onMessage({
      type: "failed",
      id: replacementId,
      error: { code: "ENOENT", message: "old" },
    });
    assert.isUndefined(worker.watchEpoch());
    statusByCwd.set(repo, { ...main, refName: "rearmed" });
    third.onMessage({ type: "opened", id: replacementId });
    const rearmed = yield* Queue.take(replacement.seen);
    assert.equal(rearmed._tag === "localUpdated" && rearmed.local.refName, "rearmed");
    assert.equal(yield* Queue.size(commands), 0);

    yield* Fiber.interrupt(replacement.subscription);
    assert.deepEqual(yield* Queue.take(commands), { type: "close", id: replacementId });
    holdShutdown = true;
    const shutdown = yield* Scope.close(workerScope, Exit.void).pipe(Effect.forkScoped);
    assert.deepEqual(yield* Queue.take(commands), { type: "shutdown" });
    yield* TestClock.adjust("999 millis");
    assert.isUndefined(shutdown.pollUnsafe());
    yield* TestClock.adjust("1 millis");
    yield* Fiber.join(shutdown);
    third.onExit(0);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
