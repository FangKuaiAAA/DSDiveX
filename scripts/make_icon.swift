// Draws the DSDiveX app icon as an .iconset directory (run via make_icon.sh / package_mac.sh).
import AppKit
import Foundation

func makeIcon(_ size: Int) -> NSImage {
    let s = CGFloat(size)
    let img = NSImage(size: NSSize(width: s, height: s))
    img.lockFocus()
    let full = NSRect(x: 0, y: 0, width: s, height: s)

    // rounded square background (macOS icon grid: ~82% tile)
    let inset = s * 0.07
    let tile = full.insetBy(dx: inset, dy: inset)
    let radius = s * 0.215
    let bgPath = NSBezierPath(roundedRect: tile, xRadius: radius, yRadius: radius)
    let grad = NSGradient(colors: [
        NSColor(calibratedRed: 0.075, green: 0.145, blue: 0.275, alpha: 1),
        NSColor(calibratedRed: 0.027, green: 0.055, blue: 0.115, alpha: 1),
    ])!
    grad.draw(in: bgPath, angle: -90)

    // soft cyan glow band at bottom
    NSGraphicsContext.saveGraphicsState()
    bgPath.addClip()
    let glow = NSBezierPath(ovalIn: NSRect(x: s * 0.05, y: -s * 0.25, width: s * 0.9, height: s * 0.62))
    NSColor(calibratedRed: 0.22, green: 0.74, blue: 0.98, alpha: 0.20).setFill()
    glow.fill()
    NSGraphicsContext.restoreGraphicsState()

    // cyan border
    NSColor(calibratedRed: 0.22, green: 0.74, blue: 0.98, alpha: 0.95).setStroke()
    bgPath.lineWidth = max(1.5, s * 0.022)
    bgPath.stroke()

    // big "D"
    let font = NSFont.systemFont(ofSize: s * 0.54, weight: .heavy)
    let para = NSMutableParagraphStyle()
    para.alignment = .center
    let attrs: [NSAttributedString.Key: Any] = [
        .font: font,
        .foregroundColor: NSColor(calibratedRed: 0.91, green: 0.965, blue: 1.0, alpha: 1),
        .paragraphStyle: para,
    ]
    let text = NSAttributedString(string: "D", attributes: attrs)
    let tb = text.boundingRect(with: NSSize(width: s, height: s), options: [.usesLineFragmentOrigin])
    text.draw(in: NSRect(x: 0, y: s * 0.50 - tb.height / 2 - s * 0.035, width: s, height: tb.height + s * 0.05))

    // bottom accent bar
    let barW = s * 0.34, barH = s * 0.058
    let bar = NSRect(x: (s - barW) / 2, y: s * 0.185, width: barW, height: barH)
    let barPath = NSBezierPath(roundedRect: bar, xRadius: barH / 2, yRadius: barH / 2)
    NSColor(calibratedRed: 0.22, green: 0.74, blue: 0.98, alpha: 1).setFill()
    barPath.fill()

    // small amber dot (top right) as "live" indicator
    let dotD = s * 0.075
    let dot = NSBezierPath(ovalIn: NSRect(x: s * 0.695, y: s * 0.735, width: dotD, height: dotD))
    NSColor(calibratedRed: 0.984, green: 0.749, blue: 0.141, alpha: 1).setFill()
    dot.fill()

    img.unlockFocus()
    return img
}

func savePNG(_ img: NSImage, _ pixel: Int, _ path: String) {
    let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: pixel, pixelsHigh: pixel,
                               bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                               colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    rep.size = NSSize(width: pixel, height: pixel)
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
    img.draw(in: NSRect(x: 0, y: 0, width: pixel, height: pixel), from: .zero, operation: .copy, fraction: 1.0)
    NSGraphicsContext.restoreGraphicsState()
    if let data = rep.representation(using: .png, properties: [:]) {
        try? data.write(to: URL(fileURLWithPath: path))
    }
}

let outDir = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "iconout"
try? FileManager.default.createDirectory(atPath: outDir, withIntermediateDirectories: true)
let specs: [(String, Int)] = [
    ("icon_16x16.png", 16), ("icon_16x16@2x.png", 32),
    ("icon_32x32.png", 32), ("icon_32x32@2x.png", 64),
    ("icon_128x128.png", 128), ("icon_128x128@2x.png", 256),
    ("icon_256x256.png", 256), ("icon_256x256@2x.png", 512),
    ("icon_512x512.png", 512), ("icon_512x512@2x.png", 1024),
]
for (name, px) in specs {
    let img = makeIcon(px)
    savePNG(img, px, outDir + "/" + name)
}
print("iconset written to \(outDir)")
