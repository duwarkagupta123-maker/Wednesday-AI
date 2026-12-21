import ApplicationServices
import Carbon
import Cocoa
import CoreGraphics
import Foundation

// Standalone read-only diagnostic event tap logger.
// NOT compiled into Lucky.app.
// Logs ONLY safe event metadata (never keycodes, characters, or typed text).

private struct TapContext {
  var tapPort: CFMachPort?
  var runLoop: CFRunLoop?
}

private func nowMs() -> Int64 {
  Int64(Date().timeIntervalSince1970 * 1000.0)
}

private func emitJson(_ obj: [String: Any]) {
  guard var data = try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys]) else {
    return
  }
  data.append(0x0A)
  FileHandle.standardOutput.write(data)
}

private func eventTypeName(_ type: CGEventType) -> String {
  switch type {
  case .leftMouseDown: return "leftMouseDown"
  case .leftMouseUp: return "leftMouseUp"
  case .rightMouseDown: return "rightMouseDown"
  case .rightMouseUp: return "rightMouseUp"
  case .otherMouseDown: return "otherMouseDown"
  case .otherMouseUp: return "otherMouseUp"
  case .mouseMoved: return "mouseMoved"
  case .leftMouseDragged: return "leftMouseDragged"
  case .rightMouseDragged: return "rightMouseDragged"
  case .otherMouseDragged: return "otherMouseDragged"
  case .scrollWheel: return "scrollWheel"
  case .keyDown: return "keyDown"
  case .keyUp: return "keyUp"
  case .flagsChanged: return "flagsChanged"
  case .tapDisabledByTimeout: return "tapDisabledByTimeout"
  case .tapDisabledByUserInput: return "tapDisabledByUserInput"
  default: return "other(\(type.rawValue))"
  }
}

private let tapCallback: CGEventTapCallBack = { _, type, event, userInfo in
  let ctx = userInfo?.assumingMemoryBound(to: TapContext.self)
  if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
    emitJson([
      "kind": "tap_status",
      "tsMs": nowMs(),
      "eventType": eventTypeName(type),
      "secureInputEnabled": IsSecureEventInputEnabled()
    ])
    if type == .tapDisabledByTimeout, let port = ctx?.pointee.tapPort {
      CGEvent.tapEnable(tap: port, enable: true)
    }
    return Unmanaged.passUnretained(event)
  }

  let userData = event.getIntegerValueField(.eventSourceUserData)
  let sourcePid = event.getIntegerValueField(.eventSourceUnixProcessID)
  let deltaX = event.getIntegerValueField(.mouseEventDeltaX)
  let deltaY = event.getIntegerValueField(.mouseEventDeltaY)
  let flagsHex = String(format: "0x%llx", event.flags.rawValue)

  var payload: [String: Any] = [
    "kind": "event",
    "tsMs": nowMs(),
    "eventType": eventTypeName(type),
    "userDataHex": String(format: "0x%llx", UInt64(bitPattern: userData)),
    "sourcePid": sourcePid,
    "deltaX": deltaX,
    "deltaY": deltaY,
    "flagsHex": flagsHex,
    "secureInputEnabled": IsSecureEventInputEnabled()
  ]

  if type == .scrollWheel {
    payload["scrollDeltaAxis1"] = event.getIntegerValueField(.scrollWheelEventDeltaAxis1)
    payload["scrollDeltaAxis2"] = event.getIntegerValueField(.scrollWheelEventDeltaAxis2)
    payload["scrollPointDeltaAxis1"] = event.getIntegerValueField(.scrollWheelEventPointDeltaAxis1)
    payload["scrollPointDeltaAxis2"] = event.getIntegerValueField(.scrollWheelEventPointDeltaAxis2)
    payload["scrollPhase"] = event.getIntegerValueField(.scrollWheelEventScrollPhase)
    payload["scrollMomentumPhase"] = event.getIntegerValueField(.scrollWheelEventMomentumPhase)
  }

  // Strictly metadata only: keycodes, Unicode strings, and typed characters are never read or logged.
  emitJson(payload)
  return Unmanaged.passUnretained(event)
}

