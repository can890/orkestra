import AppKit
import AVFoundation
import Foundation

// Sovra Hey Sovra macOS hafif mikrofon yakalayıcı:
// Varsayılan mikrofondan 16 kHz mono Int16 PCM yakalayıp ham baytları stdout'a akıtır.
// AirPods/Bluetooth geçişi, USB mikrofon tak/çıkar ve uyku/uyanma sonrası otomatik toparlanır.
// Sıfır dış paket bağımlılığı; yalnızca Apple AppKit + AVFoundation + Foundation kullanır.

let targetSampleRate: Double = 16_000.0
let tapBufferSize: AVAudioFrameCount = 1600
let watchdogIntervalSeconds: TimeInterval = 2.0
let maxConsecutiveFailures = 3

var shouldStop = false

func emitStderr(_ message: String) {
    if let data = (message + "\n").data(using: .utf8) {
        FileHandle.standardError.write(data)
    }
}

signal(SIGINT) { _ in
    shouldStop = true
}
signal(SIGTERM) { _ in
    shouldStop = true
}
signal(SIGPIPE, SIG_IGN)

// Ses tanıma veya cihaz seçimi beklerken dolan boru mikrofonu durdurmasın.
// Yavaş okuyucuda bellek büyümesini sınırlayıp blokları sırayla yaz.
final class MicOutput {
    private let queue = DispatchQueue(label: "sovra.mic.stdout")
    private let slots = DispatchSemaphore(value: 64)

    func enqueue(_ samples: UnsafePointer<Int16>, count: Int) {
        guard slots.wait(timeout: .now()) == .success else { return }
        let data = Data(bytes: samples, count: count * MemoryLayout<Int16>.size)
        queue.async { [slots] in
            defer { slots.signal() }
            data.withUnsafeBytes { bytes in
                guard let start = bytes.baseAddress else { return }
                var written = 0
                while written < bytes.count && !shouldStop {
                    let n = Darwin.write(STDOUT_FILENO, start.advanced(by: written), bytes.count - written)
                    if n < 0 && errno == EINTR { continue }
                    if n <= 0 {
                        shouldStop = true
                        return
                    }
                    written += n
                }
            }
        }
    }
}

final class MicCaptureController {
    private let output = MicOutput()
    private let targetFormat: AVAudioFormat
    private var engine: AVAudioEngine?
    private var configObserver: NSObjectProtocol?
    private var sleepObserver: NSObjectProtocol?
    private var wakeObserver: NSObjectProtocol?

    private var tapInstalled = false
    private var isSleeping = false
    private var isReconfiguring = false
    private var pendingReconfigureReason: String?
    private var scheduledReconfigureWorkItem: DispatchWorkItem?
    private var consecutiveFailures = 0
    private var lastWatchdogCheck = Date()

    init(targetFormat: AVAudioFormat) {
        self.targetFormat = targetFormat
    }

    func start() {
        registerWorkspaceObservers()
        if !configureAndStartEngine(reason: "initial-start") {
            scheduleReconfigure(reason: "initial-retry", delay: 0.6)
        }
    }

    func tickWatchdogIfNeeded() {
        let now = Date()
        guard now.timeIntervalSince(lastWatchdogCheck) >= watchdogIntervalSeconds else {
            return
        }
        lastWatchdogCheck = now

        guard !shouldStop, !isSleeping, !isReconfiguring else {
            return
        }

        if engine?.isRunning != true {
            emitStderr("hey-sovra-mic: watchdog ses motorunun durduğunu algıladı, yeniden başlatılıyor")
            scheduleReconfigure(reason: "watchdog", delay: 0.05)
        }
    }

