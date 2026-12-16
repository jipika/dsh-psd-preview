import Foundation
import Vision
import CoreImage
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers

struct OcrBox: Codable {
    let text: String
    let confidence: Float
    let x0: Int
    let y0: Int
    let x1: Int
    let y1: Int
}

struct SubjectMaskInfo: Codable {
    let id: Int
    let file: String
    let x0: Int
    let y0: Int
    let x1: Int
    let y1: Int
    let areaRatio: Double
}

struct VisionOutput: Codable {
    let width: Int
    let height: Int
    let allForegroundMask: String?
    let subjects: [SubjectMaskInfo]
    let texts: [OcrBox]
}

func saveGrayscalePNG(cgImage: CGImage, to url: URL) throws {
    guard let dest = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil) else {
        throw NSError(domain: "VisionDecompose", code: 10, userInfo: [NSLocalizedDescriptionKey: "Failed to create PNG destination"])
    }
    CGImageDestinationAddImage(dest, cgImage, nil)
    if !CGImageDestinationFinalize(dest) {
        throw NSError(domain: "VisionDecompose", code: 11, userInfo: [NSLocalizedDescriptionKey: "Failed to finalize PNG"])
    }
}

func maskBufferToGrayCGImage(_ pixelBuffer: CVPixelBuffer, ciContext: CIContext) -> (CGImage, Int, Int, Int, Int, Int)? {
    let ciImage = CIImage(cvPixelBuffer: pixelBuffer)
    let extent = ciImage.extent
    let w = Int(extent.width)
    let h = Int(extent.height)
    guard w > 0, h > 0 else { return nil }

    let colorSpace = CGColorSpaceCreateDeviceGray()
    guard let cg = ciContext.createCGImage(ciImage, from: extent, format: .L8, colorSpace: colorSpace) else {
        return nil
    }

    // Compute tight bounding box and non-zero area in L8 bitmap
    var bytes = [UInt8](repeating: 0, count: w * h)
    guard let ctx = CGContext(
        data: &bytes,
        width: w,
        height: h,
        bitsPerComponent: 8,
        bytesPerRow: w,
        space: colorSpace,
        bitmapInfo: CGImageAlphaInfo.none.rawValue
    ) else { return nil }
    ctx.draw(cg, in: CGRect(x: 0, y: 0, width: w, height: h))

    var x0 = w, y0 = h, x1 = -1, y1 = -1
    var fgCount = 0
    for y in 0..<h {
        let row = y * w
        for x in 0..<w {
            if bytes[row + x] > 20 {
                fgCount += 1
                if x < x0 { x0 = x }
                if x > x1 { x1 = x }
                if y < y0 { y0 = y }
                if y > y1 { y1 = y }
            }
        }
    }
    if x1 < x0 || y1 < y0 || fgCount == 0 {
        return nil
    }
    return (cg, x0, y0, x1 + 1, y1 + 1, fgCount)
}

