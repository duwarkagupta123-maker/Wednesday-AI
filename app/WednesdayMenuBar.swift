import AVFoundation
import Carbon
import Cocoa
import Foundation
import QuartzCore
import Speech

private struct OrbStatePayload: Decodable {
  let state: String
  let text: String?
  let updatedAt: Double?
}

final class KeyablePanel: NSPanel {
  override var canBecomeKey: Bool { true }
  override var canBecomeMain: Bool { true }
}

final class LiveSpeechListener {
  private let audioEngine = AVAudioEngine()
  private let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-IN")) ?? SFSpeechRecognizer()
  private var request: SFSpeechAudioBufferRecognitionRequest?
  private var task: SFSpeechRecognitionTask?
  private var silenceTimer: Timer?
  private var latestTranscript = ""
  private var finished = false
  private var onPartial: ((String) -> Void)?
  private var onComplete: ((String, Bool) -> Void)?

  func start(
    timeoutSeconds: TimeInterval = 5.0,
    onPartial: @escaping (String) -> Void,
    onComplete: @escaping (String, Bool) -> Void
  ) {
    stop(deliverResult: false)
    self.onPartial = onPartial
    self.onComplete = onComplete
    self.latestTranscript = ""
    self.finished = false

    let authStatus = SFSpeechRecognizer.authorizationStatus()
    if authStatus == .denied || authStatus == .restricted {
      self.finishNow("", fallbackNeeded: true)
      return
    }

    SFSpeechRecognizer.requestAuthorization { [weak self] status in
      DispatchQueue.main.async {
        guard let self = self, !self.finished else { return }
        if status != .authorized {
          self.finishNow("", fallbackNeeded: true)
          return
        }
        self.beginAudioSession(timeoutSeconds: timeoutSeconds)
      }
    }
  }

  private func beginAudioSession(timeoutSeconds: TimeInterval) {
    guard let recognizer = recognizer, recognizer.isAvailable else {
      finishNow("", fallbackNeeded: true)
      return
    }

    let req = SFSpeechAudioBufferRecognitionRequest()
    req.shouldReportPartialResults = true
    self.request = req

    let inputNode = audioEngine.inputNode
    let format = inputNode.outputFormat(forBus: 0)
    guard format.sampleRate > 0 && format.channelCount > 0 else {
      finishNow("", fallbackNeeded: true)
      return
    }
    inputNode.removeTap(onBus: 0)
    inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
      req.append(buffer)
    }

    audioEngine.prepare()
    do {
      try audioEngine.start()
    } catch {
      finishNow("", fallbackNeeded: true)
      return
    }

    resetSilenceTimer(seconds: timeoutSeconds)

    task = recognizer.recognitionTask(with: req) { [weak self] result, error in
      DispatchQueue.main.async {
        guard let self = self, !self.finished else { return }
        if let result = result {
          let text = result.bestTranscription.formattedString.trimmingCharacters(in: .whitespacesAndNewlines)
          if !text.isEmpty && text != self.latestTranscript {
            self.latestTranscript = text
            self.onPartial?(text)
            self.resetSilenceTimer(seconds: timeoutSeconds)
          }
          if result.isFinal {
            self.finishNow(self.latestTranscript, fallbackNeeded: false)
          }
        } else if error != nil {
          let needsFallback = self.latestTranscript.isEmpty
          self.finishNow(self.latestTranscript, fallbackNeeded: needsFallback)
        }
      }
    }
  }

  private func resetSilenceTimer(seconds: TimeInterval) {
    silenceTimer?.invalidate()
    silenceTimer = Timer.scheduledTimer(withTimeInterval: seconds, repeats: false) { [weak self] _ in
      guard let self = self else { return }
      self.finishNow(self.latestTranscript, fallbackNeeded: false)
    }
  }

  func stop(deliverResult: Bool = false) {
    if deliverResult {
      finishNow(latestTranscript, fallbackNeeded: false)
      return
    }
    finished = true
    cleanupAudio()
  }

  private func finishNow(_ text: String, fallbackNeeded: Bool) {
    if finished {
      return
    }
    finished = true
    cleanupAudio()
    let cb = onComplete
    onComplete = nil
    onPartial = nil
    cb?(text, fallbackNeeded)
  }

  private func cleanupAudio() {
    silenceTimer?.invalidate()
    silenceTimer = nil
    if audioEngine.isRunning {
      audioEngine.stop()
    }
    audioEngine.inputNode.removeTap(onBus: 0)
    request?.endAudio()
    request = nil
    task?.cancel()
    task = nil
  }
}

