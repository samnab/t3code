import * as NodeWorkerThreads from "node:worker_threads";

import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

export const WATCH_READY_TIMEOUT = Duration.seconds(2);
const WATCH_EVENT_CAPACITY = 16;
const STARTUP_FAILURE_LIMIT = 2;
const nativeBackend: FileSystem.WatchBackend["Service"] = { register: () => Option.none() };
type WatchKind = "head" | "reftable";
type WatchFilter =
  | { readonly kind: WatchKind; readonly directoryName: string | undefined }
  | { readonly kind: "entry"; readonly name: string };

type Open = {
  readonly type: "open";
  readonly id: number;
  readonly path: string;
  readonly recursive: boolean;
  readonly filter: WatchFilter | undefined;
};
type Close = { readonly type: "close"; readonly id: number };
type Operation = Open | Close;
type Command = Operation | { readonly type: "shutdown" };

type WatchEvent = {
  readonly type: "event";
  readonly id: number;
  readonly event: "change" | "rename";
  readonly filename: string;
};
type WatchFailure = { readonly code: string | undefined; readonly message: string };
type Message =
  | WatchEvent
  | { readonly type: "opened"; readonly id: number }
  | { readonly type: "closed"; readonly id: number }
  | { readonly type: "openFailed" | "failed"; readonly id: number; readonly error: WatchFailure };

// Built-ins only so the same worker starts from the Node, Electron and SEA bundles.
const workerSource = `
const { watch } = require("node:fs");
const { basename } = require("node:path");
const { parentPort } = require("node:worker_threads");
const watches = new Map();
const send = (message) => parentPort.postMessage(message);
const describe = (error) => ({ code: error.code, message: error.message });

const close = (id) => {
  const watcher = watches.get(id);
  watches.delete(id);
  watcher?.close();
};

parentPort.on("message", (message) => {
  const { id } = message;
  switch (message.type) {
    case "open": {
      let watcher;
      try {
        const { filter } = message;
        watcher = watch(message.path, { recursive: message.recursive }, (event, filename) => {
          if (!watches.has(id)) return;
          if (filter?.kind === "entry") {
            if (filename === filter.name || filename === null) {
              send({ type: "event", id, event, filename: filter.name });
            }
            return;
          }
          if (!filename) return;
          if (!filter) {
            send({ type: "event", id, event, filename });
            return;
          }
          const name = basename(filename);
          const relevant = filter.kind === "reftable"
            ? name === "tables.list"
            : name === "HEAD" || name === "index" || (event === "rename" && name === "HEAD.lock");
          const selfRename = event === "rename" && filter.directoryName !== undefined &&
            (filename === filter.directoryName || filename === message.path || filename === ".");
          if (relevant || selfRename) send({ type: "event", id, event, filename });
        });
      } catch (error) {
        send({ type: "openFailed", id, error: describe(error) });
        return;
      }
      watches.set(id, watcher);
      watcher.on("error", (error) => send({ type: "failed", id, error: describe(error) }));
      // FSEvents registers asynchronously after the callbacks are installed.
      send({ type: "opened", id });
      return;
    }
    case "close":
      close(id);
      send({ type: "closed", id });
      return;
    case "shutdown":
      for (const id of watches.keys()) close(id);
      parentPort.close();
  }
});
`;

interface WorkerHandlers {
  readonly onMessage: (message: Message) => void;
  readonly onError: (error: Error) => void;
  readonly onExit: (code: number) => void;
}

interface WorkerPort {
  readonly postMessage: (
    message: Command,
    transferList: ReadonlyArray<NodeWorkerThreads.Transferable>,
  ) => void;
  readonly ref: () => void;
  readonly unref: () => void;
}

const startNodeWorker = (source: string, handlers: WorkerHandlers): WorkerPort =>
  new NodeWorkerThreads.Worker(source, { eval: true })
    .on("message", handlers.onMessage)
    .on("error", handlers.onError)
    .on("exit", handlers.onExit);

