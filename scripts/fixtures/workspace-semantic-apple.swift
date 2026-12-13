import Foundation
import NaturalLanguage

// Only installed assets. This fixture never downloads a language model.
guard let model = NLContextualEmbedding(modelIdentifier: "12784592-5D67-4F4C-83D6-A346519146AE"),
      model.revision == 1, model.dimension == 512,
      model.languages.contains(.simplifiedChinese), model.hasAvailableAssets else {
    FileHandle.standardError.write(Data("Offline Simplified Chinese contextual model unavailable\n".utf8))
    exit(2)
}

func emit(_ value: some Encodable) throws {
    var data = try JSONEncoder().encode(value)
    data.append(10)
    FileHandle.standardOutput.write(data)
}

struct Embedding: Encodable {
    let tokens: Int
    let values: [Float]
}

func vector(_ text: String) throws -> Embedding {
    let result = try model.embeddingResult(for: text, language: .simplifiedChinese)
    var sum = Array(repeating: 0.0, count: model.dimension)
    var tokens = 0
    result.enumerateTokenVectors(in: text.startIndex..<text.endIndex) { values, _ in
        tokens += 1
        for i in sum.indices { sum[i] += values[i] }
        return true
    }
    let norm = sqrt(sum.reduce(0.0) { $0 + $1 * $1 })
    guard tokens > 0, norm.isFinite, norm > 0 else { exit(3) }
    return Embedding(tokens: tokens, values: sum.map { Float($0 / norm) })
}

try model.load()
try emit(["id": model.modelIdentifier, "revision": String(model.revision),
          "dimension": String(model.dimension), "language": NLLanguage.simplifiedChinese.rawValue])
while let line = readLine() {
    let input = try JSONDecoder().decode([String].self, from: Data(line.utf8))
    try emit(input.map(vector))
}