final class LiquidHorizonOrbView: NSView {
  private let orbSize: CGFloat
  private let sphereLayer = CAGradientLayer()
  private let horizonGlowLayer = CAGradientLayer()
  private let horizonMask = CAGradientLayer()
  private let rimLayer = CAGradientLayer()
  private var animTimer: Timer?
  private var phase: CGFloat = 0
  private var speed: CGFloat = 0.08
  private var baseCenterY: CGFloat = 0.45

  override init(frame: NSRect) {
    self.orbSize = frame.width
    super.init(frame: frame)
    wantsLayer = true

    let root = CALayer()
    root.frame = bounds
    root.cornerRadius = orbSize / 2
    root.masksToBounds = false
    root.shadowColor = NSColor(calibratedRed: 0.35, green: 0.78, blue: 1.0, alpha: 0.65).cgColor
    root.shadowOpacity = 0.75
    root.shadowRadius = 24
    root.shadowOffset = .zero
    layer = root

    let clip = CALayer()
    clip.frame = bounds
    clip.cornerRadius = orbSize / 2
    clip.masksToBounds = true
    root.addSublayer(clip)

    sphereLayer.frame = bounds
    sphereLayer.type = .radial
    sphereLayer.startPoint = CGPoint(x: 0.5, y: 0.68)
    sphereLayer.endPoint = CGPoint(x: 1.0, y: 1.0)
    sphereLayer.colors = [
      NSColor(calibratedRed: 0.16, green: 0.20, blue: 0.28, alpha: 0.94).cgColor,
      NSColor(calibratedRed: 0.05, green: 0.07, blue: 0.11, alpha: 0.98).cgColor,
      NSColor(calibratedRed: 0.02, green: 0.02, blue: 0.04, alpha: 1.0).cgColor
    ]
    clip.addSublayer(sphereLayer)

    horizonGlowLayer.frame = bounds
    horizonGlowLayer.startPoint = CGPoint(x: 0.0, y: 0.5)
    horizonGlowLayer.endPoint = CGPoint(x: 1.0, y: 0.5)
    horizonGlowLayer.colors = [
      NSColor(calibratedRed: 1.0, green: 0.58, blue: 0.32, alpha: 0.95).cgColor,
      NSColor(calibratedRed: 1.0, green: 0.97, blue: 0.94, alpha: 1.0).cgColor,
      NSColor(calibratedRed: 0.28, green: 0.82, blue: 1.0, alpha: 0.95).cgColor
    ]

    horizonMask.frame = bounds
    horizonMask.startPoint = CGPoint(x: 0.5, y: 0.0)
    horizonMask.endPoint = CGPoint(x: 0.5, y: 1.0)
    horizonMask.colors = [
      NSColor.clear.cgColor,
      NSColor.white.withAlphaComponent(0.35).cgColor,
      NSColor.white.cgColor,
      NSColor.white.withAlphaComponent(0.25).cgColor,
      NSColor.clear.cgColor
    ]
    horizonMask.locations = [0.05, 0.28, 0.46, 0.62, 0.82]
    horizonGlowLayer.mask = horizonMask
    clip.addSublayer(horizonGlowLayer)

    rimLayer.frame = bounds
    rimLayer.colors = [
      NSColor.white.withAlphaComponent(0.28).cgColor,
      NSColor.clear.cgColor,
      NSColor(calibratedRed: 0.45, green: 0.82, blue: 1.0, alpha: 0.16).cgColor
    ]
    rimLayer.startPoint = CGPoint(x: 0.5, y: 1.0)
    rimLayer.endPoint = CGPoint(x: 0.5, y: 0.0)
    clip.addSublayer(rimLayer)
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  func startAnimating(for state: String) {
    stopAnimating()
    switch state {
    case "speaking":
      speed = 0.16
      baseCenterY = 0.48
      layer?.shadowColor = NSColor(calibratedRed: 0.32, green: 0.86, blue: 1.0, alpha: 0.85).cgColor
      horizonGlowLayer.colors = [
        NSColor(calibratedRed: 0.25, green: 0.88, blue: 1.0, alpha: 0.95).cgColor,
        NSColor.white.cgColor,
        NSColor(calibratedRed: 1.0, green: 0.55, blue: 0.35, alpha: 0.95).cgColor
      ]
    case "thinking":
      speed = 0.22
      baseCenterY = 0.46
      layer?.shadowColor = NSColor(calibratedRed: 0.62, green: 0.48, blue: 1.0, alpha: 0.85).cgColor
      horizonGlowLayer.colors = [
        NSColor(calibratedRed: 0.58, green: 0.45, blue: 1.0, alpha: 0.95).cgColor,
        NSColor.white.cgColor,
        NSColor(calibratedRed: 0.25, green: 0.86, blue: 1.0, alpha: 0.95).cgColor
      ]
    default:
      speed = 0.08
      baseCenterY = 0.44
      layer?.shadowColor = NSColor(calibratedRed: 1.0, green: 0.68, blue: 0.42, alpha: 0.7).cgColor
      horizonGlowLayer.colors = [
        NSColor(calibratedRed: 1.0, green: 0.58, blue: 0.32, alpha: 0.92).cgColor,
        NSColor(calibratedRed: 1.0, green: 0.97, blue: 0.94, alpha: 0.98).cgColor,
        NSColor(calibratedRed: 0.28, green: 0.82, blue: 1.0, alpha: 0.92).cgColor
      ]
    }

    if NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
      return
    }

    animTimer = Timer.scheduledTimer(withTimeInterval: 1.0 / 30.0, repeats: true) { [weak self] _ in
      guard let self = self else { return }
      self.phase += self.speed
      let shift = sin(self.phase) * 0.06
      let c = self.baseCenterY + shift
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      self.horizonMask.locations = [
        0.04,
        NSNumber(value: Double(c - 0.16)),
        NSNumber(value: Double(c)),
        NSNumber(value: Double(c + 0.14)),
        0.86
      ]
      CATransaction.commit()
    }
  }

