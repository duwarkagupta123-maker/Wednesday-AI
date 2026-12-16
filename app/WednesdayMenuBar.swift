import AVFoundation
import Carbon
import Cocoa
import Foundation
import QuartzCore
import SceneKit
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
    initialIdleSeconds: TimeInterval = 5.0,
    endOfSpeechSeconds: TimeInterval = 1.1,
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
        self.beginAudioSession(
          initialIdleSeconds: initialIdleSeconds,
          endOfSpeechSeconds: endOfSpeechSeconds
        )
      }
    }
  }

  private func beginAudioSession(initialIdleSeconds: TimeInterval, endOfSpeechSeconds: TimeInterval) {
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

    resetSilenceTimer(seconds: initialIdleSeconds)

    task = recognizer.recognitionTask(with: req) { [weak self] result, error in
      DispatchQueue.main.async {
        guard let self = self, !self.finished else { return }
        if let result = result {
          let text = result.bestTranscription.formattedString.trimmingCharacters(in: .whitespacesAndNewlines)
          if !text.isEmpty && text != self.latestTranscript {
            self.latestTranscript = text
            self.onPartial?(text)
            self.resetSilenceTimer(seconds: endOfSpeechSeconds)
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

final class WakeWordDetector {
  private let audioEngine = AVAudioEngine()
  private let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-IN")) ?? SFSpeechRecognizer()
  private var request: SFSpeechAudioBufferRecognitionRequest?
  private var task: SFSpeechRecognitionTask?
  private var recycleTimer: Timer?
  private var inlineDebounceTimer: Timer?
  private var vadIdleTimer: Timer?
  private var pendingInlineCommand = ""
  private var isListening = false
  private var isEngineRunning = false
  private var onWakeHandler: ((String) -> Void)?
  private var onSpeechInterruptHandler: (() -> Void)?
  private var interruptOnAnySpeech = false
  private var echoWords: Set<String> = []
  private var didEmitInterrupt = false
  private let wakeWords: [String]
  private let vadThreshold: Float = 0.0025
  private let preRollLock = NSLock()
  private var preRollBuffers: [AVAudioPCMBuffer] = []
  private let maxPreRollBuffers = 24

  init(wakeWords: [String] = ["hey wednesday", "ok wednesday", "okay wednesday", "wednesday", "hey jarvis", "jarvis"]) {
    self.wakeWords = wakeWords
  }

  func start(
    interruptOnAnySpeech: Bool = false,
    echoText: String = "",
    onSpeechInterrupt: (() -> Void)? = nil,
    onWake: @escaping (String) -> Void
  ) {
    stop()
    self.interruptOnAnySpeech = interruptOnAnySpeech
    self.echoWords = Set(
      echoText.lowercased()
        .components(separatedBy: CharacterSet.alphanumerics.inverted)
        .filter { !$0.isEmpty }
    )
    self.onSpeechInterruptHandler = onSpeechInterrupt
    self.onWakeHandler = onWake
    self.didEmitInterrupt = false
    isListening = true

    SFSpeechRecognizer.requestAuthorization { [weak self] status in
      DispatchQueue.main.async {
        guard let self = self, self.isListening, status == .authorized else { return }
        _ = self.ensureAudioEngineRunning()
      }
    }
  }

  func stop() {
    isListening = false
    recycleTimer?.invalidate()
    recycleTimer = nil
    inlineDebounceTimer?.invalidate()
    inlineDebounceTimer = nil
    vadIdleTimer?.invalidate()
    vadIdleTimer = nil
    pendingInlineCommand = ""
    preRollLock.lock()
    preRollBuffers.removeAll()
    preRollLock.unlock()
    cleanupAudio()
  }

  private func bufferRMS(_ buffer: AVAudioPCMBuffer) -> Float {
    guard let channelData = buffer.floatChannelData else { return 0 }
    let frameLength = Int(buffer.frameLength)
    guard frameLength > 0 else { return 0 }
    let samples = channelData[0]
    var sum: Float = 0
    for i in 0..<frameLength {
      let s = samples[i]
      sum += s * s
    }
    return sqrtf(sum / Float(frameLength))
  }

  private func ensureAudioEngineRunning() -> Bool {
    if isEngineRunning && audioEngine.isRunning {
      return true
    }
    let inputNode = audioEngine.inputNode
    let format = inputNode.outputFormat(forBus: 0)
    guard format.sampleRate > 0 && format.channelCount > 0 else { return false }
    inputNode.removeTap(onBus: 0)
    inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
      guard let self = self, self.isListening else { return }
      if let activeReq = self.request {
        activeReq.append(buffer)
      } else if let copy = self.copyBuffer(buffer) {
        self.preRollLock.lock()
        self.preRollBuffers.append(copy)
        if self.preRollBuffers.count > self.maxPreRollBuffers {
          self.preRollBuffers.removeFirst(self.preRollBuffers.count - self.maxPreRollBuffers)
        }
        self.preRollLock.unlock()
      }
      if self.bufferRMS(buffer) >= self.vadThreshold {
        DispatchQueue.main.async {
          self.onSpeechActivityDetected()
        }
      }
    }

    audioEngine.prepare()
    do {
      try audioEngine.start()
      isEngineRunning = true
      return true
    } catch {
      isEngineRunning = false
      return false
    }
  }

  private func onSpeechActivityDetected() {
    guard isListening else { return }
    resetVadIdleTimer()
    if task == nil {
      beginRecognitionTask()
    }
  }

  private func resetVadIdleTimer() {
    vadIdleTimer?.invalidate()
    vadIdleTimer = Timer.scheduledTimer(withTimeInterval: 3.5, repeats: false) { [weak self] _ in
      guard let self = self, self.isListening else { return }
      if self.pendingInlineCommand.isEmpty {
        self.finishCurrentTask()
      }
    }
  }

  private func finishCurrentTask() {
    recycleTimer?.invalidate()
    recycleTimer = nil
    vadIdleTimer?.invalidate()
    vadIdleTimer = nil
    request?.endAudio()
    request = nil
    task?.cancel()
    task = nil
  }

  private func copyBuffer(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
    guard let copy = AVAudioPCMBuffer(pcmFormat: buffer.format, frameCapacity: buffer.frameLength) else {
      return nil
    }
    copy.frameLength = buffer.frameLength
    let channels = Int(buffer.format.channelCount)
    if let src = buffer.floatChannelData, let dst = copy.floatChannelData {
      let bytes = Int(buffer.frameLength) * MemoryLayout<Float>.size
      for ch in 0..<channels {
        memcpy(dst[ch], src[ch], bytes)
      }
    }
    return copy
  }

  private func beginRecognitionTask() {
    guard isListening, let recognizer = recognizer, recognizer.isAvailable else { return }
    guard ensureAudioEngineRunning() else { return }
    finishCurrentTask()

    let req = SFSpeechAudioBufferRecognitionRequest()
    req.shouldReportPartialResults = true
    self.preRollLock.lock()
    let buffered = self.preRollBuffers
    self.preRollBuffers.removeAll()
    self.preRollLock.unlock()
    for buf in buffered {
      req.append(buf)
    }
    self.request = req
    resetVadIdleTimer()

    // Recycle Apple's ~60s speech session cleanly every 45s if continuous speech occurs
    recycleTimer = Timer.scheduledTimer(withTimeInterval: 45.0, repeats: false) { [weak self] _ in
      guard let self = self, self.isListening, self.task != nil else { return }
      self.beginRecognitionTask()
    }

    task = recognizer.recognitionTask(with: req) { [weak self] result, error in
      DispatchQueue.main.async {
        guard let self = self, self.isListening else { return }
        if let result = result {
          let text = result.bestTranscription.formattedString.trimmingCharacters(in: .whitespacesAndNewlines)
          if self.interruptOnAnySpeech {
            if let interruptCmd = self.matchAnyNonEchoInterrupt(in: text) {
              if !self.didEmitInterrupt {
                self.didEmitInterrupt = true
                self.onSpeechInterruptHandler?()
              }
              let stopOnlyWords: Set<String> = ["stop", "wait", "ruko", "bas", "cancel", "quiet", "shut up"]
              if stopOnlyWords.contains(interruptCmd.lowercased()) {
                let cb = self.onWakeHandler
                self.stop()
                cb?("")
                return
              }
              self.pendingInlineCommand = interruptCmd
              if result.isFinal {
                let cb = self.onWakeHandler
                self.stop()
                cb?(interruptCmd)
                return
              }
              self.inlineDebounceTimer?.invalidate()
              self.inlineDebounceTimer = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: false) { [weak self] _ in
                guard let self = self, self.isListening else { return }
                let finalCmd = self.pendingInlineCommand
                let cb = self.onWakeHandler
                self.stop()
                cb?(finalCmd)
              }
            }
          } else if let command = self.matchWakeWord(in: text) {
            if command.isEmpty && self.pendingInlineCommand.isEmpty {
              let cb = self.onWakeHandler
              self.stop()
              cb?("")
              return
            }
            if !command.isEmpty {
              self.pendingInlineCommand = command
              if result.isFinal {
                let cb = self.onWakeHandler
                self.stop()
                cb?(command)
                return
              }
              self.inlineDebounceTimer?.invalidate()
              self.inlineDebounceTimer = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: false) { [weak self] _ in
                guard let self = self, self.isListening else { return }
                let finalCmd = self.pendingInlineCommand
                let cb = self.onWakeHandler
                self.stop()
                cb?(finalCmd)
              }
            }
          }
          if result.isFinal {
            self.finishCurrentTask()
          }
        } else if error != nil && self.isListening {
          self.finishCurrentTask()
        }
      }
    }
  }

  private func matchAnyNonEchoInterrupt(in transcript: String) -> String? {
    let trimmed = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    let tokens = trimmed.lowercased()
      .components(separatedBy: CharacterSet.alphanumerics.inverted)
      .filter { !$0.isEmpty }
    let alwaysInterrupt: Set<String> = ["stop", "wait", "ruko", "bas", "cancel", "jarvis"]
    let hasStopWord = tokens.contains { alwaysInterrupt.contains($0) }
    let nonEchoTokens = tokens.filter { !echoWords.contains($0) }
    guard hasStopWord || !nonEchoTokens.isEmpty else { return nil }
    if let wakeCmd = matchWakeWord(in: trimmed) {
      return wakeCmd
    }
    return trimmed
  }

  private func matchWakeWord(in transcript: String) -> String? {
    let lower = transcript.lowercased()
    for wake in wakeWords {
      if let range = lower.range(of: wake) {
        let after = String(transcript[range.upperBound...])
          .trimmingCharacters(in: CharacterSet(charactersIn: " ,.:!?-"))
        return after
      }
    }
    return nil
  }

  private func cleanupAudio() {
    finishCurrentTask()
    if audioEngine.isRunning {
      audioEngine.stop()
    }
    audioEngine.inputNode.removeTap(onBus: 0)
    isEngineRunning = false
  }
}

final class LiquidHorizonOrbView: NSView {
  private let scnView: SCNView
  private let dropNode: SCNNode
  private let coreNode: SCNNode
  private let dropMaterial: SCNMaterial
  private let coreMaterial: SCNMaterial
  private var animTimer: Timer?
  private var elapsed: Float = 0
  private var targetAmp: Float = 0.14
  private var currentAmp: Float = 0.14
  private var targetSpeed: Float = 1.6
  private var currentSpeed: Float = 1.6
  private var targetWobble: Float = 0.055
  private var currentWobble: Float = 0.055

  override init(frame: NSRect) {
    scnView = SCNView(frame: NSRect(origin: .zero, size: frame.size))
    scnView.autoresizingMask = [.width, .height]
    scnView.backgroundColor = .clear
    scnView.antialiasingMode = .multisampling4X
    scnView.isPlaying = true
    scnView.rendersContinuously = true

    let scene = SCNScene()
    scnView.scene = scene

    let cameraNode = SCNNode()
    cameraNode.camera = SCNCamera()
    cameraNode.camera?.fieldOfView = 38
    cameraNode.position = SCNVector3(0, 0, 3.9)
    scene.rootNode.addChildNode(cameraNode)

    let keyLight = SCNNode()
    keyLight.light = SCNLight()
    keyLight.light?.type = .directional
    keyLight.light?.intensity = 1400
    keyLight.position = SCNVector3(-2.5, 3.5, 4.0)
    keyLight.look(at: SCNVector3(0, 0, 0))
    scene.rootNode.addChildNode(keyLight)

    // Outer flexible rich-glass water-drop shell
    let dropGeo = SCNSphere(radius: 1.0)
    dropGeo.segmentCount = 110
    dropMaterial = SCNMaterial()
    dropMaterial.lightingModel = .physicallyBased
    dropMaterial.diffuse.contents = NSColor(calibratedRed: 0.04, green: 0.06, blue: 0.12, alpha: 0.88)
    dropMaterial.metalness.contents = 0.18
    dropMaterial.roughness.contents = 0.05
    dropMaterial.clearCoat.contents = 1.0
    dropMaterial.clearCoatRoughness.contents = 0.03
    dropMaterial.transparencyMode = .aOne
    dropMaterial.blendMode = .alpha
    dropMaterial.writesToDepthBuffer = true

    let geometryShader = """
    uniform float u_time;
    uniform float u_wobble;

    vec3 p = _geometry.position.xyz;
    float d1 = sin(p.x * 2.3 + u_time * 1.7) * cos(p.y * 2.0 - u_time * 1.3);
    float d2 = sin(p.y * 3.1 + p.z * 2.5 + u_time * 2.2) * 0.5;
    float disp = (d1 + d2) * u_wobble;

    _geometry.position.xyz += _geometry.normal * disp;
    """

    let surfaceShader = """
    uniform float u_time;
    uniform float u_amp;
    uniform vec3 u_colorA;
    uniform vec3 u_colorB;

    vec3 pos = _surface.position;
    vec3 N = normalize(_surface.normal);
    vec3 V = normalize(_surface.view);
    float ndv = max(dot(N, V), 0.0);
    float fresnel = pow(1.0 - ndv, 2.2);

    float wave1 = sin(pos.x * 3.2 + u_time * 1.6) * cos(pos.z * 2.4 - u_time * 1.1);
    float wave2 = sin(pos.x * 5.2 - u_time * 2.3) * 0.42;
    float horizon = (wave1 + wave2) * u_amp - 0.05;

    float dist1 = abs(pos.y - horizon);
    float dist2 = abs(pos.y + horizon * 0.65 - 0.12);
    float ribbon1 = exp(-dist1 * 9.5);
    float ribbon2 = exp(-dist2 * 7.0) * 0.75;
    float softAura = exp(-dist1 * 2.8);

    float mixT = clamp(pos.x * 0.5 + 0.5 + sin(u_time * 0.7) * 0.2, 0.0, 1.0);
    vec3 chroma = mix(u_colorA, u_colorB, mixT);
    vec3 chromaAlt = mix(u_colorB, u_colorA, mixT);
    vec3 whiteSpec = vec3(1.0, 0.99, 0.97);

    // Glossy 3D water-drop highlight on upper-left dome
    vec3 L = normalize(vec3(-0.55, 0.75, 0.65));
    vec3 H = normalize(L + V);
    float spec = pow(max(dot(N, H), 0.0), 56.0);

    vec3 deepBase = mix(vec3(0.03, 0.05, 0.10), chroma * 0.22, 0.45);
    vec3 emission = deepBase
                  + chroma * (softAura * 1.15 + fresnel * 1.45)
                  + chromaAlt * (ribbon2 * 1.15)
                  + whiteSpec * (ribbon1 * 1.25 + spec * 1.6);

    // Rich translucent center (~0.62) -> solid glowing rim (~0.98) with soft edge feather
    float edgeFeather = smoothstep(0.0, 0.16, ndv);
    float glassAlpha = clamp((0.62 + fresnel * 0.36 + ribbon1 * 0.25) * edgeFeather, 0.0, 0.98);

    _surface.emission = vec4(emission, 1.0);
    _surface.diffuse = vec4(deepBase, glassAlpha);
    _surface.transparent = vec4(1.0, 1.0, 1.0, glassAlpha);
    """

    dropMaterial.shaderModifiers = [.geometry: geometryShader, .surface: surfaceShader]
    dropMaterial.setValue(Float(0), forKey: "u_time")
    dropMaterial.setValue(Float(0.065), forKey: "u_wobble")
    dropMaterial.setValue(Float(0.16), forKey: "u_amp")
    dropMaterial.setValue(SCNVector3(0.0, 0.85, 1.0), forKey: "u_colorA")
    dropMaterial.setValue(SCNVector3(1.0, 0.38, 0.55), forKey: "u_colorB")
    dropGeo.materials = [dropMaterial]

    dropNode = SCNNode(geometry: dropGeo)
    scene.rootNode.addChildNode(dropNode)

    // Inner suspended glowing liquid core
    let coreGeo = SCNSphere(radius: 0.54)
    coreGeo.segmentCount = 64
    coreMaterial = SCNMaterial()
    coreMaterial.lightingModel = .constant
    coreMaterial.blendMode = .add
    coreMaterial.writesToDepthBuffer = false

    let coreShader = """
    uniform float u_time;
    uniform vec3 u_colorA;
    uniform vec3 u_colorB;

    vec3 N = normalize(_surface.normal);
    vec3 V = normalize(_surface.view);
    float ndv = max(dot(N, V), 0.0);
    float coreGlow = pow(ndv, 1.5);
    float t = clamp(sin(_surface.position.y * 3.2 + u_time * 1.9) * 0.5 + 0.5, 0.0, 1.0);
    vec3 col = mix(u_colorA, u_colorB, t);
    _surface.emission = vec4(col * coreGlow * 1.75, coreGlow * 0.95);
    _surface.transparent = vec4(1.0, 1.0, 1.0, coreGlow * 0.9);
    """
    coreMaterial.shaderModifiers = [.surface: coreShader]
    coreMaterial.setValue(Float(0), forKey: "u_time")
    coreMaterial.setValue(SCNVector3(0.0, 0.85, 1.0), forKey: "u_colorA")
    coreMaterial.setValue(SCNVector3(1.0, 0.38, 0.55), forKey: "u_colorB")
    coreGeo.materials = [coreMaterial]

    coreNode = SCNNode(geometry: coreGeo)
    scene.rootNode.addChildNode(coreNode)

    super.init(frame: frame)
    wantsLayer = true
    layer = CALayer()
    layer?.backgroundColor = NSColor.clear.cgColor
    addSubview(scnView)
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  func startAnimating(for state: String) {
    stopAnimating()
    switch state {
    case "speaking":
      targetAmp = 0.26
      targetSpeed = 2.5
      targetWobble = 0.105
      setColors(SCNVector3(0.22, 0.90, 1.0), SCNVector3(1.0, 0.48, 0.38))
    case "thinking":
      targetAmp = 0.18
      targetSpeed = 3.1
      targetWobble = 0.075
      setColors(SCNVector3(0.58, 0.44, 1.0), SCNVector3(0.24, 0.90, 1.0))
    default:
      targetAmp = 0.13
      targetSpeed = 1.4
      targetWobble = 0.052
      setColors(SCNVector3(0.32, 0.86, 1.0), SCNVector3(1.0, 0.64, 0.36))
    }

    if NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
      dropMaterial.setValue(Float(0.02), forKey: "u_wobble")
      return
    }

    animTimer = Timer.scheduledTimer(withTimeInterval: 1.0 / 60.0, repeats: true) { [weak self] _ in
      guard let self = self else { return }
      self.currentAmp += (self.targetAmp - self.currentAmp) * 0.1
      self.currentSpeed += (self.targetSpeed - self.currentSpeed) * 0.1
      self.currentWobble += (self.targetWobble - self.currentWobble) * 0.1
      self.elapsed += self.currentSpeed * (1.0 / 60.0)

      self.dropMaterial.setValue(self.elapsed, forKey: "u_time")
      self.dropMaterial.setValue(self.currentAmp, forKey: "u_amp")
      self.dropMaterial.setValue(self.currentWobble, forKey: "u_wobble")
      self.coreMaterial.setValue(self.elapsed, forKey: "u_time")

      self.dropNode.eulerAngles.y = CGFloat(sin(self.elapsed * 0.35) * 0.25)
      self.coreNode.position = SCNVector3(
        sin(self.elapsed * 0.9) * 0.04,
        cos(self.elapsed * 1.1) * 0.04,
        0
      )
      let corePulse = 0.92 + sin(self.elapsed * 2.2) * (self.currentWobble * 1.2)
      self.coreNode.scale = SCNVector3(corePulse, corePulse, corePulse)
    }
  }

  private func setColors(_ a: SCNVector3, _ b: SCNVector3) {
    dropMaterial.setValue(a, forKey: "u_colorA")
    dropMaterial.setValue(b, forKey: "u_colorB")
    coreMaterial.setValue(a, forKey: "u_colorA")
    coreMaterial.setValue(b, forKey: "u_colorB")
  }

  func stopAnimating() {
    animTimer?.invalidate()
    animTimer = nil
  }
}

final class SiriOrbWindowController {
  private let panel: NSPanel
  private let container: NSView
  private let orbView: LiquidHorizonOrbView
  private let pillBg: NSVisualEffectView
  private let statusLabel: NSTextField
  private let panelWidth: CGFloat = 460
  private let orbSize: CGFloat = 124
  private let originX: CGFloat
  private let originY: CGFloat
  private var currentState: String = "idle"
  private var lastUpdatedAt: Double = 0

  init() {
    let initialHeight: CGFloat = 180
    let screenFrame = NSScreen.screens.first?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
    originX = screenFrame.midX - panelWidth / 2
    originY = screenFrame.minY + 100

    panel = NSPanel(
      contentRect: NSRect(x: originX, y: originY, width: panelWidth, height: initialHeight),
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

    container = NSView(frame: NSRect(x: 0, y: 0, width: panelWidth, height: initialHeight))

    orbView = LiquidHorizonOrbView(frame: NSRect(x: (panelWidth - orbSize) / 2, y: 48, width: orbSize, height: orbSize))

    pillBg = NSVisualEffectView(frame: NSRect(x: 16, y: 10, width: panelWidth - 32, height: 32))
    pillBg.material = .hudWindow
    pillBg.state = .active
    pillBg.wantsLayer = true
    pillBg.layer?.cornerRadius = 16
    pillBg.layer?.masksToBounds = true
    pillBg.layer?.borderWidth = 0.5
    pillBg.layer?.borderColor = NSColor.white.withAlphaComponent(0.18).cgColor

    statusLabel = NSTextField(wrappingLabelWithString: "")
    statusLabel.frame = NSRect(x: 14, y: 7, width: panelWidth - 60, height: 18)
    statusLabel.alignment = .center
    statusLabel.font = NSFont.systemFont(ofSize: 13, weight: .medium)
    statusLabel.textColor = .white
    statusLabel.usesSingleLineMode = false
    statusLabel.lineBreakMode = .byWordWrapping
    statusLabel.maximumNumberOfLines = 0
    statusLabel.preferredMaxLayoutWidth = panelWidth - 60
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

    let textWidth = panelWidth - 60
    let measured = statusLabel.sizeThatFits(NSSize(width: textWidth, height: 240))
    let labelHeight = min(220, max(18, ceil(measured.height)))
    let pillHeight = labelHeight + 16
    let totalHeight = pillHeight + 12 + orbSize + 10

    panel.setFrame(NSRect(x: originX, y: originY, width: panelWidth, height: totalHeight), display: true)
    container.frame = NSRect(x: 0, y: 0, width: panelWidth, height: totalHeight)
    pillBg.frame = NSRect(x: 16, y: 10, width: panelWidth - 32, height: pillHeight)
    statusLabel.frame = NSRect(x: 14, y: 8, width: textWidth, height: labelHeight)
    orbView.frame = NSRect(x: (panelWidth - orbSize) / 2, y: pillHeight + 16, width: orbSize, height: orbSize)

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

final class WarmTtsClient {
  private let lock = NSLock()
  private var process: Process?
  private var stdinHandle: FileHandle?
  private var stdoutHandle: FileHandle?
  private var buffer = Data()

  func warmUp(projectRoot: String, edgeBin: String?) {
    lock.lock()
    defer { lock.unlock() }
    _ = ensureWorkerLocked(projectRoot: projectRoot, edgeBin: edgeBin)
  }

  func stop() {
    lock.lock()
    defer { lock.unlock() }
    process?.terminate()
    process = nil
    stdinHandle = nil
    stdoutHandle = nil
    buffer.removeAll()
  }

  func synthesize(text: String, voice: String, rate: String, outPath: String, projectRoot: String, edgeBin: String?) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    guard ensureWorkerLocked(projectRoot: projectRoot, edgeBin: edgeBin),
          let inHandle = stdinHandle,
          let outHandle = stdoutHandle else {
      return false
    }

    let payload: [String: String] = ["text": text, "voice": voice, "rate": rate, "out": outPath]
    guard var data = try? JSONSerialization.data(withJSONObject: payload) else {
      return false
    }
    data.append(0x0A)
    inHandle.write(data)

    while true {
      let chunk = outHandle.availableData
      if chunk.isEmpty {
        process = nil
        stdinHandle = nil
        stdoutHandle = nil
        return false
      }
      buffer.append(chunk)
      if let nlIndex = buffer.firstIndex(of: 0x0A) {
        let lineData = buffer.subdata(in: 0..<nlIndex)
        buffer.removeSubrange(0...nlIndex)
        let line = String(data: lineData, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return line == "OK"
      }
    }
  }

  private func resolvePython(edgeBin: String?) -> String? {
    if let edgeBin = edgeBin,
       let content = try? String(contentsOfFile: edgeBin, encoding: .utf8),
       let firstLine = content.components(separatedBy: .newlines).first,
       firstLine.hasPrefix("#!") {
      let shebang = String(firstLine.dropFirst(2)).trimmingCharacters(in: .whitespacesAndNewlines)
      if FileManager.default.isExecutableFile(atPath: shebang) {
        return shebang
      }
    }
    for py in ["/opt/homebrew/bin/python3", "/usr/local/bin/python3", "/usr/bin/python3"] {
      if FileManager.default.isExecutableFile(atPath: py) {
        return py
      }
    }
    return nil
  }

  private func ensureWorkerLocked(projectRoot: String, edgeBin: String?) -> Bool {
    if let p = process, p.isRunning {
      return true
    }
    let workerScript = "\(projectRoot)/scripts/tts-worker.py"
    guard FileManager.default.fileExists(atPath: workerScript),
          let py = resolvePython(edgeBin: edgeBin) else {
      return false
    }
    let p = Process()
    p.launchPath = py
    p.arguments = [workerScript]
    let inPipe = Pipe()
    let outPipe = Pipe()
    p.standardInput = inPipe
    p.standardOutput = outPipe
    p.standardError = FileHandle.nullDevice
    do {
      try p.run()
      process = p
      stdinHandle = inPipe.fileHandleForWriting
      stdoutHandle = outPipe.fileHandleForReading
      buffer.removeAll()
      return true
    } catch {
      return false
    }
  }
}

final class WednesdayMenuBarApp: NSObject, NSApplicationDelegate {
  private var statusItem: NSStatusItem!
  private var orbController: SiriOrbWindowController!
  private var commandBar: CommandBarController!
  private let speechListener = LiveSpeechListener()
  private let wakeDetector = WakeWordDetector()
  private let bargeInDetector = WakeWordDetector(wakeWords: ["hey jarvis", "jarvis", "hey wednesday", "wednesday", "stop", "wait", "ruko", "bas", "cancel"])
  private let warmTts = WarmTtsClient()
  private var wakeToggleItem: NSMenuItem!
  private var wakeEnabled = true
  private var pollTimer: Timer?
  private var spaceHotKeyRef: EventHotKeyRef?
  private var micHotKeyRef: EventHotKeyRef?
  private var isManualOrbActive = false
  private var isVoiceBusy = false
  private var isInterrupted = false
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
      if let icon = NSImage(systemSymbolName: "waveform.circle.fill", accessibilityDescription: "Wednesday AI Assistant") {
        icon.isTemplate = true
        button.image = icon
        button.title = ""
      } else {
        button.title = "W"
      }
      button.setAccessibilityLabel("Wednesday AI Assistant")
      button.toolTip = "Wednesday — ⌥+M to speak, ⌥+Space to type, ⌥+W for Wake Word"
    }

    let menu = NSMenu()
    menu.addItem(makeItem("Speak Command (⌥+M)", action: #selector(triggerVoiceCommand), key: "m"))
    menu.addItem(makeItem("Type Command (⌥+Space)", action: #selector(toggleCommandBar), key: " "))
    wakeToggleItem = makeItem("Wake Word (Jarvis / Wednesday)", action: #selector(toggleWakeWord), key: "w")
    wakeToggleItem.state = .on
    menu.addItem(wakeToggleItem)
    menu.addItem(makeItem("Preview Orb", action: #selector(previewOrb), key: "o"))
    menu.addItem(NSMenuItem.separator())
    menu.addItem(makeItem("Cancel / Stop Speaking", action: #selector(stopAll), key: "x"))
    menu.addItem(makeItem("Quit Wednesday", action: #selector(quitApp), key: "q"))

    statusItem.menu = menu
    registerHotKeys()
    DispatchQueue.global(qos: .utility).async { [weak self] in
      guard let self = self else { return }
      self.warmTts.warmUp(projectRoot: self.projectRoot, edgeBin: self.resolveEdgeTtsBinary())
    }
    resumeWakeWordIfNeeded()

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

  private func resumeWakeWordIfNeeded() {
    guard wakeEnabled, !isVoiceBusy, !isManualOrbActive, !commandBar.isVisible else { return }
    wakeDetector.start { [weak self] afterWake in
      guard let self = self, !self.isVoiceBusy else { return }
      self.pausePlayingMedia()
      if afterWake.isEmpty {
        self.isVoiceBusy = true
        self.isManualOrbActive = true
        self.orbController.apply(state: "listening", text: "Go ahead...")
        DispatchQueue.global(qos: .userInitiated).async {
          let sayTask = Process()
          sayTask.launchPath = "/usr/bin/say"
          sayTask.arguments = ["-v", "Rishi", "-r", "182", "Yes, go ahead."]
          self.activeSayProcess = sayTask
          try? sayTask.run()
          sayTask.waitUntilExit()
          self.activeSayProcess = nil
          DispatchQueue.main.async {
            if self.isVoiceBusy {
              self.listenLiveAndRun()
            }
          }
        }
      } else {
        self.executeCommand(afterWake, allowFollowUp: true)
      }
    }
  }

  @objc private func toggleWakeWord() {
    wakeEnabled.toggle()
    wakeToggleItem.state = wakeEnabled ? .on : .off
    if wakeEnabled {
      resumeWakeWordIfNeeded()
    } else {
      wakeDetector.stop()
    }
  }

  private func cancelCurrentActivity() {
    bargeInDetector.stop()
    speechListener.stop(deliverResult: false)
    activeProcess?.terminate()
    activeProcess = nil
    activeSayProcess?.terminate()
    activeSayProcess = nil
    isVoiceBusy = false
    isManualOrbActive = false
    isInterrupted = false
    orbController.apply(state: "idle", text: "")
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
      self.resumeWakeWordIfNeeded()
    }
  }

  @objc func toggleCommandBar() {
    wakeDetector.stop()
    if isVoiceBusy {
      cancelCurrentActivity()
    }
    if !commandBar.isVisible {
      pausePlayingMedia()
    }
    commandBar.toggle()
  }

  @objc func triggerVoiceCommand() {
    wakeDetector.stop()
    bargeInDetector.stop()
    if isVoiceBusy {
      isInterrupted = true
      activeProcess?.terminate()
      activeProcess = nil
      activeSayProcess?.terminate()
      activeSayProcess = nil
      pausePlayingMedia()
      listenLiveAndRun()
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
      initialIdleSeconds: 5.0,
      endOfSpeechSeconds: 0.55,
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
      task.arguments = ["-c", "cd '\(self.projectRoot)' && node src/cli.mjs --gui-confirm '\(escaped)'"]
      var env = ProcessInfo.processInfo.environment
      env["PATH"] = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
      task.environment = env

      let outPipe = Pipe()
      let errPipe = Pipe()
      task.standardOutput = outPipe
      task.standardError = errPipe
      self.activeProcess = task
      try? task.run()
      task.waitUntilExit()

      let wasCancelled = !self.isVoiceBusy
      self.activeProcess = nil
      if wasCancelled {
        return
      }

      let rawOut = String(data: outPipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
      let rawErr = String(data: errPipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
      let replyText = self.sanitizeReplyText(stdout: rawOut, stderr: rawErr, exitCode: task.terminationStatus)

      self.speakAndShow(replyText, allowFollowUp: allowFollowUp)
    }
  }

  private func sanitizeReplyText(stdout: String, stderr: String, exitCode: Int32) -> String {
    let trimmedOut = stdout
      .replacingOccurrences(of: "[OK] ", with: "")
      .trimmingCharacters(in: .whitespacesAndNewlines)

    if trimmedOut.hasPrefix("[ERR]") || (trimmedOut.isEmpty && exitCode != 0) {
      let errBody = trimmedOut.replacingOccurrences(of: "[ERR] ", with: "")
        .components(separatedBy: .newlines)
        .first?
        .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      let rawErrLine = stderr.components(separatedBy: .newlines).first?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      let chosen = errBody.isEmpty ? rawErrLine : errBody
      if chosen.isEmpty || chosen.count > 120 || chosen.contains("Error:") || chosen.contains("HTTP ") || chosen.contains("{") {
        return "Sorry, I couldn't complete that right now."
      }
      return chosen
    }

    if trimmedOut.isEmpty {
      return "Done."
    }
    return trimmedOut
  }

  private func containsDevanagari(_ text: String) -> Bool {
    for scalar in text.unicodeScalars {
      if scalar.value >= 0x0900 && scalar.value <= 0x097F {
        return true
      }
    }
    return false
  }

  private func resolveEdgeTtsBinary() -> String? {
    let candidates = [
      "\(NSHomeDirectory())/Library/Python/3.15/bin/edge-tts",
      "\(NSHomeDirectory())/Library/Python/3.14/bin/edge-tts",
      "\(NSHomeDirectory())/Library/Python/3.13/bin/edge-tts",
      "/opt/homebrew/bin/edge-tts",
      "/usr/local/bin/edge-tts"
    ]
    for path in candidates where FileManager.default.isExecutableFile(atPath: path) {
      return path
    }
    return nil
  }

  private func muteSpeakingForInterrupt() {
    DispatchQueue.main.async {
      guard self.isVoiceBusy else { return }
      self.isInterrupted = true
      self.activeSayProcess?.terminate()
      self.activeSayProcess = nil
      self.orbController.apply(state: "listening", text: "Listening...")
    }
  }

  private func interruptSpeakingAndListen(inlineCommand: String) {
    DispatchQueue.main.async {
      guard self.isVoiceBusy else { return }
      self.isInterrupted = true
      self.bargeInDetector.stop()
      self.activeSayProcess?.terminate()
      self.activeSayProcess = nil
      let trimmed = inlineCommand.trimmingCharacters(in: .whitespacesAndNewlines)
      if !trimmed.isEmpty {
        self.executeCommand(trimmed, allowFollowUp: true)
      } else {
        self.listenLiveAndRun()
      }
    }
  }

  private func speakAndShow(_ replyText: String, allowFollowUp: Bool) {
    let spoken = replyText
      .replacingOccurrences(of: "&quot;", with: "\"")
      .replacingOccurrences(of: "&#39;", with: "'")
      .replacingOccurrences(of: "&amp;", with: "&")
      .replacingOccurrences(of: "`", with: "")
      .replacingOccurrences(of: "*", with: "")
      .replacingOccurrences(of: "\r", with: " ")
      .replacingOccurrences(of: "\n", with: ". ")
      .trimmingCharacters(in: .whitespacesAndNewlines)

    isInterrupted = false
    DispatchQueue.main.async {
      self.orbController.apply(state: "speaking", text: spoken)
      self.bargeInDetector.start(
        interruptOnAnySpeech: false,
        onWake: { [weak self] afterWake in
          self?.interruptSpeakingAndListen(inlineCommand: afterWake)
        }
      )
    }

    let voiceName = ProcessInfo.processInfo.environment["WEDNESDAY_VOICE"] ?? "Rishi"
    let defaultNeural = containsDevanagari(spoken) ? "hi-IN-MadhurNeural" : "en-IN-PrabhatNeural"
    let neuralVoice = ProcessInfo.processInfo.environment["WEDNESDAY_NEURAL_VOICE"] ?? defaultNeural
    let tmpMp3 = "/tmp/wednesday-say-\(Int(Date().timeIntervalSince1970 * 1000)).mp3"

    var playedNeural = false
    if ProcessInfo.processInfo.environment["WEDNESDAY_TTS"] != "system" {
      let edgeBin = resolveEdgeTtsBinary()
      var synthOk = warmTts.synthesize(
        text: spoken,
        voice: neuralVoice,
        rate: "+12%",
        outPath: tmpMp3,
        projectRoot: projectRoot,
        edgeBin: edgeBin
      )

      if !synthOk, let edgeBin = edgeBin, self.isVoiceBusy && !self.isInterrupted {
        let ttsTask = Process()
        ttsTask.launchPath = edgeBin
        ttsTask.arguments = [
          "--voice=\(neuralVoice)",
          "--rate=+12%",
          "--text=\(spoken)",
          "--write-media=\(tmpMp3)"
        ]
        ttsTask.standardOutput = FileHandle.nullDevice
        ttsTask.standardError = FileHandle.nullDevice
        self.activeSayProcess = ttsTask
        try? ttsTask.run()
        ttsTask.waitUntilExit()
        synthOk = ttsTask.terminationStatus == 0
      }

      if synthOk && self.isVoiceBusy && !self.isInterrupted && FileManager.default.fileExists(atPath: tmpMp3) {
        let playTask = Process()
        playTask.launchPath = "/usr/bin/afplay"
        playTask.arguments = [tmpMp3]
        self.activeSayProcess = playTask
        try? playTask.run()
        playTask.waitUntilExit()
        playedNeural = true
      }
      try? FileManager.default.removeItem(atPath: tmpMp3)
    }

    if !playedNeural && self.isVoiceBusy && !self.isInterrupted {
      let sayTask = Process()
      sayTask.launchPath = "/usr/bin/say"
      sayTask.arguments = ["-v", voiceName, "-r", "188", spoken]
      self.activeSayProcess = sayTask
      try? sayTask.run()
      sayTask.waitUntilExit()
    }

    self.activeSayProcess = nil

    DispatchQueue.main.async {
      self.bargeInDetector.stop()
      if self.isInterrupted {
        self.isInterrupted = false
        return
      }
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
    task.arguments = ["-lc", "pkill -x rec; pkill -x whisper-cli; pkill -x say; pkill -x afplay; rm -f /tmp/wednesday-say-*.mp3"]
    try? task.run()
  }

  @objc private func quitApp() {
    wakeDetector.stop()
    cancelCurrentActivity()
    NSApplication.shared.terminate(nil)
  }

  func applicationWillTerminate(_ notification: Notification) {
    wakeDetector.stop()
    cancelCurrentActivity()
  }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = WednesdayMenuBarApp()
app.delegate = delegate
app.run()
