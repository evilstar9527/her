// Local, literal readback for confirmations and job status. No files or speaker output.
import AVFoundation
import Foundation

guard let text = String(data: FileHandle.standardInput.readDataToEndOfFile(), encoding: .utf8),
      !text.isEmpty, let voice = AVSpeechSynthesisVoice(language: "zh-CN") else { exit(1) }
let utterance = AVSpeechUtterance(string: text)
utterance.voice = voice
utterance.rate = 0.53
let synth = AVSpeechSynthesizer()
let target = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 24000, channels: 1, interleaved: true)!
var converter: AVAudioConverter?
synth.write(utterance) { buffer in
    guard let input = buffer as? AVAudioPCMBuffer else { exit(1) }
    if input.frameLength == 0 { exit(0) }
    if converter == nil { converter = AVAudioConverter(from: input.format, to: target) }
    let size = Double(input.frameLength) * target.sampleRate / input.format.sampleRate
    guard let output = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: AVAudioFrameCount(size + 128)),
          let converter = converter else { exit(1) }
    var supplied = false
    let status = converter.convert(to: output, error: nil) { _, status in
        if supplied { status.pointee = .noDataNow; return nil }
        supplied = true
        status.pointee = .haveData
        return input
    }
    guard status != .error, let samples = output.int16ChannelData else { exit(1) }
    FileHandle.standardOutput.write(Data(bytes: samples[0], count: Int(output.frameLength) * 2))
}
RunLoop.main.run()
