import AVFoundation
import Foundation

// Sovra Hey Sovra macOS hafif mikrofon yakalayıcı:
// Varsayılan mikrofondan 16 kHz mono Int16 PCM yakalayıp ham baytları stdout'a akıtır.
// Sıfır dış paket bağımlılığı; yalnızca Apple AVFoundation kullanır.

let targetSampleRate: Double = 16_000.0
let engine = AVAudioEngine()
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

guard let targetFormat = AVAudioFormat(
    commonFormat: .pcmFormatInt16,
    sampleRate: targetSampleRate,
    channels: 1,
    interleaved: true
) else {
    emitStderr("hey-sovra-mic: hedef ses biçimi oluşturulamadı")
    exit(1)
}

let inputNode = engine.inputNode
let inputFormat = inputNode.outputFormat(forBus: 0)

guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0 else {
    emitStderr("hey-sovra-mic: kullanılabilir mikrofon girişi bulunamadı")
    exit(2)
}

guard let converter = AVAudioConverter(from: inputFormat, to: targetFormat) else {
    emitStderr("hey-sovra-mic: ses dönüştürücü başlatılamadı")
    exit(3)
}

let ratio = targetSampleRate / inputFormat.sampleRate
let tapBufferSize: AVAudioFrameCount = 1600

inputNode.installTap(onBus: 0, bufferSize: tapBufferSize, format: inputFormat) { buffer, _ in
    let estimatedFrames = AVAudioFrameCount(ceil(Double(buffer.frameLength) * ratio)) + 64
    guard let outBuffer = AVAudioPCMBuffer(
        pcmFormat: targetFormat,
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

    let byteCount = frameCount * MemoryLayout<Int16>.size
    let rawPtr = UnsafeRawPointer(channelData[0])
    var written = 0
    while written < byteCount {
        let rc = Darwin.write(STDOUT_FILENO, rawPtr.advanced(by: written), byteCount - written)
        if rc <= 0 {
            shouldStop = true
            break
        }
        written += rc
    }
}

engine.prepare()
do {
    try engine.start()
} catch {
    emitStderr("hey-sovra-mic: ses motoru başlatılamadı: \(error.localizedDescription)")
    exit(4)
}

while !shouldStop {
    RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.1))
}

inputNode.removeTap(onBus: 0)
engine.stop()
exit(0)
