import ApplicationServices
import AVFoundation
import Carbon
import Cocoa
import CoreMedia
import CoreVideo
import Darwin
import Foundation
import QuartzCore
import ScreenCaptureKit
import Security
import Speech
import Synchronization
import WebKit

@_silgen_name("flock")
private func posixFlock(_ fd: Int32, _ operation: Int32) -> Int32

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
  private var taskGeneration: UInt64 = 0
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

  init(wakeWords: [String] = ["hey lucky", "ok lucky", "okay lucky", "lucky", "hey wednesday", "ok wednesday", "okay wednesday", "wednesday", "hey jarvis", "ok jarvis", "okay jarvis", "jarvis"]) {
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
    self.pendingInlineCommand = ""
    isListening = true

    let authStatus = SFSpeechRecognizer.authorizationStatus()
    if authStatus == .authorized {
      if ensureAudioEngineRunning(), interruptOnAnySpeech, task == nil {
        beginRecognitionTask()
      }
      return
    }
    guard authStatus == .notDetermined else { return }

    SFSpeechRecognizer.requestAuthorization { [weak self] status in
      DispatchQueue.main.async {
        guard let self = self, self.isListening, status == .authorized else { return }
        if self.ensureAudioEngineRunning(), self.interruptOnAnySpeech, self.task == nil {
          self.beginRecognitionTask()
        }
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
      audioEngine.stop()
      audioEngine.reset()
      inputNode.removeTap(onBus: 0)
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
    vadIdleTimer = nil
    guard !interruptOnAnySpeech else { return }
    vadIdleTimer = Timer.scheduledTimer(withTimeInterval: 3.5, repeats: false) { [weak self] _ in
      guard let self = self, self.isListening else { return }
      if self.pendingInlineCommand.isEmpty {
        self.finishCurrentTask()
      }
    }
  }

  private func finishCurrentTask() {
    taskGeneration &+= 1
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
    taskGeneration &+= 1
    let taskGen = taskGeneration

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
        guard let self = self, self.isListening, self.taskGeneration == taskGen else { return }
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
              let vadDelay = max(0.9, min(3.0, (Double(ProcessInfo.processInfo.environment["LUCKY_VAD_SILENCE_MS"] ?? ProcessInfo.processInfo.environment["WEDNESDAY_VAD_SILENCE_MS"] ?? "") ?? 1200.0) / 1000.0))
              self.inlineDebounceTimer = Timer.scheduledTimer(withTimeInterval: vadDelay, repeats: false) { [weak self] _ in
                guard let self = self, self.isListening else { return }
                let finalCmd = self.pendingInlineCommand
                let cb = self.onWakeHandler
                self.stop()
                cb?(finalCmd)
              }
            }
          } else if let command = self.matchWakeWord(in: text) {
            if command.isEmpty && self.pendingInlineCommand.isEmpty {
              if result.isFinal {
                let cb = self.onWakeHandler
                self.stop()
                cb?("")
                return
              }
              if self.inlineDebounceTimer == nil {
                self.inlineDebounceTimer = Timer.scheduledTimer(withTimeInterval: 0.4, repeats: false) { [weak self] _ in
                  guard let self = self, self.isListening, self.taskGeneration == taskGen, self.pendingInlineCommand.isEmpty else { return }
                  let cb = self.onWakeHandler
                  self.stop()
                  cb?("")
                }
              }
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
              let vadDelay = max(0.9, min(3.0, (Double(ProcessInfo.processInfo.environment["LUCKY_VAD_SILENCE_MS"] ?? ProcessInfo.processInfo.environment["WEDNESDAY_VAD_SILENCE_MS"] ?? "") ?? 1200.0) / 1000.0))
              self.inlineDebounceTimer = Timer.scheduledTimer(withTimeInterval: vadDelay, repeats: false) { [weak self] _ in
                guard let self = self, self.isListening, self.taskGeneration == taskGen else { return }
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
    let alwaysInterrupt: Set<String> = ["stop", "wait", "ruko", "bas", "cancel", "lucky", "wednesday", "jarvis"]
    let hasStopWord = tokens.contains { alwaysInterrupt.contains($0) }
    let nonEchoTokens = tokens.filter { !echoWords.contains($0) && $0.count >= 3 }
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

final class AuraBlobWebView: NSView, WKNavigationDelegate {
  private let webView: WKWebView
  private var isLoaded = false
  private var pendingState = "thinking"
  private var pendingPaused = true

  override init(frame: NSRect) {
    let config = WKWebViewConfiguration()
    webView = WKWebView(frame: NSRect(origin: .zero, size: frame.size), configuration: config)
    webView.autoresizingMask = [.width, .height]
    webView.setValue(false, forKey: "drawsBackground")

    super.init(frame: frame)
    wantsLayer = true
    layer = CALayer()
    layer?.backgroundColor = NSColor.clear.cgColor

    webView.navigationDelegate = self
    addSubview(webView)
    webView.loadHTMLString(Self.orbHTML, baseURL: nil)
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    isLoaded = true
    applyJS(state: pendingState, paused: pendingPaused)
  }

  func startAnimating(for state: String) {
    pendingState = state
    pendingPaused = false
    if isLoaded {
      applyJS(state: state, paused: false)
    }
  }

  func stopAnimating() {
    pendingPaused = true
    if isLoaded {
      applyJS(state: pendingState, paused: true)
    }
  }

  private func applyJS(state: String, paused: Bool) {
    let safeState = state.replacingOccurrences(of: "'", with: "")
    let js = "if (window.updateAuraBlob) { window.updateAuraBlob('\(safeState)', \(paused ? "true" : "false")); }"
    webView.evaluateJavaScript(js, completionHandler: nil)
  }

  private static let orbHTML = """
  <!doctype html>
  <html>
  <head>
  <meta charset="utf-8">
  <style>
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: transparent;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    canvas {
      width: 100%;
      height: 100%;
      display: block;
    }
  </style>
  </head>
  <body>
    <canvas id="canvas"></canvas>
    <script>
      const rates = { idle: 0.35, listening: 0.95, thinking: 1.45, speaking: 1.65 };
      const palettes = {
        idle:      { core: '#3b82f6', mid: '#6366f1', aura: '#38bdf8', intensity: 1.0 },
        listening: { core: '#2563eb', mid: '#06b6d4', aura: '#7dd3fc', intensity: 1.18 },
        thinking:  { core: '#7c3aed', mid: '#3b82f6', aura: '#c084fc', intensity: 1.15 },
        speaking:  { core: '#8b5cf6', mid: '#ec4899', aura: '#67e8f9', intensity: 1.25 }
      };

      const VERTEX = `#version 300 es
      void main() {
        vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
        gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
      }`;

      const FRAGMENT = `#version 300 es
      precision highp float;
      uniform float time;
      uniform vec2 resolution;
      uniform vec3 colCore;
      uniform vec3 colMid;
      uniform vec3 colAura;
      uniform vec4 motion; // x=energy, y=listening, z=thinking, w=speaking
      uniform float intensity;
      out vec4 fragColor;

      float hash(vec3 p) {
        p = fract(p * 0.3183099 + 0.1);
        p *= 17.0;
        return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
      }

      float noise3(vec3 x) {
        vec3 i = floor(x);
        vec3 f = fract(x);
        f = f * f * (3.0 - 2.0 * f);
        return mix(
          mix(mix(hash(i + vec3(0,0,0)), hash(i + vec3(1,0,0)), f.x),
              mix(hash(i + vec3(0,1,0)), hash(i + vec3(1,1,0)), f.x), f.y),
          mix(mix(hash(i + vec3(0,0,1)), hash(i + vec3(1,0,1)), f.x),
              mix(hash(i + vec3(0,1,1)), hash(i + vec3(1,1,1)), f.x), f.y),
          f.z
        );
      }

      float fbm(vec3 p) {
        float v = 0.0;
        float a = 0.5;
        for (int i = 0; i < 3; i++) {
          v += a * noise3(p);
          p = p * 2.03 + vec3(1.7, 9.2, 4.3);
          a *= 0.5;
        }
        return v;
      }

      float mapBlob(vec3 p) {
        float energy = motion.x, listen = motion.y, think = motion.z, speak = motion.w;
        float t = time;
        float n1 = fbm(p * 1.45 + vec3(t * 0.55, -t * 0.42, t * 0.38));
        float n2 = sin(p.x * 3.1 + t * 2.1) * cos(p.y * 2.7 - t * 1.7) * sin(p.z * 2.9 + t * 1.9);
        float amp = 0.08 + 0.045 * listen + 0.07 * think + (0.06 + 0.11 * energy) * speak;
        float radius = 0.68 + 0.025 * listen + 0.055 * energy;
        return length(p) - radius - (n1 - 0.5) * amp * 1.8 - n2 * amp * 0.35;
      }

      vec3 calcNormal(vec3 p) {
        vec2 e = vec2(0.004, 0.0);
        return normalize(vec3(
          mapBlob(p + e.xyy) - mapBlob(p - e.xyy),
          mapBlob(p + e.yxy) - mapBlob(p - e.yxy),
          mapBlob(p + e.yyx) - mapBlob(p - e.yyx)
        ));
      }

      void main() {
        vec2 uv = (gl_FragCoord.xy * 2.0 - resolution) / min(resolution.x, resolution.y);
        float radial = length(uv);
        if (radial > 1.0) {
          fragColor = vec4(0.0);
          return;
        }

        float energy = motion.x, listen = motion.y, think = motion.z, speak = motion.w;
        float t = time;

        // Shifting outer aura behind/around the 3D blob
        float angle = atan(uv.y, uv.x);
        float auraWave = sin(angle * 3.0 + t * 1.7) * 0.06 + cos(angle * 5.0 - t * 2.3) * 0.035;
        float auraNoise = fbm(vec3(uv * 2.2, t * 0.45));
        float auraDist = max(0.0, radial - (0.48 + auraWave + 0.05 * energy));
        float auraGlow = exp(-auraDist * (5.8 - 1.4 * listen - 1.2 * energy)) * (0.65 + 0.45 * auraNoise);
        float edgeFade = 1.0 - smoothstep(0.76, 0.99, radial);
        vec3 auraShift = mix(colAura, colMid, 0.5 + 0.5 * sin(angle * 2.0 - t * 1.3 + auraNoise * 3.0));
        vec3 bgAura = auraShift * auraGlow * edgeFade * 0.95;

        // Raymarch the 3D organic blob
        vec3 ro = vec3(0.0, 0.0, 2.25);
        vec3 rd = normalize(vec3(uv, -1.65));
        float dist = 0.0;
        float hit = 0.0;
        float minD = 10.0;
        for (int i = 0; i < 28; i++) {
          vec3 p = ro + rd * dist;
          float d = mapBlob(p);
          minD = min(minD, d);
          if (d < 0.003) {
            hit = 1.0;
            break;
          }
          if (dist > 3.5) break;
          dist += d * 0.78;
        }

        vec3 col = bgAura;
        float alpha = clamp(auraGlow * edgeFade * 0.85, 0.0, 1.0);

        if (hit > 0.5) {
          vec3 p = ro + rd * dist;
          vec3 n = calcNormal(p);
          vec3 v = -rd;
          float ndv = max(dot(n, v), 0.0);
          float fresnel = pow(1.0 - ndv, 2.4);

          float swirl = fbm(p * 2.1 + vec3(-t * 0.6, t * 0.5, t * 0.4));
          vec3 innerCol = mix(colCore, colMid, smoothstep(0.25, 0.78, swirl + 0.25 * p.y));
          innerCol = mix(innerCol, colAura, fresnel * 0.75);

          vec3 lightDir = normalize(vec3(-0.55, 0.72, 0.68));
          vec3 halfVec = normalize(lightDir + v);
          float diff = max(dot(n, lightDir), 0.0);
          float spec = pow(max(dot(n, halfVec), 0.0), 42.0);
          float sss = pow(1.0 - ndv, 1.4) * 0.65;

          vec3 blobCol = innerCol * (0.48 + 0.68 * diff + sss);
          blobCol += colAura * fresnel * (0.9 + 0.4 * energy);
          blobCol += vec3(1.0, 0.98, 1.0) * spec * 0.72;

          col = mix(bgAura, blobCol, 0.94);
          alpha = clamp(max(alpha, 0.95), 0.0, 1.0);
        } else {
          // Soft inner bloom just outside the 3D surface
          float rimBloom = exp(-max(0.0, minD) * 14.0) * edgeFade;
          col += mix(colMid, colAura, 0.6) * rimBloom * 0.65;
          alpha = clamp(alpha + rimBloom * 0.45, 0.0, 1.0);
        }

        col = pow(max(col, vec3(0.0)), vec3(1.0 / max(0.2, intensity)));
        fragColor = vec4(clamp(col, 0.0, 1.0) * alpha, alpha);
      }`;

      const el = document.getElementById('canvas');
      const gl = el.getContext('webgl2', { antialias: false, depth: false, alpha: true, premultipliedAlpha: true });
      const media = window.matchMedia('(prefers-reduced-motion: reduce)');

      const opts = { state: 'thinking', core: '#7c3aed', mid: '#3b82f6', aura: '#c084fc', intensity: 1.15, paused: false };
      let frame = 0, previous = 0, time = 0;
      let velocity = rates.thinking, listening = 0, thinking = 1, speaking = 0, energy = 0;
      let curCore = [0.49, 0.23, 0.93], curMid = [0.23, 0.51, 0.96], curAura = [0.75, 0.52, 0.99];
      let program = null, uniforms = {};

      function hexToRgb(hex) {
        const raw = hex.replace('#', '');
        const n = parseInt(raw, 16);
        return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
      }

      function lerp3(cur, target, k) {
        cur[0] += (target[0] - cur[0]) * k;
        cur[1] += (target[1] - cur[1]) * k;
        cur[2] += (target[2] - cur[2]) * k;
      }

      function createProgram() {
        const p = gl.createProgram();
        const attach = (type, src) => {
          const s = gl.createShader(type);
          gl.shaderSource(s, src);
          gl.compileShader(s);
          gl.attachShader(p, s);
          gl.deleteShader(s);
        };
        attach(gl.VERTEX_SHADER, VERTEX);
        attach(gl.FRAGMENT_SHADER, FRAGMENT);
        gl.linkProgram(p);
        gl.useProgram(p);
        return p;
      }

      function paint(now) {
        frame = 0;
        if (!program) return;
        const still = media.matches || opts.paused;
        const dt = previous ? Math.min(0.05, (now - previous) / 1000) : 0.016;
        const k = still ? 1 : 1 - Math.exp(-dt * 6.5);
        previous = now;

        velocity += ((rates[opts.state] ?? rates.thinking) - velocity) * k;
        listening += (Number(opts.state === 'listening') - listening) * k;
        thinking += (Number(opts.state === 'thinking') - thinking) * k;
        speaking += (Number(opts.state === 'speaking') - speaking) * k;

        lerp3(curCore, hexToRgb(opts.core), k);
        lerp3(curMid, hexToRgb(opts.mid), k);
        lerp3(curAura, hexToRgb(opts.aura), k);

        const speech = 0.2 + 0.72 * Math.abs(Math.sin(7.5 * time) * Math.sin(4.9 * time + 0.8));
        const signal = speaking * speech + listening * (0.28 + 0.18 * Math.sin(time * 4.5));
        energy += (Math.min(1, signal) - energy) * (still ? 1 : 1 - Math.exp(-dt * 14));
        if (!still) time += dt * velocity;

        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.uniform1f(uniforms.time, time);
        gl.uniform1f(uniforms.intensity, opts.intensity);
        gl.uniform3fv(uniforms.colCore, curCore);
        gl.uniform3fv(uniforms.colMid, curMid);
        gl.uniform3fv(uniforms.colAura, curAura);
        gl.uniform4f(uniforms.motion, energy, listening, thinking, speaking);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        if (!still) frame = requestAnimationFrame(paint);
      }

      function resize() {
        if (!program) return;
        const size = el.clientWidth || 156;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const w = Math.max(1, Math.round(size * dpr));
        el.width = el.height = w;
        gl.viewport(0, 0, w, w);
        gl.uniform2f(uniforms.resolution, w, w);
        if (!frame) frame = requestAnimationFrame(paint);
      }

      window.updateAuraBlob = function(state, paused) {
        const pal = palettes[state] || palettes.thinking;
        opts.state = state;
        opts.paused = Boolean(paused);
        opts.core = pal.core;
        opts.mid = pal.mid;
        opts.aura = pal.aura;
        opts.intensity = pal.intensity;
        if (opts.paused && frame) {
          cancelAnimationFrame(frame);
          frame = 0;
          previous = 0;
        }
        if (!frame) frame = requestAnimationFrame(paint);
      };

      if (gl) {
        program = createProgram();
        for (const name of ['time', 'resolution', 'colCore', 'colMid', 'colAura', 'motion', 'intensity']) {
          uniforms[name] = gl.getUniformLocation(program, name);
        }
        resize();
        window.addEventListener('resize', resize);
      }
    </script>
  </body>
  </html>
  """
}

final class SiriOrbWindowController {
  private let panel: NSPanel
  private let container: NSView
  private let orbView: AuraBlobWebView
  private let pillBg: NSVisualEffectView
  private let statusLabel: NSTextField
  private let panelWidth: CGFloat = 460
  private let orbSize: CGFloat = 156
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

    orbView = AuraBlobWebView(frame: NSRect(x: (panelWidth - orbSize) / 2, y: 48, width: orbSize, height: orbSize))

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
    let measured = statusLabel.sizeThatFits(NSSize(width: textWidth, height: 420))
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
    inputField.placeholderString = "Ask Lucky (Enter) or click 🎙️ / press ⌥+M..."
    inputField.setAccessibilityLabel("Lucky Command Input")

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
    } else if id == 3 {
      globalAppDelegate?.toggleSkydiveMode()
    } else {
      globalAppDelegate?.toggleCommandBar()
    }
  }
  return noErr
}

final class SpeechTurnCoordinator {
  private let lock = NSLock()
  private var generation: UInt64 = 0
  private var interrupted = false
  private var speaking = false

  func beginSpeech() -> UInt64 {
    lock.lock()
    defer { lock.unlock() }
    generation &+= 1
    interrupted = false
    speaking = true
    return generation
  }

  func isCurrent(_ gen: UInt64) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return generation == gen && !interrupted
  }

  func interrupt(gen: UInt64? = nil) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    if let target = gen, target != generation {
      return false
    }
    interrupted = true
    speaking = false
    return true
  }

  func finishSpeech(gen: UInt64) -> (isCurrent: Bool, wasInterrupted: Bool) {
    lock.lock()
    defer { lock.unlock() }
    guard generation == gen else {
      return (false, true)
    }
    speaking = false
    return (true, interrupted)
  }
}

enum ScreenFrameClock {
  static let clockName = "cm_host_time_ms"

  static func currentHostMs() -> Int64 {
    hostMs(from: CMClockGetTime(CMClockGetHostTimeClock()))
  }