  func stopAnimating() {
    animTimer?.invalidate()
    animTimer = nil
  }
}

final class SiriOrbWindowController {
  private let panel: NSPanel
  private let orbView: LiquidHorizonOrbView
  private let pillBg: NSVisualEffectView
  private let statusLabel: NSTextField
  private var currentState: String = "idle"
  private var lastUpdatedAt: Double = 0

  init() {
    let width: CGFloat = 420
    let height: CGFloat = 175
    let screenFrame = NSScreen.screens.first?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
    let originX = screenFrame.midX - width / 2
    let originY = screenFrame.minY + 110

    panel = NSPanel(
      contentRect: NSRect(x: originX, y: originY, width: width, height: height),
      styleMask: [.borderless, .nonactivatingPanel],
      backing: .buffered,
      defer: false
    )
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = false
    panel.level = .statusBar
    panel.ignoresMouseEvents = true
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]

    let container = NSView(frame: NSRect(x: 0, y: 0, width: width, height: height))

    let orbSize: CGFloat = 84
    orbView = LiquidHorizonOrbView(frame: NSRect(x: (width - orbSize) / 2, y: 58, width: orbSize, height: orbSize))

    pillBg = NSVisualEffectView(frame: NSRect(x: 24, y: 12, width: width - 48, height: 30))
    pillBg.material = .hudWindow
    pillBg.state = .active
    pillBg.wantsLayer = true
    pillBg.layer?.cornerRadius = 15
    pillBg.layer?.masksToBounds = true
    pillBg.layer?.borderWidth = 0.5
    pillBg.layer?.borderColor = NSColor.white.withAlphaComponent(0.18).cgColor

