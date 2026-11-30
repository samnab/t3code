import ExpoModulesCore
import UIKit

public final class T3BackgroundGraceSubscriber: ExpoAppDelegateSubscriber {
  private var task = UIBackgroundTaskIdentifier.invalid

  public func applicationWillResignActive(_ application: UIApplication) {
    guard task == .invalid else { return }
    task = application.beginBackgroundTask(withName: "T3 connection grace") { [weak self] in
      T3RealtimeVoiceSession.shared.backgroundGraceExpired()
      self?.endTask(application)
    }
    if task == .invalid {
      T3RealtimeVoiceSession.shared.backgroundGraceExpired()
    }
  }

  public func applicationDidBecomeActive(_ application: UIApplication) {
    endTask(application)
    T3RealtimeVoiceSession.shared.applicationDidBecomeActive()
  }

  private func endTask(_ application: UIApplication) {
    guard task != .invalid else { return }
    application.endBackgroundTask(task)
    task = .invalid
  }
}
