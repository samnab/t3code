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
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as WatchWorker from "../fs/WatchWorker.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as VcsStatusBroadcaster from "./VcsStatusBroadcaster.ts";

type StartWorker = NonNullable<Parameters<typeof WatchWorker.make>[0]>;
type WorkerHandlers = Parameters<StartWorker>[1];
type Command = Parameters<ReturnType<StartWorker>["postMessage"]>[0];

it.effect.each(["constructor", "exit"] as const)(
  "a worker startup %s switches directory watches to the native backend",
  (failure) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const stat = yield* fs.stat(directory);
      const event: FileSystem.WatchEvent = { _tag: "Update", path: "settings.json" };
      const starts = yield* Queue.unbounded<WorkerHandlers>();
      let attempts = 0;
      const worker = yield* WatchWorker.make((_, handlers) => {
        attempts += 1;
        if (failure === "constructor") {
          throw Object.assign(new Error("Failed to start watch worker"), {
            code: "ERR_WORKER_INIT_FAILED",
          });
        }
        Queue.offerUnsafe(starts, handlers);
        return {
          ref() {},
          unref() {},
          postMessage(command) {
            if (command.type === "shutdown") handlers.onExit(0);
          },
        };
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          watch: (path, options) =>
            Stream.sync(() => {
              assert.equal(path, directory);
              options?.onReady?.();
              return event;
            }),
        }),
      );
      let ready = 0;
      const watch = Option.getOrThrow(
        worker.backend().register(directory, stat, { onReady: () => (ready += 1) }),
      );
      const first = yield* Stream.runHead(watch).pipe(
        Effect.timeoutOption("4 seconds"),
        Effect.forkScoped({ startImmediately: true }),
      );
      if (failure === "exit") {
        const firstStart = yield* Queue.take(starts);
        firstStart.onExit(1);
        yield* TestClock.adjust("1 second");
        const secondStart = yield* Queue.take(starts);
        secondStart.onExit(1);
      }
      yield* TestClock.adjust("4 seconds");
      assert.deepEqual(yield* Fiber.join(first), Option.some(Option.some(event)));
      assert.deepEqual(yield* Stream.runHead(watch), Option.some(event));
      assert.equal(ready, 2);
      assert.equal(attempts, failure === "constructor" ? 1 : 2);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("the directory backend reports non-Git file replacements", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped();
    const filename = "settings.json";
    const target = path.join(directory, filename);
    const commands = yield* Queue.unbounded<Command>();
    const starts = yield* Queue.unbounded<WorkerHandlers>();
    const statStarted = yield* Deferred.make<void>();
    const finishStat = yield* Deferred.make<void>();
    const nativeReady = yield* Queue.unbounded<() => void>();
    const worker = yield* WatchWorker.make((_, handlers) => {
      Queue.offerUnsafe(starts, handlers);
      return {
        ref() {},
        unref() {},
        postMessage(command) {
          Queue.offerUnsafe(commands, command);
          if (command.type === "shutdown") handlers.onExit(0);
        },
      };
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        watch: (_, options) =>
          Stream.unwrap(
            Queue.offer(nativeReady, () => options?.onReady?.()).pipe(Effect.as(Stream.never)),
          ),
        stat: (file) =>
          file === target
            ? Deferred.succeed(statStarted, undefined).pipe(
                Effect.andThen(Deferred.await(finishStat)),
                Effect.andThen(fs.stat(file)),
              )
            : fs.stat(file),
      }),
    );
    const ready = yield* Deferred.make<void>();
    const events = yield* Queue.unbounded<FileSystem.WatchEvent>();
    yield* fs.watch(directory, { onReady: () => Deferred.doneUnsafe(ready, Effect.void) }).pipe(
      Stream.provideService(FileSystem.WatchBackend, worker.backend()),
      Stream.runForEach((event) => Queue.offer(events, event)),
      Effect.forkScoped,
    );
    const handlers = yield* Queue.take(starts);
    const open = yield* Queue.take(commands);
    assert(open.type === "open");
    assert.equal(open.path, directory);
    assert.isUndefined(open.filter);
    handlers.onMessage({ type: "opened", id: open.id });
    yield* Deferred.await(ready);

    yield* fs.writeFileString(target, "{}");
    handlers.onMessage({ type: "event", id: open.id, event: "rename", filename });
    yield* Deferred.await(statStarted);
    handlers.onMessage({ type: "event", id: open.id, event: "change", filename });
    assert.deepEqual(yield* Queue.take(events), { _tag: "Update", path: filename });
    yield* Deferred.succeed(finishStat, undefined);
    assert.deepEqual(yield* Queue.take(events), { _tag: "Create", path: filename });

    yield* fs.remove(target);
    handlers.onMessage({ type: "event", id: open.id, event: "rename", filename });
    assert.deepEqual(yield* Queue.take(events), { _tag: "Remove", path: filename });

    handlers.onExit(1);
    yield* TestClock.adjust("1 second");
    const reopened = yield* Queue.take(commands);
    assert(reopened.type === "open");
    const replacement = yield* Queue.take(starts);
    replacement.onMessage({ type: "opened", id: reopened.id });
    const update = yield* Queue.take(events).pipe(
      Effect.timeoutOption("1 millis"),
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* TestClock.adjust("1 millis");
    assert.deepEqual(yield* Fiber.join(update), Option.some({ _tag: "Update", path: directory }));
    assert.equal(yield* Queue.size(events), 0);

    replacement.onExit(1);
    yield* TestClock.adjust("1 second");
    (yield* Queue.take(starts)).onExit(1);
    yield* TestClock.adjust("2 seconds");
    (yield* Queue.take(starts)).onExit(1);
    const markNativeReady = yield* Queue.take(nativeReady);
    assert.equal(yield* Queue.size(events), 0);
    markNativeReady();
    const nativeUpdate = yield* Queue.take(events).pipe(
      Effect.timeoutOption("1 millis"),
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* TestClock.adjust("1 millis");
    assert.deepEqual(
      yield* Fiber.join(nativeUpdate),
      Option.some({ _tag: "Update", path: directory }),
    );
    assert.equal(yield* Queue.size(events), 0);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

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
    const worker = yield* WatchWorker.make(startWorker).pipe(Scope.provide(workerScope));
    const main: VcsStatusLocalResult = {
      isRepo: true,
      hasPrimaryRemote: false,
      isDefaultRef: true,
      refName: "main",
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
    };
    const statusByCwd = new Map<string, VcsStatusLocalResult>();
    let beforeNextBranchRead: Effect.Effect<void> | undefined;
    const headLookups = yield* Queue.unbounded<string>();
    const broadcaster = yield* VcsStatusBroadcaster.make.pipe(
      Effect.provideService(WatchWorker.WatchWorker, worker),
      Effect.provide(
        Layer.merge(
          Layer.mock(BackgroundPolicy.BackgroundPolicy)({}),
          Layer.mock(GitWorkflowService.GitWorkflowService)({
            headPath: (cwd) =>
              Queue.offer(headLookups, cwd).pipe(Effect.as(path.join(cwd, ".git", "HEAD"))),
            currentBranch: (cwd) =>
              Effect.suspend(() => {
                const read = Effect.sync(() => (statusByCwd.get(cwd) ?? main).refName);
                if (cwd !== repo || !beforeNextBranchRead) return read;
                const before = beforeNextBranchRead;
                beforeNextBranchRead = undefined;
                return before.pipe(Effect.andThen(read));
              }),
            repositoryRoot: (cwd) =>
              Effect.sync(() => ((statusByCwd.get(cwd) ?? main).isRepo ? cwd : null)),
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
    const extra = Option.getOrThrow(worker.backend("head").register(target, stat));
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
    const recovery = yield* Queue.take(otherWatch.seen).pipe(
      Effect.timeoutOption("1 millis"),
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* TestClock.adjust("1 millis");
    const recovered = Option.getOrThrow(yield* Fiber.join(recovery));
    assert.equal(
      recovered._tag === "localUpdated" && recovered.local.refName,
      "missed-during-close",
    );
    first.onMessage({ type: "opened", id: abandonedId });
    assert.isUndefined(worker.watchEpoch());
    first.onMessage({ type: "opened", id: replacementId });
    assert.equal(worker.watchEpoch(), 1);
    const lateReady = yield* Queue.take(replacement.seen);
    assert.equal(lateReady._tag === "localUpdated" && lateReady.local.refName, "late-ready");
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

    const branches = yield* Stream.toPull(broadcaster.streamBranchStatus({ cwd: other }));
    const initialBranch = yield* branches.pipe(Effect.forkScoped({ startImmediately: true }));
    assert.equal(yield* Queue.take(headLookups), other);
    const otherBranchId = yield* nextOpen(other);
    third.onMessage({ type: "opened", id: otherBranchId });
    assert.deepEqual(yield* Fiber.join(initialBranch), [
      { refName: "missed-during-close", isRepo: true },
    ]);

    third.onExit(1);
    statusByCwd.set(other, { ...main, refName: null, isRepo: false });
    yield* TestClock.adjust("1 second");
    const fourth = generations[3];
    assert(fourth);
    assert.equal(yield* nextOpen(repo), replacementId);
    fourth.onMessage({ type: "opened", id: replacementId });
    assert.equal(yield* nextOpen(other), otherBranchId);
    const removed = yield* branches.pipe(
      Effect.timeoutOption("1 second"),
      Effect.forkScoped({ startImmediately: true }),
    );
    fourth.onMessage({
      type: "openFailed",
      id: otherBranchId,
      error: { code: "ENOENT", message: "worktree removed" },
    });
    yield* TestClock.adjust("1 second");
    const updated = yield* Fiber.join(removed);
    assert(Option.isSome(updated));
    assert.deepEqual(updated.value, [{ refName: null, isRepo: false }]);

    const repoBranches = yield* Stream.toPull(broadcaster.streamBranchStatus({ cwd: repo }));
    assert.deepEqual(yield* repoBranches, [{ refName: "rearmed", isRepo: true }]);
    const transient = yield* Stream.runDrain(extra).pipe(Effect.forkScoped);
    const transientId = yield* nextOpen(repo);
    fourth.onMessage({ type: "opened", id: transientId });
    yield* Fiber.interrupt(transient);
    assert.deepEqual(yield* Queue.take(commands), { type: "close", id: transientId });

    const recoveryStarted = yield* Deferred.make<void>();
    beforeNextBranchRead = Deferred.succeed(recoveryStarted, undefined).pipe(
      Effect.andThen(Effect.never),
    );
    fourth.onMessage({ type: "closed", id: transientId });
    yield* Deferred.await(recoveryStarted);
    statusByCwd.set(repo, { ...main, refName: null, isRepo: false });
    yield* fs.remove(target, { recursive: true });
    fourth.onMessage({
      type: "event",
      id: replacementId,
      event: "rename",
      filename: path.basename(target),
    });
    assert.deepEqual(yield* Queue.take(commands), { type: "close", id: replacementId });
    const vanished = yield* repoBranches.pipe(
      Effect.timeoutOption("1 millis"),
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* TestClock.adjust("1 millis");
    assert.deepEqual(Option.getOrThrow(yield* Fiber.join(vanished)), [
      { refName: null, isRepo: false },
    ]);

    holdShutdown = true;
    const shutdown = yield* Scope.close(workerScope, Exit.void).pipe(Effect.forkScoped);
    assert.deepEqual(yield* Queue.take(commands), { type: "shutdown" });
    yield* TestClock.adjust("999 millis");
    assert.isUndefined(shutdown.pollUnsafe());
    yield* TestClock.adjust("1 millis");
    yield* Fiber.join(shutdown);
    fourth.onExit(0);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("VCS recovery waits for native HEAD and reftable watches", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const repo = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const head = path.join(repo, ".git");
    const reftable = path.join(head, "reftable");
    const commonReftable = path.join(repo, "common", "reftable");
    const dirs = [head, reftable, commonReftable];
    for (const directory of dirs) {
      yield* fs.makeDirectory(directory, { recursive: true });
    }
    yield* fs.writeFileString(path.join(head, "commondir"), "../common");

    const starts = yield* Queue.unbounded<WorkerHandlers>();
    const commands = yield* Queue.unbounded<Command>();
    const nativeWatches = yield* Queue.unbounded<readonly [string, () => void]>();
    const worker = yield* WatchWorker.make((_, handlers) => {
      Queue.offerUnsafe(starts, handlers);
      return {
        ref() {},
        unref() {},
        postMessage(command) {
          Queue.offerUnsafe(commands, command);
          if (command.type === "shutdown") handlers.onExit(0);
        },
      };
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        watch: (directory, options) =>
          Stream.unwrap(
            Queue.offer(nativeWatches, [directory, () => options?.onReady?.()]).pipe(
              Effect.as(Stream.never),
            ),
          ),
      }),
    );
    let refName = "main";
    const broadcaster = yield* VcsStatusBroadcaster.make.pipe(
      Effect.provideService(WatchWorker.WatchWorker, worker),
      Effect.provide(
        Layer.merge(
          Layer.mock(BackgroundPolicy.BackgroundPolicy)({}),
          Layer.mock(GitWorkflowService.GitWorkflowService)({
            headPath: () => Effect.succeed(path.join(head, "HEAD")),
            currentBranch: () => Effect.sync(() => refName),
            invalidateLocalStatus: () => Effect.void,
          }),
        ),
      ),
    );
    const branches = yield* Queue.unbounded<string | null>();
    yield* broadcaster.streamBranchStatus({ cwd: repo }).pipe(
      Stream.runForEach((branch) => Queue.offer(branches, branch.refName)),
      Effect.forkScoped,
    );

    const first = yield* Queue.take(starts);
    for (const _ of dirs) {
      const command = yield* Queue.take(commands);
      assert(command.type === "open");
      first.onMessage({ type: "opened", id: command.id });
    }
    assert.equal(yield* Queue.take(branches), "main");

    refName = "edited-during-gap";
    first.onExit(1);
    yield* TestClock.adjust("1 second");
    (yield* Queue.take(starts)).onExit(1);
    yield* TestClock.adjust("2 seconds");
    (yield* Queue.take(starts)).onExit(1);
    const nativeReady = new Map(yield* Queue.takeN(nativeWatches, dirs.length));
    assert.equal(nativeReady.size, dirs.length);

    for (const directory of [head, reftable]) {
      const ready = nativeReady.get(directory);
      assert(ready);
      ready();
      yield* TestClock.adjust("1 millis");
      assert.equal(yield* Queue.size(branches), 0);
    }
    const lastReady = nativeReady.get(commonReftable);
    assert(lastReady);
    lastReady();
    const update = yield* Queue.take(branches).pipe(
      Effect.timeoutOption("1 millis"),
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* TestClock.adjust("1 millis");
    assert.deepEqual(yield* Fiber.join(update), Option.some("edited-during-gap"));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("filters before rename stats and reconciles once after a burst of quick closes", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const gitDir = yield* fs.makeTempDirectoryScoped();
    const head = path.join(gitDir, "HEAD");
    yield* fs.writeFileString(head, "ref: refs/heads/main\n");
    const gitDirInfo = yield* fs.stat(gitDir);
    let started = yield* Deferred.make<void>();
    let finishStat = yield* Deferred.make<void>();
    const overflowed = yield* Deferred.make<void>();
    const existenceChecked = yield* Deferred.make<void>();
    const resumeCheck = yield* Deferred.make<void>();
    let gitDirExists = true;
    const statPaths: string[] = [];
    const checkedDirs: string[] = [];
    const commands = yield* Queue.unbounded<Command>();
    const port = yield* Deferred.make<WorkerHandlers>();
    const worker = yield* WatchWorker.make((_, handlers) => {
      Deferred.doneUnsafe(port, Effect.succeed(handlers));
      return {
        ref() {},
        unref() {},
        postMessage(command) {
          Queue.offerUnsafe(commands, command);
          if (command.type === "shutdown") handlers.onExit(0);
        },
      };
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        exists: (filename) => {
          checkedDirs.push(filename);
          return fs
            .exists(filename)
            .pipe(
              Effect.tap(() =>
                Deferred.succeed(existenceChecked, undefined).pipe(
                  Effect.andThen(Deferred.await(resumeCheck)),
                ),
              ),
            );
        },
        stat: (filename) => {
          statPaths.push(filename);
          if (filename === gitDir && !gitDirExists) {
            return Effect.fail(
              PlatformError.systemError({
                _tag: "NotFound",
                module: "FileSystem",
                method: "stat",
                pathOrDescriptor: gitDir,
              }),
            );
          }
          const read = fs.stat(filename);
          return filename === head
            ? Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(finishStat)),
                Effect.andThen(read),
              )
            : read;
        },
      }),
    );
    const events = yield* Queue.unbounded<FileSystem.WatchEvent>();
    let recoveries = 0;
    const survivor = worker.backend("head", {
      onRecovery: () => {
        recoveries += 1;
      },
      onOverflow: () => Deferred.doneUnsafe(overflowed, Effect.void),
    });
    const watched = yield* Option.getOrThrow(survivor.register(gitDir, gitDirInfo)).pipe(
      Stream.runForEach((event) => Queue.offer(events, event)),
      Effect.forkScoped,
    );
    const handlers = yield* Deferred.await(port);
    const open = yield* Queue.take(commands);
    assert(open.type === "open");
    handlers.onMessage({ type: "opened", id: open.id });
    handlers.onMessage({ type: "event", id: open.id, event: "rename", filename: "unrelated" });
    handlers.onMessage({ type: "event", id: open.id, event: "rename", filename: "HEAD" });
    handlers.onMessage({ type: "event", id: open.id, event: "change", filename: "index" });
    yield* Deferred.await(started);
    assert.deepEqual(statPaths, [head]);
    assert.equal(yield* Queue.size(events), 0);
    yield* Deferred.succeed(finishStat, undefined);
    assert.deepEqual(yield* Queue.take(events), { _tag: "Create", path: "HEAD" });
    assert.deepEqual(yield* Queue.take(events), { _tag: "Update", path: "index" });
    handlers.onMessage({
      type: "event",
      id: open.id,
      event: "rename",
      filename: path.basename(gitDir),
    });
    handlers.onMessage({ type: "event", id: open.id, event: "change", filename: "HEAD" });
    assert.deepEqual(yield* Queue.take(events), { _tag: "Update", path: "HEAD" });
    assert.deepEqual(statPaths, [head, gitDir]);

    const transientWatch = Option.getOrThrow(worker.backend("head").register(gitDir, gitDirInfo));
    const opened = Effect.gen(function* () {
      const fiber = yield* Stream.runDrain(transientWatch).pipe(Effect.forkScoped);
      const command = yield* Queue.take(commands);
      assert(command.type === "open");
      handlers.onMessage({ type: "opened", id: command.id });
      return { fiber, id: command.id };
    });
    const first = yield* opened;
    const second = yield* opened;
    yield* Fiber.interrupt(first.fiber);
    yield* Fiber.interrupt(second.fiber);
    assert.deepEqual(yield* Queue.take(commands), { type: "close", id: first.id });
    handlers.onMessage({ type: "closed", id: first.id });
    assert.equal(recoveries, 0);
    assert.deepEqual(yield* Queue.take(commands), { type: "close", id: second.id });
    handlers.onMessage({ type: "closed", id: second.id });
    assert.equal(recoveries, 1);

    started = yield* Deferred.make<void>();
    finishStat = yield* Deferred.make<void>();
    handlers.onMessage({ type: "event", id: open.id, event: "rename", filename: "HEAD" });
    yield* Deferred.await(started);
    for (let index = 0; index < 64; index += 1) {
      handlers.onMessage({ type: "event", id: open.id, event: "change", filename: "index" });
    }
    yield* Deferred.await(existenceChecked);
    gitDirExists = false;
    handlers.onMessage({
      type: "event",
      id: open.id,
      event: "rename",
      filename: path.basename(gitDir),
    });
    yield* Deferred.succeed(resumeCheck, undefined);
    yield* Deferred.await(overflowed);
    assert.deepEqual(checkedDirs, [gitDir]);
    const removal = yield* Queue.take(events).pipe(
      Effect.timeoutOption("1 millis"),
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* TestClock.adjust("1 millis");
    assert.deepEqual(Option.getOrThrow(yield* Fiber.join(removal)), {
      _tag: "Remove",
      path: gitDir,
    });
    assert.equal(yield* Queue.size(events), 0);

    started = yield* Deferred.make<void>();
    finishStat = yield* Deferred.make<void>();
    handlers.onMessage({ type: "event", id: open.id, event: "rename", filename: "HEAD" });
    yield* Deferred.await(started);
    handlers.onMessage({ type: "event", id: open.id, event: "change", filename: "index" });
    handlers.onMessage({
      type: "failed",
      id: open.id,
      error: { code: "ENOENT", message: "worktree removed" },
    });
    const terminal = yield* Fiber.await(watched).pipe(
      Effect.timeoutOption("1 millis"),
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* TestClock.adjust("1 millis");
    const stopped = Option.getOrThrow(yield* Fiber.join(terminal));
    assert(Exit.isFailure(stopped));
    assert.equal(yield* Queue.size(events), 0);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