    statusLabel = NSTextField(labelWithString: "")
    statusLabel.frame = NSRect(x: 12, y: 6, width: width - 72, height: 18)
    statusLabel.alignment = .center
    statusLabel.font = NSFont.systemFont(ofSize: 12.5, weight: .medium)
    statusLabel.textColor = .white
    statusLabel.lineBreakMode = .byTruncatingHead
    pillBg.addSubview(statusLabel)

    container.addSubview(orbView)
    container.addSubview(pillBg)
    panel.contentView = container
    panel.orderOut(nil)
  }

  func updateFromStateFile(_ path: String = "/tmp/wednesday-orb-state.json") {
    guard let data = try? Data(contentsOf: URL(fileURLWithPath: path)),
          let payload = try? JSONDecoder().decode(OrbStatePayload.self, from: data) else {
      return
    }
    let ts = payload.updatedAt ?? 0
    if payload.state == currentState && ts == lastUpdatedAt {
      return
    }
    lastUpdatedAt = ts
    apply(state: payload.state, text: payload.text ?? "")
  }

  func apply(state: String, text: String) {
    if state == "idle" {
      currentState = state
      orbView.stopAnimating()
      panel.orderOut(nil)
      return
    }

    let display = text.isEmpty ? state.capitalized : text
    statusLabel.stringValue = display
    let needsRestart = currentState != state || !panel.isVisible
    currentState = state
    panel.alphaValue = 1
    panel.orderFrontRegardless()
    if needsRestart {
      orbView.startAnimating(for: state)
    }
  }
}

final class CommandBarController: NSObject, NSTextFieldDelegate, NSWindowDelegate {
  private let panel: KeyablePanel
  private let inputField: NSTextField
  private let micButton: NSButton
  private let onSubmit: (String) -> Void
  private let onMic: () -> Void
  private let onCancel: () -> Void
  private var isSubmitting = false

  init(onSubmit: @escaping (String) -> Void, onMic: @escaping () -> Void, onCancel: @escaping () -> Void) {
    self.onSubmit = onSubmit
    self.onMic = onMic
    self.onCancel = onCancel

    let width: CGFloat = 540
    let height: CGFloat = 52
    let screenFrame = NSScreen.screens.first?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
    let originX = screenFrame.midX - width / 2
    let originY = screenFrame.minY + 48

    panel = KeyablePanel(
      contentRect: NSRect(x: originX, y: originY, width: width, height: height),
      styleMask: [.borderless],
      backing: .buffered,
      defer: false
    )
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = true
    panel.level = .floating
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]

    let visual = NSVisualEffectView(frame: NSRect(x: 0, y: 0, width: width, height: height))
    visual.material = .hudWindow
    visual.state = .active
    visual.wantsLayer = true
    visual.layer?.cornerRadius = 16
    visual.layer?.masksToBounds = true
    visual.layer?.borderWidth = 0.8
    visual.layer?.borderColor = NSColor.white.withAlphaComponent(0.20).cgColor

    inputField = NSTextField(frame: NSRect(x: 16, y: 11, width: width - 70, height: 28))
    inputField.isBordered = false
    inputField.drawsBackground = false
    inputField.focusRingType = .none
    inputField.font = NSFont.systemFont(ofSize: 15, weight: .medium)
    inputField.textColor = .white
    inputField.placeholderString = "Type command (Enter) or click 🎙️ / press ⌥+M..."
    inputField.setAccessibilityLabel("Wednesday Command Input")

    micButton = NSButton(frame: NSRect(x: width - 46, y: 8, width: 36, height: 36))
    micButton.title = "🎙️"
    micButton.bezelStyle = .circular
    micButton.isBordered = false
    micButton.font = NSFont.systemFont(ofSize: 17)
    micButton.setAccessibilityLabel("Speak Command")

    visual.addSubview(inputField)
    visual.addSubview(micButton)
    panel.contentView = visual

