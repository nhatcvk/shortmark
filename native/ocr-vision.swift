// shotmark OCR helper: Apple Vision text recognition -> JSON on stdout.
//
// usage: shotmark-ocr <image> [--lang en-US,vi-VN,zh-Hant] [--fast]
//
// Boxes are [x, y, w, h] in image pixels, origin top-left. Each line carries
// tokens (whitespace-separated words; CJK ideographs one per token) so the
// caller can box a substring instead of the whole line.

import CoreGraphics
import Foundation
import ImageIO
import Vision

struct Token: Codable {
  let t: String
  let space: Bool  // whitespace preceded this token in the source line
  let box: [Double]
}

struct Line: Codable {
  let text: String
  let conf: Double
  let box: [Double]
  let tokens: [Token]
}

struct Output: Codable {
  let engine: String
  let width: Int
  let height: Int
  let lines: [Line]
}

func fail(_ message: String, code: Int32 = 1) -> Never {
  FileHandle.standardError.write((message + "\n").data(using: .utf8)!)
  exit(code)
}

func isIdeograph(_ ch: Character) -> Bool {
  guard let scalar = ch.unicodeScalars.first else { return false }
  switch scalar.value {
  case 0x2E80...0x2FDF,  // CJK radicals
    0x3040...0x30FF,  // Hiragana, Katakana
    0x3400...0x4DBF,  // CJK extension A
    0x4E00...0x9FFF,  // CJK unified
    0xAC00...0xD7AF,  // Hangul syllables
    0xF900...0xFAFF,  // CJK compatibility
    0x20000...0x2FA1F:
    return true
  default:
    return false
  }
}

var imagePath: String?
var languages: [String] = []
var fast = false

var args = Array(CommandLine.arguments.dropFirst())
while !args.isEmpty {
  let arg = args.removeFirst()
  switch arg {
  case "--lang":
    guard !args.isEmpty else { fail("--lang needs a value", code: 2) }
    languages = args.removeFirst().split(separator: ",").map { String($0) }
  case "--fast":
    fast = true
  default:
    imagePath = arg
  }
}

guard let path = imagePath else {
  fail("usage: shotmark-ocr <image> [--lang en-US,vi-VN] [--fast]", code: 2)
}
guard
  let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil),
  let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
else {
  fail("cannot read image: \(path)", code: 4)
}

let width = Double(image.width)
let height = Double(image.height)

func pixelBox(_ r: CGRect) -> [Double] {
  func round1(_ v: Double) -> Double { (v * 10).rounded() / 10 }
  return [
    round1(r.minX * width),
    round1((1 - r.maxY) * height),
    round1(r.width * width),
    round1(r.height * height),
  ]
}

let request = VNRecognizeTextRequest()
request.recognitionLevel = fast ? .fast : .accurate
// UI labels are not prose: language correction "fixes" identifiers and codes.
request.usesLanguageCorrection = false
if languages.isEmpty {
  if #available(macOS 13.0, *) {
    request.automaticallyDetectsLanguage = true
  }
} else {
  request.recognitionLanguages = languages
}

do {
  try VNImageRequestHandler(cgImage: image, options: [:]).perform([request])
} catch {
  fail("vision request failed: \(error.localizedDescription)")
}

var lines: [Line] = []
for observation in request.results ?? [] {
  guard let candidate = observation.topCandidates(1).first else { continue }
  let text = candidate.string
  var tokens: [Token] = []

  var tokenStart: String.Index?
  var sawSpace = false
  var pendingSpace = false

  func emit(_ range: Range<String.Index>, space: Bool) {
    let box: CGRect
    if let rect = try? candidate.boundingBox(for: range) {
      box = rect.boundingBox
    } else {
      box = observation.boundingBox
    }
    tokens.append(Token(t: String(text[range]), space: space, box: pixelBox(box)))
  }

  var index = text.startIndex
  while index < text.endIndex {
    let ch = text[index]
    let next = text.index(after: index)
    if ch.isWhitespace {
      if let start = tokenStart {
        emit(start..<index, space: pendingSpace)
        tokenStart = nil
      }
      sawSpace = true
    } else if isIdeograph(ch) {
      if let start = tokenStart {
        emit(start..<index, space: pendingSpace)
        tokenStart = nil
        sawSpace = false
      }
      emit(index..<next, space: sawSpace)
      sawSpace = false
    } else if tokenStart == nil {
      tokenStart = index
      pendingSpace = sawSpace
      sawSpace = false
    }
    index = next
  }
  if let start = tokenStart {
    emit(start..<text.endIndex, space: pendingSpace)
  }

  lines.append(
    Line(
      text: text,
      conf: Double((candidate.confidence * 1000).rounded() / 1000),
      box: pixelBox(observation.boundingBox),
      tokens: tokens
    ))
}

let output = Output(engine: "apple-vision", width: image.width, height: image.height, lines: lines)
let encoder = JSONEncoder()
encoder.outputFormatting = [.withoutEscapingSlashes]
FileHandle.standardOutput.write(try! encoder.encode(output))
