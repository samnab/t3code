import AVFoundation

enum T3RealtimeVoiceSessionError: String, Error {
  case unavailable
  case busy
  case permissionDenied
  case notOwner
  case interrupted
  case backgroundGraceExpired
  case invalidRoute
}

/// Owns AVAudioSession for realtime voice between an explicit `prepare` and `end`.
/// Native observers close the send gate synchronously, before any JS hears about it, and
/// any genuine fault ends the owner natively; only a new `prepare` captures again.
/// Capture starts only after an explicit user action.
///
/// Owners are bound to the module instance that prepared them, so a destroyed module's
/// cleanup cannot end a replacement module's session.
final class T3RealtimeVoiceSession {
  static let shared = T3RealtimeVoiceSession()

  struct Owner: Equatable {
    let token: String
    let generation: UInt64
    let module: ObjectIdentifier
  }

  /// Input and output port identities captured when capture was armed.
  private struct Route: Equatable {
    let inputs: [String]
    let outputs: [String]

    init(_ route: AVAudioSessionRouteDescription) {
      inputs = route.inputs.map(\.uid)
      outputs = route.outputs.map(\.uid)
    }

    var isDuplex: Bool { !inputs.isEmpty && !outputs.isEmpty }
  }

  private static func isVoice(_ session: AVAudioSession) -> Bool {
    session.category == .playAndRecord && session.mode == .voiceChat
  }

  private typealias Listener = (_ reason: String, _ owner: Owner) -> Void
  private typealias Restore = (AVAudioSession.Category, AVAudioSession.Mode, AVAudioSession.CategoryOptions)

  /// One successful prepare. A fault watch acts only while its stamp is still current, so a
  /// delayed tick from an ended owner or an earlier prepare cannot touch its replacement.
  struct Incarnation: Equatable {
    let owner: Owner
    let number: UInt64
    let faults: UInt64
  }

  /// Starts `tick` repeating on the control queue and returns its cancel. Every genuine fault
  /// only bumps the device's fault count; this is what turns that into cleanup without JS.
  /// Host tests replace it with a manual scheduler.
  var startFaultWatch: (@escaping () -> Void) -> () -> Void = { tick in
    let timer = DispatchSource.makeTimerSource(queue: T3RealtimeVoiceSession.controlQueue)
    timer.schedule(deadline: .now() + .milliseconds(100), repeating: .milliseconds(100), leeway: .milliseconds(50))
    timer.setEventHandler(handler: tick)
    timer.resume()
    return { timer.cancel() }
  }
  /// Fault ticks and post-teardown release run here, never on the IO or ADM thread.
  static let controlQueue = DispatchQueue(label: "T3RealtimeVoiceSession.control")

  private let device = T3RealtimeVoiceAudioDevice.shared()
  // `lock` serializes prepare/end and is held across AVAudioSession calls, which may post
  // notifications synchronously. Observers only take `stateLock`, which never is.
  private let lock = NSLock()
  private var owner: Owner?
  private var nextGeneration: UInt64 = 1
  private var observers: [NSObjectProtocol] = []
  private var previous: Restore?
  private var incarnation: Incarnation?
  private var incarnations: UInt64 = 0
  private var cancelFaultWatch: (() -> Void)?
  private var preparedLeaseExpirations: UInt64 = 0
  // Observers capture the owner they were installed for and act only while it is still
  // `observed`, checking and revoking under `stateLock`. A callback already running for an
  // ended owner therefore cannot revoke, or speak for, its replacement.
  private let stateLock = NSLock()
  private var startupGeneration: UInt64 = 0
  private var graceExpired = false
  private var observed: Owner?
  private var authorizedRoute: Route?
  // The latest observer fault, stamped with the device fault count it produced.
  private var observerFault: (count: UInt64, reason: String)?
  // Retain ownership through audio-unit teardown and AVAudioSession deactivation.
  private var releasing = false
  private var releasingOwner: Owner?
  private var releaseIsOrphaned = false
  private var releaseNeedsRetry = false
  private var releaseCompletions: [(Bool) -> Void] = []
  private var listener: (module: ObjectIdentifier, notify: Listener)?

  /// Read by other audio-session users (video preview, dictation) so they leave voice alone,
  /// including while a release is pending: it still restores and deactivates the session.
  var ownsAudioSession: Bool { stateLock.withLock { observed != nil || releasing } }