  static func hostMs(from time: CMTime) -> Int64 {
    guard time.isValid, time.isNumeric else { return -1 }
    return CMTimeConvertScale(time, timescale: 1000, method: .roundHalfAwayFromZero).value
  }

  static func isFresh(sampleHostMs: Int64, minCaptureHostMs: Int64) -> Bool {
    sampleHostMs > 0 && minCaptureHostMs > 0 && sampleHostMs >= minCaptureHostMs
  }
}

final class SkydiveCaptureCoordinator {
  private let lock = NSLock()
  private var isActive = false
  private var generation: UInt64 = 0
  private var activeConsumers: Set<String> = []

  func beginStart(consumer: String) -> UInt64? {
    lock.lock()
    defer { lock.unlock() }
    activeConsumers.insert(consumer)
    if isActive {
      return nil
    }
    isActive = true
    generation &+= 1
    return generation
  }

  func isCurrent(_ gen: UInt64) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return isActive && generation == gen
  }

  func failStart(gen: UInt64, consumer: String) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    guard isActive && generation == gen else {
      return false
    }
    activeConsumers.remove(consumer)
    isActive = false
    generation &+= 1
    return true
  }

  func stop(consumer: String) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    activeConsumers.remove(consumer)
    guard activeConsumers.isEmpty else {
      return false
    }
    isActive = false
    generation &+= 1
    return true
  }

  func snapshot() -> (isActive: Bool, generation: UInt64, consumers: Set<String>) {
    lock.lock()
    defer { lock.unlock() }
    return (isActive, generation, activeConsumers)
  }
}

private let wednesdaySharedSkydiveFramePath = "/tmp/wednesday-skydive-frame.png"

@available(macOS 12.3, *)
final class SkydiveScreenStream: NSObject, SCStreamOutput {
  private final class CaptureWaiter {
    let id: UInt64
    let consumer: String
    let minCaptureHostMs: Int64
    let timer: DispatchSourceTimer
    let completion: (Bool, [String: Any]?, String) -> Void
    var settled = false

    init(
      id: UInt64,
      consumer: String,
      minCaptureHostMs: Int64,
      timer: DispatchSourceTimer,
      completion: @escaping (Bool, [String: Any]?, String) -> Void
    ) {
      self.id = id
      self.consumer = consumer
      self.minCaptureHostMs = minCaptureHostMs
      self.timer = timer
      self.completion = completion
    }
  }

  private var stream: SCStream?
  private let queue = DispatchQueue(label: "com.wednesday.skydive.screen", qos: .utility)
  private let waiterQueue = DispatchQueue(label: "com.wednesday.skydive.screen.waiters", qos: .userInitiated)
  private let streamLock = NSLock()
  private let coordinator = SkydiveCaptureCoordinator()
  private let ciContext = CIContext()
  private let framePath: String
  private let captureDir: String
  private var lastWriteAt: TimeInterval = 0
  private var frameSeq: UInt64 = 0
  private var nextWaiterId: UInt64 = 0
  private var waiters: [CaptureWaiter] = []

  init(
    framePath: String = wednesdaySharedSkydiveFramePath,
    captureDir: String = "/tmp"
  ) {
    self.framePath = framePath
    self.captureDir = captureDir
    super.init()
  }

  static func makeCaptureFilePath(dir: String = "/tmp", waiterId: UInt64, seq: UInt64) -> String {
    let pid = ProcessInfo.processInfo.processIdentifier
    let nonce = UUID().uuidString.lowercased()
    return (dir as NSString).appendingPathComponent("wednesday-skydive-capture-\(pid)-\(waiterId)-\(seq)-\(nonce).png")
  }

  static func writeRestrictedCaptureFile(_ data: Data, to path: String) -> Bool {
    let fd = Darwin.open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard fd >= 0 else { return false }
    var closed = false
    defer {
      if !closed {
        Darwin.close(fd)
      }
    }
    var st = Darwin.stat()
    guard Darwin.fstat(fd, &st) == 0,
          st.st_uid == getuid(),
          (st.st_mode & 0o777) == 0o600 else {
      closed = true
      Darwin.close(fd)
      _ = Darwin.unlink(path)
      return false
    }
    var written = 0
    let total = data.count
    let ok = data.withUnsafeBytes { rawBuf -> Bool in
      guard let base = rawBuf.baseAddress else { return total == 0 }
      while written < total {
        let n = Darwin.write(fd, base.advanced(by: written), total - written)
        if n > 0 {
          written += n
        } else if n < 0 && errno == EINTR {
          continue
        } else {
          return false
        }
      }
      return true
    }
    closed = true
    Darwin.close(fd)
    if !ok {
      _ = Darwin.unlink(path)
    }
    return ok
  }

  func captureFreshFrame(
    timeoutMs: Int = 1500,
    completion: @escaping (Bool, [String: Any]?, String) -> Void
  ) {
    let boundedTimeoutMs = max(200, min(2500, timeoutMs))
    let minHostMs = ScreenFrameClock.currentHostMs()
    guard minHostMs > 0 else {
      completion(false, nil, "screen_capture_unavailable")
      return
    }

    streamLock.lock()
    nextWaiterId &+= 1
    let waiterId = nextWaiterId
    let consumer = "verify-\(waiterId)"
    let timer = DispatchSource.makeTimerSource(queue: waiterQueue)
    let waiter = CaptureWaiter(
      id: waiterId,
      consumer: consumer,
      minCaptureHostMs: minHostMs,
      timer: timer,
      completion: completion
    )
    waiters.append(waiter)
    streamLock.unlock()

    timer.schedule(deadline: .now() + .milliseconds(boundedTimeoutMs))
    timer.setEventHandler { [weak self] in
      self?.resolveWaiter(id: waiterId, ok: false, data: nil, message: "screen_capture_timeout")
    }
    timer.resume()

    start(consumer: consumer, fps: 5.0, width: 1280, height: 720) { [weak self] errMsg in
      let lower = errMsg.lowercased()
      let code = (lower.contains("declined") || lower.contains("denied") || lower.contains("tcc") || lower.contains("not authorized"))
        ? "screen_capture_denied"
        : "screen_capture_unavailable"
      self?.resolveWaiter(id: waiterId, ok: false, data: nil, message: code)
    }
  }

  private func resolveWaiter(id: UInt64, ok: Bool, data: [String: Any]?, message: String) {
    streamLock.lock()
    guard let idx = waiters.firstIndex(where: { $0.id == id }) else {
      streamLock.unlock()
      return
    }
    let waiter = waiters.remove(at: idx)
    guard !waiter.settled else {
      streamLock.unlock()
      return
    }
    waiter.settled = true
    waiter.timer.cancel()
    streamLock.unlock()

    waiterQueue.async { [weak self] in
      self?.stop(consumer: waiter.consumer)
      waiter.completion(ok, data, message)
    }
  }

  func start(consumer: String = "skydive", fps: Double = 2.0, width: Int = 1280, height: Int = 720, displayIndex: Int = 0, onError: ((String) -> Void)? = nil) {
    guard let gen = coordinator.beginStart(consumer: consumer) else {
      return
    }

    Task {
      do {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        guard self.coordinator.isCurrent(gen) else { return }
        guard !content.displays.isEmpty else {
          if self.coordinator.failStart(gen: gen, consumer: consumer) {
            onError?("No display available for ScreenCaptureKit.")
          }
          return
        }
        let clampedIdx = max(0, min(displayIndex, content.displays.count - 1))
        let display = content.displays[clampedIdx]
        let filter = SCContentFilter(display: display, excludingWindows: [])
        let config = SCStreamConfiguration()
        config.width = width
        config.height = height
        config.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(max(1, Int32(fps))))
        config.queueDepth = 3
        config.showsCursor = true

        let scStream = SCStream(filter: filter, configuration: config, delegate: nil)
        try scStream.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
        guard self.coordinator.isCurrent(gen) else { return }
        try await scStream.startCapture()

        self.streamLock.lock()
        let stillCurrent = self.coordinator.isCurrent(gen)
        if stillCurrent {
          self.stream = scStream
        }
        self.streamLock.unlock()

        if !stillCurrent {
          try? await scStream.stopCapture()
        }
      } catch {
        if self.coordinator.failStart(gen: gen, consumer: consumer) {
          onError?("ScreenCaptureKit unavailable: \(error.localizedDescription)")
        }
      }
    }
  }

  func stop(consumer: String = "skydive") {
    guard coordinator.stop(consumer: consumer) else {
      return
    }
    streamLock.lock()
    let existing = stream
    stream = nil
    streamLock.unlock()

    if let s = existing {
      s.stopCapture { _ in }
    }
    try? FileManager.default.removeItem(atPath: framePath)
  }

  func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
    let snap = coordinator.snapshot()
    guard snap.isActive, type == .screen else { return }

    if let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
       let first = attachments.first,
       let rawStatus = first[.status] as? Int,
       let status = SCFrameStatus(rawValue: rawStatus),
       status != .complete && status != .started {
      return
    }

    let sampleHostMs = ScreenFrameClock.hostMs(from: CMSampleBufferGetPresentationTimeStamp(sampleBuffer))
    guard sampleHostMs > 0 else { return }

    let now = Date().timeIntervalSince1970
    let hasContinuousConsumer = snap.consumers.contains { !$0.hasPrefix("verify-") }
    streamLock.lock()
    let hasFreshWaiter = waiters.contains { !$0.settled && ScreenFrameClock.isFresh(sampleHostMs: sampleHostMs, minCaptureHostMs: $0.minCaptureHostMs) }
    let throttled = !hasFreshWaiter && (!hasContinuousConsumer || (now - lastWriteAt < 0.45))
    streamLock.unlock()
    if throttled { return }

    guard let imageBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
    let ciImage = CIImage(cvImageBuffer: imageBuffer)
    guard let cgImage = ciContext.createCGImage(ciImage, from: ciImage.extent) else { return }
    let rep = NSBitmapImageRep(cgImage: cgImage)
    guard let pngData = rep.representation(using: .png, properties: [:]) else { return }
    guard coordinator.isCurrent(snap.generation) else { return }

    if hasContinuousConsumer && (now - lastWriteAt >= 0.45 || !FileManager.default.fileExists(atPath: framePath)) {
      _ = try? pngData.write(to: URL(fileURLWithPath: framePath), options: .atomic)
    }

    streamLock.lock()
    if hasContinuousConsumer {
      lastWriteAt = now
    }
    frameSeq &+= 1
    let seq = frameSeq
    var satisfiedWaiters: [CaptureWaiter] = []
    var remaining: [CaptureWaiter] = []
    for waiter in waiters {
      if !waiter.settled && ScreenFrameClock.isFresh(sampleHostMs: sampleHostMs, minCaptureHostMs: waiter.minCaptureHostMs) {
        waiter.settled = true
        waiter.timer.cancel()
        satisfiedWaiters.append(waiter)
      } else {
        remaining.append(waiter)
      }
    }
    waiters = remaining
    streamLock.unlock()

    for waiter in satisfiedWaiters {
      let capturePath = Self.makeCaptureFilePath(dir: captureDir, waiterId: waiter.id, seq: seq)
      let wrote = Self.writeRestrictedCaptureFile(pngData, to: capturePath)
      if wrote {
        let data: [String: Any] = [
          "framePath": capturePath,
          "capturedAtHostMs": sampleHostMs,
          "minCaptureHostMs": waiter.minCaptureHostMs,
          "clock": ScreenFrameClock.clockName,
          "frameSeq": Int(seq),
          "transient": true
        ]
        waiterQueue.async { [weak self] in
          self?.stop(consumer: waiter.consumer)
          waiter.completion(true, data, "ok")
        }
      } else {
        waiterQueue.async { [weak self] in
          self?.stop(consumer: waiter.consumer)
          waiter.completion(false, nil, "screen_capture_unavailable")
        }
      }
    }
  }
}

final class SkydiveOverlayController {
  private let panel: NSPanel
  private let boxView: NSView

  init() {
    panel = NSPanel(
      contentRect: NSRect(x: 0, y: 0, width: 64, height: 64),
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

    boxView = NSView(frame: NSRect(x: 0, y: 0, width: 64, height: 64))
    boxView.wantsLayer = true
    boxView.layer?.cornerRadius = 10
    boxView.layer?.borderWidth = 2.5
    boxView.layer?.borderColor = NSColor.systemCyan.withAlphaComponent(0.92).cgColor
    boxView.layer?.backgroundColor = NSColor.systemCyan.withAlphaComponent(0.12).cgColor
    panel.contentView = boxView
    panel.orderOut(nil)
  }

  func highlight(rect: NSRect?) {
    // Global CGEvent top-left Y converts to AppKit bottom-left Y using the PRIMARY screen height across all monitors
    guard let rect = rect, let primaryHeight = NSScreen.screens.first?.frame.height else {
      panel.orderOut(nil)
      return
    }
    let flippedY = primaryHeight - rect.origin.y - rect.size.height
    let frame = NSRect(x: rect.origin.x, y: flippedY, width: rect.size.width, height: rect.size.height)
    panel.setFrame(frame, display: true)
    boxView.frame = NSRect(origin: .zero, size: frame.size)
    panel.orderFrontRegardless()
  }
}

final class SkydiveHudController: NSObject {
  private let panel: NSPanel
  private let statusLabel: NSTextField
  private let detailLabel: NSTextField
  private let pauseBtn: NSButton
  private let stopBtn: NSButton
  private let onPauseResume: () -> Void
  private let onStop: () -> Void

  init(onPauseResume: @escaping () -> Void, onStop: @escaping () -> Void) {
    self.onPauseResume = onPauseResume
    self.onStop = onStop

    let width: CGFloat = 560
    let height: CGFloat = 62
    let screenFrame = NSScreen.screens.first?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
    let originX = screenFrame.midX - width / 2
    let originY = screenFrame.maxY - height - 14

    panel = NSPanel(
      contentRect: NSRect(x: originX, y: originY, width: width, height: height),
      styleMask: [.borderless, .nonactivatingPanel],
      backing: .buffered,
      defer: false
    )
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = true
    panel.level = .statusBar
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]

    let bg = NSVisualEffectView(frame: NSRect(x: 0, y: 0, width: width, height: height))
    bg.material = .hudWindow
    bg.state = .active
    bg.wantsLayer = true
    bg.layer?.cornerRadius = 16
    bg.layer?.masksToBounds = true
    bg.layer?.borderWidth = 0.8
    bg.layer?.borderColor = NSColor.white.withAlphaComponent(0.22).cgColor

    statusLabel = NSTextField(labelWithString: "LUCKY • LISTENING")
    statusLabel.frame = NSRect(x: 16, y: 34, width: width - 190, height: 18)
    statusLabel.font = NSFont.systemFont(ofSize: 12, weight: .bold)
    statusLabel.textColor = .systemCyan

    detailLabel = NSTextField(labelWithString: "Speak or type anytime...")
    detailLabel.frame = NSRect(x: 16, y: 12, width: width - 190, height: 18)
    detailLabel.font = NSFont.systemFont(ofSize: 12, weight: .regular)
    detailLabel.textColor = .white
    detailLabel.lineBreakMode = .byTruncatingTail

    pauseBtn = NSButton(frame: NSRect(x: width - 164, y: 16, width: 78, height: 30))
    pauseBtn.title = "Pause"
    pauseBtn.bezelStyle = .rounded

    stopBtn = NSButton(frame: NSRect(x: width - 80, y: 16, width: 66, height: 30))
    stopBtn.title = "Stop"
    stopBtn.bezelStyle = .rounded

    super.init()
    pauseBtn.target = self
    pauseBtn.action = #selector(handlePauseResume)
    stopBtn.target = self
    stopBtn.action = #selector(handleStop)

    bg.addSubview(statusLabel)
    bg.addSubview(detailLabel)
    bg.addSubview(pauseBtn)
    bg.addSubview(stopBtn)
    panel.contentView = bg
    panel.orderOut(nil)
  }

  @objc private func handlePauseResume() {
    onPauseResume()
  }

  @objc private func handleStop() {
    onStop()
  }

  func update(
    state: String,
    activeApp: String,
    agentControlling: Bool,
    currentTask: String,
    completedCount: Int,
    remainingCount: Int,
    text: String,
    paused: Bool
  ) {
    if state == "idle" {
      panel.orderOut(nil)
      return
    }
    let ctrl = agentControlling ? "Agent Control" : "You Have Control"
    let appPart = activeApp.isEmpty ? "" : " • \(activeApp)"
    statusLabel.stringValue = "LUCKY • \(state.uppercased())\(appPart) • \(ctrl)"
    let progress = (completedCount + remainingCount) > 0 ? "[\(completedCount)/\(completedCount + remainingCount)] " : ""
    let line = currentTask.isEmpty ? text : "\(progress)\(currentTask) — \(text)"
    detailLabel.stringValue = line
    pauseBtn.title = paused ? "Resume" : "Pause"
    panel.orderFrontRegardless()
  }

  func hide() {
    panel.orderOut(nil)
  }
}

final class WarmTtsClient {
  private let lock = NSLock()
  private var process: Process?
  private var stdinHandle: FileHandle?
  private var stdoutHandle: FileHandle?
  private var buffer = Data()
  private var edgeTtsUnavailable = false
  private var hasSynthesizedOnce = false

  var isEdgeTtsUnavailable: Bool {
    lock.lock()
    defer { lock.unlock() }
    return edgeTtsUnavailable
  }

  private func canImportEdgeTtsLocked(pythonPath: String) -> Bool {
    let check = Process()
    check.launchPath = pythonPath
    check.arguments = ["-c", "import edge_tts"]
    check.standardOutput = FileHandle.nullDevice
    check.standardError = FileHandle.nullDevice
    do {
      try check.run()
      check.waitUntilExit()
      return check.terminationStatus == 0
    } catch {
      return false
    }
  }

