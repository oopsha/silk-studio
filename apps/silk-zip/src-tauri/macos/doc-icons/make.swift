// Draws the icons of the archive types: `swift make.swift` in this folder writes <label>.icns here
// (used by ../../Info.plist) and ../../windows/doc-icons/<label>.ico (used by ../../src/doc_icons.rs).
import AppKit

let labels = ["ZIP", "7Z", "RAR", "TAR", "TGZ", "GZ", "BZ2", "XZ", "LZ", "LZMA", "LZH", "ISO", "ZPAQ"]
func color(_ hex: Int, _ alpha: CGFloat = 1) -> NSColor {
    NSColor(srgbRed: CGFloat(hex >> 16 & 255) / 255, green: CGFloat(hex >> 8 & 255) / 255, blue: CGFloat(hex & 255) / 255, alpha: alpha)
}

/// A blue page with a folded corner, zipper teeth and the type's name, on a 1024 grid, y upwards.
func drawPage(_ label: String) {
    let (left, right, bottom, top): (CGFloat, CGFloat, CGFloat, CGFloat) = (182, 842, 72, 952)
    let fold: CGFloat = 210
    let page = NSBezierPath()
    page.move(to: NSPoint(x: left + 96, y: bottom))
    page.appendArc(from: NSPoint(x: right, y: bottom), to: NSPoint(x: right, y: top), radius: 96)
    page.appendArc(from: NSPoint(x: right, y: top - fold), to: NSPoint(x: right - fold, y: top), radius: 50)
    page.appendArc(from: NSPoint(x: right - fold, y: top), to: NSPoint(x: left, y: top), radius: 50)
    page.appendArc(from: NSPoint(x: left, y: top), to: NSPoint(x: left, y: bottom), radius: 96)
    page.appendArc(from: NSPoint(x: left, y: bottom), to: NSPoint(x: right, y: bottom), radius: 96)
    page.close()

    // Shadows ignore the drawing scale.
    let scale = NSGraphicsContext.current!.cgContext.ctm.a
    NSGraphicsContext.saveGraphicsState()
    let shadow = NSShadow()
    shadow.shadowColor = NSColor.black.withAlphaComponent(0.28)
    shadow.shadowBlurRadius = 28 * scale
    shadow.shadowOffset = NSSize(width: 0, height: -10 * scale)
    shadow.set()
    color(0x4fb0d8).setFill()
    page.fill()
    NSGraphicsContext.restoreGraphicsState()
    NSGradient(starting: color(0x2a7da3), ending: color(0x4fb0d8))!.draw(in: page, angle: 90)

    let corner = NSBezierPath()
    corner.move(to: NSPoint(x: right - fold, y: top - 14))
    corner.appendArc(from: NSPoint(x: right - fold, y: top - fold), to: NSPoint(x: right, y: top - fold), radius: 64)
    corner.line(to: NSPoint(x: right - 14, y: top - fold))
    corner.close()
    color(0xffffff, 0.45).setFill()
    corner.fill()

    color(0xffffff, 0.75).setFill()
    for row in 0..<4 {
        NSBezierPath(roundedRect: NSRect(x: 478, y: 800 - CGFloat(row) * 74, width: 68, height: 30), xRadius: 15, yRadius: 15).fill()
    }

    var size: CGFloat = 260
    var font: NSFont
    var text: NSAttributedString
    repeat {
        let base = NSFont.systemFont(ofSize: size, weight: .bold)
        font = NSFont(descriptor: base.fontDescriptor.withDesign(.rounded)!, size: size)!
        text = NSAttributedString(string: label, attributes: [.font: font, .foregroundColor: NSColor.white])
        size -= 6
    } while text.size().width > 560
    // Capitals and digits have no descender: centre their own height.
    text.draw(at: NSPoint(x: 512 - text.size().width / 2, y: 300 - font.capHeight / 2 + font.descender))
}