  /// Reports native faults after the gate closes and teardown has been attempted.
  func setRevokedListener(module: AnyObject, _ notify: @escaping (String, Owner) -> Void) {
    stateLock.withLock { listener = (ObjectIdentifier(module), notify) }
  }

  func clearRevokedListener(module: AnyObject) {
    stateLock.withLock {
      if listener?.module == ObjectIdentifier(module) { listener = nil }
    }
  }

  /// Stamps Start before the permission prompt. Foregrounding never restores the stamp.
  func beginStartup() throws -> UInt64 {
    try stateLock.withLock {
      guard !graceExpired else { throw T3RealtimeVoiceSessionError.backgroundGraceExpired }
      return startupGeneration
    }
  }

  /// Starts a fresh capture lifetime and closes any previous send epoch.
  func prepare(owner token: String, module: AnyObject, startup: UInt64) throws -> Owner {
    try lock.withLock {
      guard try beginStartup() == startup else {
        throw T3RealtimeVoiceSessionError.backgroundGraceExpired
      }
      // The attempt starts here, at native lock entry, not at the JS tap; anything revoked
      // before this read belongs to the previous lifetime. The device counter covers
      // observers, IO faults and WebRTC stops. The success path below makes exactly one
      // deliberate revoke, hence +1: adding another would make every prepare fail closed.
      let revocations = device.revocationCount &+ 1
      // Faults before this read are the previous lifetime's; later ones fail this attempt.
      let faults = device.faultCount
      let leaseExpirations = device.leaseExpiryCount
      guard T3RealtimeVoiceAudioDevice.installedInWebRTCModuleOptions else {
        throw T3RealtimeVoiceSessionError.unavailable
      }
      // Arming before an ended owner's teardown finished would let that teardown dispose the
      // new lifetime's audio unit.
      guard !stateLock.withLock({ releasing }) else { throw T3RealtimeVoiceSessionError.busy }
      let moduleId = ObjectIdentifier(module)
      if let owner, owner.token != token || owner.module != moduleId {
        throw T3RealtimeVoiceSessionError.busy
      }
      // A fault the watch has not drained yet still ends its incarnation; a retry must not
      // baseline past it and inherit a dead or misrouted unit.
      if let current = incarnation, let reason = faultReason(since: current.faults) {
        endLocked(current.owner, restore: previous, reason: reason)
        throw T3RealtimeVoiceSessionError.interrupted
      }
      preparedLeaseExpirations = leaseExpirations
      guard AVAudioApplication.shared.recordPermission == .granted else {
        throw T3RealtimeVoiceSessionError.permissionDenied
      }
      let session = AVAudioSession.sharedInstance()
      // Dictation (expo-audio) records in playAndRecord with the default mode. Never take
      // the microphone from it; this also fails closed if it left that category behind.
      if owner == nil, session.category == .playAndRecord, session.mode != .voiceChat {
        throw T3RealtimeVoiceSessionError.busy
      }
      let candidate = owner ?? Owner(token: token, generation: nextGeneration, module: moduleId)
      try stateLock.withLock {
        guard !graceExpired, startupGeneration == startup else {
          throw T3RealtimeVoiceSessionError.backgroundGraceExpired
        }
        observed = candidate
        authorizedRoute = nil
      }
      stopFaultWatch()
      if owner == nil { nextGeneration += 1 }
      // A fresh capture lifetime: any open epoch closes, and the caller opens a new one.
      device.revokeCapture()
      let restore = owner == nil ? (session.category, session.mode, session.categoryOptions) : previous
      if owner == nil { observe(candidate) }
      // The old incarnation and its watch are gone, so any failure from here ends the owner
      // natively; leaving it owned would leave nothing to clean it up.
      let failed = { [self] (error: Error) -> Error in
        endLocked(candidate, restore: restore, reason: faultReason(since: faults))
        return error
      }
      do {
        try session.setCategory(.playAndRecord, mode: .voiceChat, options: [.allowBluetoothHFP])
        try session.setActive(true)
      } catch {
        throw failed(error)
      }
      let route = Route(session.currentRoute)
      guard Self.isVoice(session), route.isDuplex else {
        throw failed(T3RealtimeVoiceSessionError.invalidRoute)
      }
      stateLock.withLock { authorizedRoute = route }
      // A revocation after arming disarms the gate; re-reading the counter last reports it.
      guard device.armCapture(since: revocations), Self.isVoice(session),
        Route(session.currentRoute) == route, device.revocationCount == revocations
      else {
        throw failed(T3RealtimeVoiceSessionError.interrupted)
      }
      if owner == nil { previous = restore }
      owner = candidate
      preparedLeaseExpirations = leaseExpirations
      incarnations += 1
      let current = Incarnation(owner: candidate, number: incarnations, faults: faults)
      incarnation = current
      cancelFaultWatch = startFaultWatch { [weak self] in self?.drainFault(current) }
      return candidate
    }
  }