func runDiagnostics() {
  let args = CommandLine.arguments
  let secureInput = IsSecureEventInputEnabled()
  let axTrusted = AXIsProcessTrusted()
  let listenAccess = CGPreflightListenEventAccess()
  let postAccess = CGPreflightPostEventAccess()

  if args.contains("--check-secure-input") {
    emitJson([
      "kind": "status",
      "tsMs": nowMs(),
      "selfPid": ProcessInfo.processInfo.processIdentifier,
      "secureInputEnabled": secureInput,
      "axTrusted": axTrusted,
      "listenEventAccess": listenAccess,
      "postEventAccess": postAccess
    ])
    exit(0)
  }

  let tapLocation: CGEventTapLocation = args.contains("--tap=hid") ? .cghidEventTap : .cgSessionEventTap
  let durationSec = Double(args.first { $0.hasPrefix("--duration=") }?.dropFirst("--duration=".count) ?? "")

  let maskList: [CGEventType] = [
    .leftMouseDown,
    .leftMouseUp,
    .rightMouseDown,
    .rightMouseUp,
    .otherMouseDown,
    .otherMouseUp,
    .mouseMoved,
    .leftMouseDragged,
    .rightMouseDragged,
    .otherMouseDragged,
    .scrollWheel,
    .keyDown,
    .keyUp,
    .flagsChanged
  ]
  let eventMask = maskList.reduce(CGEventMask(0)) { acc, t in
    acc | (CGEventMask(1) << t.rawValue)
  }

  emitJson([
    "kind": "startup",
    "tsMs": nowMs(),
    "selfPid": ProcessInfo.processInfo.processIdentifier,
    "tapLocation": args.contains("--tap=hid") ? "kCGHIDEventTap" : "kCGSessionEventTap",
    "secureInputEnabled": secureInput,
    "axTrusted": axTrusted,
    "listenEventAccess": listenAccess,
    "postEventAccess": postAccess
  ])

  let ctxPtr = UnsafeMutablePointer<TapContext>.allocate(capacity: 1)
  ctxPtr.initialize(to: TapContext(tapPort: nil, runLoop: nil))

  guard let tapPort = CGEvent.tapCreate(
    tap: tapLocation,
    place: .headInsertEventTap,
    options: .listenOnly,
    eventsOfInterest: eventMask,
    callback: tapCallback,
    userInfo: ctxPtr
  ) else {
    emitJson([
      "kind": "error",
      "tsMs": nowMs(),
      "error": "CGEventTapCreate returned nil (missing Input Monitoring or Accessibility trust).",
      "axTrusted": axTrusted,
      "listenEventAccess": listenAccess,
      "secureInputEnabled": secureInput
    ])
    ctxPtr.deallocate()
    exit(1)
  }

  ctxPtr.pointee.tapPort = tapPort
  guard let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tapPort, 0) else {
    emitJson(["kind": "error", "tsMs": nowMs(), "error": "Failed to create CFRunLoopSource."])
    ctxPtr.deallocate()
    exit(1)
  }

  signal(SIGINT, SIG_IGN)
  signal(SIGTERM, SIG_IGN)

  let ready = DispatchSemaphore(value: 0)
  Thread {
    let rl = CFRunLoopGetCurrent()
    ctxPtr.pointee.runLoop = rl
    CFRunLoopAddSource(rl, source, .commonModes)
    CGEvent.tapEnable(tap: tapPort, enable: true)
    emitJson([
      "kind": "tap_ready",
      "tsMs": nowMs(),
      "enabled": CGEvent.tapIsEnabled(tap: tapPort)
    ])
    ready.signal()
    CFRunLoopRun()
  }.start()

  ready.wait()

  let stopAll: () -> Void = {
    if let port = ctxPtr.pointee.tapPort {
      CGEvent.tapEnable(tap: port, enable: false)
    }
    if let rl = ctxPtr.pointee.runLoop {
      CFRunLoopStop(rl)
    }
    emitJson(["kind": "stopped", "tsMs": nowMs()])
    exit(0)
  }

  let intSrc = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
  intSrc.setEventHandler(handler: stopAll)
  intSrc.resume()

  let termSrc = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
  termSrc.setEventHandler(handler: stopAll)
  termSrc.resume()

  if let sec = durationSec, sec > 0 {
    DispatchQueue.main.asyncAfter(deadline: .now() + sec, execute: stopAll)
  }

  dispatchMain()
}

runDiagnostics()