    super.init()
    micButton.target = self
    micButton.action = #selector(handleMicClick)
    panel.delegate = self
    inputField.delegate = self
    panel.orderOut(nil)
  }

  var isVisible: Bool { panel.isVisible }

  func toggle() {
    if panel.isVisible {
      hide()
      onCancel()
    } else {
      show()
    }
  }

  func show() {
    isSubmitting = false
    inputField.stringValue = ""
    NSApp.activate(ignoringOtherApps: true)
    panel.makeKeyAndOrderFront(nil)
    panel.makeFirstResponder(inputField)
  }

  func hide() {
    panel.orderOut(nil)
  }

  @objc private func handleMicClick() {
    isSubmitting = true
    hide()
    onMic()
  }

  func windowDidResignKey(_ notification: Notification) {
    if !isSubmitting && panel.isVisible {
      hide()
      onCancel()
    }
  }

  func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
    if commandSelector == #selector(NSResponder.insertNewline(_:)) {
      let text = inputField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
      isSubmitting = true
      hide()
      if !text.isEmpty {
        onSubmit(text)
      } else {
        onCancel()
      }
      return true
    }
    if commandSelector == #selector(NSResponder.cancelOperation(_:)) {
      hide()
      onCancel()
      return true
    }
    return false
  }
}

private weak var globalAppDelegate: WednesdayMenuBarApp?

private func hotKeyHandler(
  nextHandler: EventHandlerCallRef?,
  theEvent: EventRef?,
  userData: UnsafeMutableRawPointer?
) -> OSStatus {
  let hkID = UnsafeMutablePointer<EventHotKeyID>.allocate(capacity: 1)
  defer { hkID.deallocate() }
  if let event = theEvent {
    GetEventParameter(
      event,
      EventParamName(kEventParamDirectObject),
      EventParamType(typeEventHotKeyID),
      nil,
      MemoryLayout<EventHotKeyID>.size,
      nil,
      hkID
    )
  }
  let id = hkID.pointee.id
  DispatchQueue.main.async {
    if id == 2 {
      globalAppDelegate?.triggerVoiceCommand()
    } else {
      globalAppDelegate?.toggleCommandBar()
    }
  }
  return noErr
}

final class WednesdayMenuBarApp: NSObject, NSApplicationDelegate {
  private var statusItem: NSStatusItem!
  private var orbController: SiriOrbWindowController!
  private var commandBar: CommandBarController!
  private let speechListener = LiveSpeechListener()
  private var pollTimer: Timer?
  private var spaceHotKeyRef: EventHotKeyRef?
  private var micHotKeyRef: EventHotKeyRef?
  private var isManualOrbActive = false
  private var isVoiceBusy = false
  private var activeProcess: Process?
  private var activeSayProcess: Process?
  private lazy var projectRoot: String = resolveProjectRoot()

