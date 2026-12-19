import Foundation
import NaturalLanguage

guard let model = NLEmbedding.sentenceEmbedding(for: .simplifiedChinese) else { exit(1) }
while let line = readLine() {
    guard let texts = try? JSONDecoder().decode([String].self, from: Data(line.utf8)) else { break }
    let rows = texts.map { text -> String in
        let vector = (model.vector(for: text) ?? []).map { Float($0) }
        return vector.withUnsafeBytes { Data($0).base64EncodedString() }
    }
    print(String(decoding: try JSONEncoder().encode(rows), as: UTF8.self))
    fflush(stdout)
}