/// The app's own mark (public/silk-zip-mark.svg), for sizes where a type's name cannot be read.
func drawMark() {
    color(0x3994bc).setFill()
    NSBezierPath(roundedRect: NSRect(x: 64, y: 64, width: 896, height: 896), xRadius: 187, yRadius: 187).fill()
    let font = NSFont(name: "Arial-BoldMT", size: 490)!
    let text = NSAttributedString(string: "SZ", attributes: [.font: font, .foregroundColor: NSColor.white])
    text.draw(at: NSPoint(x: 512 - text.size().width / 2, y: 512 - font.capHeight / 2 + font.descender))
}

func render(_ label: String, _ pixels: Int) -> NSBitmapImageRep {
    let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: pixels, pixelsHigh: pixels, bitsPerSample: 8, samplesPerPixel: 4,
                                  hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
    NSGraphicsContext.current!.cgContext.scaleBy(x: CGFloat(pixels) / 1024, y: CGFloat(pixels) / 1024)
    if pixels <= 32 {
        drawMark()
    } else {
        drawPage(label)
    }
    NSGraphicsContext.restoreGraphicsState()
    return bitmap
}

func png(_ label: String, _ pixels: Int) -> Data {
    render(label, pixels).representation(using: .png, properties: [:])!
}

extension Data {
    mutating func add(_ value: Int, bytes: Int) {
        for index in 0..<bytes { append(UInt8(value >> (8 * index) & 255)) }
    }
}

/// One size of an .ico file as a 32-bit bitmap: rows bottom-up in BGRA, then an empty mask.
func dib(_ label: String, _ pixels: Int) -> Data {
    let bitmap = render(label, pixels)
    var data = Data()
    for (value, bytes) in [(40, 4), (pixels, 4), (pixels * 2, 4), (1, 2), (32, 2), (0, 4), (0, 4), (0, 4), (0, 4), (0, 4), (0, 4)] {
        data.add(value, bytes: bytes)
    }
    for y in stride(from: pixels - 1, through: 0, by: -1) {
        let row = bitmap.bitmapData! + y * bitmap.bytesPerRow
        for x in 0..<pixels {
            // The bitmap is premultiplied, an icon is not.
            let alpha = Int(row[x * 4 + 3])
            for channel in [2, 1, 0] {
                data.add(alpha == 0 ? 0 : min(255, (Int(row[x * 4 + channel]) * 255 + alpha / 2) / alpha), bytes: 1)
            }
            data.add(alpha, bytes: 1)
        }
    }
    data.append(Data(count: (pixels + 31) / 32 * 4 * pixels))
    return data
}

func ico(_ label: String) -> Data {
    let sizes = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256]
    let images = sizes.map { $0 == 256 ? png(label, $0) : dib(label, $0) }
    var data = Data()
    for value in [0, 1, sizes.count] { data.add(value, bytes: 2) }
    var offset = 6 + 16 * sizes.count
    for (size, image) in zip(sizes, images) {
        for (value, bytes) in [(size & 255, 1), (size & 255, 1), (0, 2), (1, 2), (32, 2), (image.count, 4), (offset, 4)] {
            data.add(value, bytes: bytes)
        }
        offset += image.count
    }
    return images.reduce(data, +)
}

let files = FileManager.default
for label in labels {
    let set = files.temporaryDirectory.appendingPathComponent("\(label).iconset")
    try? files.removeItem(at: set)
    try! files.createDirectory(at: set, withIntermediateDirectories: true)
    for points in [16, 32, 128, 256, 512] {
        try! png(label, points).write(to: set.appendingPathComponent("icon_\(points)x\(points).png"))
        if points < 512 { try! png(label, points * 2).write(to: set.appendingPathComponent("icon_\(points)x\(points)@2x.png")) }
    }
    let tool = Process()
    tool.executableURL = URL(fileURLWithPath: "/usr/bin/iconutil")
    tool.arguments = ["-c", "icns", set.path, "-o", "\(label.lowercased()).icns"]
    try! tool.run()
    tool.waitUntilExit()
    try? files.removeItem(at: set)
    precondition(tool.terminationStatus == 0, "iconutil failed for \(label)")
    try! ico(label).write(to: URL(fileURLWithPath: "../../windows/doc-icons/\(label.lowercased()).ico"))
}