  /// Control queue. Ends the incarnation that faulted; it is reported once, after teardown.
  /// The gate is already closed by whoever faulted; this releases the owner, audio unit and
  /// audio session natively, whether or not JS is running. It never reopens anything.
  func drainFault(_ stamp: Incarnation) {
    lock.withLock {
      guard incarnation == stamp else { return }
      device.checkSendLease()
      guard let reason = faultReason(since: stamp.faults) else { return }
      endLocked(stamp.owner, restore: previous, reason: reason)
    }
  }

  /// Caller holds `lock`. Why the lifetime that read `faults` must end, or nil when nothing
  /// faulted since. IO and ADM faults carry no reason of their own.
  private func faultReason(since faults: UInt64) -> String? {
    guard device.faultCount != faults else { return nil }
    if device.leaseExpiryCount != preparedLeaseExpirations { return "leaseExpired" }
    let noted = stateLock.withLock { observerFault }
    if let noted, noted.count > faults { return noted.reason }
    return "audioFault"
  }

  func openGate(owner token: String, module: AnyObject, leaseSeconds: Double) throws -> UInt64 {
    try lock.withLock {
      guard let owner, owner.token == token, owner.module == ObjectIdentifier(module) else {
        throw T3RealtimeVoiceSessionError.notOwner
      }
      return device.openGate(withLeaseSeconds: leaseSeconds)
    }
  }

  func renewLease(epoch: UInt64, leaseSeconds: Double) -> Bool {
    device.renewLease(forEpoch: epoch, leaseSeconds: leaseSeconds)
  }

  func closeGate(epoch: UInt64) -> Bool {
    device.closeGate(forEpoch: epoch)
  }

  /// Ends the owner only if `module` prepared it and, when given, the token matches.
  func end(module: AnyObject, owner token: String? = nil) -> Bool {
    lock.withLock {
      guard let owner, owner.module == ObjectIdentifier(module), token == nil || owner.token == token
      else { return false }
      endLocked(owner, restore: previous, reason: nil)
      return true
    }
  }

  func moduleDestroyed(_ module: AnyObject) {
    clearRevokedListener(module: module)
    let moduleId = ObjectIdentifier(module)
    lock.withLock {
      if let owner, owner.module == moduleId {
        endLocked(owner, restore: previous, reason: nil)
      }
      if releasingOwner?.module == moduleId {
        releaseIsOrphaned = true
      }
    }
  }

  /// Confirms release only after audio-unit teardown and session deactivation.
  /// Repeated cleanup joins the pending release or retries failed deactivation.
  func endAndWait(module: AnyObject, owner token: String, completion: @escaping (Bool) -> Void) {
    let immediate: Bool? = lock.withLock {
      let moduleId = ObjectIdentifier(module)
      if let owner, owner.module == moduleId, owner.token == token {
        releaseCompletions.append(completion)
        endLocked(owner, restore: previous, reason: nil)
        return nil
      }
      if let ended = releasingOwner,
        releaseIsOrphaned || (ended.module == moduleId && ended.token == token)
      {
        releaseCompletions.append(completion)
        if releaseNeedsRetry {
          releaseNeedsRetry = false
          Self.controlQueue.async { [weak self] in self?.released(ended, reason: nil) }
        }
        return nil
      }
      return false
    }
    if let immediate { completion(immediate) }
  }

  /// The OS background task expires even when JS cannot run, including during mic-only mute.
  func backgroundGraceExpired() {
    let expiredOwner = stateLock.withLock { () -> Owner? in
      guard !graceExpired else { return nil }
      graceExpired = true
      startupGeneration &+= 1
      if observed != nil { faultLocked("backgroundGraceExpired") }
      return observed
    }
    guard let expiredOwner else { return }
    lock.withLock {
      guard owner == expiredOwner else { return }
      endLocked(expiredOwner, restore: previous, reason: "backgroundGraceExpired")
    }
  }

  func applicationDidBecomeActive() {
    stateLock.withLock { graceExpired = false }
  }

