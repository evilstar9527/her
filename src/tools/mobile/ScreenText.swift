// One in-memory window, no filesystem access or text logging.
import Foundation
import Vision
let bytes = FileHandle.standardInput.readDataToEndOfFile()
guard !bytes.isEmpty, bytes.count <= 420000 else { exit(1) }
let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.recognitionLanguages = ["zh-Hans","en-US"]
request.usesLanguageCorrection = false
do {
    try VNImageRequestHandler(data:bytes,options:[:]).perform([request])
    var lines = [[String:Any]]()
    for item in (request.results ?? []).prefix(96) {
        guard let candidate = item.topCandidates(1).first, candidate.confidence >= 0.55 else { continue }
        let r = item.boundingBox
        let box = [r.minX,1-r.maxY,r.maxX,1-r.minY].map { Int(($0*100).rounded()) }
        lines.append(["text":String(candidate.string.prefix(64)), "box":box])
    }
    FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject:lines))
} catch { exit(1) }