interface WorkerGeneration {
  readonly id: number;
  readonly port: WorkerPort;
  readonly exited: Deferred.Deferred<void>;
}

interface Registration {
  readonly request: Open;
  readonly finished: Deferred.Deferred<void, PlatformError.PlatformError>;
  readonly onEvent: (message: WatchEvent) => void;
  readonly onReady: (() => void) | undefined;
  readonly onRecovery: (() => void) | undefined;
  opened: boolean;
}

export class WatchWorker extends Context.Service<
  WatchWorker,
  {
    readonly backend: (
      kind?: WatchKind,
      callbacks?: { readonly onRecovery?: () => void; readonly onOverflow?: () => void },
    ) => FileSystem.WatchBackend["Service"];
    readonly watchEntry: (
      directory: string,
      name: string,
      onReady: () => void,
      fallback: () => Stream.Stream<void, PlatformError.PlatformError>,
    ) => Stream.Stream<void, PlatformError.PlatformError>;
    readonly watchEpoch: () => number | undefined;
    readonly usingNativeWatches: () => boolean;
  }
>()("t3/fs/WatchWorker") {}

export const make = Effect.fn("WatchWorker.make")(function* (
  startWorker: (source: string, handlers: WorkerHandlers) => WorkerPort = startNodeWorker,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const registrations = new Map<number, Registration>();
  const pendingOpens = new Set<number>();
  const pendingCloses = new Set<number>();
  let worker: WorkerGeneration | undefined;
  let active: Operation | undefined;
  let watchdog: Fiber.Fiber<void> | undefined;
  let retry: Fiber.Fiber<void> | undefined;
  let stopping = false;
  let useNative = false;
  let healthy = true;
  let recoverAfterOpens = false;
  let epoch = 0;
  let nextWorkerId = 0;
  let nextRegistrationId = 0;
  let startupFailures = 0;
  let retryMs = 1_000;

  function invalidateWatches(afterOpens = false) {
    if (afterOpens) recoverAfterOpens = true;
    if (!healthy) return;
    healthy = false;
    epoch += 1;
  }

  function reconcileOpenedWatches() {
    for (const registration of registrations.values()) {
      if (registration.opened) registration.onRecovery?.();
    }
  }

  function clearOperation() {
    watchdog?.interruptUnsafe();
    watchdog = undefined;
    active = undefined;
  }

  function scheduleRetry() {
    if (registrations.size === 0) return;
    const delay = retryMs;
    retryMs = Math.min(delay * 2, 30_000);
    retry = runFork(
      Effect.sleep(delay).pipe(
        Effect.andThen(
          Effect.sync(() => {
            retry = undefined;
            dispatch();
          }),
        ),
      ),
    );
  }

  function fallBackToNative(workerGeneration: number, code: number | undefined, error: unknown) {
    useNative = true;
    invalidateWatches();
    runFork(
      Effect.logWarning("File watch worker could not start. Using native watches", {
        workerGeneration,
        code,
        error,
      }),
    );
    for (const registration of registrations.values()) {
      Deferred.doneUnsafe(registration.finished, Effect.void);
    }
    registrations.clear();
    pendingOpens.clear();
    pendingCloses.clear();
  }

  function start() {
    const id = ++nextWorkerId;
    const exited = Deferred.makeUnsafe<void>();
    let responded = false;
    let lastError: Error | undefined;
    try {
      const port = startWorker(workerSource, {
        onMessage: (message) => {
          if (stopping || worker?.id !== id) return;
          responded = true;
          startupFailures = 0;
          onMessage(message);
        },
        onError: (error) => {
          if (stopping || worker?.id !== id) return;
          lastError = error;
          invalidateWatches(true);
          if (responded) {
            runFork(Effect.logWarning("File watch worker failed", { workerGeneration: id, error }));
          }
        },
        onExit: (code) => {
          Deferred.doneUnsafe(exited, Effect.void);
          if (stopping || worker?.id !== id) return;
          worker = undefined;
          clearOperation();
          if (!responded && ++startupFailures >= STARTUP_FAILURE_LIMIT) {
            fallBackToNative(id, code, lastError);
            return;
          }
          invalidateWatches(true);
          pendingCloses.clear();
          for (const [id, registration] of registrations) {
            registration.opened = false;
            pendingOpens.add(id);
          }
          if (responded) {
            runFork(Effect.logWarning("File watch worker exited", { code, workerGeneration: id }));
          }
          if (!responded) {
            runFork(
              Effect.logDebug("File watch worker exited during startup. Retrying", {
                workerGeneration: id,
                code,
                error: lastError,
              }),
            );
          }
          scheduleRetry();
        },
      });
      worker = { id, port, exited };
    } catch (error) {
      fallBackToNative(id, undefined, error);
    }
  }

  function dispatch() {
    if (stopping || useNative || retry) return;
    if (!worker && registrations.size > 0) start();
    if (!worker) return;
    if (registrations.size > 0) worker.port.ref();
    else worker.port.unref();
    if (active) return;

    const close = pendingCloses.values().next().value;
    const open = pendingOpens.values().next().value;
    let operation: Operation | undefined;
    if (close !== undefined) {
      pendingCloses.delete(close);
      operation = { type: "close", id: close };
    } else if (open !== undefined) {
      pendingOpens.delete(open);
      operation = registrations.get(open)?.request;
    }
    if (!operation) {
      retryMs = 1_000;
      healthy = true;
      if (recoverAfterOpens) {
        recoverAfterOpens = false;
        reconcileOpenedWatches();
      }
      return;
    }

    // A close may stall the entire worker. Keep queued demand here so cancellation can remove it.
    active = operation;
    const generation = worker.id;
    watchdog = runFork(
      Effect.sleep(WATCH_READY_TIMEOUT).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            if (active !== operation || worker?.id !== generation || stopping) return Effect.void;
            invalidateWatches(operation.type === "open");
            return Effect.logWarning("File watch worker operation is slow", {
              operation: operation.type,
              workerGeneration: generation,
            });
          }),
        ),
      ),
    );
    worker.port.postMessage(operation, []);
  }

  function release(id: number) {
    const registration = registrations.get(id);
    if (!registration) return;
    registrations.delete(id);
    pendingOpens.delete(id);
    if (registration.opened) pendingCloses.add(id);
    dispatch();
  }

  function onMessage(message: Message) {
    const { id } = message;
    const registration = registrations.get(id);
    switch (message.type) {
      case "event":
        if (registration?.opened) registration.onEvent(message);
        return;
      case "opened":
      case "openFailed":
        if (active?.type !== "open" || active.id !== id) return;
        clearOperation();
        if (message.type === "opened") {
          if (registration) {
            registration.opened = true;
            registration.onReady?.();
          } else {
            pendingCloses.add(id);
          }
          dispatch();
          return;
        }
        break;
      case "closed":
        if (active?.type !== "close" || active.id !== id) return;
        clearOperation();
        // FSEvents can drop events during each rebuild. Reconcile once the queued closes drain.
        invalidateWatches();
        if (pendingCloses.size === 0) {
          if (pendingOpens.size === 0) recoverAfterOpens = false;
          reconcileOpenedWatches();
        }
        dispatch();
        return;
      case "failed":
        break;
    }
    if (registration) {
      Deferred.doneUnsafe(
        registration.finished,
        Effect.fail(
          PlatformError.systemError({
            _tag: message.error.code === "ENOENT" ? "NotFound" : "Unknown",
            module: "FileSystem",
            method: "watch",
            pathOrDescriptor: registration.request.path,
            cause: message.error.message,
          }),
        ),
      );
      release(id);
    } else {
      dispatch();
    }
  }

  yield* Effect.addFinalizer(() =>
    Effect.suspend(() => {
      stopping = true;
      clearOperation();
      retry?.interruptUnsafe();
      for (const registration of registrations.values()) {
        Deferred.doneUnsafe(registration.finished, Effect.void);
      }
      registrations.clear();
      pendingOpens.clear();
      pendingCloses.clear();
      const current = worker;
      worker = undefined;
      if (!current) return Effect.void;
      current.port.unref();
      current.port.postMessage({ type: "shutdown" }, []);
      // This bounds the finalizer wait. Node can still join a stuck worker during process exit.
      return Deferred.await(current.exited).pipe(
        Effect.timeoutOption(Duration.seconds(1)),
        Effect.asVoid,
      );
    }),
  );

  const openWatch = Effect.fnUntraced(function* (
    request: Omit<Open, "type" | "id">,
    onReady: Registration["onReady"],
    onEvent: Registration["onEvent"],
    onRecovery?: Registration["onRecovery"],
  ) {
    const finished = yield* Deferred.make<void, PlatformError.PlatformError>();
    const id = ++nextRegistrationId;
    const registration: Registration = {
      request: { ...request, type: "open", id },
      finished,
      onEvent,
      onReady,
      onRecovery,
      opened: false,
    };
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        if (stopping || useNative) {
          Deferred.doneUnsafe(finished, Effect.void);
          return;
        }
        registrations.set(id, registration);
        pendingOpens.add(id);
        dispatch();
      }),
      () => Effect.sync(() => release(id)),
    );
    return finished;
  });

  const withNativeFallback =
    <A>(fallback: () => Stream.Stream<A, PlatformError.PlatformError>) =>
    (events: Stream.Stream<A, PlatformError.PlatformError>) =>
      Stream.suspend(() =>
        useNative && !stopping
          ? fallback()
          : Stream.concat(
              events,
              Stream.suspend(() => (useNative && !stopping ? fallback() : Stream.empty)),
            ),
      );

  const classifyRename = (directory: string, filename: string) =>
    fs.stat(path.resolve(directory, filename)).pipe(
      Effect.match({
        onSuccess: (): FileSystem.WatchEvent => ({ _tag: "Create", path: filename }),
        onFailure: (): FileSystem.WatchEvent => ({ _tag: "Remove", path: filename }),
      }),
    );

  const watchCallbacks = <A>(
    request: Omit<Open, "type" | "id">,
    onReady: Registration["onReady"],
    handle: (offer: (event: A) => void, message: WatchEvent) => void,
    reopenEvent: A,
    buffer?: { readonly bufferSize: number; readonly strategy: "sliding" },
    fallback?: (onReady: () => void) => Stream.Stream<A, PlatformError.PlatformError>,
  ) =>
    Stream.callback<A, PlatformError.PlatformError>((queue) => {
      const offer = (event: A) => {
        Queue.offerUnsafe(queue, event);
      };
      let opened = false;
      const markReady = () => {
        onReady?.();
        if (opened) offer(reopenEvent);
        opened = true;
      };
      return openWatch(request, markReady, (message) => handle(offer, message)).pipe(
        Effect.flatMap(Deferred.await),
        Effect.andThen(
          Effect.suspend(() =>
            fallback && useNative && !stopping
              ? Stream.runForEach(fallback(markReady), (event) => Queue.offer(queue, event))
              : Effect.void,
          ),
        ),
        Effect.andThen(Queue.end(queue)),
      );
    }, buffer);

  return WatchWorker.of({
    watchEntry: (directory, name, onReady, fallback) =>
      watchCallbacks<void>(
        { path: directory, recursive: false, filter: { kind: "entry", name } },
        onReady,
        (offer) => offer(undefined),
        undefined,
        { bufferSize: 1, strategy: "sliding" },
      ).pipe(withNativeFallback(fallback)),
    backend: (kind, callbacks = {}) => ({
      register: (target, stat, options) => {
        // The server's default backend covers directory watches. File watches such as Git trace
        // streams still use the Node backend.
        if (!kind && stat.type !== "Directory") return Option.none();
        const directory = stat.type === "Directory" ? target : path.dirname(target);
        const recursive = options?.recursive ?? false;
        const fallback = (onReady = options?.onReady) =>
          fs
            .watch(target, { ...options, onReady })
            .pipe(Stream.provideService(FileSystem.WatchBackend, nativeBackend));
        if (!kind) {
          return Option.some(
            watchCallbacks<FileSystem.WatchEvent>(
              { path: target, recursive, filter: undefined },
              options?.onReady,
              (offer, { event, filename }) => {
                if (event === "change") {
                  offer({ _tag: "Update", path: filename });
                } else {
                  // Match NodeFileSystem: each rename stat runs independently of event delivery.
                  runFork(classifyRename(directory, filename).pipe(Effect.map(offer)));
                }
              },
              { _tag: "Update", path: target },
              undefined,
              fallback,
            ),
          );
        }
        const directoryName = stat.type === "Directory" ? path.basename(target) : undefined;
        const isWatchedDirectory = (filename: string) =>
          directoryName !== undefined &&
          (filename === directoryName || filename === target || filename === ".");
        const isRelevant = ({ event, filename }: WatchEvent) => {
          const name = path.basename(filename);
          return kind === "reftable"
            ? name === "tables.list"
            : name === "HEAD" || name === "index" || (name === "HEAD.lock" && event === "rename");
        };
        return Option.some(
          Stream.unwrap(
            Effect.gen(function* () {
              const events = yield* Queue.dropping<WatchEvent | "overflow">(WATCH_EVENT_CAPACITY);
              let discard = Deferred.makeUnsafe<void>();
              const finished = yield* openWatch(
                {
                  path: target,
                  recursive,
                  filter: { kind, directoryName },
                },
                options?.onReady,
                (message) => {
                  if (Deferred.isDoneUnsafe(discard)) return;
                  if (
                    !isRelevant(message) &&
                    !(message.event === "rename" && isWatchedDirectory(message.filename))
                  )
                    return;
                  if (Queue.offerUnsafe(events, message)) return;
                  while (Queue.sizeUnsafe(events) > 0) Queue.takeUnsafe(events);
                  Deferred.doneUnsafe(discard, Effect.void);
                  Queue.offerUnsafe(events, "overflow");
                },
                callbacks.onRecovery,
              );
              return Stream.fromEffectRepeat(Queue.take(events)).pipe(
                Stream.mapEffect(
                  (
                    message,
                  ): Effect.Effect<
                    FileSystem.WatchEvent | undefined,
                    PlatformError.PlatformError
                  > => {
                    if (message === "overflow") {
                      discard = Deferred.makeUnsafe();
                      return fs.exists(target).pipe(
                        Effect.flatMap((exists) => {
                          if (exists || kind === "reftable") callbacks.onOverflow?.();
                          if (exists) return Effect.undefined;
                          return Effect.fail(
                            PlatformError.systemError({
                              _tag: "NotFound",
                              module: "FileSystem",
                              method: "watch",
                              pathOrDescriptor: target,
                            }),
                          );
                        }),
                      );
                    }
                    const { event, filename } = message;
                    if (event === "change")
                      return Effect.succeed({ _tag: "Update", path: filename });
                    const classify = () => classifyRename(directory, filename);
                    const rename = isWatchedDirectory(filename)
                      ? fs.stat(target).pipe(
                          Effect.matchEffect({
                            onSuccess: () => (isRelevant(message) ? classify() : Effect.undefined),
                            onFailure: () =>
                              Effect.succeed<FileSystem.WatchEvent>({
                                _tag: "Remove",
                                path: target,
                              }),
                          }),
                        )
                      : classify();
                    return Effect.raceFirst(
                      rename,
                      Deferred.await(discard).pipe(Effect.as(undefined)),
                    );
                  },
                ),
                Stream.filter((event) => event !== undefined),
                Stream.interruptWhen(Deferred.await(finished)),
              );
            }),
          ).pipe(withNativeFallback(fallback)),
        );
      },
    }),
    watchEpoch: () => ((healthy || useNative) && !stopping ? epoch : undefined),
    usingNativeWatches: () => useNative,
  });
});

export const layer = Layer.effect(WatchWorker, make());