  /// Caller holds `lock`. Closes the gate now and drops ownership. The audio session is
  /// restored and deactivated, and `reason` reported for `ended`, only after the device
  /// stopped and disposed its audio unit, since IO must stop before deactivation.
  private func endLocked(_ ended: Owner, restore: Restore?, reason: String?) {
    stopFaultWatch()
    observers.forEach(NotificationCenter.default.removeObserver)
    observers = []
    stateLock.withLock {
      observed = nil
      authorizedRoute = nil
      releasing = true
    }
    owner = nil
    releasingOwner = ended
    previous = restore
    device.endCapture { [weak self] in
      Self.controlQueue.async { self?.released(ended, reason: reason) }
    }
  }

  /// Control queue, after audio-unit teardown. Prepare stays busy until deactivation succeeds.
  private func released(_ ended: Owner, reason: String?) {
    let (confirmed, completions) = lock.withLock {
      let session = AVAudioSession.sharedInstance()
      if let restore = previous {
        try? session.setCategory(restore.0, mode: restore.1, options: restore.2)
      }
      let confirmed: Bool
      do {
        try session.setActive(false, options: [.notifyOthersOnDeactivation])
        stateLock.withLock { releasing = false }
        releasingOwner = nil
        releaseIsOrphaned = false
        previous = nil
        confirmed = true
      } catch {
        releaseNeedsRetry = true
        confirmed = false
      }
      let completions = releaseCompletions
      releaseCompletions = []
      return (confirmed, completions)
    }
    for complete in completions { complete(confirmed) }
    if let reason { notify(reason, ended) }
  }

  /// Caller holds `lock`. A tick already queued finds its stamp stale and does nothing.
  private func stopFaultWatch() {
    cancelFaultWatch?()
    cancelFaultWatch = nil
    incarnation = nil
  }

  func snapshot() -> [String: Any] {
    let owner = stateLock.withLock { observed }
    return [
      "installed": T3RealtimeVoiceAudioDevice.installedInWebRTCModuleOptions,
      "adopted": device.adoptedByWebRTC,
      "owned": ownsAudioSession,
      "generation": Double(owner?.generation ?? 0),
      "armed": device.captureArmed,
      "epoch": Double(device.openEpoch),
    ]
  }

  private func observe(_ observer: Owner) {
    let center = NotificationCenter.default
    observers = [
      center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: nil) {
        [weak self] note in
        // shouldResume is a playback hint, not consent to reopen a microphone.
        guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
          AVAudioSession.InterruptionType(rawValue: raw) == .began
        else { return }
        self?.fault(observer, "interruption")
      },
      center.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: nil) {
        [weak self] note in
        let raw = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt
        let session = AVAudioSession.sharedInstance()
        let expected: Bool
        switch raw.flatMap(AVAudioSession.RouteChangeReason.init(rawValue:)) {
        case nil, .unknown?, .oldDeviceUnavailable?, .noSuitableRouteForCategory?:
          expected = false
        default:
          expected = Self.isVoice(session)
        }
        self?.routeChanged(observer, "route:\(raw ?? 0)", expected: expected, route: Route(session.currentRoute))
      },
      center.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: nil) {
        [weak self] _ in
        self?.fault(observer, "mediaServicesReset")
      },
    ]
  }

  private func routeChanged(_ observer: Owner, _ reason: String, expected: Bool, route: Route) {
    let refresh = stateLock.withLock { () -> Bool in
      guard observed == observer else { return false }
      // Any other input or output, including a newly connected headset or a speaker
      // override, stays private until the user prepares again.
      if expected, let authorized = authorizedRoute, authorized == route { return true }
      // While preparing there is no authorized route yet; prepare validates after arming.
      if expected, authorizedRoute == nil { return false }
      faultLocked(reason)
      return false
    }
    if refresh { device.notifyRouteParametersChanged() }
  }

  private func fault(_ observer: Owner, _ reason: String) {
    stateLock.withLock {
      if observed == observer { faultLocked(reason) }
    }
  }

  /// Caller holds `stateLock`. Closes the gate synchronously and raises the same native fault
  /// an IO failure does, so the watch (or a failing prepare) ends the owner and reports
  /// `reason`. The device only touches atomics here.
  private func faultLocked(_ reason: String) {
    authorizedRoute = nil
    device.faultCapture()
    observerFault = (device.faultCount, reason)
  }

  private func notify(_ reason: String, _ owner: Owner) {
    let notify = stateLock.withLock { listener?.module == owner.module ? listener?.notify : nil }
    notify?(reason, owner)
  }
}