    func shutdown() {
        scheduledReconfigureWorkItem?.cancel()
        scheduledReconfigureWorkItem = nil

        if let observer = sleepObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(observer)
            sleepObserver = nil
        }
        if let observer = wakeObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(observer)
            wakeObserver = nil
        }
        teardownEngine()
    }

    private func registerWorkspaceObservers() {
        let workspaceCenter = NSWorkspace.shared.notificationCenter
        sleepObserver = workspaceCenter.addObserver(
            forName: NSWorkspace.willSleepNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            guard let self else { return }
            self.isSleeping = true
            self.scheduledReconfigureWorkItem?.cancel()
            self.scheduledReconfigureWorkItem = nil
            emitStderr("hey-sovra-mic: sistem uykuya geçiyor, ses akışı duraklatılıyor")
            self.teardownEngine()
        }

        wakeObserver = workspaceCenter.addObserver(
            forName: NSWorkspace.didWakeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            guard let self else { return }
            self.isSleeping = false
            emitStderr("hey-sovra-mic: sistem uykudan uyandı, mikrofon akışı yeniden kuruluyor")
            self.scheduleReconfigure(reason: "system-wake", delay: 0.5)
        }
    }

    private func teardownEngine() {
        if let observer = configObserver {
            NotificationCenter.default.removeObserver(observer)
            configObserver = nil
        }
        if let activeEngine = engine {
            if tapInstalled {
                activeEngine.inputNode.removeTap(onBus: 0)
                tapInstalled = false
            }
            if activeEngine.isRunning {
                activeEngine.stop()
            }
            activeEngine.reset()
        }
        engine = nil
    }

    private func scheduleReconfigure(reason: String, delay: TimeInterval) {
        guard !shouldStop, !isSleeping else {
            return
        }
        if isReconfiguring {
            pendingReconfigureReason = reason
            return
        }

        scheduledReconfigureWorkItem?.cancel()
        let workItem = DispatchWorkItem { [weak self] in
            guard let self, !shouldStop, !self.isSleeping else { return }
            self.scheduledReconfigureWorkItem = nil
            self.reconfigure(reason: reason)
        }
        scheduledReconfigureWorkItem = workItem
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: workItem)
    }

    private func reconfigure(reason: String) {
        guard !shouldStop, !isSleeping else { return }
        isReconfiguring = true
        pendingReconfigureReason = nil

        let ok = configureAndStartEngine(reason: reason)
        isReconfiguring = false

        if !ok {
            if !shouldStop && !isSleeping {
                scheduleReconfigure(reason: "retry-\(reason)", delay: 0.8)
            }
            return
        }

        if let pending = pendingReconfigureReason {
            pendingReconfigureReason = nil
            scheduleReconfigure(reason: pending, delay: 0.2)
        }
    }

    @discardableResult
    private func configureAndStartEngine(reason: String, processVoice: Bool = true) -> Bool {
        teardownEngine()

        let nextEngine = AVAudioEngine()
        let inputNode = nextEngine.inputNode
        // Donanım destekliyorsa görüşme tipi yankı ve gürültü temizliğini kullan.
        // Otomatik kazanç uzaktaki televizyonu da yükseltebilir.
        if processVoice {
            do {
                try inputNode.setVoiceProcessingEnabled(true)
                inputNode.isVoiceProcessingAGCEnabled = false
                if #available(macOS 14.0, *) {
                    inputNode.voiceProcessingOtherAudioDuckingConfiguration =
                        AVAudioVoiceProcessingOtherAudioDuckingConfiguration(
                            enableAdvancedDucking: false, duckingLevel: .min)
                }
            } catch {
                return configureAndStartEngine(reason: reason, processVoice: false)
            }
        }
        let inputFormat = inputNode.outputFormat(forBus: 0)

        guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0 else {
            if processVoice { return configureAndStartEngine(reason: reason, processVoice: false) }
            recordFailure(
                reason: reason,
                detail: "kullanılabilir mikrofon girişi bulunamadı (sr=\(inputFormat.sampleRate), ch=\(inputFormat.channelCount))"
            )
            return false
        }

        guard let converter = AVAudioConverter(from: inputFormat, to: targetFormat) else {
            if processVoice { return configureAndStartEngine(reason: reason, processVoice: false) }
            recordFailure(reason: reason, detail: "ses dönüştürücü oluşturulamadı")
            return false
        }

        let ratio = targetSampleRate / inputFormat.sampleRate
        let outFormat = targetFormat

        let micOutput = output
        inputNode.installTap(onBus: 0, bufferSize: tapBufferSize, format: inputFormat) { buffer, _ in
            if shouldStop {
                return
            }
            let estimatedFrames = AVAudioFrameCount(ceil(Double(buffer.frameLength) * ratio)) + 64
            guard let outBuffer = AVAudioPCMBuffer(
                pcmFormat: outFormat,
                frameCapacity: max(estimatedFrames, 256)
            ) else {
                return
            }

            var consumed = false
            var convError: NSError?
            let status = converter.convert(to: outBuffer, error: &convError) { _, outStatus in
                if consumed {
                    outStatus.pointee = .noDataNow
                    return nil
                }
                consumed = true
                outStatus.pointee = .haveData
                return buffer
            }

            guard status != .error, convError == nil else {
                return
            }

            let frameCount = Int(outBuffer.frameLength)
            guard frameCount > 0, let channelData = outBuffer.int16ChannelData else {
                return
            }

            micOutput.enqueue(channelData[0], count: frameCount)
        }
        tapInstalled = true

        configObserver = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange,
            object: nextEngine,
            queue: .main
        ) { [weak self] _ in
            guard let self, !shouldStop, !self.isSleeping else { return }
            emitStderr("hey-sovra-mic: ses yapılandırması değişti (AirPods/mikrofon geçişi), yeniden bağlanılıyor")
            self.scheduleReconfigure(reason: "audio-config-change", delay: 0.2)
        }

        nextEngine.prepare()
        do {
            try nextEngine.start()
        } catch {
            engine = nextEngine
            teardownEngine()
            if processVoice { return configureAndStartEngine(reason: reason, processVoice: false) }
            recordFailure(reason: reason, detail: "ses motoru başlatılamadı: \(error.localizedDescription)")
            return false
        }

        engine = nextEngine
        consecutiveFailures = 0
        lastWatchdogCheck = Date()
        emitStderr(
            "hey-sovra-mic: ses akışı aktif (neden=\(reason), giriş=\(Int(inputFormat.sampleRate))Hz/\(inputFormat.channelCount)ch)"
        )
        return true
    }

    private func recordFailure(reason: String, detail: String) {
        consecutiveFailures += 1
        emitStderr(
            "hey-sovra-mic: yeniden başlatma hatası (\(consecutiveFailures)/\(maxConsecutiveFailures), neden=\(reason)): \(detail)"
        )
        if consecutiveFailures >= maxConsecutiveFailures {
            emitStderr("hey-sovra-mic: art arda \(maxConsecutiveFailures) hata oluştu, daemon yeniden başlatsın diye çıkılıyor")
            shutdown()
            exit(5)
        }
    }
}

guard let targetFormat = AVAudioFormat(
    commonFormat: .pcmFormatInt16,
    sampleRate: targetSampleRate,
    channels: 1,
    interleaved: true
) else {
    emitStderr("hey-sovra-mic: hedef ses biçimi oluşturulamadı")
    exit(1)
}

let controller = MicCaptureController(targetFormat: targetFormat)
controller.start()

while !shouldStop {
    RunLoop.main.run(mode: .default, before: Date(timeIntervalSinceNow: 0.1))
    controller.tickWatchdogIfNeeded()
}

controller.shutdown()
exit(0)