  func applicationDidFinishLaunching(_ notification: Notification) {
    globalAppDelegate = self
    orbController = SiriOrbWindowController()
    commandBar = CommandBarController(
      onSubmit: { [weak self] text in
        self?.executeCommand(text, allowFollowUp: false)
      },
      onMic: { [weak self] in
        self?.triggerVoiceCommand()
      },
      onCancel: { [weak self] in
        self?.cancelCurrentActivity()
      }
    )

    statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    if let button = statusItem.button {
      button.title = "🎙️ W"
      button.setAccessibilityLabel("Wednesday AI Assistant")
      button.toolTip = "Wednesday — ⌥+M to speak, ⌥+Space to type"
    }

    let menu = NSMenu()
    menu.addItem(makeItem("Speak Command (⌥+M)", action: #selector(triggerVoiceCommand), key: "m"))
    menu.addItem(makeItem("Type Command (⌥+Space)", action: #selector(toggleCommandBar), key: " "))
    menu.addItem(makeItem("Preview Orb", action: #selector(previewOrb), key: "o"))
    menu.addItem(NSMenuItem.separator())
    menu.addItem(makeItem("Cancel / Stop Speaking", action: #selector(stopAll), key: "x"))
    menu.addItem(makeItem("Quit Wednesday", action: #selector(quitApp), key: "q"))

    statusItem.menu = menu
    registerHotKeys()

    NSEvent.addGlobalMonitorForEvents(matching: .keyDown) { [weak self] event in
      if event.keyCode == 53 && (self?.isManualOrbActive == true || self?.isVoiceBusy == true) {
        DispatchQueue.main.async {
          self?.cancelCurrentActivity()
        }
      }
    }

    pollTimer = Timer.scheduledTimer(withTimeInterval: 0.15, repeats: true) { [weak self] _ in
      guard let self = self, !self.commandBar.isVisible, !self.isManualOrbActive else { return }
      self.orbController.updateFromStateFile()
    }
  }

  private func registerHotKeys() {
    var eventType = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
    InstallEventHandler(GetApplicationEventTarget(), hotKeyHandler, 1, &eventType, nil, nil)

    let spaceID = EventHotKeyID(signature: 0x5745444E, id: 1)
    RegisterEventHotKey(UInt32(kVK_Space), UInt32(optionKey), spaceID, GetApplicationEventTarget(), 0, &spaceHotKeyRef)

    let micID = EventHotKeyID(signature: 0x5745444E, id: 2)
    RegisterEventHotKey(UInt32(kVK_ANSI_M), UInt32(optionKey), micID, GetApplicationEventTarget(), 0, &micHotKeyRef)
  }

  private func cancelCurrentActivity() {
    speechListener.stop(deliverResult: false)
    activeProcess?.terminate()
    activeProcess = nil
    activeSayProcess?.terminate()
    activeSayProcess = nil
    isVoiceBusy = false
    isManualOrbActive = false
    orbController.apply(state: "idle", text: "")
  }

  @objc func toggleCommandBar() {
    if isVoiceBusy {
      cancelCurrentActivity()
    }
    if !commandBar.isVisible {
      pausePlayingMedia()
    }
    commandBar.toggle()
  }

  @objc func triggerVoiceCommand() {
    if isVoiceBusy {
      cancelCurrentActivity()
      return
    }
    pausePlayingMedia()
    listenLiveAndRun()
  }

  private func pausePlayingMedia() {
    DispatchQueue.global(qos: .userInitiated).async {
      let script = [
        "if application \"Spotify\" is running then",
        "  tell application \"Spotify\" to if player state is playing then pause",
        "end if",
        "if application \"Music\" is running then",
        "  tell application \"Music\" to if player state is playing then pause",
        "end if"
      ].joined(separator: "\n")
      let task = Process()
      task.launchPath = "/usr/bin/osascript"
      task.arguments = ["-e", script]
      try? task.run()
    }
  }

  private func listenLiveAndRun() {
    isVoiceBusy = true
    isManualOrbActive = true
    commandBar.hide()
    orbController.apply(state: "listening", text: "Listening...")

    speechListener.start(
      timeoutSeconds: 5.0,
      onPartial: { [weak self] partial in
        self?.orbController.apply(state: "listening", text: partial)
      },
      onComplete: { [weak self] finalText, fallbackNeeded in
        guard let self = self, self.isVoiceBusy else { return }
        if fallbackNeeded {
          self.listenWithWhisperFallback()
          return
        }
        let trimmed = finalText.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
          self.cancelCurrentActivity()
          return
        }
        self.executeCommand(trimmed, allowFollowUp: true)
      }
    )
  }

  private func listenWithWhisperFallback() {
    orbController.apply(state: "listening", text: "Listening (Mic)...")
    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      guard let self = self else { return }
      let task = Process()
      task.launchPath = "/bin/zsh"
      task.arguments = ["-lc", "cd '\(self.projectRoot)' && node src/cli.mjs --voice"]
      var env = ProcessInfo.processInfo.environment
      env["PATH"] = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
      task.environment = env

      let pipe = Pipe()
      task.standardOutput = pipe
      task.standardError = pipe
      self.activeProcess = task
      try? task.run()
      task.waitUntilExit()

      let wasCancelled = !self.isVoiceBusy
      self.activeProcess = nil
      if wasCancelled {
        return
      }

      let rawOut = String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
      let lines = rawOut
        .components(separatedBy: .newlines)
        .filter { !$0.hasPrefix("[whisper]") && !$0.hasPrefix("[dictation]") && !$0.hasPrefix("[INFO]") }
        .joined(separator: " ")
        .replacingOccurrences(of: "[OK] ", with: "")
        .replacingOccurrences(of: "[ERR] ", with: "")
        .trimmingCharacters(in: .whitespacesAndNewlines)

      if lines.isEmpty {
        DispatchQueue.main.async {
          self.cancelCurrentActivity()
        }
        return
      }

      self.speakAndShow(lines, allowFollowUp: true)
    }
  }

  private func executeCommand(_ text: String, allowFollowUp: Bool) {
    isVoiceBusy = true
    isManualOrbActive = true
    orbController.apply(state: "thinking", text: text)

    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      guard let self = self else { return }
      let escaped = text.replacingOccurrences(of: "'", with: "'\\''")
      let task = Process()
      task.launchPath = "/bin/zsh"
      task.arguments = ["-lc", "cd '\(self.projectRoot)' && node src/cli.mjs '\(escaped)'"]
      var env = ProcessInfo.processInfo.environment
      env["PATH"] = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
      task.environment = env

      let pipe = Pipe()
      task.standardOutput = pipe
      task.standardError = pipe
      self.activeProcess = task
      try? task.run()
      task.waitUntilExit()

      let wasCancelled = !self.isVoiceBusy
      self.activeProcess = nil
      if wasCancelled {
        return
      }

      let rawOut = String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
      let cleanOut = rawOut
        .replacingOccurrences(of: "[OK] ", with: "")
        .replacingOccurrences(of: "[ERR] ", with: "")
        .trimmingCharacters(in: .whitespacesAndNewlines)
      let replyText = cleanOut.isEmpty ? "Done." : cleanOut

      self.speakAndShow(replyText, allowFollowUp: allowFollowUp)
    }
  }

  private func speakAndShow(_ replyText: String, allowFollowUp: Bool) {
    DispatchQueue.main.async {
      self.orbController.apply(state: "speaking", text: replyText)
    }

    let sayTask = Process()
    sayTask.launchPath = "/usr/bin/say"
    sayTask.arguments = [replyText]
    self.activeSayProcess = sayTask
    try? sayTask.run()
    sayTask.waitUntilExit()
    self.activeSayProcess = nil

    DispatchQueue.main.async {
      if !self.isVoiceBusy {
        return
      }
      if allowFollowUp {
        self.listenLiveAndRun()
      } else {
        self.cancelCurrentActivity()
      }
    }
  }

  private func makeItem(_ title: String, action: Selector, key: String) -> NSMenuItem {
    let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
    item.target = self
    return item
  }

  private func resolveProjectRoot() -> String {
    if let envRoot = ProcessInfo.processInfo.environment["WEDNESDAY_ROOT"], !envRoot.isEmpty {
      return envRoot
    }
    let bundleParent = URL(fileURLWithPath: Bundle.main.bundlePath).deletingLastPathComponent().path
    if FileManager.default.fileExists(atPath: "\(bundleParent)/src/cli.mjs") {
      return bundleParent
    }
    return "\(NSHomeDirectory())/Downloads/Wednesday"
  }

  @objc private func previewOrb() {
    cancelCurrentActivity()
    isManualOrbActive = true
    orbController.apply(state: "listening", text: "Listening...")
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
      self.orbController.apply(state: "thinking", text: "Thinking...")
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 3.0) {
      self.orbController.apply(state: "speaking", text: "Wednesday ready!")
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 4.5) {
      self.cancelCurrentActivity()
    }
  }

  @objc private func stopAll() {
    cancelCurrentActivity()
    let task = Process()
    task.launchPath = "/bin/zsh"
    task.arguments = ["-lc", "pkill -x rec; pkill -x whisper-cli; pkill -x say"]
    try? task.run()
  }

  @objc private func quitApp() {
    cancelCurrentActivity()
    NSApplication.shared.terminate(nil)
  }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = WednesdayMenuBarApp()
app.delegate = delegate
app.run()
