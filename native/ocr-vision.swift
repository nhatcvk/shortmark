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

func round1(_ v: Double) -> Double { (v * 10).rounded() / 10 }

/// Recognise text in one region of the image (pixels, origin top-left). Boxes come back in whole-image pixels.
func recognize(_ region: CGRect) -> [Line] {
  // A tile is copied into a bitmap of its own. Handing Vision a CGImage that is a
  // window onto the full image (`cropping(to:)`) crashes it on some regions.
  let part: CGImage
  if region.equalTo(CGRect(x: 0, y: 0, width: width, height: height)) {
    part = image
  } else {
    guard
      let context = CGContext(
        data: nil, width: Int(region.width), height: Int(region.height), bitsPerComponent: 8, bytesPerRow: 0,
        space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
    else { return [] }
    // CoreGraphics draws with the origin at the bottom-left.
    context.draw(image, in: CGRect(x: -region.minX, y: -(height - region.maxY), width: width, height: height))
    guard let copy = context.makeImage() else { return [] }
    part = copy
  }
  let w = Double(part.width)
  let h = Double(part.height)
  func pixelBox(_ r: CGRect) -> [Double] {
    return [
      round1(Double(region.minX) + r.minX * w),
      round1(Double(region.minY) + (1 - r.maxY) * h),
      round1(r.width * w),
      round1(r.height * h),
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
    try VNImageRequestHandler(cgImage: part, options: [:]).perform([request])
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
  return lines
}

func rect(_ line: Line) -> CGRect {
  return CGRect(x: line.box[0], y: line.box[1], width: line.box[2], height: line.box[3])
}

let whole = CGRect(x: 0, y: 0, width: width, height: height)
var lines = recognize(whole)

// Vision looks for text on a reduced copy of the image, so text that is small relative
// to the picture goes missing: a wide table loses half its status badges, a retina
// screenshot whole menu items. Read the image again in overlapping tiles sized to the
// text (about 55 line-heights across) and merge what they find.
var heights: [Double] = []
for line in lines where line.text.count >= 3 {
  heights.append(contentsOf: Array(repeating: line.box[3], count: line.text.count))
}
heights.sort()
let typical = heights.isEmpty ? 30.0 : heights[heights.count / 2]
let tileMax = min(1700.0, max(700.0, typical * 55))
let columns = Int((width / tileMax).rounded(.up))
let rows = Int((height / (tileMax * 0.76)).rounded(.up))
if !fast && columns * rows > 1 {
  // Wide enough that a phrase cut by one tile's edge lies whole inside its neighbour.
  let overlapX = columns > 1 ? min(tileMax * 0.3, typical * 16) : 0
  let overlapY = rows > 1 ? min(tileMax * 0.2, typical * 5) : 0
  let tileW = (width + overlapX * Double(columns - 1)) / Double(columns)
  let tileH = (height + overlapY * Double(rows - 1)) / Double(rows)
  for row in 0..<rows {
    for column in 0..<columns {
      let tile = CGRect(
        x: (Double(column) * (tileW - overlapX)).rounded(),
        y: (Double(row) * (tileH - overlapY)).rounded(),
        width: tileW.rounded(.up),
        height: tileH.rounded(.up)
      ).intersection(whole)
      for found in recognize(tile) {
        let box = rect(found)
        // Text at a cut edge may itself be cut short; the neighbouring tile or the whole-image pass has it intact.
        let sideways = max(4.0, Double(box.height) * 0.6)
        let cut =
          (Double(box.minX - tile.minX) < sideways && tile.minX > 0) || (Double(tile.maxX - box.maxX) < sideways && Double(tile.maxX) < width)
          || (box.minY - tile.minY < 4 && tile.minY > 0) || (tile.maxY - box.maxY < 4 && Double(tile.maxY) < height)
        if cut { continue }

        // Lines already known that cover the same place.
        var same: [Int] = []
        for (index, existing) in lines.enumerated() {
          let other = rect(existing)
          let shared = box.intersection(other)
          if shared.isNull || shared.isEmpty { continue }
          let smaller = Double(min(box.width * box.height, other.width * other.height))
          if Double(shared.width * shared.height) / smaller >= 0.5 { same.append(index) }
        }
        if same.isEmpty {
          lines.append(found)
          continue
        }
        // Two readings of one place: the one that read more of it wins, and replaces every piece
        // it covers (so a phrase is never listed twice). When both read the same amount, keep
        // the tighter box - a loose one makes everything measured from it loose too.
        func letters(_ text: String) -> Int { text.filter { !$0.isWhitespace }.count }
        let known = same.reduce(0) { $0 + letters(lines[$1].text) }
        let mine = letters(found.text)
        var tighter = false
        if mine == known && same.count == 1 && found.conf >= lines[same[0]].conf {
          let other = rect(lines[same[0]])
          tighter = box.width * box.height < other.width * other.height * 0.95
        }
        if mine > known || tighter {
          for index in same.reversed() { lines.remove(at: index) }
          lines.append(found)
        }
      }
    }
  }
  // Reading order: rows top to bottom (text on one row can sit a pixel or two apart), then left to right.
  let rowHeight = max(8.0, typical * 0.6)
  func key(_ line: Line) -> (Int, Double) { (Int((line.box[1] + line.box[3] / 2) / rowHeight), line.box[0]) }
  lines.sort { key($0) < key($1) }
}

let output = Output(engine: "apple-vision", width: image.width, height: image.height, lines: lines)
let encoder = JSONEncoder()
encoder.outputFormatting = [.withoutEscapingSlashes]
FileHandle.standardOutput.write(try! encoder.encode(output))
