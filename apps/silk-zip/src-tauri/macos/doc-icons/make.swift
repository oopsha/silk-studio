// Draws the Finder icons of the archive types: `swift make.swift` in this folder writes <label>.icns.
// Which type uses which icon is set in ../../Info.plist.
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
    NSBezierPath(roundedRect: NSRect(x: 0, y: 0, width: 1024, height: 1024), xRadius: 213, yRadius: 213).fill()
    let font = NSFont(name: "Arial-BoldMT", size: 580)!
    let text = NSAttributedString(string: "SZ", attributes: [.font: font, .foregroundColor: NSColor.white])
    text.draw(at: NSPoint(x: 512 - text.size().width / 2, y: 512 - font.capHeight / 2 + font.descender))
}

func png(_ label: String, _ pixels: Int) -> Data {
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
    return bitmap.representation(using: .png, properties: [:])!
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
}