  func warmUp(projectRoot: String, edgeBin: String?) {
    lock.lock()
    defer { lock.unlock() }
    if edgeTtsUnavailable { return }
    guard let py = resolvePython(edgeBin: edgeBin) else {
      edgeTtsUnavailable = true
      return
    }
    if !canImportEdgeTtsLocked(pythonPath: py) {
      edgeTtsUnavailable = true
      return
    }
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
        if !hasSynthesizedOnce {
          edgeTtsUnavailable = true
        }
        return false
      }
      buffer.append(chunk)
      if let nlIndex = buffer.firstIndex(of: 0x0A) {
        let lineData = buffer.subdata(in: 0..<nlIndex)
        buffer.removeSubrange(0...nlIndex)
        let line = String(data: lineData, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if line == "OK" {
          hasSynthesizedOnce = true
          return true
        }
        return false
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
    if edgeTtsUnavailable {
      return false
    }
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

enum SocketServerStartResult: Equatable {
  case started
  case lockHeld
  case failed(String)
}

protocol InputEventPoster: AnyObject {
  func isAccessibilityTrusted() -> Bool
  func mousePosition() -> (x: Double, y: Double)?
  func mainDisplayId() -> UInt32
  func activeDisplays() -> [[String: Any]]
  func postMove(x: Int, y: Int) -> Bool
  func postMouseDown(x: Int, y: Int, button: String, clickState: Int64) -> Bool
  func postMouseUp(x: Int, y: Int, button: String, clickState: Int64) -> Bool
  func postDragStep(x: Int, y: Int) -> Bool
  func postScroll(wheel1: Int32, wheel2: Int32) -> Bool
  func postModifierKey(keyCode: CGKeyCode, down: Bool, flags: CGEventFlags) -> Bool
  func postKey(keyCode: CGKeyCode, down: Bool, flags: CGEventFlags) -> Bool
  func postUnicodeChar(_ unit: UniChar, down: Bool) -> Bool
}

final class CGEventInputPoster: InputEventPoster {
  private let eventSource: CGEventSource?

  init() {
    let src = CGEventSource(stateID: .hidSystemState)
    src?.userData = 0x5745444E
    self.eventSource = src
  }

  func isAccessibilityTrusted() -> Bool {
    AXIsProcessTrusted()
  }

  func mousePosition() -> (x: Double, y: Double)? {
    guard let loc = CGEvent(source: nil)?.location else { return nil }
    return (Double(loc.x), Double(loc.y))
  }

  func mainDisplayId() -> UInt32 {
    CGMainDisplayID()
  }

  func activeDisplays() -> [[String: Any]] {
    var count: UInt32 = 0
    guard CGGetActiveDisplayList(0, nil, &count) == .success, count > 0 else { return [] }
    var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
    var actualCount: UInt32 = 0
    guard CGGetActiveDisplayList(count, &ids, &actualCount) == .success else { return [] }
    let active = Array(ids.prefix(Int(actualCount)))
    let mainId = CGMainDisplayID()
    let ordered = active.contains(mainId) ? [mainId] + active.filter { $0 != mainId } : active
    var out: [[String: Any]] = []
    for (idx, id) in ordered.enumerated() {
      let b = CGDisplayBounds(id)
      var scale = 1.0
      if let mode = CGDisplayCopyDisplayMode(id), b.width > 0 {
        let ratio = Double(mode.pixelWidth) / Double(b.width)
        if ratio.isFinite && ratio > 0 {
          scale = ratio
        }
      }
      out.append([
        "index": idx,
        "displayId": Int(id),
        "isMain": id == mainId,
        "x": Int(b.origin.x),
        "y": Int(b.origin.y),
        "width": Int(b.size.width),
        "height": Int(b.size.height),
        "scale": scale
      ])
    }
    return out
  }

  func postMove(x: Int, y: Int) -> Bool {
    let pt = CGPoint(x: x, y: y)
    guard let ev = CGEvent(mouseEventSource: eventSource, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) else {
      return false
    }
    ev.setIntegerValueField(.eventSourceUserData, value: 0x5745444E)
    ev.post(tap: .cghidEventTap)
    return true
  }

  func postMouseDown(x: Int, y: Int, button: String, clickState: Int64) -> Bool {
    let pt = CGPoint(x: x, y: y)
    let isRight = button == "right"
    let type: CGEventType = isRight ? .rightMouseDown : .leftMouseDown
    let btn: CGMouseButton = isRight ? .right : .left
    guard let ev = CGEvent(mouseEventSource: eventSource, mouseType: type, mouseCursorPosition: pt, mouseButton: btn) else {
      return false
    }
    if clickState > 0 {
      ev.setIntegerValueField(.mouseEventClickState, value: clickState)
    }
    ev.setIntegerValueField(.eventSourceUserData, value: 0x5745444E)
    ev.post(tap: .cghidEventTap)
    return true
  }

  func postMouseUp(x: Int, y: Int, button: String, clickState: Int64) -> Bool {
    let pt = CGPoint(x: x, y: y)
    let isRight = button == "right"
    let type: CGEventType = isRight ? .rightMouseUp : .leftMouseUp
    let btn: CGMouseButton = isRight ? .right : .left
    guard let ev = CGEvent(mouseEventSource: eventSource, mouseType: type, mouseCursorPosition: pt, mouseButton: btn) else {
      return false
    }
    if clickState > 0 {
      ev.setIntegerValueField(.mouseEventClickState, value: clickState)
    }
    ev.setIntegerValueField(.eventSourceUserData, value: 0x5745444E)
    ev.post(tap: .cghidEventTap)
    return true
  }

  func postDragStep(x: Int, y: Int) -> Bool {
    let pt = CGPoint(x: x, y: y)
    guard let ev = CGEvent(mouseEventSource: eventSource, mouseType: .leftMouseDragged, mouseCursorPosition: pt, mouseButton: .left) else {
      return false
    }
    ev.setIntegerValueField(.eventSourceUserData, value: 0x5745444E)
    ev.post(tap: .cghidEventTap)
    return true
  }

  func postScroll(wheel1: Int32, wheel2: Int32) -> Bool {
    guard let ev = CGEvent(scrollWheelEvent2Source: eventSource, units: .line, wheelCount: 2, wheel1: wheel1, wheel2: wheel2, wheel3: 0) else {
      return false
    }
    ev.setIntegerValueField(.eventSourceUserData, value: 0x5745444E)
    ev.post(tap: .cghidEventTap)
    return true
  }

  func postModifierKey(keyCode: CGKeyCode, down: Bool, flags: CGEventFlags) -> Bool {
    guard let ev = CGEvent(keyboardEventSource: eventSource, virtualKey: keyCode, keyDown: down) else {
      return false
    }
    ev.type = .flagsChanged
    ev.flags = flags
    ev.setIntegerValueField(.eventSourceUserData, value: 0x5745444E)
    ev.post(tap: .cghidEventTap)
    return true
  }

  func postKey(keyCode: CGKeyCode, down: Bool, flags: CGEventFlags) -> Bool {
    guard let ev = CGEvent(keyboardEventSource: eventSource, virtualKey: keyCode, keyDown: down) else {
      return false
    }
    ev.flags = flags
    ev.setIntegerValueField(.eventSourceUserData, value: 0x5745444E)
    ev.post(tap: .cghidEventTap)
    return true
  }

  func postUnicodeChar(_ unit: UniChar, down: Bool) -> Bool {
    guard let ev = CGEvent(keyboardEventSource: eventSource, virtualKey: 0, keyDown: down) else {
      return false
    }
    ev.flags = []
    let chars: [UniChar] = [unit]
    chars.withUnsafeBufferPointer { buf in
      ev.keyboardSetUnicodeString(stringLength: 1, unicodeString: buf.baseAddress)
    }
    ev.setIntegerValueField(.eventSourceUserData, value: 0x5745444E)
    ev.post(tap: .cghidEventTap)
    return true
  }
}

private final class InputSocketConnection {
  let fd: Int32
  let connectionId: Int64
  let readQueue: DispatchQueue
  var readSource: DispatchSourceRead?
  var helloTimer: DispatchSourceTimer?
  private let lock = NSLock()
  private let closeInitiated = Atomic<Bool>(false)
  private let writeLock = NSLock()
  private var buffer = Data()
  private var _isAuthenticated = false
  private var _sessionState = "stopped"
  private var _stateSeq: Int64 = -1
  private var _cancelWatermarkId: Int64 = 0
  private var _queuedCount = 0
  private var _isClosed = false
  private var _fdClosed = false

  init(fd: Int32, connectionId: Int64 = 0) {
    self.fd = fd
    self.connectionId = connectionId
    self.readQueue = DispatchQueue(label: "com.wednesday.input-socket.client.\(fd)")
  }

  var isAuthenticated: Bool {
    lock.lock(); defer { lock.unlock() }
    return _isAuthenticated
  }

  var sessionState: String {
    lock.lock(); defer { lock.unlock() }
    return _sessionState
  }

  var isClosed: Bool {
    lock.lock(); defer { lock.unlock() }
    return _isClosed
  }

  var queuedCount: Int {
    lock.lock(); defer { lock.unlock() }
    return _queuedCount
  }

  func closeSafely() -> Bool {
    let (exchanged, _) = closeInitiated.compareExchange(
      expected: false,
      desired: true,
      ordering: .acquiringAndReleasing
    )
    guard exchanged else {
      return false
    }

    // Unblock any blocked writer BEFORE acquiring writeLock.
    _ = Darwin.shutdown(fd, SHUT_RDWR)

    writeLock.lock()
    lock.lock()
    _isClosed = true
    lock.unlock()
    if !_fdClosed {
      _fdClosed = true
      Darwin.close(fd)
    }
    writeLock.unlock()
    return true
  }

  func authenticate() {
    lock.lock(); defer { lock.unlock() }
    _isAuthenticated = true
    _sessionState = "stopped"
    _stateSeq = 0
    _cancelWatermarkId = 0
  }

  func updateState(_ newState: String, seq: Int64) -> Bool {
    lock.lock(); defer { lock.unlock() }
    guard seq > _stateSeq else { return false }
    _stateSeq = seq
    _sessionState = newState
    return true
  }

  func advanceCancelWatermark(_ id: Int64) {
    lock.lock(); defer { lock.unlock() }
    if id > _cancelWatermarkId {
      _cancelWatermarkId = id
    }
  }

  func isCancelled(_ id: Int64) -> Bool {
    lock.lock(); defer { lock.unlock() }
    return _isClosed || id < _cancelWatermarkId
  }

  func adjustQueued(_ delta: Int) {
    lock.lock(); defer { lock.unlock() }
    _queuedCount = max(0, _queuedCount + delta)
  }

  func appendAndExtractLines(_ chunk: Data, maxLineBytes: Int) -> (lines: [Data], oversized: Bool) {
    lock.lock()
    defer { lock.unlock() }
    buffer.append(chunk)
    if buffer.count > maxLineBytes && buffer.firstIndex(of: 0x0A) == nil {
      buffer.removeAll()
      return ([], true)
    }
    var extracted: [Data] = []
    while let nl = buffer.firstIndex(of: 0x0A) {
      let lineData = buffer.subdata(in: 0..<nl)
      buffer.removeSubrange(0...nl)
      if lineData.count > maxLineBytes {
        buffer.removeAll()
        return (extracted, true)
      }
      if !lineData.isEmpty {
        extracted.append(lineData)
      }
    }
    return (extracted, false)
  }

  func writeJson(_ obj: [String: Any], timeoutMs: Int32 = 250) -> Bool {
    guard var data = try? JSONSerialization.data(withJSONObject: obj) else {
      return false
    }
    data.append(0x0A)

    writeLock.lock()
    defer { writeLock.unlock() }
    guard !isClosed && !_fdClosed else {
      return false
    }

    let deadlineMs = Int64(DispatchTime.now().uptimeNanoseconds / 1_000_000) + Int64(timeoutMs)
    return data.withUnsafeBytes { rawBuf in
      guard let base = rawBuf.baseAddress else { return false }
      var offset = 0
      let total = rawBuf.count
      while offset < total && !isClosed && !_fdClosed {
        let written = Darwin.write(fd, base.advanced(by: offset), total - offset)
        if written > 0 {
          offset += written
          continue
        }
        if written < 0 && errno == EINTR {
          continue
        }
        if written < 0 && (errno == EAGAIN || errno == EWOULDBLOCK) {
          let nowMs = Int64(DispatchTime.now().uptimeNanoseconds / 1_000_000)
          let remaining = deadlineMs - nowMs
          if remaining <= 0 {
            return false
          }
          var pfd = pollfd(fd: fd, events: Int16(POLLOUT), revents: 0)
          let waitMs = Int32(min(remaining, 50))
          let pr = Darwin.poll(&pfd, 1, waitMs)
          if pr < 0 && errno == EINTR {
            continue
          }
          if pr < 0 || (pfd.revents & Int16(POLLERR | POLLHUP | POLLNVAL)) != 0 {
            return false
          }
          if pr == 0 && Int64(DispatchTime.now().uptimeNanoseconds / 1_000_000) >= deadlineMs {
            return false
          }
          continue
        }
        return false
      }
      return offset == total
    }
  }
}

final class InputAutomationSocketServer {
  static let maxConnections = 8
  static let maxGlobalQueue = 64
  static let maxPerConnQueue = 16
  static let maxDragSteps = 50
  static let maxDragDelayMs = 100
  static let maxAbsScroll = 100
  static let maxTypeTextLength = 128
  static let maxLineBytes = 65_536
  static let helloTimeoutSeconds = 2.0

  static let allowedVirtualKeyCodes: Set<Int> = [
    0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20,
    21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38,
    39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 53,
    96, 97, 98, 99, 100, 101, 103, 109, 111, 115, 116, 117, 118, 119, 120,
    121, 122, 123, 124, 125, 126
  ]

  static let modifierSpecMap: [String: (keyCode: CGKeyCode, flag: CGEventFlags)] = [
    "command": (55, .maskCommand),
    "shift": (56, .maskShift),
    "option": (58, .maskAlternate),
    "control": (59, .maskControl)
  ]

  typealias CaptureScreenHandler = (_ timeoutMs: Int, _ completion: @escaping (_ ok: Bool, _ data: [String: Any]?, _ message: String) -> Void) -> Void

  private let socketPath: String
  private let tokenPath: String
  private let lockPath: String
  private let auditLogPath: String
  private let auditRotatePath: String
  private let poster: InputEventPoster
  private let captureScreenHandler: CaptureScreenHandler?
  private let acceptQueue = DispatchQueue(label: "com.wednesday.input-socket.accept")
  private let execQueue = DispatchQueue(label: "com.wednesday.input-socket.exec")
  private let stateLock = NSLock()
  private let auditLock = NSLock()

  private var listenFd: Int32 = -1
  private var lockFd: Int32 = -1
  private var acceptSource: DispatchSourceRead?
  private var expectedToken = ""
  private var createdSocket = false
  private var createdToken = false
  private var connections: [Int32: InputSocketConnection] = [:]
  private var nextConnectionId: Int64 = 1
  private var globalQueuedCount = 0

  private let writeTimeoutMs: Int32
  private let maxAuditBytes: off_t

  static func defaultProductionSocketPath() -> String {
    "\(NSHomeDirectory())/Library/Application Support/Wednesday/input.sock"
  }

  init(
    socketPath: String = InputAutomationSocketServer.defaultProductionSocketPath(),
    poster: InputEventPoster = CGEventInputPoster(),
    writeTimeoutMs: Int32 = 250,
    maxAuditBytes: off_t = 512 * 1024,
    captureScreenHandler: CaptureScreenHandler? = nil
  ) {
    self.socketPath = socketPath
    let dir = (socketPath as NSString).deletingLastPathComponent
    self.tokenPath = (dir as NSString).appendingPathComponent("input.token")
    self.lockPath = (dir as NSString).appendingPathComponent("input.lock")
    self.auditLogPath = (dir as NSString).appendingPathComponent("input-audit.log")
    self.auditRotatePath = (dir as NSString).appendingPathComponent("input-audit.log.1")
    self.poster = poster
    self.writeTimeoutMs = writeTimeoutMs
    self.maxAuditBytes = maxAuditBytes
    self.captureScreenHandler = captureScreenHandler
  }

  private func setCloseOnExec(_ fd: Int32) -> Bool {
    let cur = fcntl(fd, F_GETFD, 0)
    guard cur >= 0 else { return false }
    return fcntl(fd, F_SETFD, cur | FD_CLOEXEC) == 0
  }

  func start() -> SocketServerStartResult {
    let dirPath = (socketPath as NSString).deletingLastPathComponent
    guard !socketPath.isEmpty, socketPath.utf8.count < 104 else {
      fputs("[InputSocket] Invalid or overly long socket path\n", stderr)
      return .failed("invalid_socket_path")
    }
    guard isSafeDirectoryPath(dirPath), prepareSocketDirectory(dirPath) else {
      fputs("[InputSocket] Unsafe or unpreparable socket directory\n", stderr)
      return .failed("unsafe_socket_directory")
    }
    let lockOutcome = acquireSingleInstanceLockWithRetry(timeoutSeconds: 1.0)
    if lockOutcome == .lockHeld {
      fputs("[InputSocket] Single-instance lock held by another Lucky process\n", stderr)
      return .lockHeld
    }
    if lockOutcome != .started {
      fputs("[InputSocket] Failed to acquire input.lock\n", stderr)
      return lockOutcome
    }
    guard probeAndRemoveStaleSocketIfSafe() else {
      releaseLockAndClean(removeSocket: false, removeToken: false)
      fputs("[InputSocket] Existing socket could not be verified stale\n", stderr)
      return .failed("socket_probe_failed")
    }
    guard let token = generateAndWriteToken() else {
      releaseLockAndClean(removeSocket: false, removeToken: false)
      fputs("[InputSocket] Failed to generate or write 0600 token file\n", stderr)
      return .failed("token_generation_failed")
    }
    self.expectedToken = token
    self.createdToken = true

    let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0, setCloseOnExec(fd) else {
      if fd >= 0 { Darwin.close(fd) }
      releaseLockAndClean(removeSocket: false, removeToken: true)
      fputs("[InputSocket] Failed to create listening socket with FD_CLOEXEC\n", stderr)
      return .failed("socket_create_failed")
    }
    let flags = fcntl(fd, F_GETFL, 0)
    if flags >= 0 {
      _ = fcntl(fd, F_SETFL, flags | O_NONBLOCK)
    }

    guard var addr = makeUnixSockAddr(socketPath) else {
      Darwin.close(fd)
      releaseLockAndClean(removeSocket: false, removeToken: true)
      return .failed("invalid_sockaddr")
    }

    let oldMask = Darwin.umask(0o077)
    let bindResult = withUnsafePointer(to: &addr) { ptr in
      ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { saPtr in
        Darwin.bind(fd, saPtr, socklen_t(MemoryLayout<sockaddr_un>.size))
      }
    }
    Darwin.umask(oldMask)

    guard bindResult == 0, Darwin.chmod(socketPath, 0o600) == 0, Darwin.listen(fd, 16) == 0 else {
      Darwin.close(fd)
      releaseLockAndClean(removeSocket: false, removeToken: true)
      fputs("[InputSocket] Failed to bind or listen on input socket\n", stderr)
      return .failed("bind_listen_failed")
    }

    var st = Darwin.stat()
    guard Darwin.lstat(socketPath, &st) == 0,
          (st.st_mode & S_IFMT) == S_IFSOCK,
          st.st_uid == getuid(),
          (st.st_mode & 0o777) == 0o600 else {
      Darwin.close(fd)
      releaseLockAndClean(removeSocket: true, removeToken: true)
      fputs("[InputSocket] Socket permissions or ownership check failed\n", stderr)
      return .failed("socket_stat_failed")
    }

    self.listenFd = fd
    self.createdSocket = true

    let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: acceptQueue)
    source.setEventHandler { [weak self] in
      self?.acceptPendingClients()
    }
    source.setCancelHandler { [fd] in
      if fd >= 0 {
        Darwin.close(fd)
      }
    }
    self.acceptSource = source
    source.resume()
    return .started
  }

  func stop() {
    stateLock.lock()
    let allConns = Array(connections.values)
    connections.removeAll()
    globalQueuedCount = 0
    let src = acceptSource
    acceptSource = nil
    let fd = listenFd
    listenFd = -1
    let rmSock = createdSocket
    let rmTok = createdToken
    createdSocket = false
    createdToken = false
    stateLock.unlock()

    for conn in allConns {
      closeConnection(conn)
    }
    if let src = src {
      src.cancel()
    } else if fd >= 0 {
      Darwin.close(fd)
    }
    releaseLockAndClean(removeSocket: rmSock, removeToken: rmTok)
  }

  private func isSafeDirectoryPath(_ dirPath: String) -> Bool {
    guard !dirPath.isEmpty else { return false }
    if dirPath == "/tmp" || dirPath.hasPrefix("/tmp/") || dirPath == "/private/tmp" || dirPath.hasPrefix("/private/tmp/") {
      return false
    }
    return true
  }

  private func prepareSocketDirectory(_ dirPath: String) -> Bool {
    var st = Darwin.stat()
    if Darwin.lstat(dirPath, &st) != 0 {
      guard errno == ENOENT else { return false }
      let fm = FileManager.default
      do {
        try fm.createDirectory(atPath: dirPath, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
      } catch {
        return false
      }
    }
    guard Darwin.lstat(dirPath, &st) == 0 else { return false }
    guard (st.st_mode & S_IFMT) == S_IFDIR else { return false }
    guard st.st_uid == getuid() else { return false }
    if (st.st_mode & 0o777) != 0o700 {
      guard Darwin.chmod(dirPath, 0o700) == 0 else { return false }
      guard Darwin.lstat(dirPath, &st) == 0, (st.st_mode & 0o777) == 0o700 else { return false }
    }
    return true
  }

  private func acquireSingleInstanceLockWithRetry(timeoutSeconds: TimeInterval) -> SocketServerStartResult {
    let fd = Darwin.open(lockPath, O_WRONLY | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard fd >= 0 else { return .failed("lock_open_failed") }
    guard setCloseOnExec(fd) else {
      Darwin.close(fd)
      return .failed("lock_cloexec_failed")
    }
    var st = Darwin.stat()
    guard Darwin.fstat(fd, &st) == 0,
          (st.st_mode & S_IFMT) == S_IFREG,
          st.st_uid == getuid() else {
      Darwin.close(fd)
      return .failed("lock_stat_failed")
    }
    let deadline = Date().addingTimeInterval(timeoutSeconds)
    while true {
      if posixFlock(fd, LOCK_EX | LOCK_NB) == 0 {
        self.lockFd = fd
        return .started
      }
      let err = errno
      if err == EWOULDBLOCK || err == EAGAIN {
        if Date() >= deadline {
          Darwin.close(fd)
          return .lockHeld
        }
        usleep(40_000)
        continue
      }
      Darwin.close(fd)
      return .failed("lock_flock_failed")
    }
  }

  private func probeAndRemoveStaleSocketIfSafe() -> Bool {
    var st = Darwin.stat()
    if Darwin.lstat(socketPath, &st) != 0 {
      return errno == ENOENT
    }
    guard (st.st_mode & S_IFMT) == S_IFSOCK, st.st_uid == getuid() else {
      return false
    }
    let probeFd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
    guard probeFd >= 0 else { return false }
    _ = setCloseOnExec(probeFd)
    defer { Darwin.close(probeFd) }
    guard var addr = makeUnixSockAddr(socketPath) else { return false }
    let connRes = withUnsafePointer(to: &addr) { ptr in
      ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { saPtr in
        Darwin.connect(probeFd, saPtr, socklen_t(MemoryLayout<sockaddr_un>.size))
      }
    }
    if connRes == 0 {
      // Live server already listening — refuse to hijack.
      return false
    }
    guard errno == ECONNREFUSED else {
      // Ambiguous failure (e.g. EACCES/EPERM) — do not assume stale.
      return false
    }
    return Darwin.unlink(socketPath) == 0
  }

  private func generateAndWriteToken() -> String? {
    var bytes = [UInt8](repeating: 0, count: 32)
    guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else {
      return nil
    }
    let hex = bytes.map { String(format: "%02x", $0) }.joined()

    var st = Darwin.stat()
    if Darwin.lstat(tokenPath, &st) == 0 {
      guard (st.st_mode & S_IFMT) == S_IFREG, st.st_uid == getuid() else {
        return nil
      }
      guard Darwin.unlink(tokenPath) == 0 else {
        return nil
      }
    } else if errno != ENOENT {
      return nil
    }

    let tokFd = Darwin.open(tokenPath, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard tokFd >= 0 else { return nil }
    defer { Darwin.close(tokFd) }

    var tokStat = Darwin.stat()
    guard Darwin.fstat(tokFd, &tokStat) == 0,
          tokStat.st_uid == getuid(),
          (tokStat.st_mode & 0o777) == 0o600 else {
      return nil
    }

    let tokenData = Array(hex.utf8)
    var written = 0
    while written < tokenData.count {
      let n = tokenData.withUnsafeBytes { ptr in
        Darwin.write(tokFd, ptr.baseAddress!.advanced(by: written), tokenData.count - written)
      }
      if n > 0 {
        written += n
      } else if n < 0 && errno == EINTR {
        continue
      } else {
        return nil
      }
    }
    return hex
  }

  private func releaseLockAndClean(removeSocket: Bool, removeToken: Bool) {
    if removeSocket {
      _ = Darwin.unlink(socketPath)
    }
    if removeToken {
      _ = Darwin.unlink(tokenPath)
    }
    if lockFd >= 0 {
      _ = posixFlock(lockFd, LOCK_UN)
      Darwin.close(lockFd)
      lockFd = -1
    }
  }

  private func makeUnixSockAddr(_ path: String) -> sockaddr_un? {
    var addr = sockaddr_un()
    addr.sun_family = sa_family_t(AF_UNIX)
    let pathBytes = Array(path.utf8)
    let maxLen = MemoryLayout.size(ofValue: addr.sun_path)
    guard pathBytes.count < maxLen else { return nil }
    withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
      ptr.withMemoryRebound(to: Int8.self, capacity: maxLen) { dst in
        for i in 0..<maxLen {
          dst[i] = i < pathBytes.count ? Int8(bitPattern: pathBytes[i]) : 0
        }
      }
    }
    return addr
  }

  private func acceptPendingClients() {
    while true {
      var addr = sockaddr_un()
      var len = socklen_t(MemoryLayout<sockaddr_un>.size)
      let clientFd = withUnsafeMutablePointer(to: &addr) { ptr in
        ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { saPtr in
          Darwin.accept(listenFd, saPtr, &len)
        }
      }
      if clientFd < 0 {
        if errno == EAGAIN || errno == EWOULDBLOCK {
          break
        }
        if errno == EINTR {
          continue
        }
        break
      }

      var euid: uid_t = 0
      var egid: gid_t = 0
      guard setCloseOnExec(clientFd),
            Darwin.getpeereid(clientFd, &euid, &egid) == 0,
            euid == getuid() else {
        Darwin.close(clientFd)
        continue
      }

      var noSigPipe: Int32 = 1
      _ = Darwin.setsockopt(clientFd, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))
      let flags = fcntl(clientFd, F_GETFL, 0)
      if flags >= 0 {
        _ = fcntl(clientFd, F_SETFL, flags | O_NONBLOCK)
      }

      stateLock.lock()
      let atCapacity = connections.count >= Self.maxConnections
      let assignedConnId = atCapacity ? 0 : nextConnectionId
      if !atCapacity {
        nextConnectionId += 1
      }
      let conn = InputSocketConnection(fd: clientFd, connectionId: assignedConnId)
      if !atCapacity {
        connections[clientFd] = conn
      }
      stateLock.unlock()

      if atCapacity {
        Darwin.close(clientFd)
        continue
      }

      let timer = DispatchSource.makeTimerSource(queue: conn.readQueue)
      timer.schedule(deadline: .now() + Self.helloTimeoutSeconds)
      timer.setEventHandler { [weak self, weak conn] in
        guard let self = self, let conn = conn else { return }
        if !conn.isAuthenticated {
          self.closeConnection(conn)
        }
      }
      conn.helloTimer = timer
      timer.resume()

      let readSrc = DispatchSource.makeReadSource(fileDescriptor: clientFd, queue: conn.readQueue)
      readSrc.setEventHandler { [weak self, weak conn] in
        guard let self = self, let conn = conn else { return }
        self.readFromClient(conn)
      }
      conn.readSource = readSrc
      readSrc.resume()
    }
  }

  private func closeConnection(_ conn: InputSocketConnection) {
    stateLock.lock()
    connections.removeValue(forKey: conn.fd)
    stateLock.unlock()
    conn.helloTimer?.cancel()
    conn.helloTimer = nil
    conn.readSource?.cancel()
    conn.readSource = nil
    _ = conn.closeSafely()
  }

  @discardableResult
  private func sendResponse(_ obj: [String: Any], to conn: InputSocketConnection) -> Bool {
    if !conn.writeJson(obj, timeoutMs: writeTimeoutMs) {
      closeConnection(conn)
      return false
    }
    return true
  }

  private func appendInputAuditLog(connId: Int64, cmd: String, result: String) {
    let dirPath = (auditLogPath as NSString).deletingLastPathComponent
    guard isSafeDirectoryPath(dirPath), prepareSocketDirectory(dirPath) else { return }

    auditLock.lock()
    defer { auditLock.unlock() }

    var existingStat = Darwin.stat()
    if Darwin.lstat(auditLogPath, &existingStat) == 0 {
      guard (existingStat.st_mode & S_IFMT) == S_IFREG, existingStat.st_uid == getuid() else {
        return
      }
      if existingStat.st_size >= maxAuditBytes {
        _ = Darwin.unlink(auditRotatePath)
        _ = Darwin.rename(auditLogPath, auditRotatePath)
      }
    } else if errno != ENOENT {
      return
    }

    let afd = Darwin.open(auditLogPath, O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard afd >= 0 else { return }
    defer { Darwin.close(afd) }

    var fstatBuf = Darwin.stat()
    guard Darwin.fstat(afd, &fstatBuf) == 0,
          (fstatBuf.st_mode & S_IFMT) == S_IFREG,
          fstatBuf.st_uid == getuid() else {
      return
    }
    if (fstatBuf.st_mode & 0o777) != 0o600 {
      _ = Darwin.fchmod(afd, 0o600)
    }

    let ts = ISO8601DateFormatter().string(from: Date())
    let entry: [String: Any] = [
      "ts": ts,
      "connId": connId,
      "cmd": cmd,
      "result": result
    ]
    guard var data = try? JSONSerialization.data(withJSONObject: entry) else { return }
    data.append(0x0A)
    var written = 0
    while written < data.count {
      let n = data.withUnsafeBytes { raw in
        Darwin.write(afd, raw.baseAddress!.advanced(by: written), data.count - written)
      }
      if n > 0 {
        written += n
      } else if n < 0 && errno == EINTR {
        continue
      } else {
        break
      }
    }
  }

  private func readFromClient(_ conn: InputSocketConnection) {
    var chunk = [UInt8](repeating: 0, count: 16_384)
    while !conn.isClosed {
      let n = Darwin.read(conn.fd, &chunk, chunk.count)
      if n > 0 {
        let data = Data(chunk[0..<n])
        let (lines, oversized) = conn.appendAndExtractLines(data, maxLineBytes: Self.maxLineBytes)
        for lineData in lines {
          handleLine(lineData, conn: conn)
        }
        if oversized {
          sendResponse(["id": NSNull(), "ok": false, "message": "line_too_large"], to: conn)
          closeConnection(conn)
          return
        }
      } else if n == 0 {
        closeConnection(conn)
        return
      } else if errno == EINTR {
        continue
      } else if errno == EAGAIN || errno == EWOULDBLOCK {
        return
      } else {
        closeConnection(conn)
        return
      }
    }
  }

  private func constantTimeEqual(_ a: String, _ b: String) -> Bool {
    let aBytes = Array(a.utf8)
    let bBytes = Array(b.utf8)
    let maxLen = max(aBytes.count, bBytes.count)
    var diff: UInt8 = aBytes.count == bBytes.count ? 0 : 1
    for i in 0..<maxLen {
      let x: UInt8 = i < aBytes.count ? aBytes[i] : 0
      let y: UInt8 = i < bBytes.count ? bBytes[i] : 0
      diff |= (x ^ y)
    }
    return diff == 0
  }

  private func nowMs() -> Int64 {
    Int64(Date().timeIntervalSince1970 * 1000.0)
  }

  private func finiteDouble(_ val: Any?) -> Double? {
    if let n = val as? NSNumber {
      if CFGetTypeID(n) == CFBooleanGetTypeID() { return nil }
      let d = n.doubleValue
      return d.isFinite ? d : nil
    }
    return nil
  }

  private func finiteInt64(_ val: Any?) -> Int64? {
    guard let d = finiteDouble(val), d >= Double(Int64.min / 2), d <= Double(Int64.max / 2), d.rounded() == d else {
      return nil
    }
    return Int64(d)
  }

  private func isPointInDisplays(_ x: Double, _ y: Double, displays: [[String: Any]]) -> Bool {
    for d in displays {
      guard let dx = d["x"] as? Int,
            let dy = d["y"] as? Int,
            let dw = d["width"] as? Int,
            let dh = d["height"] as? Int else {
        continue
      }
      if x >= Double(dx) && x < Double(dx + dw) && y >= Double(dy) && y < Double(dy + dh) {
        return true
      }
    }
    return false
  }

  private func handleLine(_ lineData: Data, conn: InputSocketConnection) {
    guard let obj = try? JSONSerialization.jsonObject(with: lineData) as? [String: Any],
          let reqId = finiteInt64(obj["id"]),
          let cmd = obj["cmd"] as? String else {
      sendResponse(["id": NSNull(), "ok": false, "message": "malformed_json"], to: conn)
      return
    }
    let params = (obj["params"] as? [String: Any]) ?? [:]

    if cmd == "hello" {
      if conn.isAuthenticated {
        sendResponse(["id": reqId, "ok": false, "message": "already_authenticated"], to: conn)
        return
      }
      let proto = finiteInt64(params["protocol"])
      let token = (params["token"] as? String) ?? ""
      guard proto == 1 else {
        sendResponse(["id": reqId, "ok": false, "message": "unsupported_protocol"], to: conn)
        closeConnection(conn)
        return
      }
      guard constantTimeEqual(token, expectedToken) else {
        sendResponse(["id": reqId, "ok": false, "message": "unauthorized"], to: conn)
        closeConnection(conn)
        return
      }
      conn.authenticate()
      conn.helloTimer?.cancel()
      conn.helloTimer = nil
      sendResponse(["id": reqId, "ok": true, "message": "hello"], to: conn)
      return
    }

    guard conn.isAuthenticated else {
      sendResponse(["id": reqId, "ok": false, "message": "unauthorized"], to: conn)
      closeConnection(conn)
      return
    }

    if cmd == "set_state" {
      guard let state = params["state"] as? String,
            state == "active" || state == "paused" || state == "stopped",
            let seq = finiteInt64(params["seq"]) else {
        sendResponse(["id": reqId, "ok": false, "message": "invalid_params"], to: conn)
        return
      }
      guard conn.updateState(state, seq: seq) else {
        sendResponse(["id": reqId, "ok": false, "message": "stale_state_seq"], to: conn)
        return
      }
      sendResponse(["id": reqId, "ok": true, "data": ["state": state, "seq": seq]], to: conn)
      return
    }

    if cmd == "cancel_all" {
      conn.advanceCancelWatermark(reqId)
      sendResponse(["id": reqId, "ok": true, "data": ["cancelledBeforeId": reqId]], to: conn)
      return
    }

    if cmd == "mouse_position" {
      guard let pos = poster.mousePosition() else {
        sendResponse(["id": reqId, "ok": false, "message": "mouse_position_unavailable"], to: conn)
        return
      }
      sendResponse(["id": reqId, "ok": true, "data": ["x": Int(pos.x.rounded()), "y": Int(pos.y.rounded())]], to: conn)
      return
    }

    if cmd == "display_info" {
      let displays = poster.activeDisplays()
      let mainId = Int(poster.mainDisplayId())
      let mainDisplay = displays.first { ($0["displayId"] as? Int) == mainId } ?? displays.first { ($0["isMain"] as? Bool) == true } ?? displays.first
      var data: [String: Any] = ["displays": displays]
      if let m = mainDisplay {
        data["main"] = [
          "displayId": m["displayId"] ?? mainId,
          "width": m["width"] ?? 0,
          "height": m["height"] ?? 0,
          "scale": m["scale"] ?? 1.0
        ]
      }
      sendResponse(["id": reqId, "ok": true, "data": data], to: conn)
      return
    }

    if cmd == "capture_screen" {
      var timeoutMs = 1500
      if let rawTimeout = params["timeoutMs"] {
        guard let t = finiteInt64(rawTimeout), t >= 200, t <= 2500 else {
          sendResponse(["id": reqId, "ok": false, "message": "invalid_params"], to: conn)
          return
        }
        timeoutMs = Int(t)
      }
      guard let handler = captureScreenHandler else {
        sendResponse(["id": reqId, "ok": false, "message": "screen_capture_unavailable"], to: conn)
        return
      }
      DispatchQueue.global(qos: .userInitiated).async { [weak self] in
        let cleanupUndeliveredFile: ([String: Any]?) -> Void = { data in
          if let fp = data?["framePath"] as? String,
             fp != wednesdaySharedSkydiveFramePath {
            _ = Darwin.unlink(fp)
          }
        }
        guard let self = self, !conn.isClosed else { return }
        handler(timeoutMs) { [weak self] ok, data, message in
          guard let self = self, !conn.isClosed else {
            if ok { cleanupUndeliveredFile(data) }
            return
          }
          var resp: [String: Any] = ["id": reqId, "ok": ok, "message": message]
          if let data = data {
            resp["data"] = data
          }
          if !self.sendResponse(resp, to: conn), ok {
            cleanupUndeliveredFile(data)
          }
        }
      }
      return
    }

    let inputCommands: Set<String> = ["click", "double_click", "drag", "move", "scroll", "key", "type_text"]
    guard inputCommands.contains(cmd) else {
      sendResponse(["id": reqId, "ok": false, "message": "unknown_command"], to: conn)
      return
    }

    let curState = conn.sessionState
    guard curState == "active" else {
      sendResponse(["id": reqId, "ok": false, "message": curState == "paused" ? "session_paused" : "session_stopped"], to: conn)
      return
    }

    guard let deadlineMs = finiteInt64(params["deadlineMs"]) else {
      sendResponse(["id": reqId, "ok": false, "message": "invalid_params"], to: conn)
      return
    }
    if nowMs() > deadlineMs {
      sendResponse(["id": reqId, "ok": false, "message": "deadline_exceeded"], to: conn)
      return
    }

    guard poster.isAccessibilityTrusted() else {
      sendResponse(["id": reqId, "ok": false, "message": "accessibility_not_granted"], to: conn)
      return
    }

    guard validateInputParams(cmd: cmd, params: params) else {
      sendResponse(["id": reqId, "ok": false, "message": "invalid_params"], to: conn)
      return
    }

    stateLock.lock()
    let canEnqueue = globalQueuedCount < Self.maxGlobalQueue && conn.queuedCount < Self.maxPerConnQueue
    if canEnqueue {
      globalQueuedCount += 1
      conn.adjustQueued(1)
    }
    stateLock.unlock()

    guard canEnqueue else {
      sendResponse(["id": reqId, "ok": false, "message": "queue_full"], to: conn)
      return
    }

    execQueue.async { [weak self] in
      guard let self = self else { return }
      defer {
        self.stateLock.lock()
        self.globalQueuedCount = max(0, self.globalQueuedCount - 1)
        self.stateLock.unlock()
        conn.adjustQueued(-1)
      }
      self.executeQueuedCommand(id: reqId, cmd: cmd, params: params, deadlineMs: deadlineMs, conn: conn)
    }
  }

  private func validateInputParams(cmd: String, params: [String: Any]) -> Bool {
    switch cmd {
    case "click", "double_click", "move":
      guard let x = finiteDouble(params["x"]), let y = finiteDouble(params["y"]) else { return false }
      if cmd == "click", let btn = params["button"] as? String, btn != "left" && btn != "right" {
        return false
      }
      let displays = poster.activeDisplays()
      return isPointInDisplays(x, y, displays: displays)
    case "drag":
      guard let sx = finiteDouble(params["startX"]),
            let sy = finiteDouble(params["startY"]),
            let ex = finiteDouble(params["endX"]),
            let ey = finiteDouble(params["endY"]) else { return false }
      let steps = finiteInt64(params["steps"]) ?? 9
      let delayMs = finiteInt64(params["delayMs"]) ?? 15
      guard steps >= 1 && steps <= Int64(Self.maxDragSteps),
            delayMs >= 0 && delayMs <= Int64(Self.maxDragDelayMs) else { return false }
      let displays = poster.activeDisplays()
      return isPointInDisplays(sx, sy, displays: displays) && isPointInDisplays(ex, ey, displays: displays)
    case "scroll":
      guard let w1 = finiteInt64(params["wheel1"]),
            let w2 = finiteInt64(params["wheel2"]) else { return false }
      return abs(w1) <= Int64(Self.maxAbsScroll) && abs(w2) <= Int64(Self.maxAbsScroll)
    case "key":
      guard let rawCode = finiteInt64(params["keyCode"]),
            Self.allowedVirtualKeyCodes.contains(Int(rawCode)) else {
        return false
      }
      if let rawMods = params["modifiers"] {
        guard let mods = rawMods as? [String], mods.count <= Self.modifierSpecMap.count else {
          return false
        }
        var seen = Set<String>()
        for mod in mods {
          guard Self.modifierSpecMap[mod] != nil, seen.insert(mod).inserted else {
            return false
          }
        }
      }
      return true
    case "type_text":
      guard let text = params["text"] as? String,
            !text.isEmpty,
            text.utf16.count <= Self.maxTypeTextLength else {
        return false
      }
      return true
    default:
      return false
    }
  }

  private func executeQueuedCommand(id: Int64, cmd: String, params: [String: Any], deadlineMs: Int64, conn: InputSocketConnection) {
    let finishWithAudit: (Bool, String) -> Void = { ok, msg in
      self.appendInputAuditLog(connId: conn.connectionId, cmd: cmd, result: ok ? "ok" : msg)
      self.sendResponse(["id": id, "ok": ok, "message": msg], to: conn)
    }

    if conn.isClosed { return }
    if conn.isCancelled(id) {
      finishWithAudit(false, "cancelled")
      return
    }
    if nowMs() > deadlineMs {
      finishWithAudit(false, "deadline_exceeded")
      return
    }
    let curState = conn.sessionState
    guard curState == "active" else {
      finishWithAudit(false, curState == "paused" ? "session_paused" : "session_stopped")
      return
    }

    switch cmd {
    case "move":
      let x = Int(finiteDouble(params["x"])!.rounded())
      let y = Int(finiteDouble(params["y"])!.rounded())
      let ok = poster.postMove(x: x, y: y)
      finishWithAudit(ok, ok ? "ok" : "post_failed")

    case "click":
      let x = Int(finiteDouble(params["x"])!.rounded())
      let y = Int(finiteDouble(params["y"])!.rounded())
      let btn = (params["button"] as? String) == "right" ? "right" : "left"
      guard poster.postMove(x: x, y: y) else {
        finishWithAudit(false, "post_failed")
        return
      }
      usleep(30_000)
      if conn.isClosed { return }
      if conn.isCancelled(id) {
        finishWithAudit(false, "cancelled")
        return
      }
      var isDown = false
      defer {
        if isDown {
          _ = poster.postMouseUp(x: x, y: y, button: btn, clickState: 1)
          isDown = false
        }
      }
      guard poster.postMouseDown(x: x, y: y, button: btn, clickState: 1) else {
        finishWithAudit(false, "post_failed")
        return
      }
      isDown = true
      let upOk = poster.postMouseUp(x: x, y: y, button: btn, clickState: 1)
      isDown = false
      finishWithAudit(upOk, upOk ? "ok" : "post_failed")

    case "double_click":
      let x = Int(finiteDouble(params["x"])!.rounded())
      let y = Int(finiteDouble(params["y"])!.rounded())
      var isDown = false
      var currentClickState: Int64 = 1
      defer {
        if isDown {
          _ = poster.postMouseUp(x: x, y: y, button: "left", clickState: currentClickState)
          isDown = false
        }
      }
      for clickNum in 1...2 {
        currentClickState = Int64(clickNum)
        if conn.isClosed { return }
        if conn.isCancelled(id) {
          finishWithAudit(false, "cancelled")
          return
        }
        if nowMs() > deadlineMs {
          finishWithAudit(false, "deadline_exceeded")
          return
        }
        guard poster.postMouseDown(x: x, y: y, button: "left", clickState: currentClickState) else {
          finishWithAudit(false, "post_failed")
          return
        }
        isDown = true
        let upOk = poster.postMouseUp(x: x, y: y, button: "left", clickState: currentClickState)
        isDown = false
        if !upOk {
          finishWithAudit(false, "post_failed")
          return
        }
      }
      finishWithAudit(true, "ok")

    case "drag":
      let sx = finiteDouble(params["startX"])!
      let sy = finiteDouble(params["startY"])!
      let ex = finiteDouble(params["endX"])!
      let ey = finiteDouble(params["endY"])!
      let steps = Int(finiteInt64(params["steps"]) ?? 9)
      let delayMs = Int(finiteInt64(params["delayMs"]) ?? 15)

      var lastX = Int(sx.rounded())
      var lastY = Int(sy.rounded())
      var isDown = false
      defer {
        if isDown {
          _ = poster.postMouseUp(x: lastX, y: lastY, button: "left", clickState: 1)
          isDown = false
        }
      }

      guard poster.postMove(x: lastX, y: lastY) else {
        finishWithAudit(false, "post_failed")
        return
      }
      // 30ms settle delay between initial move and mouseDown, matching click.
      usleep(30_000)
      if conn.isClosed { return }
      if conn.isCancelled(id) {
        finishWithAudit(false, "cancelled")
        return
      }
      if nowMs() > deadlineMs {
        finishWithAudit(false, "deadline_exceeded")
        return
      }
      guard poster.postMouseDown(x: lastX, y: lastY, button: "left", clickState: 1) else {
        finishWithAudit(false, "post_failed")
        return
      }
      isDown = true

      for step in 1...steps {
        if conn.isClosed { return }
        if conn.isCancelled(id) {
          finishWithAudit(false, "cancelled")
          return
        }
        if nowMs() > deadlineMs {
          finishWithAudit(false, "deadline_exceeded")
          return
        }
        if conn.sessionState != "active" {
          finishWithAudit(false, conn.sessionState == "paused" ? "session_paused" : "session_stopped")
          return
        }
        let t = Double(step) / Double(steps + 1)
        lastX = Int((sx + (ex - sx) * t).rounded())
        lastY = Int((sy + (ey - sy) * t).rounded())
        guard poster.postDragStep(x: lastX, y: lastY) else {
          finishWithAudit(false, "post_failed")
          return
        }
        if delayMs > 0 {
          usleep(UInt32(delayMs * 1000))
        }
      }

      if conn.isClosed { return }
      if conn.isCancelled(id) {
        finishWithAudit(false, "cancelled")
        return
      }
      if nowMs() > deadlineMs {
        finishWithAudit(false, "deadline_exceeded")
        return
      }
      lastX = Int(ex.rounded())
      lastY = Int(ey.rounded())
      _ = poster.postDragStep(x: lastX, y: lastY)
      let upOk = poster.postMouseUp(x: lastX, y: lastY, button: "left", clickState: 1)
      isDown = false
      finishWithAudit(upOk, upOk ? "ok" : "post_failed")

    case "scroll":
      let w1 = Int32(finiteInt64(params["wheel1"])!)
      let w2 = Int32(finiteInt64(params["wheel2"])!)
      let ok = poster.postScroll(wheel1: w1, wheel2: w2)
      finishWithAudit(ok, ok ? "ok" : "post_failed")

    case "key":
      let keyCode = CGKeyCode(finiteInt64(params["keyCode"])!)
      let modNames = (params["modifiers"] as? [String]) ?? []
      var cumulativeFlags = CGEventFlags()
      var heldModifiers: [(keyCode: CGKeyCode, flag: CGEventFlags)] = []
      var heldMainKey = false
      defer {
        if heldMainKey {
          _ = poster.postKey(keyCode: keyCode, down: false, flags: cumulativeFlags)
          heldMainKey = false
        }
        while let lastMod = heldModifiers.popLast() {
          cumulativeFlags.remove(lastMod.flag)
          _ = poster.postModifierKey(keyCode: lastMod.keyCode, down: false, flags: cumulativeFlags)
        }
      }

      for name in modNames {
        guard let spec = Self.modifierSpecMap[name] else {
          finishWithAudit(false, "invalid_params")
          return
        }
        if conn.isClosed { return }
        if conn.isCancelled(id) {
          finishWithAudit(false, "cancelled")
          return
        }
        if nowMs() > deadlineMs {
          finishWithAudit(false, "deadline_exceeded")
          return
        }
        cumulativeFlags.insert(spec.flag)
        guard poster.postModifierKey(keyCode: spec.keyCode, down: true, flags: cumulativeFlags) else {
          finishWithAudit(false, "post_failed")
          return
        }
        heldModifiers.append(spec)
      }

      if conn.isClosed { return }
      if conn.isCancelled(id) {
        finishWithAudit(false, "cancelled")
        return
      }
      if nowMs() > deadlineMs {
        finishWithAudit(false, "deadline_exceeded")
        return
      }
      guard poster.postKey(keyCode: keyCode, down: true, flags: cumulativeFlags) else {
        finishWithAudit(false, "post_failed")
        return
      }
      heldMainKey = true
      let upOk = poster.postKey(keyCode: keyCode, down: false, flags: cumulativeFlags)
      heldMainKey = false
      var modsOk = upOk
      while let lastMod = heldModifiers.popLast() {
        cumulativeFlags.remove(lastMod.flag)
        if !poster.postModifierKey(keyCode: lastMod.keyCode, down: false, flags: cumulativeFlags) {
          modsOk = false
        }
      }
      finishWithAudit(modsOk, modsOk ? "ok" : "post_failed")

    case "type_text":
      let text = (params["text"] as? String) ?? ""
      let units = Array(text.utf16)
      var heldUnit: UniChar? = nil
      defer {
        if let u = heldUnit {
          _ = poster.postUnicodeChar(u, down: false)
          heldUnit = nil
        }
      }
      for unit in units {
        if conn.isClosed { return }
        if conn.isCancelled(id) {
          finishWithAudit(false, "cancelled")
          return
        }
        if nowMs() > deadlineMs {
          finishWithAudit(false, "deadline_exceeded")
          return
        }
        guard poster.postUnicodeChar(unit, down: true) else {
          finishWithAudit(false, "post_failed")
          return
        }
        heldUnit = unit
        guard poster.postUnicodeChar(unit, down: false) else {
          heldUnit = nil
          finishWithAudit(false, "post_failed")
          return
        }
        heldUnit = nil
      }
      finishWithAudit(true, "ok")

    default:
      sendResponse(["id": id, "ok": false, "message": "unknown_command"], to: conn)
    }
  }
}

#if TESTING
extension InputAutomationSocketServer {
  func cloexecAudit() -> (lockOk: Bool, listenOk: Bool, clientCount: Int, clientsOk: Bool) {
    let lockFlags = lockFd >= 0 ? fcntl(lockFd, F_GETFD, 0) : -1
    let listenFlags = listenFd >= 0 ? fcntl(listenFd, F_GETFD, 0) : -1
    stateLock.lock()
    let fds = Array(connections.keys)
    stateLock.unlock()
    let clientsOk = !fds.isEmpty && fds.allSatisfy { fd in
      let fl = fcntl(fd, F_GETFD, 0)
      return fl >= 0 && (fl & FD_CLOEXEC) != 0
    }
    return (
      lockFlags >= 0 && (lockFlags & FD_CLOEXEC) != 0,
      listenFlags >= 0 && (listenFlags & FD_CLOEXEC) != 0,
      fds.count,
      clientsOk
    )
  }

  func makeUnixAddrForTest(_ path: String) -> sockaddr_un? {
    makeUnixSockAddr(path)
  }
}

private final class RecordingInputEventPoster: InputEventPoster {
  private let logPath: String
  private let trusted: Bool
  private let fixtureDisplays: [[String: Any]]?
  private let fixtureMainId: UInt32?
  private let failOnKeyEvent: Int?
  private var keyEventCount = 0
  private let writeLock = NSLock()
  private let displayProvider = CGEventInputPoster()

  init(
    logPath: String,
    trusted: Bool,
    fixtureDisplays: [[String: Any]]? = nil,
    fixtureMainId: UInt32? = nil,
    failOnKeyEvent: Int? = nil
  ) {
    self.logPath = logPath
    self.trusted = trusted
    self.fixtureDisplays = fixtureDisplays
    self.fixtureMainId = fixtureMainId
    self.failOnKeyEvent = failOnKeyEvent
    try? "".write(toFile: logPath, atomically: true, encoding: .utf8)
  }

  private func record(_ entry: [String: Any]) {
    writeLock.lock()
    defer { writeLock.unlock() }
    var tagged = entry
    tagged["userData"] = 0x5745444E
    tagged["tMs"] = Int64(DispatchTime.now().uptimeNanoseconds / 1_000_000)
    guard var data = try? JSONSerialization.data(withJSONObject: tagged) else { return }
    data.append(0x0A)
    if let handle = FileHandle(forWritingAtPath: logPath) {
      _ = try? handle.seekToEnd()
      try? handle.write(contentsOf: data)
      try? handle.close()
    } else {
      FileManager.default.createFile(atPath: logPath, contents: data, attributes: nil)
    }
  }

  func isAccessibilityTrusted() -> Bool { trusted }

  func mousePosition() -> (x: Double, y: Double)? { (120, 240) }

  func mainDisplayId() -> UInt32 {
    fixtureMainId ?? displayProvider.mainDisplayId()
  }

  func activeDisplays() -> [[String: Any]] {
    if let fixtureDisplays = fixtureDisplays {
      return fixtureDisplays
    }
    let real = displayProvider.activeDisplays()
    if !real.isEmpty { return real }
    return [["index": 0, "displayId": 1, "isMain": true, "x": 0, "y": 0, "width": 1440, "height": 900, "scale": 2.0]]
  }

  func postMove(x: Int, y: Int) -> Bool {
    record(["event": "move", "x": x, "y": y])
    return true
  }

  func postMouseDown(x: Int, y: Int, button: String, clickState: Int64) -> Bool {
    record(["event": "mouseDown", "x": x, "y": y, "button": button, "clickState": clickState])
    return true
  }

  func postMouseUp(x: Int, y: Int, button: String, clickState: Int64) -> Bool {
    record(["event": "mouseUp", "x": x, "y": y, "button": button, "clickState": clickState])
    return true
  }

  func postDragStep(x: Int, y: Int) -> Bool {
    record(["event": "dragStep", "x": x, "y": y])
    return true
  }

  func postScroll(wheel1: Int32, wheel2: Int32) -> Bool {
    record(["event": "scroll", "wheel1": Int(wheel1), "wheel2": Int(wheel2)])
    return true
  }

  private func nextKeyEventAllowed() -> Bool {
    writeLock.lock()
    keyEventCount += 1
    let current = keyEventCount
    writeLock.unlock()
    if let failIdx = failOnKeyEvent, current == failIdx {
      return false
    }
    return true
  }

  func postModifierKey(keyCode: CGKeyCode, down: Bool, flags: CGEventFlags) -> Bool {
    guard nextKeyEventAllowed() else { return false }
    record(["event": down ? "modifierDown" : "modifierUp", "keyCode": Int(keyCode), "flags": Int(flags.rawValue)])
    return true
  }

  func postKey(keyCode: CGKeyCode, down: Bool, flags: CGEventFlags) -> Bool {
    guard nextKeyEventAllowed() else { return false }
    record(["event": down ? "keyDown" : "keyUp", "keyCode": Int(keyCode), "flags": Int(flags.rawValue)])
    return true
  }

  func postUnicodeChar(_ unit: UniChar, down: Bool) -> Bool {
    guard nextKeyEventAllowed() else { return false }
    record(["event": down ? "unicodeDown" : "unicodeUp", "unit": Int(unit)])
    return true
  }
}

private func runFdReuseRaceSelfTest() -> Int32 {
  // 1) Deterministic socketpair write-timeout test on full nonblocking buffer.
  var tsv: [Int32] = [-1, -1]
  guard Darwin.socketpair(AF_UNIX, SOCK_STREAM, 0, &tsv) == 0 else { return 10 }
  var tNoSig: Int32 = 1
  _ = Darwin.setsockopt(tsv[0], SOL_SOCKET, SO_NOSIGPIPE, &tNoSig, socklen_t(MemoryLayout<Int32>.size))
  var tBuf: Int32 = 1024
  _ = Darwin.setsockopt(tsv[0], SOL_SOCKET, SO_SNDBUF, &tBuf, socklen_t(MemoryLayout<Int32>.size))
  let tFlags = fcntl(tsv[0], F_GETFL, 0)
  if tFlags >= 0 { _ = fcntl(tsv[0], F_SETFL, tFlags | O_NONBLOCK) }
  let timeoutConn = InputSocketConnection(fd: tsv[0])
  let fillChunk = [UInt8](repeating: 0x42, count: 4096)
  while true {
    let n = fillChunk.withUnsafeBytes { Darwin.write(tsv[0], $0.baseAddress!, fillChunk.count) }
    if n <= 0 { break }
  }
  let bigMsg = String(repeating: "T", count: 8192)
  let timedOutOk = !timeoutConn.writeJson(["id": 1, "ok": true, "message": bigMsg], timeoutMs: 40)
  _ = timeoutConn.closeSafely()
  Darwin.close(tsv[1])
  guard timedOutOk && timeoutConn.isClosed else { return 11 }

  // 2) Deterministic blocked-writer unblock via shutdown(SHUT_RDWR), concurrent close, and FD reuse protection.
  var sv: [Int32] = [-1, -1]
  guard Darwin.socketpair(AF_UNIX, SOCK_STREAM, 0, &sv) == 0 else { return 1 }
  var sNoSig: Int32 = 1
  _ = Darwin.setsockopt(sv[0], SOL_SOCKET, SO_NOSIGPIPE, &sNoSig, socklen_t(MemoryLayout<Int32>.size))
  var smallBuf: Int32 = 1024
  _ = Darwin.setsockopt(sv[0], SOL_SOCKET, SO_SNDBUF, &smallBuf, socklen_t(MemoryLayout<Int32>.size))
  let flags = fcntl(sv[0], F_GETFL, 0)
  if flags >= 0 { _ = fcntl(sv[0], F_SETFL, flags | O_NONBLOCK) }

  let conn = InputSocketConnection(fd: sv[0])
  let filler = [UInt8](repeating: 0x41, count: 4096)
  while true {
    let n = filler.withUnsafeBytes { Darwin.write(sv[0], $0.baseAddress!, filler.count) }
    if n <= 0 { break }
  }

  let bigText = String(repeating: "Z", count: 8192)
  let entered = DispatchSemaphore(value: 0)
  let finished = DispatchSemaphore(value: 0)
  var writeResult = true
  DispatchQueue.global().async {
    entered.signal()
    writeResult = conn.writeJson(["id": 1, "ok": true, "message": bigText], timeoutMs: 2000)
    finished.signal()
  }
  entered.wait()
  // Allow writer thread to enter poll(), then 4 concurrent closeSafely() calls race; exactly 1 initiates shutdown+close.
  usleep(20_000)
  let closeGroup = DispatchGroup()
  let countLock = NSLock()
  var closeInitiators = 0
  for _ in 0..<4 {
    closeGroup.enter()
    DispatchQueue.global().async {
      if conn.closeSafely() {
        countLock.lock()
        closeInitiators += 1
        countLock.unlock()
      }
      closeGroup.leave()
    }
  }
  guard closeGroup.wait(timeout: .now() + 1.0) == .success,
        finished.wait(timeout: .now() + 1.0) == .success,
        writeResult == false,
        closeInitiators == 1 else {
    Darwin.close(sv[1])
    return 2
  }

  // Reuse the exact numeric FD sv[0] as the write end of a fresh pipe, keeping the read end on a distinct FD.
  var pipeFds: [Int32] = [-1, -1]
  guard Darwin.pipe(&pipeFds) == 0 else {
    Darwin.close(sv[1])
    return 3
  }
  let safeReadFd = fcntl(pipeFds[0], F_DUPFD_CLOEXEC, sv[0] + 1)
  Darwin.close(pipeFds[0])
  guard safeReadFd >= 0 else {
    Darwin.close(pipeFds[1])
    Darwin.close(sv[1])
    return 3
  }
  _ = Darwin.dup2(pipeFds[1], sv[0])
  Darwin.close(pipeFds[1])
  let pf = fcntl(safeReadFd, F_GETFL, 0)
  if pf >= 0 { _ = fcntl(safeReadFd, F_SETFL, pf | O_NONBLOCK) }

  // Repeated close attempt after FD reuse MUST NOT close/shutdown the reused descriptor.
  let repeatClosed = conn.closeSafely()
  let lateWrite = conn.writeJson(["id": 2, "ok": true, "message": "LEAK"], timeoutMs: 200)
  var checkBuf = [UInt8](repeating: 0, count: 64)
  let leakedBytes = Darwin.read(safeReadFd, &checkBuf, checkBuf.count)

  // Verify the reused FD sv[0] still writes cleanly to safeReadFd (was not closed or shut down by repeated close).
  let probe = Array("OK".utf8)
  let probeWritten = probe.withUnsafeBytes { Darwin.write(sv[0], $0.baseAddress!, probe.count) }
  var probeOut = [UInt8](repeating: 0, count: 8)
  let probeRead = Darwin.read(safeReadFd, &probeOut, probeOut.count)

  Darwin.close(safeReadFd)
  Darwin.close(sv[0])
  Darwin.close(sv[1])
  guard repeatClosed == false && lateWrite == false && leakedBytes <= 0 && probeWritten == 2 && probeRead == 2 else {
    return 4
  }
  return 0
}

private func runConcurrentTwoThreadCloseSelfTest() -> Int32 {
  var sv: [Int32] = [-1, -1]
  guard Darwin.socketpair(AF_UNIX, SOCK_STREAM, 0, &sv) == 0 else { return 1 }
  let conn = InputSocketConnection(fd: sv[0], connectionId: 101)
  let ready = DispatchSemaphore(value: 0)
  let go1 = DispatchSemaphore(value: 0)
  let go2 = DispatchSemaphore(value: 0)
  let group = DispatchGroup()
  let resultLock = NSLock()
  var results: [Bool] = []

  for go in [go1, go2] {
    group.enter()
    DispatchQueue.global(qos: .userInitiated).async {
      ready.signal()
      go.wait()
      let won = conn.closeSafely()
      resultLock.lock()
      results.append(won)
      resultLock.unlock()
      group.leave()
    }
  }
  ready.wait()
  ready.wait()
  go1.signal()
  go2.signal()
  guard group.wait(timeout: .now() + 2.0) == .success else {
    Darwin.close(sv[1])
    return 2
  }
  Darwin.close(sv[1])
  let trueCount = results.filter { $0 }.count
  let falseCount = results.filter { !$0 }.count
  return (trueCount == 1 && falseCount == 1 && conn.isClosed) ? 0 : 3
}

private func runRepeatedCloseSelfTest() -> Int32 {
  var sv: [Int32] = [-1, -1]
  guard Darwin.socketpair(AF_UNIX, SOCK_STREAM, 0, &sv) == 0 else { return 1 }
  let conn = InputSocketConnection(fd: sv[0], connectionId: 102)
  let first = conn.closeSafely()
  let second = conn.closeSafely()
  let third = conn.closeSafely()
  guard first == true && second == false && third == false else {
    Darwin.close(sv[1])
    return 2
  }

  var pipeFds: [Int32] = [-1, -1]
  guard Darwin.pipe(&pipeFds) == 0 else {
    Darwin.close(sv[1])
    return 3
  }
  let safeReadFd = fcntl(pipeFds[0], F_DUPFD_CLOEXEC, sv[0] + 1)
  Darwin.close(pipeFds[0])
  guard safeReadFd >= 0 else {
    Darwin.close(pipeFds[1])
    Darwin.close(sv[1])
    return 4
  }
  _ = Darwin.dup2(pipeFds[1], sv[0])
  Darwin.close(pipeFds[1])
  let fourthAfterReuse = conn.closeSafely()
  let probe = Array("OK".utf8)
  let probeWritten = probe.withUnsafeBytes { Darwin.write(sv[0], $0.baseAddress!, probe.count) }
  var probeOut = [UInt8](repeating: 0, count: 8)
  let probeRead = Darwin.read(safeReadFd, &probeOut, probeOut.count)
  Darwin.close(safeReadFd)
  Darwin.close(sv[0])
  Darwin.close(sv[1])
  return (fourthAfterReuse == false && probeWritten == 2 && probeRead == 2) ? 0 : 5
}

private func runBlockedWriterCloseSelfTest() -> Int32 {
  var sv: [Int32] = [-1, -1]
  guard Darwin.socketpair(AF_UNIX, SOCK_STREAM, 0, &sv) == 0 else { return 1 }
  var sNoSig: Int32 = 1
  _ = Darwin.setsockopt(sv[0], SOL_SOCKET, SO_NOSIGPIPE, &sNoSig, socklen_t(MemoryLayout<Int32>.size))
  var smallBuf: Int32 = 1024
  _ = Darwin.setsockopt(sv[0], SOL_SOCKET, SO_SNDBUF, &smallBuf, socklen_t(MemoryLayout<Int32>.size))
  let flags = fcntl(sv[0], F_GETFL, 0)
  if flags >= 0 { _ = fcntl(sv[0], F_SETFL, flags | O_NONBLOCK) }

  let conn = InputSocketConnection(fd: sv[0], connectionId: 103)
  let filler = [UInt8](repeating: 0x41, count: 4096)
  while true {
    let n = filler.withUnsafeBytes { Darwin.write(sv[0], $0.baseAddress!, filler.count) }
    if n <= 0 { break }
  }

  let bigText = String(repeating: "B", count: 8192)
  let entered = DispatchSemaphore(value: 0)
  let finished = DispatchSemaphore(value: 0)
  var writeResult = true
  DispatchQueue.global(qos: .userInitiated).async {
    entered.signal()
    writeResult = conn.writeJson(["id": 1, "ok": true, "message": bigText], timeoutMs: 5000)
    finished.signal()
  }
  entered.wait()
  sched_yield()
  let closeWon = conn.closeSafely()
  // Blocked 5s write must unblock immediately via shutdown(SHUT_RDWR) well before 500ms.
  guard finished.wait(timeout: .now() + 0.5) == .success, writeResult == false, closeWon == true, conn.isClosed else {
    Darwin.close(sv[1])
    return 2
  }
  Darwin.close(sv[1])
  return 0
}
#endif

enum GlobalKeyDownAction: Equatable {
  case ignoreSynthetic
  case handleEscape(isDoubleEsc: Bool, shouldCancel: Bool)
  case triggerTakeover
  case ignore
}

final class WednesdayMenuBarApp: NSObject, NSApplicationDelegate {
  static func classifyGlobalKeyDown(
    keyCode: UInt16,
    eventSourceUserData: Int64?,
    isDoubleEsc: Bool,
    isManualOrbActive: Bool,
    isVoiceBusy: Bool,
    isSkydiveActive: Bool,
    isSkydivePaused: Bool,
    isSkydiveAgentControlling: Bool
  ) -> GlobalKeyDownAction {
    if eventSourceUserData == 0x5745444E {
      return .ignoreSynthetic
    }
    if keyCode == 53 {
      let shouldCancel = isDoubleEsc || isManualOrbActive || isVoiceBusy || isSkydiveActive
      return .handleEscape(isDoubleEsc: isDoubleEsc, shouldCancel: shouldCancel)
    }
    if isSkydiveActive && !isSkydivePaused && isSkydiveAgentControlling {
      return .triggerTakeover
    }
    return .ignore
  }

  private lazy var inputSocketServer = InputAutomationSocketServer(
    captureScreenHandler: { [weak self] timeoutMs, completion in
      guard let self = self else {
        completion(false, nil, "screen_capture_unavailable")
        return
      }
      if #available(macOS 12.3, *), let stream = self.skydiveScreenStream as? SkydiveScreenStream {
        stream.captureFreshFrame(timeoutMs: timeoutMs, completion: completion)
      } else {
        completion(false, nil, "screen_capture_unavailable")
      }
    }
  )
  private var helperStatusItem: NSMenuItem!
  private var statusItem: NSStatusItem!
  private var orbController: SiriOrbWindowController!
  private var commandBar: CommandBarController!
  private let speechListener = LiveSpeechListener()
  private let wakeDetector = WakeWordDetector()
  private let bargeInDetector = WakeWordDetector(wakeWords: ["hey lucky", "lucky", "hey jarvis", "jarvis", "stop", "wait", "ruko", "bas", "cancel"])
  private let warmTts = WarmTtsClient()
  private var wakeToggleItem: NSMenuItem!
  private var stopScreenAssistItem: NSMenuItem!
  private var skydivePauseItem: NSMenuItem!
  private var wakeEnabled = true
  private var isSkydiveActive = false
  private var isSkydivePaused = false
  private var isScreenAssistActive = false
  private var isSkydiveAgentControlling = false
  private var lastMouseTakeoverPoint: NSPoint?
  private var skydiveProcess: Process?
  private var skydiveStdin: FileHandle?
  private var skydiveBuffer = Data()
  private var skydiveOverlay: SkydiveOverlayController!
  private var skydiveHud: SkydiveHudController!
  private var skydiveScreenStream: Any?
  private var pollTimer: Timer?
  private var spaceHotKeyRef: EventHotKeyRef?
  private var micHotKeyRef: EventHotKeyRef?
  private var skydiveHotKeyRef: EventHotKeyRef?
  private var isManualOrbActive = false
  private var isVoiceBusy = false
  private var isInterrupted = false
  private var lastEscPressAt: Date?
  private var activeProcess: Process?
  private var activeSayProcess: Process?
  private let sayProcessLock = NSLock()
  private let speechCoordinator = SpeechTurnCoordinator()
  private var pendingWakeResumeWorkItem: DispatchWorkItem?
  private var wakeResumeGeneration: UInt64 = 0

  private func setActiveSayProcess(_ proc: Process?) {
    sayProcessLock.lock()
    activeSayProcess = proc
    sayProcessLock.unlock()
  }

  private func clearActiveSayProcess(_ proc: Process) {
    sayProcessLock.lock()
    if activeSayProcess === proc {
      activeSayProcess = nil
    }
    sayProcessLock.unlock()
  }

  private func terminateActiveSayProcess() {
    sayProcessLock.lock()
    let proc = activeSayProcess
    activeSayProcess = nil
    sayProcessLock.unlock()
    proc?.terminate()
  }
  private lazy var projectRoot: String = resolveProjectRoot()

  func applicationDidFinishLaunching(_ notification: Notification) {
    globalAppDelegate = self
    orbController = SiriOrbWindowController()
    skydiveOverlay = SkydiveOverlayController()
    skydiveHud = SkydiveHudController(
      onPauseResume: { [weak self] in
        self?.toggleSkydivePause()
      },
      onStop: { [weak self] in
        self?.stopSkydiveMode()
      }
    )
    if #available(macOS 12.3, *) {
      skydiveScreenStream = SkydiveScreenStream()
    }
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
      if let icon = NSImage(systemSymbolName: "waveform.circle.fill", accessibilityDescription: "Lucky AI Assistant") {
        icon.isTemplate = true
        button.image = icon
        button.title = ""
      } else {
        button.title = "L"
      }
      button.setAccessibilityLabel("Lucky AI Assistant")
      button.toolTip = "Lucky — ⌥+M to speak, ⌥+Space to type, ⌥+W for Wake Word"
    }

    let menu = NSMenu()
    menu.addItem(makeItem("Speak Command (⌥+M)", action: #selector(triggerVoiceCommand), key: "m"))
    menu.addItem(makeItem("Type Command (⌥+Space)", action: #selector(toggleCommandBar), key: " "))
    wakeToggleItem = makeItem("Wake Word: Lucky / Jarvis (⌥+W)", action: #selector(toggleWakeWord), key: "w")
    wakeToggleItem.state = .on
    menu.addItem(wakeToggleItem)
    menu.addItem(NSMenuItem.separator())
    skydivePauseItem = makeItem("Pause / Resume Lucky", action: #selector(toggleSkydivePause), key: "p")
    skydivePauseItem.isEnabled = false
    menu.addItem(skydivePauseItem)
    stopScreenAssistItem = makeItem("Stop Screen Assistance", action: #selector(stopScreenAssistance), key: "")
    stopScreenAssistItem.isEnabled = false
    menu.addItem(stopScreenAssistItem)
    menu.addItem(makeItem("Preview Orb", action: #selector(previewOrb), key: "o"))
    helperStatusItem = NSMenuItem(title: "Input helper ready", action: nil, keyEquivalent: "")
    helperStatusItem.isEnabled = false
    menu.addItem(helperStatusItem)
    menu.addItem(NSMenuItem.separator())
    menu.addItem(makeItem("Cancel / Stop Speaking", action: #selector(stopAll), key: "x"))
    menu.addItem(makeItem("Quit Lucky", action: #selector(quitApp), key: "q"))

    statusItem.menu = menu
    registerHotKeys()
    switch inputSocketServer.start() {
    case .started:
      helperStatusItem.title = "Input helper active"
    case .lockHeld:
      fputs("[InputSocket] Duplicate Lucky instance exiting cleanly.\n", stderr)
      NSApplication.shared.terminate(nil)
      return
    case .failed(let reason):
      fputs("[InputSocket] Startup failed (\(reason)); keeping menu bar active.\n", stderr)
      helperStatusItem.title = "Input helper unavailable"
    }
    DispatchQueue.global(qos: .utility).async { [weak self] in
      guard let self = self else { return }
      self.warmTts.warmUp(projectRoot: self.projectRoot, edgeBin: self.resolveEdgeTtsBinary())
    }
    resumeWakeWordIfNeeded()

    NSEvent.addGlobalMonitorForEvents(matching: .keyDown) { [weak self] event in
      guard let self = self else { return }
      let userData = event.cgEvent?.getIntegerValueField(.eventSourceUserData)
      if userData == 0x5745444E {
        return
      }
      var isDoubleEsc = false
      if event.keyCode == 53 {
        let now = Date()
        isDoubleEsc = self.lastEscPressAt.map { now.timeIntervalSince($0) <= 0.6 } ?? false
        self.lastEscPressAt = now
      }
      let action = Self.classifyGlobalKeyDown(
        keyCode: event.keyCode,
        eventSourceUserData: userData,
        isDoubleEsc: isDoubleEsc,
        isManualOrbActive: self.isManualOrbActive,
        isVoiceBusy: self.isVoiceBusy,
        isSkydiveActive: self.isSkydiveActive,
        isSkydivePaused: self.isSkydivePaused,
        isSkydiveAgentControlling: self.isSkydiveAgentControlling
      )
      switch action {
      case .ignoreSynthetic, .ignore:
        return
      case .handleEscape(let dbl, let shouldCancel):
        guard shouldCancel else { return }
        DispatchQueue.main.async {
          if dbl {
            self.syncScreenAssistance(active: false)
            self.stopSkydiveMode()
            self.cancelCurrentActivity()
          } else if self.isSkydiveActive {
            self.stopSkydiveMode()
          } else {
            self.cancelCurrentActivity()
          }
        }
      case .triggerTakeover:
        DispatchQueue.main.async {
          self.sendSkydiveMessage(["type": "manual_takeover"])
        }
      }
    }

    NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .mouseMoved, .leftMouseDragged, .rightMouseDragged]) { [weak self] event in
      guard let self = self, self.isSkydiveActive, !self.isSkydivePaused, self.isSkydiveAgentControlling else {
        self?.lastMouseTakeoverPoint = nil
        return
      }
      // Ignore synthetic events tagged by Wednesday
      if let cg = event.cgEvent, cg.getIntegerValueField(.eventSourceUserData) == 0x5745444E {
        self.lastMouseTakeoverPoint = nil
        return
      }
      if event.type == .mouseMoved {
        let loc = NSEvent.mouseLocation
        if let prev = self.lastMouseTakeoverPoint {
          let dist = hypot(loc.x - prev.x, loc.y - prev.y)
          if dist < 12.0 { return }
        } else {
          self.lastMouseTakeoverPoint = loc
          return
        }
      }
      DispatchQueue.main.async {
        self.lastMouseTakeoverPoint = nil
        self.sendSkydiveMessage(["type": "manual_takeover"])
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

    let skydiveID = EventHotKeyID(signature: 0x5745444E, id: 3)
    RegisterEventHotKey(UInt32(kVK_ANSI_S), UInt32(optionKey), skydiveID, GetApplicationEventTarget(), 0, &skydiveHotKeyRef)
  }

  @objc func toggleSkydiveMode() {
    cancelPendingWakeWordResume()
    wakeDetector.stop()
    interruptActiveTurnForNewInput()
    pausePlayingMedia()
    guard ensureLuckySessionRunning() else { return }
    isManualOrbActive = true
    commandBar.hide()
    listenSkydiveLoop()
  }

  @objc private func toggleSkydivePause() {
    guard isSkydiveActive else { return }
    isSkydivePaused.toggle()
    if isSkydivePaused {
      speechListener.stop(deliverResult: false)
      sendSkydiveMessage(["type": "pause"])
    } else {
      sendSkydiveMessage(["type": "resume"])
      listenSkydiveLoop()
    }
  }

  @objc private func stopScreenAssistance() {
    syncScreenAssistance(active: false)
    sendSkydiveMessage(["type": "stop_screen_assist"])
  }

  private func syncScreenAssistance(active: Bool) {
    guard active != isScreenAssistActive else { return }
    isScreenAssistActive = active
    stopScreenAssistItem.isEnabled = active
    if #available(macOS 12.3, *), let stream = skydiveScreenStream as? SkydiveScreenStream {
      if active {
        stream.start(consumer: "lucky_screen_assist", fps: 2.0, width: 1280, height: 720) { [weak self] errMsg in
          DispatchQueue.main.async {
            self?.orbController.apply(state: "listening", text: errMsg)
          }
        }
      } else {
        stream.stop(consumer: "lucky_screen_assist")
      }
    }
  }

  @discardableResult
  private func ensureLuckySessionRunning() -> Bool {
    if isSkydiveActive, let proc = skydiveProcess, proc.isRunning {
      return true
    }
    wakeDetector.stop()
    isSkydiveActive = true
    isSkydivePaused = false
    skydivePauseItem.isEnabled = true

    // ScreenCaptureKit stays OFF until the unified Lucky runtime requests screen assistance.
    syncScreenAssistance(active: false)

    let workerPath = "\(projectRoot)/src/skydive/session-cli.mjs"
    let nodePath = FileManager.default.isExecutableFile(atPath: "/opt/homebrew/bin/node")
      ? "/opt/homebrew/bin/node"
      : "/usr/local/bin/node"
    let task = Process()
    task.launchPath = nodePath
    task.currentDirectoryURL = URL(fileURLWithPath: projectRoot)
    task.arguments = [workerPath]
    var env = ProcessInfo.processInfo.environment
    env["PATH"] = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
    task.environment = env

    let inPipe = Pipe()
    let outPipe = Pipe()
    task.standardInput = inPipe
    task.standardOutput = outPipe
    task.standardError = FileHandle.nullDevice
    do {
      try task.run()
      skydiveProcess = task
      skydiveStdin = inPipe.fileHandleForWriting
      outPipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
        let data = handle.availableData
        if data.isEmpty {
          handle.readabilityHandler = nil
          return
        }
        DispatchQueue.main.async {
          self?.consumeSkydiveOutput(data)
        }
      }
      return true
    } catch {
      orbController.apply(state: "listening", text: "Failed to start Lucky session.")
      stopSkydiveMode()
      return false
    }
  }

  private func startSkydiveMode(listenAfter: Bool = true) {
    cancelPendingWakeWordResume()
    guard ensureLuckySessionRunning() else { return }
    isManualOrbActive = true
    if listenAfter {
      listenSkydiveLoop()
    }
  }

  private func stopSkydiveMode() {
    guard isSkydiveActive else { return }
    isSkydiveActive = false
    isSkydivePaused = false
    isManualOrbActive = false
    speechListener.stop(deliverResult: false)
    bargeInDetector.stop()
    _ = speechCoordinator.interrupt()
    terminateActiveSayProcess()
    sendSkydiveMessage(["type": "stop"])
    try? skydiveStdin?.close()
    skydiveStdin = nil
    let proc = skydiveProcess
    skydiveProcess = nil
    if let proc = proc, proc.isRunning {
      DispatchQueue.global(qos: .utility).async {
        let deadline = Date().addingTimeInterval(0.4)
        while proc.isRunning && Date() < deadline {
          Thread.sleep(forTimeInterval: 0.02)
        }
        if proc.isRunning {
          proc.terminate()
          let killDeadline = Date().addingTimeInterval(0.2)
          while proc.isRunning && Date() < killDeadline {
            Thread.sleep(forTimeInterval: 0.02)
          }
          if proc.isRunning {
            kill(proc.processIdentifier, SIGKILL)
          }
        }
      }
    }
    skydiveBuffer.removeAll()
    skydiveOverlay.highlight(rect: nil)
    skydiveHud.hide()
    isSkydiveAgentControlling = false
    syncScreenAssistance(active: false)
    skydivePauseItem.isEnabled = false
    orbController.apply(state: "idle", text: "")
    resumeWakeWordIfNeeded()
  }

  private func sendSkydiveMessage(_ payload: [String: Any]) {
    guard let handle = skydiveStdin,
          var data = try? JSONSerialization.data(withJSONObject: payload) else {
      return
    }
    data.append(0x0A)
    handle.write(data)
  }

  private func consumeSkydiveOutput(_ data: Data) {
    skydiveBuffer.append(data)
    while let nl = skydiveBuffer.firstIndex(of: 0x0A) {
      let lineData = skydiveBuffer.subdata(in: 0..<nl)
      skydiveBuffer.removeSubrange(0...nl)
      if let line = String(data: lineData, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
         !line.isEmpty {
        handleSkydiveWorkerLine(line)
      }
    }
  }

  private func handleSkydiveWorkerLine(_ line: String) {
    guard let data = line.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let type = obj["type"] as? String else {
      return
    }

    if type == "event" {
      let rawState = (obj["state"] as? String) ?? "listening"
      let text = (obj["text"] as? String) ?? ""
      let screenActive = (obj["screenActive"] as? Bool) ?? false
      syncScreenAssistance(active: screenActive && rawState != "idle")
      if let rectDict = obj["targetRect"] as? [String: Any],
         let rx = rectDict["x"] as? Double,
         let ry = rectDict["y"] as? Double,
         let rw = rectDict["width"] as? Double,
         let rh = rectDict["height"] as? Double {
        skydiveOverlay.highlight(rect: NSRect(x: rx, y: ry, width: rw, height: rh))
      } else {
        skydiveOverlay.highlight(rect: nil)
    skydiveHud.hide()
    isSkydiveAgentControlling = false
      }

      if rawState == "paused" {
        isSkydivePaused = true
        isSkydiveAgentControlling = false
        speechListener.stop(deliverResult: false)
      } else {
        isSkydiveAgentControlling = (obj["agentControlling"] as? Bool) ?? false
      }
      let activeApp = (obj["activeApp"] as? String) ?? ""
      let currentTask = (obj["currentTask"] as? String) ?? ""
      let completedCount = (obj["completedSteps"] as? [Any])?.count ?? 0
      let remainingCount = (obj["remainingSteps"] as? [Any])?.count ?? 0
      skydiveHud.update(
        state: rawState,
        activeApp: activeApp,
        agentControlling: isSkydiveAgentControlling,
        currentTask: currentTask,
        completedCount: completedCount,
        remainingCount: remainingCount,
        text: text,
        paused: isSkydivePaused
      )
      let orbState = (rawState == "understanding" || rawState == "planning" || rawState == "acting" || rawState == "verifying" || rawState == "waiting_approval")
        ? "thinking"
        : (rawState == "paused" || rawState == "interrupted" || rawState == "error" ? "idle" : rawState)
      if rawState == "paused" || rawState == "interrupted" || rawState == "error" || rawState == "waiting_approval" {
        orbController.apply(state: rawState == "idle" ? "idle" : orbState == "idle" ? "listening" : orbState, text: "[\(rawState.uppercased())] \(text)")
      } else {
        orbController.apply(state: orbState, text: text)
      }
    } else if type == "speak", let text = obj["text"] as? String, !text.isEmpty {
      speakReply(text, enableBargeIn: true) { [weak self] in
        guard let self = self, self.isSkydiveActive, !self.isSkydivePaused else { return }
        self.listenSkydiveLoop()
      }
    } else if type == "stop_speech" {
      _ = speechCoordinator.interrupt()
      terminateActiveSayProcess()
      bargeInDetector.stop()
    }
  }

  private func listenSkydiveLoop() {
    guard ensureLuckySessionRunning(), !isSkydivePaused else { return }
    cancelPendingWakeWordResume()
    isVoiceBusy = true
    isManualOrbActive = true
    commandBar.hide()
    orbController.apply(state: "listening", text: "Listening...")
    let followUpRaw = envValue("LUCKY_FOLLOWUP_IDLE_MS", legacy: "WEDNESDAY_FOLLOWUP_IDLE_MS") ?? ""
    let followUpIdleSeconds = max(2.0, min(30.0, (Double(followUpRaw) ?? 5000.0) / 1000.0))
    let vadEndSeconds = max(0.9, min(3.0, (Double(envValue("LUCKY_VAD_SILENCE_MS", legacy: "WEDNESDAY_VAD_SILENCE_MS") ?? "") ?? 1200.0) / 1000.0))
    speechListener.start(
      initialIdleSeconds: followUpIdleSeconds,
      endOfSpeechSeconds: vadEndSeconds,
      onPartial: { [weak self] partial in
        guard let self = self, self.isSkydiveActive, !self.isSkydivePaused else { return }
        self.orbController.apply(state: "listening", text: partial)
        self.sendSkydiveMessage(["type": "partial", "text": partial])
      },
      onComplete: { [weak self] finalText, fallbackNeeded in
        guard let self = self, self.isSkydiveActive, !self.isSkydivePaused else { return }
        if fallbackNeeded && finalText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
          self.listenWithWhisperFallback()
          return
        }
        let trimmed = finalText.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
          self.sendSkydiveMessage(["type": "final", "text": trimmed])
        } else {
          self.enterStandbyPreservingSession()
        }
      }
    )
  }

  private func enterStandbyPreservingSession() {
    speechListener.stop(deliverResult: false)
    bargeInDetector.stop()
    isVoiceBusy = false
    isManualOrbActive = false
    isInterrupted = false
    orbController.apply(state: "idle", text: "")
    scheduleWakeWordResume(delay: 0.15)
  }

  private func envValue(_ luckyKey: String, legacy legacyKey: String) -> String? {
    let env = ProcessInfo.processInfo.environment
    if let val = env[luckyKey], !val.isEmpty {
      return val
    }
    if let legacy = env[legacyKey], !legacy.isEmpty {
      return legacy
    }
    return nil
  }

  private func speakReply(_ replyText: String, enableBargeIn: Bool = true, onDone: (() -> Void)? = nil) {
    let spoken = replyText
      .replacingOccurrences(of: "&quot;", with: "\"")
      .replacingOccurrences(of: "&#39;", with: "'")
      .replacingOccurrences(of: "&amp;", with: "&")
      .replacingOccurrences(of: "`", with: "")
      .replacingOccurrences(of: "*", with: "")
      .replacingOccurrences(of: "\r", with: " ")
      .replacingOccurrences(of: "\n", with: ". ")
      .trimmingCharacters(in: .whitespacesAndNewlines)

    guard !spoken.isEmpty else {
      DispatchQueue.main.async {
        onDone?()
      }
      return
    }

    let speechGen = speechCoordinator.beginSpeech()
    isInterrupted = false
    terminateActiveSayProcess()

    DispatchQueue.main.async {
      guard self.speechCoordinator.isCurrent(speechGen) else { return }
      self.cancelPendingWakeWordResume()
      self.speechListener.stop(deliverResult: false)
      self.orbController.apply(state: "speaking", text: spoken)
      if enableBargeIn {
        self.bargeInDetector.start(
          interruptOnAnySpeech: true,
          echoText: spoken,
          onSpeechInterrupt: { [weak self] in
            guard let self = self, self.speechCoordinator.interrupt(gen: speechGen) else { return }
            self.isInterrupted = true
            self.terminateActiveSayProcess()
            self.orbController.apply(state: "listening", text: "Listening...")
          },
          onWake: { [weak self] afterWake in
            guard let self = self else { return }
            _ = self.speechCoordinator.interrupt(gen: speechGen)
            self.isInterrupted = true
            self.terminateActiveSayProcess()
            self.bargeInDetector.stop()
            let trimmed = afterWake.trimmingCharacters(in: .whitespacesAndNewlines)
            if self.isSkydiveActive {
              self.sendSkydiveMessage(["type": "interrupt"])
            }
            self.interruptSpeakingAndListen(inlineCommand: trimmed)
          }
        )
      }

      DispatchQueue.global(qos: .userInitiated).async { [weak self] in
        guard let self = self else { return }
        let shouldContinue = { (self.isSkydiveActive || self.isVoiceBusy) && self.speechCoordinator.isCurrent(speechGen) }
        guard shouldContinue(), !self.isInterrupted else {
          DispatchQueue.main.async {
            if self.speechCoordinator.finishSpeech(gen: speechGen).isCurrent {
              self.bargeInDetector.stop()
            }
          }
          return
        }

        let voiceName = self.envValue("LUCKY_VOICE", legacy: "WEDNESDAY_VOICE") ?? "Rishi"
        let defaultNeural = self.containsDevanagari(spoken) ? "hi-IN-MadhurNeural" : "en-IN-PrabhatNeural"
        let neuralVoice = self.envValue("LUCKY_NEURAL_VOICE", legacy: "WEDNESDAY_NEURAL_VOICE") ?? defaultNeural
        let ttsMode = self.envValue("LUCKY_TTS", legacy: "WEDNESDAY_TTS")
        let chunks = self.splitSpeechChunks(spoken)
        let batchId = Int(Date().timeIntervalSince1970 * 1000)

        var playedNeural = false
        var remainingFallbackText: String? = nil
        if ttsMode != "system" && !self.warmTts.isEdgeTtsUnavailable && !chunks.isEmpty {
          let edgeBin = self.resolveEdgeTtsBinary()
          var prefetchedPath: String? = nil
          var prefetchedOk = false
          var prefetchGroup: DispatchGroup? = nil

          for (idx, chunk) in chunks.enumerated() {
            guard shouldContinue() && !self.isInterrupted else {
              if let path = prefetchedPath {
                prefetchGroup?.wait()
                try? FileManager.default.removeItem(atPath: path)
              }
              break
            }

            let chunkMp3: String
            let synthOk: Bool
            if let group = prefetchGroup, let path = prefetchedPath {
              group.wait()
              chunkMp3 = path
              synthOk = prefetchedOk
              prefetchGroup = nil
              prefetchedPath = nil
              prefetchedOk = false
            } else {
              chunkMp3 = "/tmp/lucky-say-\(batchId)-\(idx).mp3"
              synthOk = self.warmTts.synthesize(
                text: chunk,
                voice: neuralVoice,
                rate: "+12%",
                outPath: chunkMp3,
                projectRoot: self.projectRoot,
                edgeBin: edgeBin
              )
            }

            guard synthOk, shouldContinue(), !self.isInterrupted,
                  FileManager.default.fileExists(atPath: chunkMp3) else {
              try? FileManager.default.removeItem(atPath: chunkMp3)
              if shouldContinue() && !self.isInterrupted {
                remainingFallbackText = chunks[idx...].joined(separator: " ")
              }
              break
            }

            // Pre-synthesize the next sentence while afplay plays the current one.
            if idx + 1 < chunks.count && shouldContinue() && !self.isInterrupted {
              let nextChunk = chunks[idx + 1]
              let nextPath = "/tmp/lucky-say-\(batchId)-\(idx + 1).mp3"
              let group = DispatchGroup()
              group.enter()
              prefetchedPath = nextPath
              prefetchGroup = group
              DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                defer { group.leave() }
                guard let self = self, shouldContinue(), !self.isInterrupted else { return }
                prefetchedOk = self.warmTts.synthesize(
                  text: nextChunk,
                  voice: neuralVoice,
                  rate: "+12%",
                  outPath: nextPath,
                  projectRoot: self.projectRoot,
                  edgeBin: edgeBin
                )
              }
            }

            let playTask = Process()
            playTask.launchPath = "/usr/bin/afplay"
            playTask.arguments = [chunkMp3]
            self.setActiveSayProcess(playTask)
            try? playTask.run()
            playTask.waitUntilExit()
            self.clearActiveSayProcess(playTask)
            try? FileManager.default.removeItem(atPath: chunkMp3)

            if playTask.terminationStatus != 0 || !shouldContinue() || self.isInterrupted {
              if let path = prefetchedPath {
                prefetchGroup?.wait()
                try? FileManager.default.removeItem(atPath: path)
                prefetchGroup = nil
                prefetchedPath = nil
              }
              break
            }
            playedNeural = true
          }
        }

        let fallbackText = remainingFallbackText ?? (!playedNeural ? spoken : nil)
        if let textToSay = fallbackText, !textToSay.isEmpty, shouldContinue() && !self.isInterrupted {
          let sayTask = Process()
          sayTask.launchPath = "/usr/bin/say"
          sayTask.arguments = ["-v", voiceName, "-r", "188", textToSay]
          self.setActiveSayProcess(sayTask)
          try? sayTask.run()
          sayTask.waitUntilExit()
          self.clearActiveSayProcess(sayTask)
        }

        DispatchQueue.main.async {
          let finish = self.speechCoordinator.finishSpeech(gen: speechGen)
          guard finish.isCurrent else { return }
          self.bargeInDetector.stop()
          if finish.wasInterrupted || self.isInterrupted {
            self.isInterrupted = false
            return
          }
          onDone?()
        }
      }
    }
  }

  private func cancelPendingWakeWordResume() {
    wakeResumeGeneration &+= 1
    pendingWakeResumeWorkItem?.cancel()
    pendingWakeResumeWorkItem = nil
  }

  private func scheduleWakeWordResume(delay: TimeInterval) {
    cancelPendingWakeWordResume()
    let expectedGen = wakeResumeGeneration
    let item = DispatchWorkItem { [weak self] in
      guard let self = self,
            self.wakeResumeGeneration == expectedGen else { return }
      self.pendingWakeResumeWorkItem = nil
      self.resumeWakeWordIfNeeded()
    }
    pendingWakeResumeWorkItem = item
    DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: item)
  }

  private func resumeWakeWordIfNeeded() {
    cancelPendingWakeWordResume()
    guard wakeEnabled, !isVoiceBusy, !isManualOrbActive, !commandBar.isVisible else { return }
    wakeDetector.start { [weak self] afterWake in
      guard let self = self, !self.isVoiceBusy else { return }
      self.pausePlayingMedia()
      if afterWake.isEmpty {
        self.isVoiceBusy = true
        self.isManualOrbActive = true
        self.speakReply("Yes, I'm here.", enableBargeIn: true) { [weak self] in
          guard let self = self, self.isVoiceBusy else { return }
          self.listenSkydiveLoop()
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
    _ = speechCoordinator.interrupt()
    activeProcess?.terminate()
    activeProcess = nil
    terminateActiveSayProcess()
    isVoiceBusy = false
    isManualOrbActive = false
    isInterrupted = false
    orbController.apply(state: "idle", text: "")
    scheduleWakeWordResume(delay: 0.3)
  }

  @objc func toggleCommandBar() {
    cancelPendingWakeWordResume()
    wakeDetector.stop()
    if isVoiceBusy {
      cancelCurrentActivity()
    }
    if !commandBar.isVisible {
      pausePlayingMedia()
    }
    commandBar.toggle()
  }

  private func interruptActiveTurnForNewInput() {
    bargeInDetector.stop()
    speechListener.stop(deliverResult: false)
    _ = speechCoordinator.interrupt()
    activeProcess?.terminate()
    activeProcess = nil
    terminateActiveSayProcess()
    if isSkydiveActive {
      sendSkydiveMessage(["type": "interrupt"])
    }
  }

  @objc func triggerVoiceCommand() {
    cancelPendingWakeWordResume()
    wakeDetector.stop()
    interruptActiveTurnForNewInput()
    pausePlayingMedia()
    listenSkydiveLoop()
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

  private func listenWithWhisperFallback() {
    isVoiceBusy = true
    isManualOrbActive = true
    orbController.apply(state: "listening", text: "Listening (Mic)...")
    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      guard let self = self else { return }
      let task = Process()
      task.launchPath = "/bin/zsh"
      task.arguments = ["-lc", "cd '\(self.projectRoot)' && node src/cli.mjs --voice --transcribe-only"]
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

      let transcript = (String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? "")
        .components(separatedBy: .newlines)
        .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        .last { !$0.isEmpty && !$0.hasPrefix("[") } ?? ""

      DispatchQueue.main.async {
        if transcript.isEmpty {
          if self.isSkydiveActive {
            self.enterStandbyPreservingSession()
          } else {
            self.cancelCurrentActivity()
          }
        } else {
          self.executeCommand(transcript, allowFollowUp: true)
        }
      }
    }
  }

  private func executeCommand(_ text: String, allowFollowUp: Bool) {
    cancelPendingWakeWordResume()
    guard ensureLuckySessionRunning() else { return }
    isVoiceBusy = false
    isManualOrbActive = true
    orbController.apply(state: "thinking", text: text)
    sendSkydiveMessage(["type": "final", "text": text])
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

  private func splitSpeechChunks(_ text: String) -> [String] {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return [] }
    let terminators: Set<Character> = [".", "!", "?", "।", "॥", "\n"]
    let closingChars: Set<Character> = ["\"", "'", ")", "]", "”", "’"]
    let chars = Array(trimmed)
    var chunks: [String] = []
    var current = ""
    var i = 0
    while i < chars.count {
      let ch = chars[i]
      current.append(ch)
      let isBoundaryChar = terminators.contains(ch)
      let nextIsBoundaryFollower = (i + 1 == chars.count) || chars[i + 1].isWhitespace || closingChars.contains(chars[i + 1]) || terminators.contains(chars[i + 1])
      if isBoundaryChar && (ch == "\n" || nextIsBoundaryFollower) {
        while i + 1 < chars.count && (closingChars.contains(chars[i + 1]) || terminators.contains(chars[i + 1])) {
          i += 1
          current.append(chars[i])
        }
        let piece = current.trimmingCharacters(in: .whitespacesAndNewlines)
        if !piece.isEmpty {
          if let last = chunks.last, piece.count < 12 {
            chunks[chunks.count - 1] = "\(last) \(piece)"
          } else {
            chunks.append(piece)
          }
        }
        current = ""
      }
      i += 1
    }
    let tail = current.trimmingCharacters(in: .whitespacesAndNewlines)
    if !tail.isEmpty {
      if let last = chunks.last, tail.count < 12 {
        chunks[chunks.count - 1] = "\(last) \(tail)"
      } else {
        chunks.append(tail)
      }
    }
    return chunks.isEmpty ? [trimmed] : chunks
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
      self.terminateActiveSayProcess()
      self.orbController.apply(state: "listening", text: "Listening...")
    }
  }

  private func interruptSpeakingAndListen(inlineCommand: String) {
    DispatchQueue.main.async {
      guard self.isVoiceBusy || self.isSkydiveActive else { return }
      self.isInterrupted = true
      self.bargeInDetector.stop()
      self.terminateActiveSayProcess()
      let trimmed = inlineCommand.trimmingCharacters(in: .whitespacesAndNewlines)
      if !trimmed.isEmpty {
        self.executeCommand(trimmed, allowFollowUp: true)
      } else {
        self.listenSkydiveLoop()
      }
    }
  }

  private func makeItem(_ title: String, action: Selector, key: String) -> NSMenuItem {
    let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
    item.target = self
    return item
  }

  private func resolveProjectRoot() -> String {
    if let envRoot = envValue("LUCKY_ROOT", legacy: "WEDNESDAY_ROOT") {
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
    inputSocketServer.stop()
    stopSkydiveMode()
    wakeDetector.stop()
    cancelCurrentActivity()
    NSApplication.shared.terminate(nil)
  }

  func applicationWillTerminate(_ notification: Notification) {
    inputSocketServer.stop()
    stopSkydiveMode()
    wakeDetector.stop()
    cancelCurrentActivity()
  }
}

#if TESTING
func runSocketTestHarness() {
  let args = CommandLine.arguments
  if args.contains("--self-test-fd-race") {
    exit(runFdReuseRaceSelfTest())
  }
  if args.contains("--self-test-concurrent-close") {
    exit(runConcurrentTwoThreadCloseSelfTest())
  }
  if args.contains("--self-test-repeated-close") {
    exit(runRepeatedCloseSelfTest())
  }
  if args.contains("--self-test-blocked-writer-close") {
    exit(runBlockedWriterCloseSelfTest())
  }
  if args.contains("--self-test-capture-clock") {
    let minMs = ScreenFrameClock.currentHostMs()
    usleep(5_000)
    let afterMs = ScreenFrameClock.currentHostMs()
    guard minMs > 0,
          afterMs >= minMs,
          ScreenFrameClock.isFresh(sampleHostMs: minMs - 1, minCaptureHostMs: minMs) == false,
          ScreenFrameClock.isFresh(sampleHostMs: -1, minCaptureHostMs: minMs) == false,
          ScreenFrameClock.isFresh(sampleHostMs: 0, minCaptureHostMs: minMs) == false,
          ScreenFrameClock.isFresh(sampleHostMs: minMs, minCaptureHostMs: minMs) == true,
          ScreenFrameClock.isFresh(sampleHostMs: afterMs, minCaptureHostMs: minMs) == true else {
      fputs("capture clock self-test mismatch\n", stderr)
      exit(1)
    }
    exit(0)
  }
  if args.contains("--self-test-capture-file-isolation") {
    let tmpDir = NSTemporaryDirectory() + "wed-cap-iso-\(UUID().uuidString)"
    try? FileManager.default.createDirectory(atPath: tmpDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(atPath: tmpDir) }
    let sharedPath = (tmpDir as NSString).appendingPathComponent("shared-live-frame.png")
    let payload = Data("SHARED".utf8)
    _ = FileManager.default.createFile(atPath: sharedPath, contents: payload)
    let p1 = SkydiveScreenStream.makeCaptureFilePath(dir: tmpDir, waiterId: 1, seq: 1)
    let p2 = SkydiveScreenStream.makeCaptureFilePath(dir: tmpDir, waiterId: 2, seq: 1)
    guard p1 != p2,
          p1 != sharedPath,
          p2 != sharedPath,
          SkydiveScreenStream.writeRestrictedCaptureFile(Data("CAP1".utf8), to: p1),
          SkydiveScreenStream.writeRestrictedCaptureFile(Data("CAP2".utf8), to: p2) else {
      fputs("capture file creation failed\n", stderr)
      exit(1)
    }
    var st1 = Darwin.stat()
    var st2 = Darwin.stat()
    guard Darwin.lstat(p1, &st1) == 0 && (st1.st_mode & 0o777) == 0o600,
          Darwin.lstat(p2, &st2) == 0 && (st2.st_mode & 0o777) == 0o600 else {
      fputs("capture file mode not 0600\n", stderr)
      exit(2)
    }
    let stream = SkydiveScreenStream(framePath: sharedPath, captureDir: tmpDir)
    stream.stop(consumer: "verify-1")
    guard FileManager.default.fileExists(atPath: p1),
          FileManager.default.fileExists(atPath: p2) else {
      fputs("stop() deleted isolated capture file\n", stderr)
      exit(3)
    }
    exit(0)
  }
  if args.contains("--self-test-keydown-monitor") {
    let physicalKey = WednesdayMenuBarApp.classifyGlobalKeyDown(
      keyCode: 0, eventSourceUserData: 0, isDoubleEsc: false,
      isManualOrbActive: false, isVoiceBusy: false,
      isSkydiveActive: true, isSkydivePaused: false, isSkydiveAgentControlling: true
    )
    let syntheticKey = WednesdayMenuBarApp.classifyGlobalKeyDown(
      keyCode: 0, eventSourceUserData: 0x5745444E, isDoubleEsc: false,
      isManualOrbActive: false, isVoiceBusy: false,
      isSkydiveActive: true, isSkydivePaused: false, isSkydiveAgentControlling: true
    )
    let physicalEsc = WednesdayMenuBarApp.classifyGlobalKeyDown(
      keyCode: 53, eventSourceUserData: 0, isDoubleEsc: false,
      isManualOrbActive: false, isVoiceBusy: false,
      isSkydiveActive: true, isSkydivePaused: false, isSkydiveAgentControlling: true
    )
    let physicalDoubleEsc = WednesdayMenuBarApp.classifyGlobalKeyDown(
      keyCode: 53, eventSourceUserData: 0, isDoubleEsc: true,
      isManualOrbActive: false, isVoiceBusy: false,
      isSkydiveActive: true, isSkydivePaused: false, isSkydiveAgentControlling: true
    )
    let syntheticEsc = WednesdayMenuBarApp.classifyGlobalKeyDown(
      keyCode: 53, eventSourceUserData: 0x5745444E, isDoubleEsc: true,
      isManualOrbActive: false, isVoiceBusy: false,
      isSkydiveActive: true, isSkydivePaused: false, isSkydiveAgentControlling: true
    )
    let idleKey = WednesdayMenuBarApp.classifyGlobalKeyDown(
      keyCode: 0, eventSourceUserData: 0, isDoubleEsc: false,
      isManualOrbActive: false, isVoiceBusy: false,
      isSkydiveActive: true, isSkydivePaused: false, isSkydiveAgentControlling: false
    )
    guard physicalKey == .triggerTakeover,
          syntheticKey == .ignoreSynthetic,
          physicalEsc == .handleEscape(isDoubleEsc: false, shouldCancel: true),
          physicalDoubleEsc == .handleEscape(isDoubleEsc: true, shouldCancel: true),
          syntheticEsc == .ignoreSynthetic,
          idleKey == .ignore else {
      fputs("keydown monitor self-test mismatch\n", stderr)
      exit(1)
    }
    exit(0)
  }
  if args.contains("--self-test-cloexec") {
    let dir = (args.first { $0.hasPrefix("--dir=") }?.dropFirst("--dir=".count)).map(String.init) ?? ""
    guard !dir.isEmpty else { exit(2) }
    let sockPath = (dir as NSString).appendingPathComponent("input.sock")
    let srv = InputAutomationSocketServer(socketPath: sockPath, poster: RecordingInputEventPoster(logPath: (dir as NSString).appendingPathComponent("ev.jsonl"), trusted: true))
    guard srv.start() == .started else { exit(3) }

    // Connect a client socket so an accepted client FD is live while auditing FD_CLOEXEC and spawning child.
    let cli = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
    guard cli >= 0, var addr = srv.makeUnixAddrForTest(sockPath) else {
      srv.stop()
      exit(5)
    }
    let connOk = withUnsafePointer(to: &addr) { ptr in
      ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { saPtr in
        Darwin.connect(cli, saPtr, socklen_t(MemoryLayout<sockaddr_un>.size))
      }
    }
    guard connOk == 0 else {
      Darwin.close(cli)
      srv.stop()
      exit(6)
    }

    var audit = srv.cloexecAudit()
    let deadline = Date().addingTimeInterval(0.5)
    while audit.clientCount == 0 && Date() < deadline {
      usleep(10_000)
      audit = srv.cloexecAudit()
    }
    guard audit.lockOk && audit.listenOk && audit.clientCount == 1 && audit.clientsOk else {
      Darwin.close(cli)
      srv.stop()
      fputs("FD_CLOEXEC audit failed: \(audit)\n", stderr)
      exit(7)
    }

    let child = Process()
    child.launchPath = "/bin/sh"
    child.arguments = ["-c", "ls /dev/fd"]
    let pipe = Pipe()
    child.standardOutput = pipe
    try? child.run()
    child.waitUntilExit()
    let out = String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
    let openFds = out.split(separator: "\n").compactMap { Int($0.trimmingCharacters(in: .whitespacesAndNewlines)) }
    Darwin.close(cli)
    srv.stop()
    // Child shell should only have standard fds (0,1,2, and its own dir fd); no inherited lock/listen/client sockets > 5
    let suspicious = openFds.filter { $0 > 5 }
    if !suspicious.isEmpty {
      fputs("Inherited extra fds: \(suspicious)\n", stderr)
      exit(4)
    }
    exit(0)
  }
  guard args.count >= 3 else {
    fputs("Usage: wednesday-input-test <socketPath> <eventLogPath> [--untrusted] [--write-timeout-ms=N] [--fixture-displays=JSON] [--fixture-main-id=N]\n", stderr)
    exit(2)
  }
  let sockPath = args[1]
  let logPath = args[2]
  let trusted = !args.contains("--untrusted")
  let writeTimeoutMs = Int32(args.first { $0.hasPrefix("--write-timeout-ms=") }?.dropFirst("--write-timeout-ms=".count) ?? "") ?? 250
  let maxAuditBytes = off_t(Int64(args.first { $0.hasPrefix("--audit-max-bytes=") }?.dropFirst("--audit-max-bytes=".count) ?? "") ?? Int64(512 * 1024))
  var fixtureDisplays: [[String: Any]]? = nil
  if let raw = args.first(where: { $0.hasPrefix("--fixture-displays=") })?.dropFirst("--fixture-displays=".count),
     let data = String(raw).data(using: .utf8),
     let parsed = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] {
    fixtureDisplays = parsed
  }
  let fixtureMainId = UInt32(args.first { $0.hasPrefix("--fixture-main-id=") }?.dropFirst("--fixture-main-id=".count) ?? "")
  let failOnKeyEvent = Int(args.first { $0.hasPrefix("--fail-on-key-event=") }?.dropFirst("--fail-on-key-event=".count) ?? "")
  let captureMode = (args.first { $0.hasPrefix("--capture-mode=") }?.dropFirst("--capture-mode=".count)).map(String.init) ?? "fresh"
  let captureDir = (logPath as NSString).deletingLastPathComponent
  var nextHarnessSeq: UInt64 = 0
  let poster = RecordingInputEventPoster(
    logPath: logPath,
    trusted: trusted,
    fixtureDisplays: fixtureDisplays,
    fixtureMainId: fixtureMainId,
    failOnKeyEvent: failOnKeyEvent
  )
  let server = InputAutomationSocketServer(
    socketPath: sockPath,
    poster: poster,
    writeTimeoutMs: writeTimeoutMs,
    maxAuditBytes: maxAuditBytes,
    captureScreenHandler: { timeoutMs, completion in
      let minHostMs = ScreenFrameClock.currentHostMs()
      if captureMode == "denied" {
        completion(false, nil, "screen_capture_denied")
        return
      }
      if captureMode == "stale-timeout" {
        let staleSampleHostMs = minHostMs - 50
        if ScreenFrameClock.isFresh(sampleHostMs: staleSampleHostMs, minCaptureHostMs: minHostMs) {
          completion(false, nil, "unexpected_stale_accept")
          return
        }
        usleep(UInt32(min(timeoutMs, 250)) * 1000)
        completion(false, nil, "screen_capture_timeout")
        return
      }
      // "fresh" or "stale-then-fresh": verify stale sample rejected, then fresh post-request host timestamp accepted
      let staleSampleHostMs = minHostMs - 25
      guard !ScreenFrameClock.isFresh(sampleHostMs: staleSampleHostMs, minCaptureHostMs: minHostMs) else {
        completion(false, nil, "stale_check_failed")
        return
      }
      usleep(10_000)
      let freshSampleHostMs = ScreenFrameClock.currentHostMs()
      guard ScreenFrameClock.isFresh(sampleHostMs: freshSampleHostMs, minCaptureHostMs: minHostMs) else {
        completion(false, nil, "screen_capture_timeout")
        return
      }
      nextHarnessSeq &+= 1
      let seq = nextHarnessSeq
      let capturePath = SkydiveScreenStream.makeCaptureFilePath(dir: captureDir, waiterId: seq, seq: seq)
      guard SkydiveScreenStream.writeRestrictedCaptureFile(Data("PNGFRESH".utf8), to: capturePath) else {
        completion(false, nil, "screen_capture_unavailable")
        return
      }
      completion(
        true,
        [
          "framePath": capturePath,
          "capturedAtHostMs": freshSampleHostMs,
          "minCaptureHostMs": minHostMs,
          "clock": ScreenFrameClock.clockName,
          "frameSeq": Int(seq),
          "transient": true
        ],
        "ok"
      )
    }
  )
  switch server.start() {
  case .started:
    break
  case .lockHeld:
    fputs("Lock held\n", stderr)
    exit(10)
  case .failed(let reason):
    fputs("Failed to start InputAutomationSocketServer: \(reason)\n", stderr)
    exit(1)
  }
  signal(SIGTERM, SIG_IGN)
  signal(SIGINT, SIG_IGN)
  let termSrc = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
  termSrc.setEventHandler {
    server.stop()
    exit(0)
  }
  termSrc.resume()
  let intSrc = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
  intSrc.setEventHandler {
    server.stop()
    exit(0)
  }
  intSrc.resume()
  fputs("READY\n", stdout)
  fflush(stdout)
  dispatchMain()
}

runSocketTestHarness()
#else
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = WednesdayMenuBarApp()
app.delegate = delegate
app.run()
#endif
