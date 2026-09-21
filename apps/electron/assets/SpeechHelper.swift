import Foundation
import AVFoundation
import Speech

let semaphore = DispatchSemaphore(value: 0)
var finalText = ""
let recognizer = SFSpeechRecognizer(locale: Locale.current)

SFSpeechRecognizer.requestAuthorization { status in
    guard status == .authorized else { semaphore.signal(); return }
    AVAudioApplication.requestRecordPermission { granted in
        guard granted else { semaphore.signal(); return }
        let engine = AVAudioEngine()
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in request.append(buffer) }
        let task = recognizer?.recognitionTask(with: request) { result, error in
            if let result = result { finalText = result.bestTranscription.formattedString }
            if error != nil || result?.isFinal == true { engine.stop(); input.removeTap(onBus: 0); semaphore.signal() }
        }
        do { try engine.start() } catch { task?.cancel(); semaphore.signal() }
        DispatchQueue.global().asyncAfter(deadline: .now() + 20) {
            if engine.isRunning { engine.stop(); request.endAudio(); semaphore.signal() }
        }
    }
}

_ = semaphore.wait(timeout: .now() + 25)
print(finalText)