func run() throws {
    let args = CommandLine.arguments
    if args.count < 3 {
        fputs("Usage: vision_decompose <image_path> <work_dir> [--no-subjects] [--no-ocr]\n", stderr)
        exit(2)
    }

    let imagePath = args[1]
    let workDir = URL(fileURLWithPath: args[2], isDirectory: true)
    let skipSubjects = args.contains("--no-subjects")
    let skipOcr = args.contains("--no-ocr")

    try FileManager.default.createDirectory(at: workDir, withIntermediateDirectories: true)

    let imageUrl = URL(fileURLWithPath: imagePath)
    guard let src = CGImageSourceCreateWithURL(imageUrl as CFURL, nil),
          let cgImage = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
        throw NSError(domain: "VisionDecompose", code: 1, userInfo: [NSLocalizedDescriptionKey: "Cannot load image: \(imagePath)"])
    }

    let width = cgImage.width
    let height = cgImage.height
    let totalPixels = Double(width * height)
    let ciContext = CIContext(options: nil)
    let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])

    var allMaskFile: String? = nil
    var subjects: [SubjectMaskInfo] = []
    var texts: [OcrBox] = []

    // 1) Foreground multi-instance segmentation
    if !skipSubjects {
        let fgReq = VNGenerateForegroundInstanceMaskRequest()
        do {
            try handler.perform([fgReq])
            if let obs = fgReq.results?.first {
                let allInstances = obs.allInstances
                if !allInstances.isEmpty {
                    // Save combined mask
                    if let combinedBuf = try? obs.generateScaledMaskForImage(forInstances: allInstances, from: handler),
                       let (combinedCG, _, _, _, _, _) = maskBufferToGrayCGImage(combinedBuf, ciContext: ciContext) {
                        let fname = "mask_all_foreground.png"
                        try saveGrayscalePNG(cgImage: combinedCG, to: workDir.appendingPathComponent(fname))
                        allMaskFile = fname
                    }

                    // Extract each instance separately
                    var candidates: [(Int, CGImage, Int, Int, Int, Int, Double)] = []
                    for idx in allInstances {
                        let singleSet = IndexSet(integer: idx)
                        if let buf = try? obs.generateScaledMaskForImage(forInstances: singleSet, from: handler),
                           let (cg, x0, y0, x1, y1, count) = maskBufferToGrayCGImage(buf, ciContext: ciContext) {
                            let ratio = Double(count) / totalPixels
                            if ratio >= 0.0025 {
                                candidates.append((idx, cg, x0, y0, x1, y1, ratio))
                            }
                        }
                    }

                    candidates.sort { $0.6 > $1.6 }
                    for (rank, item) in candidates.prefix(8).enumerated() {
                        let fname = String(format: "mask_subject_%02d.png", rank + 1)
                        try saveGrayscalePNG(cgImage: item.1, to: workDir.appendingPathComponent(fname))
                        subjects.append(SubjectMaskInfo(
                            id: rank + 1,
                            file: fname,
                            x0: item.2,
                            y0: item.3,
                            x1: item.4,
                            y1: item.5,
                            areaRatio: (item.6 * 10000).rounded() / 10000
                        ))
                    }
                }
            }
        } catch {
            fputs("Warning: Foreground instance mask failed: \(error.localizedDescription)\n", stderr)
        }
    }

    // 2) Accurate Chinese + English OCR
    if !skipOcr {
        let ocrReq = VNRecognizeTextRequest()
        ocrReq.recognitionLevel = .accurate
        ocrReq.usesLanguageCorrection = true
        ocrReq.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]
        ocrReq.minimumTextHeight = 0.008

        do {
            try handler.perform([ocrReq])
            if let results = ocrReq.results {
                for obs in results {
                    guard let top = obs.topCandidates(1).first else { continue }
                    let str = top.string.trimmingCharacters(in: .whitespacesAndNewlines)
                    if str.isEmpty || top.confidence < 0.30 { continue }
                    let bb = obs.boundingBox
                    // Convert Vision bottom-left normalized coords to top-left image pixel coords
                    let x0 = max(0, Int(floor(bb.minX * Double(width))))
                    let x1 = min(width, Int(ceil(bb.maxX * Double(width))))
                    let y0 = max(0, Int(floor((1.0 - bb.maxY) * Double(height))))
                    let y1 = min(height, Int(ceil((1.0 - bb.minY) * Double(height))))
                    if x1 - x0 < 4 || y1 - y0 < 4 { continue }
                    texts.append(OcrBox(
                        text: str,
                        confidence: top.confidence,
                        x0: x0,
                        y0: y0,
                        x1: x1,
                        y1: y1
                    ))
                }
            }
        } catch {
            fputs("Warning: Text OCR failed: \(error.localizedDescription)\n", stderr)
        }
    }

    // Sort texts top-to-bottom, left-to-right
    texts.sort { a, b in
        if abs(a.y0 - b.y0) > max(8, min(a.y1 - a.y0, b.y1 - b.y0) / 2) {
            return a.y0 < b.y0
        }
        return a.x0 < b.x0
    }

    let output = VisionOutput(
        width: width,
        height: height,
        allForegroundMask: allMaskFile,
        subjects: subjects,
        texts: texts
    )
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    let jsonData = try encoder.encode(output)
    let jsonUrl = workDir.appendingPathComponent("vision_result.json")
    try jsonData.write(to: jsonUrl)
    print(jsonUrl.path)
}

do {
    try run()
} catch {
    fputs("Error: \(error.localizedDescription)\n", stderr)
    exit(1)
}
