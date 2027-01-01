// DSDiveX macOS native helper: stdin/stdout JSON line protocol.
// Commands: info | capture | click | drag | scroll | activate | trusted | quit
import Foundation
import AppKit
import CoreGraphics
import ApplicationServices
import ScreenCaptureKit
import ImageIO
import UniformTypeIdentifiers
import CoreText
import CoreImage
import CoreMedia

let emitLock = NSLock()
func emit(_ obj: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
       let s = String(data: data, encoding: .utf8) {
        emitLock.lock()
        print(s)
        fflush(stdout)
        emitLock.unlock()
    }
}

func num(_ d: [String: Any], _ k: String, _ def: Double = 0) -> Double {
    if let v = d[k] as? NSNumber { return v.doubleValue }
    if let v = d[k] as? Double { return v }
    if let v = d[k] as? Int { return Double(v) }
    return def
}

func postMouse(_ type: CGEventType, _ pt: CGPoint, _ btn: CGMouseButton, clickState: Int64 = 1) {
    let src = CGEventSource(stateID: .hidSystemState)
    if let e = CGEvent(mouseEventSource: src, mouseType: type, mouseCursorPosition: pt, mouseButton: btn) {
        e.setIntegerValueField(.mouseEventClickState, value: clickState)
        e.post(tap: .cghidEventTap)
    }
}

func moveTo(_ pt: CGPoint) {
    postMouse(.mouseMoved, pt, .left)
}

// ---------------- window info ----------------
func doInfo(_ obj: [String: Any]) -> [String: Any] {
    let excludePid = Int(num(obj, "exclude_pid", -1))
    let excludeOwners = Set((obj["exclude_owners"] as? [String]) ?? [])
    let front = NSWorkspace.shared.frontmostApplication
    let frontPid = front?.processIdentifier ?? -1
    let frontmost: [String: Any] = [
        "pid": Int(frontPid),
        "name": front?.localizedName ?? "",
        "bundle": front?.bundleIdentifier ?? ""
    ]
    var windows: [[String: Any]] = []
    if let arr = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
        for w in arr {
            let layer = (w[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 999
            if layer != 0 { continue }
            let pid = (w[kCGWindowOwnerPID as String] as? NSNumber)?.intValue ?? -1
            let owner = (w[kCGWindowOwnerName as String] as? String) ?? ""
            if pid == excludePid { continue }
            if excludeOwners.contains(owner) { continue }
            guard let b = w[kCGWindowBounds as String] as? [String: Any] else { continue }
            let x = num(b, "X"), y = num(b, "Y"), ww = num(b, "Width"), hh = num(b, "Height")
            if ww < 90 || hh < 90 { continue }
            let alpha = (w[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1
            if alpha < 0.05 { continue }
            windows.append([
                "x": x, "y": y, "w": ww, "h": hh,
                "pid": pid,
                "owner": owner,
                "title": (w[kCGWindowName as String] as? String) ?? "",
                "number": (w[kCGWindowNumber as String] as? NSNumber)?.intValue ?? 0,
                "alpha": alpha,
                "front": pid == frontPid
            ])
        }
    }
    let wantOwner = ((obj["owner_contains"] as? String) ?? "").lowercased()
    var chosen: [String: Any]? = nil
    if !wantOwner.isEmpty {
        chosen = windows.first(where: { ((($0["owner"] as? String) ?? "").lowercased()).contains(wantOwner) })
    }
    if chosen == nil {
        if let w = windows.first(where: { (($0["pid"] as? Int) ?? -1) == frontPid && (($0["owner"] as? String) ?? "") != "Window Server" }) {
            chosen = w
        } else if let w = windows.first {
            chosen = w
        }
    }
    var screens: [[String: Double]] = []
    let main = CGDisplayBounds(CGMainDisplayID())
    screens.append(["x": main.origin.x, "y": main.origin.y, "w": main.size.width, "h": main.size.height])
    let cur = CGEvent(source: nil)?.location ?? .zero
    var out: [String: Any] = [
        "ok": true,
        "frontmost": frontmost,
        "screens": screens,
        "cursor": ["x": cur.x, "y": cur.y],
        "trusted": AXIsProcessTrusted(),
        "screen_recording": CGPreflightScreenCaptureAccess()
    ]
    if let c = chosen { out["window"] = c } else { out["window"] = NSNull() }
    return out
}

// ---------------- ScreenCaptureKit screenshot + crop + JPEG ----------------
func rgbContext(_ w: Int, _ h: Int) -> CGContext? {
    let cs = CGColorSpaceCreateDeviceRGB()
    return CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: cs,
                     bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
}

func drawScaled(_ img: CGImage, _ w: Int, _ h: Int) -> CGImage? {
    guard let ctx = rgbContext(w, h) else { return nil }
    ctx.interpolationQuality = .medium
    ctx.draw(img, in: CGRect(x: 0, y: 0, width: w, height: h))
    return ctx.makeImage()
}

func jpegData(_ img: CGImage, _ q: Double) -> Data? {
    let data = NSMutableData()
    guard let dest = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
    CGImageDestinationAddImage(dest, img, [kCGImageDestinationLossyCompressionQuality: q] as CFDictionary)
    CGImageDestinationFinalize(dest)
    return data as Data
}

func pngData(_ img: CGImage) -> Data? {
    let data = NSMutableData()
    guard let dest = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil) else { return nil }
    CGImageDestinationAddImage(dest, img, nil)
    CGImageDestinationFinalize(dest)
    return data as Data
}

var cachedShareable: SCShareableContent? = nil
var cachedShareableAt: CFAbsoluteTime = 0

func awaitSync<T>(_ op: @escaping () async throws -> T) throws -> T {
    let sem = DispatchSemaphore(value: 0)
    var result: Result<T, Error>!
    Task.detached {
        do { result = .success(try await op()) } catch { result = .failure(error) }
        sem.signal()
    }
    if sem.wait(timeout: .now() + 5.0) == .timedOut {
        throw NSError(domain: "dsdivex", code: 3, userInfo: [NSLocalizedDescriptionKey: "ScreenCaptureKit timeout"])
    }
    return try result.get()
}

func getShareable() throws -> SCShareableContent {
    let now = CFAbsoluteTimeGetCurrent()
    if let c = cachedShareable, now - cachedShareableAt < 2.0 { return c }
    let content = try awaitSync {
        try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
    }
    cachedShareable = content
    cachedShareableAt = now
    return content
}

// macOS 13 fallback: SCScreenshotManager is macOS 14+, so on 13.x grab a single
// frame from an SCStream instead (same ScreenCaptureKit filter/config).
final class OneFrameOutput: NSObject, SCStreamOutput {
    let queue = DispatchQueue(label: "dsdivex.oneframe")
    private let sem = DispatchSemaphore(value: 0)
    private let lock = NSLock()
    private var _image: CGImage?
    var image: CGImage? { lock.lock(); defer { lock.unlock() }; return _image }
    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, _image == nil, let pb = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        let ci = CIImage(cvPixelBuffer: pb)
        let ctx = CIContext(options: nil)
        guard let cg = ctx.createCGImage(ci, from: ci.extent) else { return }
        lock.lock(); _image = cg; lock.unlock()
        sem.signal()
    }
    func wait(_ timeout: TimeInterval) -> CGImage? {
        _ = sem.wait(timeout: .now() + timeout)
        return image
    }
}

func captureImageViaStream(_ filter: SCContentFilter, _ cfg: SCStreamConfiguration) throws -> CGImage {
    let out = OneFrameOutput()
    let stream = SCStream(filter: filter, configuration: cfg, delegate: nil)
    try stream.addStreamOutput(out, type: .screen, sampleHandlerQueue: out.queue)
    try awaitSync { try await stream.startCapture() }
    let img = out.wait(2.0)
    try? awaitSync { try await stream.stopCapture() }
    guard let img else {
        throw NSError(domain: "dsdivex", code: 4, userInfo: [NSLocalizedDescriptionKey: "ScreenCaptureKit single-frame capture failed"])
    }
    return img
}

func captureFull() throws -> CGImage {
    let content = try getShareable()
    guard let disp = content.displays.first else {
        throw NSError(domain: "dsdivex", code: 1, userInfo: [NSLocalizedDescriptionKey: "no display"])
    }
    // Exclude every window belonging to our own Electron app (glow border, indicator square,
    // annotations, HUD) EXCEPT the settings window (title contains 设置), which is a normal
    // user window and may appear in captures.
    let appPid = getppid()
    var excludeWins: [SCWindow] = []
    for w in content.windows {
        let pid = w.owningApplication?.processID ?? -1
        if pid == appPid {
            let t = w.title ?? ""
            if !t.contains("设置") { excludeWins.append(w) }
        }
    }
    let filter = SCContentFilter(display: disp, excludingWindows: excludeWins)
    let cfg = SCStreamConfiguration()
    let pw = disp.width, ph = disp.height
    cfg.width = pw
    cfg.height = ph
    cfg.showsCursor = true
    cfg.capturesAudio = false
    if #available(macOS 15.0, *) { cfg.captureMicrophone = false }
    if #available(macOS 14.0, *) {
        return try awaitSync {
            try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg)
        }
    } else {
        return try captureImageViaStream(filter, cfg)
    }
}

// Draw coordinate rulers embedded along the top / left edges of the screenshot:
// solid short white ticks + white numbers over a faint translucent gray backing
// plate. Labels are NORMALIZED coordinates 0..1000 (the vision model's native
// output convention), placed at n/1000 of the image extent. Canvas stays imgW x
// imgH (image pixels unchanged; parseAction converts 0..1000 -> screen points).
func drawRulers(_ img: CGImage, _ imgW: Int, _ imgH: Int, _ k: CGFloat = 1.0) -> (CGImage?, Int, Int) {
    let L = Int((42.0 * k).rounded()), T = Int((24.0 * k).rounded())
    let cw = imgW, ch = imgH
    guard let ctx = rgbContext(cw, ch) else { return (nil, cw, ch) }
    ctx.interpolationQuality = .high
    ctx.draw(img, in: CGRect(x: 0, y: 0, width: imgW, height: imgH))
    // faint gray translucent backing plates behind the ruler lines
    ctx.setFillColor(CGColor(red: 0.20, green: 0.22, blue: 0.26, alpha: 0.42))
    ctx.fill(CGRect(x: 0, y: CGFloat(ch - T), width: CGFloat(cw), height: CGFloat(T)))
    ctx.fill(CGRect(x: 0, y: 0, width: CGFloat(L), height: CGFloat(ch)))

    let font = CTFontCreateWithName("Menlo-Bold" as CFString, 12.0 * k, nil)
    let white = CGColor(red: 1, green: 1, blue: 1, alpha: 1)
    let attr: [NSAttributedString.Key: Any] = [
        NSAttributedString.Key(kCTFontAttributeName as String): font,
        NSAttributedString.Key(kCTForegroundColorAttributeName as String): white
    ]
    func label(_ s: String, x: CGFloat, baselineY: CGFloat) {
        let line = CTLineCreateWithAttributedString(NSAttributedString(string: s, attributes: attr))
        ctx.textPosition = CGPoint(x: x, y: baselineY)
        CTLineDraw(line, ctx)
    }
    func textWidth(_ s: String) -> CGFloat {
        let line = CTLineCreateWithAttributedString(NSAttributedString(string: s, attributes: attr))
        return CGFloat(CTLineGetTypographicBounds(line, nil, nil, nil))
    }
    ctx.setStrokeColor(white)
    ctx.setLineWidth(1.6 * k)
    // x axis: 0..1000 across image width; ticks every 50, labels every 100
    let stripBottom = CGFloat(ch - T)
    var n = 0
    while n <= 1000 {
        let cx = CGFloat(n) * CGFloat(imgW) / 1000.0
        let long = n % 100 == 0
        ctx.move(to: CGPoint(x: cx, y: stripBottom))
        ctx.addLine(to: CGPoint(x: cx, y: stripBottom + (long ? 5 : 2) * k))
        ctx.strokePath()
        if long {
            let s = String(n)
            let w = textWidth(s)
            let tx = min(CGFloat(cw) - w - 2, max(2, cx - w / 2))
            label(s, x: tx, baselineY: CGFloat(ch) - 17.0 * k)
        }
        n += 50
    }
    // y axis: 0..1000 down image height; ticks every 50, labels every 100
    n = 0
    while n <= 1000 {
        let cy = CGFloat(ch) - CGFloat(n) * CGFloat(ch) / 1000.0
        let long = n % 100 == 0
        let ty = min(CGFloat(ch) - 0.5, max(0.5, cy))
        ctx.move(to: CGPoint(x: CGFloat(L), y: ty))
        ctx.addLine(to: CGPoint(x: CGFloat(L) - (long ? 5 : 2) * k, y: ty))
        ctx.strokePath()
        if long {
            let s = String(n)
            let w = textWidth(s)
            label(s, x: CGFloat(L) - 8 * k - w, baselineY: min(CGFloat(ch) - 3, max(2, cy - 4 * k)))
        }
        n += 50
    }
    return (ctx.makeImage(), cw, ch)
}

// Draw a prominent current-mouse-position marker on top of the ruled screenshot:
// a MAGNIFIED macOS-style arrow pointer (white fill + black outline + soft drop
// shadow). No ring, no crosshair. The pointer TIP (hotspot) sits exactly on the
// mouse position and the body extends down-right, so the pixel under the cursor
// stays visible; exact coordinates are also sent to the model in the prompt.
func drawMouseMarker(_ img: CGImage, _ px: Int, _ py: Int, _ k: CGFloat = 1.0) -> CGImage? {
    let w = img.width, h = img.height
    guard let ctx = rgbContext(w, h) else { return nil }
    ctx.interpolationQuality = .high
    ctx.draw(img, in: CGRect(x: 0, y: 0, width: w, height: h))

    let s: CGFloat = 3.0 * max(1.0, k)   // 放大倍数（相对系统指针，随截图分辨率等比放大）
    let lineW: CGFloat = 1.6 * s    // 描边宽度
    let hw = lineW / 2.0
    // 描边是圆角连接，尖端会向外多出半个线宽；尖角外扩方向 = 两条边夹角平分线
    // (约 (0.375, 0.927)，屏幕坐标 y 向下)。把箭头整体朝该方向的反向补偿，
    // 让「肉眼看到的尖端」正好落在鼠标位置上。
    let ox = hw * 0.375
    let oy = -hw * 0.927
    let cx = CGFloat(max(0, min(w - 1, px))) + ox
    let cy = CGFloat(h) - 0.5 - CGFloat(max(0, min(h - 1, py))) + oy

    // 经典 macOS 箭头轮廓：尖角 (0,0)，向右下展开（y 向下为正）
    let shape: [CGPoint] = [
        CGPoint(x: 0, y: 0),
        CGPoint(x: 0, y: 17.0),
        CGPoint(x: 4.0, y: 13.2),
        CGPoint(x: 6.9, y: 19.6),
        CGPoint(x: 9.6, y: 18.4),
        CGPoint(x: 6.8, y: 12.2),
        CGPoint(x: 11.8, y: 12.2),
    ]
    func pt(_ p: CGPoint) -> CGPoint { CGPoint(x: cx + p.x * s, y: cy - p.y * s) }
    func trace() {
        ctx.beginPath()
        ctx.move(to: pt(shape[0]))
        for i in 1..<shape.count { ctx.addLine(to: pt(shape[i])) }
        ctx.closePath()
    }
    ctx.setLineJoin(.round)
    ctx.setLineCap(.round)

    // 1) 投影：浅色/深色背景上都能把指针分离出来
    ctx.saveGState()
    ctx.setShadow(offset: CGSize(width: 2.0 * s / 3.0, height: -3.0 * s / 3.0), blur: 7.0 * s / 3.0,
                  color: CGColor(red: 0, green: 0, blue: 0, alpha: 0.60))
    ctx.setFillColor(CGColor(red: 0, green: 0, blue: 0, alpha: 1))
    trace(); ctx.fillPath()
    ctx.restoreGState()

    // 2) 白色填充 + 黑色描边（尖端即热点）
    ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
    trace(); ctx.fillPath()
    ctx.setStrokeColor(CGColor(red: 0.03, green: 0.03, blue: 0.05, alpha: 1))
    ctx.setLineWidth(lineW)
    trace(); ctx.strokePath()

    return ctx.makeImage()
}

// 截图瞬间的轻量 App 快照：前台 App + 运行中 App（仅 Dock/菜单栏）+ 图层 0 可见窗口（不枚举已安装 App）
func quickAppState() -> [String: Any] {
    let appPid = getppid()
    let front = NSWorkspace.shared.frontmostApplication
    var winOwnerPids = Set<Int>()
    var windows: [[String: Any]] = []
    if let arr = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
        for w in arr {
            let layer = (w[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 999
            if layer != 0 { continue }
            let pid = (w[kCGWindowOwnerPID as String] as? NSNumber)?.intValue ?? -1
            if pid == appPid { continue }
            guard let b = w[kCGWindowBounds as String] as? [String: Any] else { continue }
            let ww = num(b, "Width"), hh = num(b, "Height")
            if ww < 60 || hh < 40 { continue }
            let owner = (w[kCGWindowOwnerName as String] as? String) ?? ""
            let title = (w[kCGWindowName as String] as? String) ?? ""
            winOwnerPids.insert(pid)
            windows.append([
                "id": (w[kCGWindowNumber as String] as? NSNumber)?.intValue ?? 0,
                "app": owner, "title": String(title.prefix(60)), "pid": pid
            ])
            if windows.count >= 40 { break }
        }
    }
    var running: [[String: Any]] = []
    var seen = Set<String>()
    for a in NSWorkspace.shared.runningApplications {
        if a.isTerminated { continue }
        let pol = a.activationPolicy
        if pol != .regular && pol != .accessory { continue }
        let n = a.localizedName ?? ""
        let b = a.bundleIdentifier ?? ""
        let low = n.lowercased()
        if b == "com.apple.dock" || b.hasPrefix("com.apple.WebKit") || low.contains("helper") || low.contains("agent") || low.contains("service") || low.contains("windowmanager") || low.contains("loginwindow") || n == "墙纸" { continue }
        if pol == .accessory && (b.hasPrefix("com.apple.") || b.isEmpty) { continue }
        if b == "com.dsdivex.mac" { continue }
        let key = b.isEmpty ? "p\(a.processIdentifier)" : b
        if seen.contains(key) { continue }
        seen.insert(key)
        running.append([
            "pid": Int(a.processIdentifier), "name": String(n.prefix(30)), "bundle": String(b.prefix(60)),
            "active": a.isActive, "hidden": a.isHidden, "hasWin": winOwnerPids.contains(Int(a.processIdentifier))
        ])
        if running.count >= 60 { break }
    }
    return [
        "front": ["pid": Int(front?.processIdentifier ?? -1), "name": front?.localizedName ?? "", "bundle": front?.bundleIdentifier ?? ""],
        "running": running, "windows": windows,
        "ts_ms": Int((CFAbsoluteTimeGetCurrent() * 1000).rounded())
    ]
}

func doCapture(_ obj: [String: Any]) -> [String: Any] {
    let t0 = CFAbsoluteTimeGetCurrent()
    do {
        var fullOpt: CGImage? = nil
        var lastErr: Error? = nil
        for attempt in 0..<3 {
            do {
                fullOpt = try captureFull()
                lastErr = nil
                break
            } catch {
                lastErr = error
                if attempt < 2 { usleep(90000) }
            }
        }
        guard let full = fullOpt else {
            throw lastErr ?? NSError(domain: "dsdivex", code: 2, userInfo: [NSLocalizedDescriptionKey: "capture failed"])
        }
        let tCap = CFAbsoluteTimeGetCurrent()
        let appSnap = quickAppState() // 截图瞬间的 App 快照（用于告诉模型相比上一步新打开了什么 App）
        let fw = full.width, fh = full.height
        // Diagnostic extreme mode (DSD_CAPTURE_RAW=1): full-resolution lossless PNG,
        // no scaling, no rulers/grid, no mouse reticle (model gets mouse coords in text).
        if ProcessInfo.processInfo.environment["DSD_CAPTURE_RAW"] == "1" {
            let sb = CGDisplayBounds(CGMainDisplayID())
            let mouse = CGEvent(source: nil)?.location ?? .zero
            let mpx = max(0, min(fw - 1, Int((Double(mouse.x) - Double(sb.origin.x)).rounded())))
            let mpy = max(0, min(fh - 1, Int((Double(mouse.y) - Double(sb.origin.y)).rounded())))
            let sw = Double(max(1, sb.width)), sh = Double(max(1, sb.height))
            let mpxOut = max(0, min(fw - 1, Int((Double(mpx) * Double(fw) / sw).rounded())))
            let mpyOut = max(0, min(fh - 1, Int((Double(mpy) * Double(fh) / sh).rounded())))
            guard let png = pngData(full) else { return ["ok": false, "error": "raw png encode failed"] }
            let tEnd = CFAbsoluteTimeGetCurrent()
            return [
                "ok": true,
                "desktop_b64": png.base64EncodedString(),
                "desktop_dim": [fw, fh],
                "canvas_dim": [fw, fh],
                "desktop_bytes": png.count,
                "full_px": [fw, fh],
                "mouse_px": [mpxOut, mpyOut],
                "mime": "image/png",
                "app_snapshot": appSnap,
                "capture_ms": ((tCap - t0) * 1000).rounded(),
                "total_ms": ((tEnd - t0) * 1000).rounded()
            ]
        }
        // Full-screen only, no window crop. Scale the screen so the 1264-wide task
        // window renders ~1152 px wide (element scale ~0.91x of screen points,
        // i.e. ~1.13x the previous upload resolution), which keeps vision
        // localization precise; cap the image at 1920 px wide. The uploaded image
        // is still a downscale of the raw capture — never the original pixels.
        let sw = Double(fw), sh = Double(fh)
        let ideal = Int((sw * 1152.0 / 1264.0).rounded())
        let outW = max(640, min(fw, min(1920, ideal)))
        let outH = Int((Double(outW) * sh / sw).rounded())
        // k = 相对旧版分辨率(1264 窗口→1024px) 的放大倍数，用于让刻度尺/指针保持同样的屏幕观感
        let kRef = max(640.0, min(sw, min(1536.0, (sw * 1024.0 / 1264.0).rounded())))
        let k = CGFloat(max(1.0, Double(outW) / kRef))
        guard let rawImg = drawScaled(full, outW, outH) else {
            return ["ok": false, "error": "desktop scale failed"]
        }
        let (ruledOpt, cw, ch) = drawRulers(rawImg, outW, outH, k)
        guard let ruledImg = ruledOpt else {
            return ["ok": false, "error": "ruler draw failed"]
        }
        // Current mouse position mapped into image pixels (same coordinate system
        // as the rulers / action coordinates); mark it prominently for the model.
        let sb = CGDisplayBounds(CGMainDisplayID())
        let mouse = CGEvent(source: nil)?.location ?? .zero
        let mpx = max(0, min(outW - 1, Int(((Double(mouse.x) - Double(sb.origin.x)) * Double(outW) / sw).rounded())))
        let mpy = max(0, min(outH - 1, Int(((Double(mouse.y) - Double(sb.origin.y)) * Double(outH) / sh).rounded())))
        guard let markedImg = drawMouseMarker(ruledImg, mpx, mpy, k), let deskJpg = jpegData(markedImg, 0.68) else {
            return ["ok": false, "error": "desktop encode failed"]
        }
        let tEnd = CFAbsoluteTimeGetCurrent()
        return [
            "ok": true,
            "desktop_b64": deskJpg.base64EncodedString(),
            "desktop_dim": [outW, outH],
            "canvas_dim": [cw, ch],
            "desktop_bytes": deskJpg.count,
            "full_px": [fw, fh],
            "mouse_px": [mpx, mpy],
            "app_snapshot": appSnap,
            "capture_ms": ((tCap - t0) * 1000).rounded(),
            "total_ms": ((tEnd - t0) * 1000).rounded()
        ]
    } catch {
        cachedShareable = nil
        return ["ok": false, "error": String(describing: error)]
    }
}

// ---------------- mouse injection ----------------
func doClick(_ obj: [String: Any]) -> [String: Any] {
    let x = num(obj, "x"), y = num(obj, "y")
    let button = Int(num(obj, "button", 1))
    let pt = CGPoint(x: x, y: y)
    moveTo(pt)
    usleep(8000)
    if button == 1 {
        let clicks = max(1, min(3, Int(num(obj, "clicks", 1))))
        for i in 1...clicks {
            postMouse(.leftMouseDown, pt, .left, clickState: Int64(i))
            usleep(12000)
            postMouse(.leftMouseUp, pt, .left, clickState: Int64(i))
            if i < clicks { usleep(50000) }
        }
    } else {
        postMouse(.rightMouseDown, pt, .right, clickState: 1)
        usleep(15000)
        postMouse(.rightMouseUp, pt, .right, clickState: 1)
    }
    usleep(1500)
    return ["ok": true, "trusted": AXIsProcessTrusted(), "clicks": button == 1 ? max(1, min(3, Int(num(obj, "clicks", 1)))) : 1]
}

func doDrag(_ obj: [String: Any]) -> [String: Any] {
    let x1 = num(obj, "x1"), y1 = num(obj, "y1")
    let x2 = num(obj, "x2"), y2 = num(obj, "y2")
    let steps = max(1, Int(num(obj, "steps", 5)))
    let durMs = max(10, num(obj, "ms", 40))
    moveTo(CGPoint(x: x1, y: y1))
    usleep(10000)
    postMouse(.leftMouseDown, CGPoint(x: x1, y: y1), .left)
    usleep(12000)
    let per = useconds_t((durMs * 1000.0) / Double(steps))
    for i in 1...steps {
        let t = Double(i) / Double(steps)
        let p = CGPoint(x: x1 + (x2 - x1) * t, y: y1 + (y2 - y1) * t)
        postMouse(.leftMouseDragged, p, .left)
        usleep(per)
    }
    usleep(16000)
    postMouse(.leftMouseUp, CGPoint(x: x2, y: y2), .left)
    usleep(1500)
    return ["ok": true, "trusted": AXIsProcessTrusted()]
}

func doScroll(_ obj: [String: Any]) -> [String: Any] {
    let x = num(obj, "x"), y = num(obj, "y")
    let dir = (obj["dir"] as? String) ?? "down"
    // 禁止超过 5 行的滑动：每格 32px 最多 3 格（约 4.8 行 / 96px）
    let count = min(3, max(1, Int(num(obj, "count", 3))))
    let pxPer = min(32.0, max(1.0, num(obj, "px_per_notch", 32))) // 稍减缓单格滚动幅度（45 → 32px）
    moveTo(CGPoint(x: x, y: y))
    usleep(8000)
    let src = CGEventSource(stateID: .hidSystemState)
    for _ in 0..<count {
        let dy = Int32((dir == "down" ? -1.0 : 1.0) * pxPer)
        if let e = CGEvent(scrollWheelEvent2Source: src, units: .pixel, wheelCount: 1, wheel1: dy, wheel2: 0, wheel3: 0) {
            e.post(tap: .cghidEventTap)
        }
        usleep(6000)
        usleep(10000)
    }
    usleep(1500)
    return ["ok": true, "trusted": AXIsProcessTrusted()]
}


// ---------------- system context: installed apps / running dock+menubar apps / windows ----------------
var installedAppsCache: [[String: String]]? = nil
func localizedAppName(_ u: URL, _ fallback: String) -> String {
    let roots = [u.appendingPathComponent("Contents/Resources/InfoPlist.loctable")] + ["zh_CN.lproj", "zh-Hans.lproj"].map { u.appendingPathComponent("Contents/Resources/\($0)/InfoPlist.loctable") }
    for p in roots {
        if let d = NSDictionary(contentsOf: p) as? [String: Any] {
            for key in ["zh_CN", "zh-Hans", "zh_CN.lproj", "zh-Hans.lproj"] {
                if let e = d[key] as? [String: Any], let n = (e["CFBundleDisplayName"] as? String) ?? (e["CFBundleName"] as? String), !n.isEmpty { return n }
            }
            if let n = (d["CFBundleDisplayName"] as? String) ?? (d["CFBundleName"] as? String), !n.isEmpty { return n }
        }
    }
    for lang in ["zh_CN", "zh-Hans"] {
        let p2 = u.appendingPathComponent("Contents/Resources/\(lang).lproj/InfoPlist.strings")
        if let d = NSDictionary(contentsOf: p2) as? [String: Any], let n = (d["CFBundleDisplayName"] as? String) ?? (d["CFBundleName"] as? String), !n.isEmpty { return n }
    }
    return fallback
}
func installedApps() -> [[String: String]] {
    if let c = installedAppsCache { return c }
    var list: [[String: String]] = []
    var seen = Set<String>()
    let fm = FileManager.default
    for dir in ["/Applications", "/System/Applications", "/System/Applications/Utilities", NSHomeDirectory() + "/Applications"] {
        // 注意：不能用 .skipsHiddenFiles —— macOS 会把指向 Cryptexes 的系统 App 符号链接
        // （如 /Applications/Safari.app → /System/Volumes/Preboot/Cryptexes/App/.../Safari.app）
        // 当成隐藏项过滤掉，导致 Safari 等系统 App 不在已安装列表里。改为手动跳过 "." 开头的条目。
        guard let urls = try? fm.contentsOfDirectory(at: URL(fileURLWithPath: dir), includingPropertiesForKeys: nil, options: []) else { continue }
        for raw in urls where raw.pathExtension.lowercased() == "app" {
            let base = raw.deletingPathExtension().lastPathComponent
            if base.hasPrefix(".") { continue }
            let u = raw.resolvingSymlinksInPath() // 符号链接 App：解析到真实路径再读 Bundle / 本地化名
            var name = base
            var bid = ""
            var localName = localizedAppName(u, (try? u.resourceValues(forKeys: [.localizedNameKey]).localizedName) ?? base)
            if localName.hasSuffix(".app") { localName = String(localName.dropLast(4)) }
            if let b = Bundle(url: u) {
                bid = b.bundleIdentifier ?? ""
                if let d = b.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String, !d.isEmpty { name = d }
            }
            if !localName.isEmpty { name = localName }
            if let b = Bundle(url: u), let n = b.object(forInfoDictionaryKey: "CFBundleName") as? String, !n.isEmpty, name == base { name = n }
            let key = (bid.isEmpty ? name : bid).lowercased()
            if seen.contains(key) { continue }
            seen.insert(key)
            list.append(["name": name, "alias": base, "bundle": bid, "path": raw.path])
        }
    }
    // Finder 位于 /System/Library/CoreServices/Finder.app，不在上面扫描的 App 目录里；单独补上，
    // 让「访达」进入已安装 App 列表（热词与 Agent 环境都能看到它）。
    let finderURL = URL(fileURLWithPath: "/System/Library/CoreServices/Finder.app").resolvingSymlinksInPath()
    if fm.fileExists(atPath: finderURL.path) {
        var name = "访达"
        var bid = "com.apple.finder"
        if let b = Bundle(url: finderURL) { bid = b.bundleIdentifier ?? bid }
        let loc = localizedAppName(finderURL, "Finder")
        if !loc.isEmpty { name = loc }
        if name == "Finder" && Locale.preferredLanguages.first?.hasPrefix("zh") == true { name = "访达" }
        if name.hasSuffix(".app") { name = String(name.dropLast(4)) }
        let key = bid.lowercased()
        if !seen.contains(key) {
            seen.insert(key)
            list.append(["name": name, "alias": "Finder", "bundle": bid, "path": finderURL.path])
        }
    }
    list.sort { ($0["name"] ?? "").localizedCaseInsensitiveCompare($1["name"] ?? "") == .orderedAscending }
    installedAppsCache = list
    return list
}

func doSysInfo(_ obj: [String: Any]) -> [String: Any] {
    let front = NSWorkspace.shared.frontmostApplication
    let frontPid = front?.processIdentifier ?? -1
    let displays = CGDisplayBounds(CGMainDisplayID())
    let sw = max(1.0, Double(displays.width)), sh = max(1.0, Double(displays.height))
    // windows on screen (normal layer) excluding our own Electron windows (overlays + settings)
    let appPid = getppid()
    var winOwnerPids = Set<Int>()
    var windows: [[String: Any]] = []
    if let arr = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
        for w in arr {
            let layer = (w[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 999
            if layer != 0 { continue }
            let pid = (w[kCGWindowOwnerPID as String] as? NSNumber)?.intValue ?? -1
            if pid == appPid { continue }
            guard let b = w[kCGWindowBounds as String] as? [String: Any] else { continue }
            let x = num(b, "X"), y = num(b, "Y"), ww = num(b, "Width"), hh = num(b, "Height")
            if ww < 60 || hh < 40 { continue }
            let owner = (w[kCGWindowOwnerName as String] as? String) ?? ""
            let title = (w[kCGWindowName as String] as? String) ?? ""
            winOwnerPids.insert(pid)
            windows.append([
                "id": (w[kCGWindowNumber as String] as? NSNumber)?.intValue ?? 0,
                "app": owner, "title": String(title.prefix(60)),
                "x": Int((x / sw * 1000).rounded()), "y": Int((y / sh * 1000).rounded()),
                "w": Int((ww / sw * 1000).rounded()), "h": Int((hh / sh * 1000).rounded()),
                "focused": pid == frontPid
            ])
            if windows.count >= 14 { break }
        }
    }
    // running apps: only Dock (.regular) or menu-bar (.accessory) apps; skip helpers/daemons
    var running: [[String: Any]] = []
    var seenRun = Set<String>()
    for a in NSWorkspace.shared.runningApplications {
        if a.isTerminated { continue }
        let pol = a.activationPolicy
        if pol != .regular && pol != .accessory { continue }
        let n = a.localizedName ?? ""
        let b = a.bundleIdentifier ?? ""
        let low = n.lowercased()
        if b == "com.apple.dock" || b.hasPrefix("com.apple.WebKit") || low.contains("helper") || low.contains("agent") || low.contains("service") || low.contains("windowmanager") || low.contains("loginwindow") || n == "墙纸" { continue }
        // menu-bar (.accessory) candidates: keep only third-party apps (system accessories are daemons, not user apps)
        if pol == .accessory && (b.hasPrefix("com.apple.") || b.isEmpty) { continue }
        if b == "com.dsdivex.mac" { continue }
        let key = b.isEmpty ? "p\(a.processIdentifier)" : b
        if seenRun.contains(key) { continue }
        seenRun.insert(key)
        running.append([
            "pid": Int(a.processIdentifier), "name": String(n.prefix(30)), "bundle": String(b.prefix(60)),
            "dock": a.activationPolicy == .regular, "menubar": a.activationPolicy == .accessory,
            "active": a.isActive, "hidden": a.isHidden, "hasWin": winOwnerPids.contains(Int(a.processIdentifier))
        ])
        if running.count >= 20 { break }
    }
    return [
        "ok": true,
        "front": ["pid": Int(frontPid), "name": front?.localizedName ?? "", "bundle": front?.bundleIdentifier ?? ""],
        "installed": installedApps().map { ["name": $0["name"] ?? "", "bundle": $0["bundle"] ?? ""] },
        "running": running,
        "windows": windows
    ]
}

// ---------------- AX focus-window tree & semantic actions ----------------
var axStore: [String: AXUIElement] = [:]
func axAttr(_ el: AXUIElement, _ attr: String) -> CFTypeRef? {
    var v: CFTypeRef?
    let e = AXUIElementCopyAttributeValue(el, attr as CFString, &v)
    return e == .success ? v : nil
}
func axString(_ el: AXUIElement, _ attr: String) -> String {
    guard let v = axAttr(el, attr) else { return "" }
    if let s = v as? String { return s }
    if let n = v as? NSNumber { return n.stringValue }
    return ""
}
func axFrame(_ el: AXUIElement) -> (Double, Double, Double, Double)? {
    guard let pv = axAttr(el, kAXPositionAttribute as String), let sv = axAttr(el, kAXSizeAttribute as String) else { return nil }
    var p = CGPoint.zero, sz = CGSize.zero
    guard CFGetTypeID(pv) == AXValueGetTypeID(), CFGetTypeID(sv) == AXValueGetTypeID() else { return nil }
    AXValueGetValue(pv as! AXValue, .cgPoint, &p)
    AXValueGetValue(sv as! AXValue, .cgSize, &sz)
    return (Double(p.x), Double(p.y), Double(sz.width), Double(sz.height))
}

func doAxTree(_ obj: [String: Any]) -> [String: Any] {
    axStore.removeAll()
    guard AXIsProcessTrusted() else { return ["ok": false, "error": "no_accessibility", "lines": []] }
    let front = NSWorkspace.shared.frontmostApplication
    let pid = front?.processIdentifier ?? -1
    if pid < 0 { return ["ok": false, "error": "no_front_app", "lines": []] }
    let appEl = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(appEl, 0.15)
    var winRef: CFTypeRef?
    var err = AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute as CFString, &winRef)
    if err != .success || winRef == nil {
        err = AXUIElementCopyAttributeValue(appEl, kAXMainWindowAttribute as CFString, &winRef)
    }
    guard err == .success, let wr = winRef, CFGetTypeID(wr) == AXUIElementGetTypeID() else {
        return ["ok": true, "app": front?.localizedName ?? "", "pid": Int(pid), "lines": ["（未取到焦点窗口）"]]
    }
    let winEl = wr as! AXUIElement
    let disp = CGDisplayBounds(CGMainDisplayID())
    let sw = max(1.0, Double(disp.width)), sh = max(1.0, Double(disp.height))
    var lines: [String] = []
    var count = 0
    let maxNodes = 75
    func walk(_ el: AXUIElement, _ depth: Int) {
        if count >= maxNodes || depth > 9 { return }
        let role = axString(el, kAXRoleAttribute as String)
        if role.isEmpty { return }
        count += 1
        let ref = "e\(count)"
        axStore[ref] = el
        let title = axString(el, kAXTitleAttribute as String)
        let desc = axString(el, kAXDescriptionAttribute as String)
        var val = axString(el, kAXValueAttribute as String)
        if val.count > 28 { val = String(val.prefix(28)) + "…" }
        var flags = ""
        if let en = axAttr(el, kAXEnabledAttribute as String) as? NSNumber, !en.boolValue { flags += " disabled" }
        if let fo = axAttr(el, kAXFocusedAttribute as String) as? NSNumber, fo.boolValue { flags += " focused" }
        var acts = ""
        var actRef: CFArray?
        if AXUIElementCopyActionNames(el, &actRef) == .success, let arr = actRef as? [String] {
            let short = arr.compactMap { a -> String? in
                if a == "AXPress" { return "press" }
                if a == "AXSetValue" { return "set" }
                if a == "AXFocus" { return "focus" }
                if a == "AXShowMenu" { return "menu" }
                return nil
            }
            acts = short.prefix(3).joined(separator: ",")
        }
        var frame = ""
        if let f = axFrame(el) {
            let nx = Int(((f.0 / sw) * 1000).rounded()), ny = Int(((f.1 / sh) * 1000).rounded())
            let nw = Int(((f.2 / sw) * 1000).rounded()), nh = Int(((f.3 / sh) * 1000).rounded())
            frame = " @\(nx),\(ny),\(nw),\(nh)"
        }
        if !role.isEmpty {
            let nm = title.isEmpty ? desc : title
            var s = "\(ref) \(role)"
            if !nm.isEmpty { s += " \"\(nm.prefix(40))\"" }
            if role.contains("Text") || !val.isEmpty {
                if !val.isEmpty { s += " val=\"\(val)\"" }
            }
            s += frame + flags
            if !acts.isEmpty { s += " [\(acts)]" }
            lines.append(s)
        }
        if let kids = axAttr(el, kAXChildrenAttribute as String) as? [AXUIElement] {
            for k in kids { walk(k, depth + 1) }
        }
    }
    walk(winEl, 0)
    return ["ok": true, "app": front?.localizedName ?? "", "pid": Int(pid),
            "title": axString(winEl, kAXTitleAttribute as String), "lines": lines]
}

func doAxInfo(_ obj: [String: Any]) -> [String: Any] {
    let ref = (obj["ref"] as? String) ?? ""
    guard let el = axStore[ref] else { return ["ok": false, "error": "stale_ref"] }
    let role = axString(el, kAXRoleAttribute as String)
    let title = axString(el, kAXTitleAttribute as String)
    let desc = axString(el, kAXDescriptionAttribute as String)
    let val = axString(el, kAXValueAttribute as String)
    let ident = axString(el, "AXIdentifier")
    let name = !title.isEmpty ? title : (!desc.isEmpty ? desc : val)
    return ["ok": true, "role": role, "name": String(name.prefix(160)),
            "automation_id": String(ident.prefix(120)), "value": String(val.prefix(120))]
}

func doElementAt(_ obj: [String: Any]) -> [String: Any] {
    guard AXIsProcessTrusted() else { return ["ok": false, "error": "no_accessibility"] }
    let disp = CGDisplayBounds(CGMainDisplayID())
    let sw = max(1.0, Double(disp.width)), sh = max(1.0, Double(disp.height))
    let nx = max(0.0, min(1000.0, (obj["x"] as? NSNumber)?.doubleValue ?? 0))
    let ny = max(0.0, min(1000.0, (obj["y"] as? NSNumber)?.doubleValue ?? 0))
    let pt = CGPoint(x: disp.minX + nx / 1000.0 * sw, y: disp.minY + ny / 1000.0 * sh)
    let sys = AXUIElementCreateSystemWide()
    AXUIElementSetMessagingTimeout(sys, 0.25)
    var elRef: AXUIElement?
    let err = AXUIElementCopyElementAtPosition(sys, Float(pt.x), Float(pt.y), &elRef)
    guard err == .success, let el = elRef else { return ["ok": false, "error": "element_not_found"] }
    let role = axString(el, kAXRoleAttribute as String)
    let title = axString(el, kAXTitleAttribute as String)
    let desc = axString(el, kAXDescriptionAttribute as String)
    let val = axString(el, kAXValueAttribute as String)
    let ident = axString(el, "AXIdentifier")
    let name = !title.isEmpty ? title : (!desc.isEmpty ? desc : val)
    return ["ok": true, "role": role, "name": String(name.prefix(160)),
            "automation_id": String(ident.prefix(120)), "class_name": role,
            "pixel": [Int(pt.x), Int(pt.y)]]
}

func doAxAct(_ obj: [String: Any]) -> [String: Any] {
    let ref = (obj["ref"] as? String) ?? ""
    guard let el = axStore[ref] else { return ["ok": false, "error": "stale_ref"] }
    let act = (obj["act"] as? String) ?? "press"
    var err: AXError = .success
    if act == "set" {
        let text = (obj["text"] as? String) ?? ""
        err = AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, text as CFString)
    } else if act == "focus" {
        err = AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    } else {
        err = AXUIElementPerformAction(el, kAXPressAction as CFString)
    }
    return ["ok": err == .success, "code": err.rawValue]
}

// ---------------- simulated keyboard typing (clipboard paste with restore) ----------------
func pasteText(_ text: String, restore: Bool) -> [String: Any] {
    let pb = NSPasteboard.general
    let old = restore ? pb.string(forType: .string) : nil
    pb.clearContents()
    pb.setString(text, forType: .string)
    usleep(30000)
    postKey(9, .maskCommand)   // Cmd+V
    usleep(90000)
    if restore {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.9) {
            let p2 = NSPasteboard.general
            if let o = old { p2.clearContents(); p2.setString(o, forType: .string) } else { p2.clearContents() }
        }
    }
    return ["ok": true, "chars": text.count, "method": "paste"]
}
func doType(_ obj: [String: Any]) -> [String: Any] {
    let text = (obj["text"] as? String) ?? ""
    if text.isEmpty { return ["ok": false, "error": "empty"] }
    return pasteText(text, restore: true)
}

// ============================================================================
// Event-driven watcher + wait engine (AX observer / NSWorkspace / SCStream hash)
// ============================================================================
let watcherLock = NSLock()
var frameSeq: UInt64 = 0
var axSeq: UInt64 = 0
var wsSeq: UInt64 = 0
var lastChangeAt: Double = 0
var frameWatcherReady = false
let inputLock = NSLock()
let axQueue = DispatchQueue(label: "dsdivex.ax")

func nowSec() -> Double { CFAbsoluteTimeGetCurrent() }
func bumpSeq(_ which: Int) {
    watcherLock.lock()
    if which == 0 { frameSeq &+= 1 } else if which == 1 { axSeq &+= 1 } else { wsSeq &+= 1 }
    lastChangeAt = nowSec()
    watcherLock.unlock()
}
func snapshotSeqs() -> (UInt64, UInt64, UInt64, Double) {
    watcherLock.lock(); defer { watcherLock.unlock() }
    return (frameSeq, axSeq, wsSeq, lastChangeAt)
}

class FrameWatcherOutput: NSObject, SCStreamOutput {
    let queue = DispatchQueue(label: "dsdivex.framewatch")
    var prev: [Int] = []
    func stream(_ stream: SCStream, didOutputSampleBuffer sb: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, sb.isValid, let pb = CMSampleBufferGetImageBuffer(sb) else { return }
        CVPixelBufferLockBaseAddress(pb, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(pb, .readOnly) }
        let w = CVPixelBufferGetWidth(pb), h = CVPixelBufferGetHeight(pb), bpr = CVPixelBufferGetBytesPerRow(pb)
        guard w > 16, h > 16, let base = CVPixelBufferGetBaseAddress(pb) else { return }
        let p = base.assumingMemoryBound(to: UInt8.self)
        var cur = [Int](repeating: 0, count: 64)
        var idx = 0
        for by in 0..<8 {
            for bx in 0..<8 {
                var sum = 0, n = 0
                let y0 = by * h / 8, x0 = bx * w / 8
                let yStep = max(1, (h / 8) / 4), xStep = max(1, (w / 8) / 4)
                var sy = 0
                while sy < 4 {
                    let yy = min(h - 1, y0 + sy * yStep)
                    var sx = 0
                    while sx < 4 {
                        let xx = min(w - 1, x0 + sx * xStep)
                        let off = yy * bpr + xx * 4
                        let lum = (Int(p[off]) * 29 + Int(p[off + 1]) * 150 + Int(p[off + 2]) * 77) >> 8
                        sum += lum; n += 1
                        sx += 1
                    }
                    sy += 1
                }
                cur[idx] = sum / max(1, n)
                idx += 1
            }
        }
        if prev.count == cur.count {
            var changed = 0
            for i in 0..<cur.count where abs(cur[i] - prev[i]) > 8 { changed += 1 }
            if changed >= 2 { bumpSeq(0) }
        }
        prev = cur
    }
}
var frameWatcherOut: FrameWatcherOutput? = nil
var frameWatcherStream: SCStream? = nil

func startFrameWatcher() {
    if ProcessInfo.processInfo.environment["DSD_NO_WATCH"] == "1" { return }
    guard CGPreflightScreenCaptureAccess() else { return }
    Task.detached {
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            guard let disp = content.displays.first else { return }
            let appPid = getppid()
            var excl: [SCWindow] = []
            for w in content.windows {
                if (w.owningApplication?.processID ?? -1) == appPid {
                    let t = w.title ?? ""
                    if t != "DSDiveX · 设置" { excl.append(w) }
                }
            }
            let filter = SCContentFilter(display: disp, excludingWindows: excl)
            let cfg = SCStreamConfiguration()
            cfg.width = 256
            cfg.height = 166
            cfg.minimumFrameInterval = CMTime(value: 1, timescale: 30)
            cfg.showsCursor = false
            cfg.capturesAudio = false
            if #available(macOS 15.0, *) { cfg.captureMicrophone = false }
            let out = FrameWatcherOutput()
            let st = SCStream(filter: filter, configuration: cfg, delegate: nil)
            try st.addStreamOutput(out, type: .screen, sampleHandlerQueue: out.queue)
            try await st.startCapture()
            frameWatcherOut = out
            frameWatcherStream = st
            watcherLock.lock(); frameWatcherReady = true; watcherLock.unlock()
        } catch {
            // visual watcher unavailable; AX/workspace signals still work
        }
    }
}

var axObserver: AXObserver? = nil
var observedPid: pid_t = -1
var watcherRL: CFRunLoop? = nil

func axObserverCallback(_ observer: AXObserver, _ el: AXUIElement, _ notif: CFString, _ refcon: UnsafeMutableRawPointer?) {
    bumpSeq(1)
}

func rebuildAxObserver() {
    let front = NSWorkspace.shared.frontmostApplication
    let pid = front?.processIdentifier ?? -1
    if pid == observedPid && axObserver != nil { return }
    if let o = axObserver, observedPid > 0 {
        CFRunLoopRemoveSource(CFRunLoopGetCurrent(), AXObserverGetRunLoopSource(o), .commonModes)
    }
    axObserver = nil
    observedPid = pid
    guard pid > 0, AXIsProcessTrusted() else { return }
    var obs: AXObserver? = nil
    guard AXObserverCreate(pid, axObserverCallback, &obs) == .success, let o = obs else { return }
    let appEl = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(appEl, 0.12)
    let appNotifs = [kAXFocusedWindowChangedNotification, kAXFocusedUIElementChangedNotification, kAXWindowCreatedNotification, kAXTitleChangedNotification, kAXMenuOpenedNotification, kAXMenuClosedNotification, kAXSelectedTextChangedNotification]
    for n in appNotifs { _ = AXObserverAddNotification(o, appEl, n as CFString, nil) }
    var winRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute as CFString, &winRef) == .success, let wr = winRef, CFGetTypeID(wr) == AXUIElementGetTypeID() {
        let winEl = wr as! AXUIElement
        AXUIElementSetMessagingTimeout(winEl, 0.12)
        let winNotifs = [kAXValueChangedNotification, kAXTitleChangedNotification, kAXLayoutChangedNotification, kAXMovedNotification, kAXResizedNotification, kAXUIElementDestroyedNotification, kAXCreatedNotification, kAXSheetCreatedNotification]
        for n in winNotifs { _ = AXObserverAddNotification(o, winEl, n as CFString, nil) }
    }
    CFRunLoopAddSource(CFRunLoopGetCurrent(), AXObserverGetRunLoopSource(o), .commonModes)
    axObserver = o
}

func startWatchers() {
    let nc = NSWorkspace.shared.notificationCenter
    let names: [Notification.Name] = [NSWorkspace.didActivateApplicationNotification, NSWorkspace.didLaunchApplicationNotification, NSWorkspace.didTerminateApplicationNotification, NSWorkspace.didHideApplicationNotification, NSWorkspace.didUnhideApplicationNotification, NSWorkspace.activeSpaceDidChangeNotification]
    for name in names {
        nc.addObserver(forName: name, object: nil, queue: nil) { _ in
            bumpSeq(2)
            if let rl = watcherRL {
                CFRunLoopPerformBlock(rl, CFRunLoopMode.commonModes.rawValue) { rebuildAxObserver() }
                CFRunLoopWakeUp(rl)
            }
        }
    }
    Thread.detachNewThread {
        watcherRL = CFRunLoopGetCurrent()
        rebuildAxObserver()
        CFRunLoopRun()
    }
    startFrameWatcher()
}

func waitForChange(_ spec: [String: Any], base: (UInt64, UInt64, UInt64), t0: Double) -> [String: Any] {
    let maxMs = min(400.0, max(20.0, num(spec, "max_ms", 400)))
    let stableMs = min(maxMs, max(20.0, num(spec, "stable_ms", 70)))
    let nochangeMs = min(maxMs, max(40.0, num(spec, "nochange_ms", 200)))
    let deadline = t0 + maxMs / 1000.0
    var sawChange = false
    var firstChangeAt = 0.0
    var source = ""
    while true {
        let now = nowSec()
        let seqs = snapshotSeqs()
        let f = seqs.0, a = seqs.1, w = seqs.2, last = seqs.3
        let changed = (f != base.0) || (a != base.1) || (w != base.2)
        if changed && !sawChange {
            sawChange = true
            firstChangeAt = now
            if f != base.0 { source = "visual" } else if a != base.1 { source = "ax" } else { source = "app" }
        }
        if sawChange {
            if now - last >= stableMs / 1000.0 && now - firstChangeAt >= stableMs / 1000.0 {
                return ["status": "confirmed", "source": source, "elapsed_ms": Int(((now - t0) * 1000).rounded()), "changed": true]
            }
        } else if (now - t0) * 1000.0 >= nochangeMs {
            return ["status": "no_change", "source": "none", "elapsed_ms": Int(((now - t0) * 1000).rounded()), "changed": false]
        }
        if now >= deadline {
            return ["status": sawChange ? "animating" : "no_change", "source": source.isEmpty ? "none" : source, "elapsed_ms": Int(((now - t0) * 1000).rounded()), "changed": sawChange]
        }
        usleep(8000)
    }
}

func lockedAction(_ spec: [String: Any], _ body: () -> [String: Any]) -> [String: Any] {
    inputLock.lock()
    let bs = snapshotSeqs()
    let t0 = nowSec()
    let r = body()
    inputLock.unlock()
    if let wspec = spec["wait"] as? [String: Any], (r["ok"] as? Bool) != false {
        var rr = r
        rr["wait"] = waitForChange(wspec, base: (bs.0, bs.1, bs.2), t0: t0)
        return rr
    }
    return r
}

func axWithWait(_ spec: [String: Any], _ body: @escaping () -> [String: Any]) -> [String: Any] {
    var base: (UInt64, UInt64, UInt64) = (0, 0, 0)
    var t0 = 0.0
    var r: [String: Any] = [:]
    axQueue.sync {
        let bs = snapshotSeqs()
        base = (bs.0, bs.1, bs.2)
        t0 = nowSec()
        r = body()
    }
    if let wspec = spec["wait"] as? [String: Any], (r["ok"] as? Bool) != false {
        r["wait"] = waitForChange(wspec, base: base, t0: t0)
    }
    return r
}

// ============================================================================
// Semantic tools: open_app / dock / win / spotlight / control_center / key
// ============================================================================
func cleanQuery(_ s: String) -> String {
    var q = s.trimmingCharacters(in: .whitespacesAndNewlines)
    if q.count >= 2 && ((q.hasPrefix("\"") && q.hasSuffix("\"")) || (q.hasPrefix("“") && q.hasSuffix("”")) || (q.hasPrefix("'") && q.hasSuffix("'"))) {
        q = String(q.dropFirst().dropLast())
    }
    return q.trimmingCharacters(in: .whitespacesAndNewlines)
}
func runningAppsList() -> [NSRunningApplication] {
    NSWorkspace.shared.runningApplications.filter { a in
        if a.isTerminated { return false }
        let pol = a.activationPolicy
        if pol != .regular && pol != .accessory { return false }
        let n = a.localizedName ?? ""
        let b = a.bundleIdentifier ?? ""
        let low = n.lowercased()
        if b == "com.apple.dock" || b.hasPrefix("com.apple.WebKit") || low.contains("helper") || low.contains("agent") || low.contains("service") || low.contains("windowmanager") || low.contains("loginwindow") || n == "墙纸" { return false }
        if pol == .accessory && (b.hasPrefix("com.apple.") || b.isEmpty) { return false }
        if b == "com.dsdivex.mac" { return false }
        return true
    }
}
func resolveApp(_ query: String, runningOnly: Bool = false) -> (name: String, bundle: String, url: URL?, pid: pid_t)? {
    let q = cleanQuery(query)
    if q.isEmpty { return nil }
    let ql = q.lowercased()
    let running = runningAppsList()
    if let a = running.first(where: { ($0.localizedName ?? "").lowercased() == ql || ($0.bundleIdentifier ?? "").lowercased() == ql })
        ?? running.first(where: { ($0.localizedName ?? "").lowercased().contains(ql) || ($0.bundleIdentifier ?? "").lowercased().contains(ql) }) {
        return (a.localizedName ?? q, a.bundleIdentifier ?? "", a.bundleURL, a.processIdentifier)
    }
    if runningOnly {
        if let a = NSWorkspace.shared.runningApplications.first(where: { !$0.isTerminated && (($0.localizedName ?? "").lowercased() == ql || ($0.bundleIdentifier ?? "").lowercased() == ql || ($0.localizedName ?? "").lowercased().contains(ql)) }) {
            return (a.localizedName ?? q, a.bundleIdentifier ?? "", a.bundleURL, a.processIdentifier)
        }
        return nil
    }
    let inst = installedApps()
    func instMatch(_ a: [String: String], _ ql: String) -> Bool {
        return (a["name"] ?? "").lowercased() == ql || (a["alias"] ?? "").lowercased() == ql || (a["bundle"] ?? "").lowercased() == ql
    }
    var hit = inst.first(where: { instMatch($0, ql) })
    if hit == nil { hit = inst.first(where: { ($0["name"] ?? "").lowercased().contains(ql) || ($0["alias"] ?? "").lowercased().contains(ql) || ($0["bundle"] ?? "").lowercased().contains(ql) }) }
    if hit == nil {
        let withExt = ql.hasSuffix(".app") ? ql : ql + ".app"
        hit = inst.first(where: { (($0["path"] ?? "").lowercased().split(separator: "/").last.map(String.init) ?? "") == withExt })
    }
    if let h = hit {
        let name = h["name"] ?? q, bid = h["bundle"] ?? ""
        let path = h["path"] ?? ""
        let url = path.isEmpty ? NSWorkspace.shared.urlForApplication(withBundleIdentifier: bid) : URL(fileURLWithPath: path)
        if let a = running.first(where: { ($0.bundleIdentifier ?? "") == bid }) {
            return (a.localizedName ?? name, a.bundleIdentifier ?? bid, a.bundleURL, a.processIdentifier)
        }
        return (name, bid, url, -1)
    }
    return nil
}

func appIsFront(_ a: NSRunningApplication) -> Bool {
    return NSWorkspace.shared.frontmostApplication?.processIdentifier == a.processIdentifier
}
func spawnOpen(_ args: [String]) -> Bool {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    p.arguments = args
    p.standardOutput = FileHandle.nullDevice
    p.standardError = FileHandle.nullDevice
    do { try p.run(); return true } catch { return false }
}
// `open -a/-b` performs a user-level activation that macOS accepts from background helpers
// (NSRunningApplication.activate / NSWorkspace.openApplication are ignored on recent macOS).
func activateApp(_ a: NSRunningApplication) -> Bool {
    if appIsFront(a) { return true }
    if let u = a.bundleURL, !u.path.isEmpty { _ = spawnOpen(["-a", u.path]) }
    else if let bid = a.bundleIdentifier, !bid.isEmpty { _ = spawnOpen(["-b", bid]) }
    else if let n = a.localizedName, !n.isEmpty { _ = spawnOpen(["-a", n]) }
    let t0 = nowSec()
    while nowSec() - t0 < 0.9 {
        if appIsFront(a) { return true }
        usleep(25000)
    }
    if !appIsFront(a) {
        _ = a.unhide()
        _ = a.activate(options: [.activateAllWindows])
        let t1 = nowSec()
        while nowSec() - t1 < 0.5 { if appIsFront(a) { return true }; usleep(25000) }
    }
    return appIsFront(a)
}

// 在访达中打开指定路径：目录 → 弹出该目录的访达窗口；文件 → 在访达中定位并选中该文件。
// 支持 ~ 展开；路径可为中文/空格；不存在的路径返回 not_found。
func doOpenFinder(_ obj: [String: Any]) -> [String: Any] {
    let raw = ((obj["path"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    if raw.isEmpty { return ["ok": false, "error": "path_empty"] }
    let expanded = (raw as NSString).expandingTildeInPath
    let u = URL(fileURLWithPath: expanded).standardizedFileURL
    var isDir: ObjCBool = false
    guard FileManager.default.fileExists(atPath: u.path, isDirectory: &isDir) else {
        return ["ok": false, "error": "not_found", "path": u.path]
    }
    if isDir.boolValue {
        let ok = NSWorkspace.shared.open(u) // 目录 → 默认用访达打开窗口
        return ["ok": ok, "path": u.path, "is_dir": true]
    }
    NSWorkspace.shared.activateFileViewerSelecting([u]) // 文件 → 打开所在文件夹并选中
    return ["ok": true, "path": u.path, "is_dir": false]
}

func doOpenApp(_ obj: [String: Any]) -> [String: Any] {
    let q = (obj["name"] as? String) ?? ""
    guard let info = resolveApp(q) else { return ["ok": false, "error": "app_not_found", "name": q] }
    let t0 = nowSec()
    var pid = info.pid
    let wasRunning = pid > 0 // 已在运行 → 本次只是切到前台（open 合并了打开与切换）
    if pid <= 0 {
        let args: [String]
        if let u = info.url, !u.path.isEmpty { args = ["-a", u.path] }
        else if !info.bundle.isEmpty { args = ["-b", info.bundle] }
        else { args = ["-a", info.name] }
        _ = spawnOpen(args)
        while nowSec() - t0 < 4.0 && pid <= 0 {
            if let a = NSWorkspace.shared.runningApplications.first(where: { !$0.isTerminated && ((!info.bundle.isEmpty && $0.bundleIdentifier == info.bundle) || ($0.localizedName == info.name)) }) {
                pid = a.processIdentifier
            } else { usleep(50000) }
        }
    }
    guard pid > 0 else { return ["ok": false, "error": "launch_timeout", "name": info.name] }
    while nowSec() - t0 < 5.0 {
        if let cur = NSRunningApplication(processIdentifier: pid), cur.isFinishedLaunching, cur.activationPolicy != .prohibited { break }
        usleep(50000)
    }
    guard let a = NSRunningApplication(processIdentifier: pid) else { return ["ok": false, "error": "launch_failed"] }
    var activated = appIsFront(a)
    if !activated { activated = activateApp(a) }
    var wins: [[String: Any]] = []
    while nowSec() - t0 < 5.0 {
        wins = cgWinEntries().filter { ($0["pid"] as? Int) == Int(pid) }
        if !wins.isEmpty && activated { break }
        usleep(50000)
    }
    // App 已在运行但没有任何窗口（或仅有被最小化/隐藏的窗口）：先尝试恢复已有窗口，确实没窗口就新建一个
    var newWindow = false
    var restoredWindow = false
    if wins.isEmpty && activated && nowSec() - t0 < 6.0 {
        let axWins = axWindowsFor(pid)
        if !axWins.isEmpty {
            for w in axWins {
                if (axAttr(w, kAXMinimizedAttribute as String) as? NSNumber)?.boolValue == true {
                    _ = AXUIElementSetAttributeValue(w, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
                }
            }
            _ = AXUIElementPerformAction(axWins[0], kAXRaiseAction as CFString)
            restoredWindow = true
            let t1 = nowSec()
            while nowSec() - t1 < 1.2 {
                wins = cgWinEntries().filter { ($0["pid"] as? Int) == Int(pid) }
                if !wins.isEmpty { break }
                usleep(50000)
            }
        }
        if wins.isEmpty {
            // 无窗口可用：发送 Cmd+N 让当前 App 新建窗口（Finder/Safari/备忘录/文本编辑等通用）
            usleep(120000)
            postKey(45, .maskCommand)
            newWindow = true
            let t1 = nowSec()
            while nowSec() - t1 < 2.5 {
                wins = cgWinEntries().filter { ($0["pid"] as? Int) == Int(pid) }
                if !wins.isEmpty { break }
                usleep(50000)
            }
        }
    }
    let win = wins.first
    return ["ok": true, "pid": Int(pid), "name": a.localizedName ?? info.name, "bundle": a.bundleIdentifier ?? info.bundle,
            "was_running": wasRunning, "activated": activated, "new_window": newWindow, "restored_window": restoredWindow,
            "elapsed_ms": Int(((nowSec() - t0) * 1000).rounded()),
            "window": win.map { ["id": $0["id"]!, "title": String(((($0["title"] as? String) ?? "")).prefix(40))] } ?? [:]]
}

func doDock(_ obj: [String: Any]) -> [String: Any] {
    let action = ((obj["action"] as? String) ?? "list").lowercased()
    if action == "list" {
        let apps: [[String: Any]] = runningAppsList().map { a in
            ["pid": Int(a.processIdentifier), "name": a.localizedName ?? "", "bundle": a.bundleIdentifier ?? "", "active": a.isActive, "hidden": a.isHidden]
        }
        return ["ok": true, "apps": apps]
    }
    guard let info = resolveApp((obj["name"] as? String) ?? "", runningOnly: true), info.pid > 0, let a = NSRunningApplication(processIdentifier: info.pid) else {
        return ["ok": false, "error": "app_not_running"]
    }
    if action == "quit" {
        let ok = a.terminate()
        let t0 = nowSec()
        while !a.isTerminated && nowSec() - t0 < 1.2 { usleep(30000) }
        var forced = false
        if !a.isTerminated { forced = a.forceTerminate(); usleep(120000) }
        return ["ok": ok, "name": a.localizedName ?? "", "terminated": a.isTerminated, "forced": forced]
    }
    let act = activateApp(a)
    return ["ok": true, "name": a.localizedName ?? "", "activated": act, "pid": Int(a.processIdentifier)]
}

func cgWinEntries() -> [[String: Any]] {
    var out: [[String: Any]] = []
    let myPid = Int(getppid())
    guard let arr = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return out }
    for w in arr {
        let layer = (w[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 999
        if layer != 0 { continue }
        let pid = (w[kCGWindowOwnerPID as String] as? NSNumber)?.intValue ?? -1
        if pid == myPid || pid <= 0 { continue }
        guard let b = w[kCGWindowBounds as String] as? [String: Any] else { continue }
        let x = num(b, "X"), y = num(b, "Y"), ww = num(b, "Width"), hh = num(b, "Height")
        if ww < 80 || hh < 60 { continue }
        let alpha = (w[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1
        if alpha < 0.05 { continue }
        out.append([
            "id": (w[kCGWindowNumber as String] as? NSNumber)?.intValue ?? 0,
            "pid": pid,
            "app": (w[kCGWindowOwnerName as String] as? String) ?? "",
            "title": (w[kCGWindowName as String] as? String) ?? "",
            "x": x, "y": y, "w": ww, "h": hh
        ])
    }
    return Array(out.prefix(30))
}

func axWindowsFor(_ pid: pid_t) -> [AXUIElement] {
    let appEl = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(appEl, 0.25)
    var v: CFTypeRef?
    guard AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute as CFString, &v) == .success, let arr = v as? [AXUIElement] else { return [] }
    return arr
}
func axWindowMatch(pid: pid_t, frame: (Double, Double, Double, Double), title: String) -> AXUIElement? {
    let arr = axWindowsFor(pid)
    var best: AXUIElement? = nil
    var bestScore = Double.greatestFiniteMagnitude
    for el in arr {
        AXUIElementSetMessagingTimeout(el, 0.25)
        let t = axString(el, kAXTitleAttribute as String)
        var score = 0.0
        if !title.isEmpty && t == title { score -= 10000 }
        if let f = axFrame(el) {
            score += abs(f.0 - frame.0) + abs(f.1 - frame.1) + abs(f.2 - frame.2) + abs(f.3 - frame.3)
        } else { score += 5000 }
        if score < bestScore { bestScore = score; best = el }
    }
    return best
}
func setAxPos(_ el: AXUIElement, _ x: Double, _ y: Double) -> AXError {
    var p = CGPoint(x: x, y: y)
    guard let v = AXValueCreate(.cgPoint, &p) else { return AXError.failure }
    return AXUIElementSetAttributeValue(el, kAXPositionAttribute as CFString, v)
}
func setAxSize(_ el: AXUIElement, _ w: Double, _ h: Double) -> AXError {
    var s = CGSize(width: w, height: h)
    guard let v = AXValueCreate(.cgSize, &s) else { return AXError.failure }
    return AXUIElementSetAttributeValue(el, kAXSizeAttribute as CFString, v)
}
func axFrameNormalized(_ el: AXUIElement, _ disp: CGRect) -> [String: Int] {
    let sw = max(1.0, Double(disp.width)), sh = max(1.0, Double(disp.height))
    guard let f = axFrame(el) else { return [:] }
    return ["x": Int(((f.0 - Double(disp.origin.x)) / sw * 1000).rounded()), "y": Int(((f.1 - Double(disp.origin.y)) / sh * 1000).rounded()),
            "w": Int((f.2 / sw * 1000).rounded()), "h": Int((f.3 / sh * 1000).rounded())]
}

// 窗口所在屏幕的“可见区域”（去掉菜单栏与 Dock），返回 CG/AX 坐标系（左上角原点）
func visibleFrameCG(forWindow frame: (Double, Double, Double, Double)?) -> CGRect {
    let screens = NSScreen.screens
    if screens.isEmpty { return CGDisplayBounds(CGMainDisplayID()) }
    let globalMaxY = screens.map { $0.frame.maxY }.max() ?? 0
    func cg(_ r: CGRect) -> CGRect { CGRect(x: r.origin.x, y: globalMaxY - r.maxY, width: r.width, height: r.height) }
    if let f = frame {
        let cx = f.0 + f.2 / 2.0, cy = f.1 + f.3 / 2.0
        for s in screens {
            let full = cg(s.frame)
            if full.contains(CGPoint(x: cx, y: cy)) { return cg(s.visibleFrame) }
        }
    }
    let main = NSScreen.main ?? screens[0]
    return cg(main.visibleFrame)
}

// 排列布局：在可见区域内切分出目标矩形
func tileRect(_ vf: CGRect, _ layout: String) -> CGRect {
    let hw = vf.width / 2.0, hh = vf.height / 2.0
    switch layout.lowercased() {
    case "left", "左", "l": return CGRect(x: vf.minX, y: vf.minY, width: hw, height: vf.height)
    case "right", "右", "r": return CGRect(x: vf.minX + hw, y: vf.minY, width: hw, height: vf.height)
    case "top", "上", "t": return CGRect(x: vf.minX, y: vf.minY, width: vf.width, height: hh)
    case "bottom", "下", "b": return CGRect(x: vf.minX, y: vf.minY + hh, width: vf.width, height: hh)
    case "tl", "top-left", "topleft", "左上": return CGRect(x: vf.minX, y: vf.minY, width: hw, height: hh)
    case "tr", "top-right", "topright", "右上": return CGRect(x: vf.minX + hw, y: vf.minY, width: hw, height: hh)
    case "bl", "bottom-left", "bottomleft", "左下": return CGRect(x: vf.minX, y: vf.minY + hh, width: hw, height: hh)
    case "br", "bottom-right", "bottomright", "右下": return CGRect(x: vf.minX + hw, y: vf.minY + hh, width: hw, height: hh)
    default: return vf // full：铺满整个可见区域
    }
}

func doWin(_ obj: [String: Any]) -> [String: Any] {
    let action = ((obj["action"] as? String) ?? "list").lowercased()
    let disp = CGDisplayBounds(CGMainDisplayID())
    let sw = max(1.0, Double(disp.width)), sh = max(1.0, Double(disp.height))
    let entries = cgWinEntries()
    if action == "list" {
        let list: [[String: Any]] = entries.map { e in
            let x = (e["x"] as? Double) ?? 0, y = (e["y"] as? Double) ?? 0, ww = (e["w"] as? Double) ?? 0, hh = (e["h"] as? Double) ?? 0
            return ["id": e["id"] ?? 0, "app": e["app"] ?? "", "title": String(((e["title"] as? String) ?? "").prefix(50)),
                    "x": Int(((x - Double(disp.origin.x)) / sw * 1000).rounded()), "y": Int(((y - Double(disp.origin.y)) / sh * 1000).rounded()),
                    "w": Int((ww / sw * 1000).rounded()), "h": Int((hh / sh * 1000).rounded())]
        }
        return ["ok": true, "windows": list]
    }
    var target: [String: Any]? = nil
    if let widNum = obj["wid"] as? NSNumber, widNum.intValue > 0 {
        target = entries.first(where: { ($0["id"] as? Int) == widNum.intValue })
    }
    if target == nil, let appName = obj["app"] as? String, !appName.isEmpty {
        let ql = cleanQuery(appName).lowercased()
        target = entries.first(where: { ((($0["app"] as? String) ?? "").lowercased().contains(ql) || (($0["title"] as? String) ?? "").lowercased().contains(ql)) })
    }
    if action == "restore" {
        var pids: [pid_t] = []
        if let t = target, let pid = t["pid"] as? Int { pids.append(pid_t(pid)) }
        else if let appName = obj["app"] as? String, let info = resolveApp(appName, runningOnly: true), info.pid > 0 { pids.append(info.pid) }
        if pids.isEmpty { return ["ok": false, "error": "window_or_app_not_found"] }
        var n = 0
        for pid in pids {
            if let a = NSRunningApplication(processIdentifier: pid) { _ = a.unhide(); _ = a.activate(options: [.activateAllWindows]) }
            for el in axWindowsFor(pid) {
                if (axAttr(el, kAXMinimizedAttribute as String) as? NSNumber)?.boolValue == true {
                    _ = AXUIElementSetAttributeValue(el, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
                    n += 1
                }
            }
        }
        usleep(200000)
        return ["ok": true, "restored": n]
    }
    guard let t = target else { return ["ok": false, "error": "window_not_found", "hint": "先 win list 查看窗口 id"] }
    let wid = (t["id"] as? Int) ?? 0
    let pid = pid_t((t["pid"] as? Int) ?? -1)
    let title = (t["title"] as? String) ?? ""
    let frame = ((t["x"] as? Double) ?? 0, (t["y"] as? Double) ?? 0, (t["w"] as? Double) ?? 0, (t["h"] as? Double) ?? 0)
    guard let axWin = axWindowMatch(pid: pid, frame: frame, title: title) else { return ["ok": false, "error": "ax_window_not_found"] }
    AXUIElementSetMessagingTimeout(axWin, 0.25)
    let app = NSRunningApplication(processIdentifier: pid)
    switch action {
    case "focus", "activate":
        _ = AXUIElementSetAttributeValue(axWin, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
        _ = AXUIElementPerformAction(axWin, kAXRaiseAction as CFString)
        _ = AXUIElementSetAttributeValue(axWin, kAXMainAttribute as CFString, kCFBooleanTrue)
        let active = app.map { activateApp($0) } ?? false
        return ["ok": true, "wid": wid, "active": active]
    case "move":
        let nx = num(obj, "x", 0), ny = num(obj, "y", 0)
        let px = Double(disp.origin.x) + min(1000.0, max(0.0, nx)) / 1000.0 * sw
        let py = Double(disp.origin.y) + min(1000.0, max(0.0, ny)) / 1000.0 * sh
        let err = setAxPos(axWin, px, py)
        usleep(120000)
        var res: [String: Any] = ["ok": err == .success, "wid": wid, "actual": axFrameNormalized(axWin, disp), "code": err.rawValue]
        if err != .success { res["error"] = "ax_error_\(err.rawValue)" }
        return res
    case "resize":
        let nw = num(obj, "w", 0), nh = num(obj, "h", 0)
        let pw = min(1000.0, max(50.0, nw)) / 1000.0 * sw
        let ph = min(1000.0, max(50.0, nh)) / 1000.0 * sh
        let err = setAxSize(axWin, pw, ph)
        usleep(120000)
        var res: [String: Any] = ["ok": err == .success, "wid": wid, "actual": axFrameNormalized(axWin, disp), "code": err.rawValue]
        if err != .success { res["error"] = "ax_error_\(err.rawValue)（该窗口可能不支持调整大小）" }
        return res
    case "minimize":
        let err = AXUIElementSetAttributeValue(axWin, kAXMinimizedAttribute as CFString, kCFBooleanTrue)
        usleep(150000)
        return ["ok": err == .success, "wid": wid]
    case "close":
        var ref: CFTypeRef?
        let cerr = AXUIElementCopyAttributeValue(axWin, kAXCloseButtonAttribute as CFString, &ref)
        if cerr == .success, let r = ref, CFGetTypeID(r) == AXUIElementGetTypeID() {
            let btn = unsafeBitCast(r, to: AXUIElement.self)
            _ = AXUIElementPerformAction(btn, kAXPressAction as CFString)
            usleep(200000)
            return ["ok": true, "wid": wid, "method": "ax_close_button"]
        }
        // 兜底：激活该 App 后发 cmd+w
        if let a = app { _ = activateApp(a) }
        usleep(120000)
        postKey(13, .maskCommand) // 'w'
        usleep(150000)
        return ["ok": true, "wid": wid, "method": "cmd_w"]
    case "fill", "maximize":
        // macOS 没有真正的“最大化”：这里把窗口铺满屏幕可见区域（不进全屏空间）
        let vf = visibleFrameCG(forWindow: frame)
        _ = AXUIElementSetAttributeValue(axWin, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
        let e1 = setAxPos(axWin, Double(vf.minX), Double(vf.minY))
        usleep(60000)
        let e2 = setAxSize(axWin, Double(vf.width), Double(vf.height))
        usleep(150000)
        let good = (e1 == .success) || (e2 == .success)
        var res: [String: Any] = ["ok": good, "wid": wid, "actual": axFrameNormalized(axWin, disp), "code": e2.rawValue]
        if !good { res["error"] = "ax_error_\(e1.rawValue)/\(e2.rawValue)（该窗口可能不支持调整大小或处于全屏）" }
        return res
    case "tile":
        let layout = ((obj["layout"] as? String) ?? "full").lowercased()
        let vf = visibleFrameCG(forWindow: frame)
        let r = tileRect(vf, layout)
        _ = AXUIElementSetAttributeValue(axWin, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
        let e1 = setAxPos(axWin, Double(r.minX), Double(r.minY))
        usleep(60000)
        let e2 = setAxSize(axWin, Double(r.width), Double(r.height))
        usleep(150000)
        let good = (e1 == .success) || (e2 == .success)
        var res: [String: Any] = ["ok": good, "wid": wid, "layout": layout, "actual": axFrameNormalized(axWin, disp)]
        if !good { res["error"] = "ax_error_\(e1.rawValue)/\(e2.rawValue)（该窗口可能不支持调整大小或处于全屏）" }
        return res
    default:
        return ["ok": false, "error": "unknown_action"]
    }
}

let KEYCODES: [String: CGKeyCode] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
    "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35,
    "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "`": 50,
    "enter": 36, "return": 36, "tab": 48, "space": 49, "delete": 51, "backspace": 51, "escape": 53, "esc": 53,
    "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
    "home": 115, "pageup": 116, "forwarddelete": 117, "end": 119, "pagedown": 121, "left": 123, "right": 124, "down": 125, "up": 126
]
// 合成键盘事件标记：双击 Esc 检测必须忽略 Agent 自己注入的按键（例如连续两步 key esc），
// 否则会被误判成用户双击 Esc 导致任务被强制终止。
let synthKeyMarker: Int64 = 0x44534458 // 'DSDX'
func markSynth(_ e: CGEvent) {
    e.setIntegerValueField(.eventSourceUserData, value: synthKeyMarker)
}
func postKey(_ code: CGKeyCode, _ flags: CGEventFlags) {
    let src = CGEventSource(stateID: .hidSystemState)
    var mods: [CGKeyCode] = []
    if flags.contains(.maskCommand) { mods.append(55) }
    if flags.contains(.maskShift) { mods.append(56) }
    if flags.contains(.maskAlternate) { mods.append(58) }
    if flags.contains(.maskControl) { mods.append(59) }
    for m in mods {
        if let e = CGEvent(keyboardEventSource: src, virtualKey: m, keyDown: true) { e.flags = flags; markSynth(e); e.post(tap: .cghidEventTap) }
        usleep(8000)
    }
    if let d = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: true) { d.flags = flags; markSynth(d); d.post(tap: .cghidEventTap) }
    usleep(18000)
    if let u = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: false) { u.flags = flags; markSynth(u); u.post(tap: .cghidEventTap) }
    usleep(8000)
    for m in mods.reversed() {
        if let e = CGEvent(keyboardEventSource: src, virtualKey: m, keyDown: false) { e.flags = []; markSynth(e); e.post(tap: .cghidEventTap) }
        usleep(8000)
    }
    usleep(6000)
}
func doKey(_ obj: [String: Any]) -> [String: Any] {
    let spec = cleanQuery((obj["key"] as? String) ?? "enter").lowercased()
    let parts = spec.replacingOccurrences(of: " ", with: "+").split(separator: "+").map(String.init)
    var flags: CGEventFlags = []
    var base = ""
    for p in parts {
        switch p {
        case "cmd", "command", "commandorcontrol", "meta": flags.insert(.maskCommand)
        case "shift": flags.insert(.maskShift)
        case "alt", "option", "opt": flags.insert(.maskAlternate)
        case "ctrl", "control": flags.insert(.maskControl)
        default: base = p
        }
    }
    guard let kc = KEYCODES[base] else { return ["ok": false, "error": "unknown_key", "key": spec] }
    postKey(kc, flags)
    return ["ok": true, "key": spec]
}

// Spotlight 面板范围（归一化 0–1000）。macOS 新版在打开/输入时会短暂出现全屏 Siri 过渡窗
// (≈屏幕宽×高)，真正的搜索面板是 640 宽左右的小窗；这里只认小窗并取面积最大者（结果面板）。
func spotlightPanelRect() -> [String: Int]? {
    guard let arr = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return nil }
    let disp = CGDisplayBounds(CGMainDisplayID())
    let sw = max(1.0, Double(disp.width)), sh = max(1.0, Double(disp.height))
    var bestArea = 0.0
    var best: [String: Int]? = nil
    for w in arr {
        let owner = ((w[kCGWindowOwnerName as String] as? String) ?? "").lowercased()
        let layer = (w[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
        guard let b = w[kCGWindowBounds as String] as? [String: Any] else { continue }
        let x = num(b, "X"), y = num(b, "Y"), ww = num(b, "Width"), hh = num(b, "Height")
        // On recent macOS the Spotlight search bar is a layer-23 window owned by "Siri".
        guard (owner.contains("spotlight") || owner.contains("聚焦") || owner == "siri") && layer > 0 && layer < 100 else { continue }
        // 排除全屏过渡窗 / 不可见小碎片
        if ww < 240 || ww > sw * 0.85 || hh < 30 || hh > min(sh * 0.75, 760) { continue }
        let area = ww * hh
        if area > bestArea {
            bestArea = area
            best = [
                "x1": Int((x / sw * 1000).rounded()), "y1": Int((y / sh * 1000).rounded()),
                "x2": Int(((x + ww) / sw * 1000).rounded()), "y2": Int(((y + hh) / sh * 1000).rounded()),
            ]
        }
    }
    return best
}
func spotlightWindowInfo() -> (visible: Bool, rect: [String: Int]) {
    if let r = spotlightPanelRect() { return (true, r) }
    return (false, [:])
}
func spotlightVisible() -> Bool { return spotlightPanelRect() != nil }
// 当前键盘焦点是否在聚焦搜索框里。macOS 上聚焦 UI 由 Siri / campo 进程承载，
// 搜索框的无障碍标识是 SpotlightSearchField；只有确认焦点在这里才允许写入搜索词。
func spotlightSearchField() -> AXUIElement? {
    let sys = AXUIElementCreateSystemWide()
    var fEl: AnyObject?
    guard AXUIElementCopyAttributeValue(sys, kAXFocusedUIElementAttribute as CFString, &fEl) == .success, let el = fEl else { return nil }
    let e = el as! AXUIElement
    var pid: pid_t = 0
    guard AXUIElementGetPid(e, &pid) == .success, let app = NSRunningApplication(processIdentifier: pid) else { return nil }
    let bid = (app.bundleIdentifier ?? "").lowercased()
    let name = (app.localizedName ?? "").lowercased()
    let isSpot = bid == "com.apple.campo" || bid == "com.apple.spotlight" || bid.contains("spotlight") || name == "siri"
    guard isSpot else { return nil }
    let ident = axString(e, "AXIdentifier")
    let role = axString(e, kAXRoleAttribute as String)
    let desc = axString(e, kAXRoleDescriptionAttribute as String).lowercased()
    let ph = axString(e, "AXPlaceholderValue").lowercased()
    if ident == "SpotlightSearchField" { return e }
    if role == "AXTextField" && (desc.contains("search") || desc.contains("搜索") || ph.contains("spotlight") || ph.contains("聚焦")) { return e }
    return nil
}
// 聚焦窗口（含打开/关闭过渡动画中的全屏 Siri 窗口）当前是否可见。忽略 alpha≈0 的残留幽灵窗口。
func spotlightAnyWindow() -> Bool {
    guard let arr = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return false }
    let disp = CGDisplayBounds(CGMainDisplayID())
    let sw = max(1.0, Double(disp.width))
    for w in arr {
        let owner = ((w[kCGWindowOwnerName as String] as? String) ?? "").lowercased()
        let layer = (w[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
        let alpha = (w[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
        guard let b = w[kCGWindowBounds as String] as? [String: Any] else { continue }
        let ww = num(b, "Width"), hh = num(b, "Height")
        if (owner.contains("spotlight") || owner.contains("聚焦") || owner == "siri") && layer > 0 && layer < 100 && ww > 240 && ww < sw * 1.1 && hh > 30 && alpha > 0.05 { return true }
    }
    return false
}
func doSpotlight(_ obj: [String: Any]) -> [String: Any] {
    let query = cleanQuery((obj["query"] as? String) ?? "")
    let t0 = nowSec()
    var field = spotlightSearchField()
    if field == nil && spotlightAnyWindow() {
        // 聚焦正在打开/关闭的过渡动画中：先等它稳定，不要立刻再按 Cmd+Space（会把它切关）
        let tw = nowSec()
        while nowSec() - tw < 0.9 && spotlightSearchField() == nil && spotlightAnyWindow() { usleep(30000) }
        field = spotlightSearchField()
    }
    if field == nil {
        for attempt in 0..<2 {
            postKey(49, .maskCommand)   // Cmd+Space
            let tw = nowSec()
            let lim = attempt == 0 ? 1.8 : 1.5
            while nowSec() - tw < lim {
                if let f = spotlightSearchField() { field = f; break }
                usleep(25000)
            }
            if field != nil { break }
            // 聚焦窗口已出现但焦点还没到（打开动画中）→ 继续等到焦点出现，不要再次按 Cmd+Space
            if spotlightAnyWindow() {
                let t2 = nowSec()
                while nowSec() - t2 < 0.9 {
                    if let f = spotlightSearchField() { field = f; break }
                    usleep(25000)
                }
                if field != nil { break }
            }
        }
    }
    guard let fld = field else {
        // 没确认到聚焦搜索框的键盘焦点 → 绝不注入任何文字/剪贴板：
        // 旧逻辑在这种情况仍发 Cmd+V，搜索词会被贴进当前 App（Finder 里甚至会生成文本文件）
        return ["ok": false, "error": "spotlight_not_focused", "query": query, "injected": false,
                "visible": spotlightAnyWindow(), "elapsed_ms": Int(((nowSec() - t0) * 1000).rounded())]
    }
    // 每次模型调用聚焦：确认搜索框已获键盘焦点后，先立刻按一下退格，清除框里可能残留的旧内容
    // （残余内容不会默认被搜索，却会显示在搜索框里干扰模型；清掉后再写入本次搜索词）
    let prevValue = axString(fld, kAXValueAttribute as String)
    postKey(51, [])   // Backspace / Delete
    usleep(45000)
    var afterClear = axString(fld, kAXValueAttribute as String)
    if !afterClear.isEmpty {
        // 一下退格未清空（例如光标未全选，只删掉一个字）→ 再清空残余，确保旧内容不干扰本次搜索
        _ = AXUIElementSetAttributeValue(fld, kAXValueAttribute as CFString, "" as CFString)
        usleep(30000)
        afterClear = axString(fld, kAXValueAttribute as String)
    }
    guard spotlightSearchField() != nil else {
        return ["ok": false, "error": "spotlight_not_focused", "query": query, "injected": false,
                "prev_value": prevValue, "after_clear": afterClear,
                "visible": spotlightAnyWindow(), "elapsed_ms": Int(((nowSec() - t0) * 1000).rounded())]
    }
    if !query.isEmpty {
        let cur = axString(fld, kAXValueAttribute as String)
        if cur != query {
            // 直接写聚焦搜索框的 AXValue：不经过剪贴板、不发 Cmd+V；
            // 即使聚焦随后失焦，也不可能把搜索词粘贴到别的 App
            let se = AXUIElementSetAttributeValue(fld, kAXValueAttribute as CFString, query as CFString)
            if se != .success {
                return ["ok": false, "error": "spotlight_input_failed", "query": query, "injected": false,
                        "visible": spotlightAnyWindow(), "elapsed_ms": Int(((nowSec() - t0) * 1000).rounded())]
            }
            usleep(25000)
            let after = axString(fld, kAXValueAttribute as String)
            if after != query {
                return ["ok": false, "error": "spotlight_input_failed", "query": query, "injected": false,
                        "value": after, "visible": spotlightAnyWindow(), "elapsed_ms": Int(((nowSec() - t0) * 1000).rounded())]
            }
        }
        // 等结果面板展开完成（过渡窗期间 spotlightPanelRect 为空；结果面板高度明显 > 搜索条），最多等 2.8s
        let tw = nowSec()
        while nowSec() - tw < 2.8 {
            if let r = spotlightPanelRect(), let y1 = r["y1"], let y2 = r["y2"], (y2 - y1) > 150 { break }
            usleep(45000)
        }
    } else {
        usleep(180000)
    }
    let info = spotlightWindowInfo()
    let rectObj: [String: Any] = info.visible ? Dictionary(uniqueKeysWithValues: info.rect.map { ($0.key, $0.value) }) : [:]
    return ["ok": true, "query": query, "enter": false, "input": "ax", "backspace": true,
            "prev_value": prevValue, "after_clear": afterClear, "focused": spotlightSearchField() != nil,
            "rect": rectObj, "visible": info.visible,
            "elapsed_ms": Int(((nowSec() - t0) * 1000).rounded())]
}

func controlCenterVisible() -> Bool {
    guard let arr = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return false }
    for w in arr {
        let owner = ((w[kCGWindowOwnerName as String] as? String) ?? "").lowercased()
        let layer = (w[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
        guard let b = w[kCGWindowBounds as String] as? [String: Any] else { continue }
        let ww = num(b, "Width"), hh = num(b, "Height")
        if (owner.contains("控制中心") || owner.contains("control center")) && layer > 30 && ww > 200 && hh > 200 { return true }
    }
    return false
}

func findMenuExtra(_ identifier: String) -> AXUIElement? {
    let sys = AXUIElementCreateSystemWide()
    let b = CGDisplayBounds(CGMainDisplayID())
    var x = b.width - 480
    while x < b.width - 2 {
        var el: AXUIElement?
        if AXUIElementCopyElementAtPosition(sys, Float(x), Float(14), &el) == .success, let e = el {
            if axString(e, "AXIdentifier") == identifier { return e }
        }
        x += 5
    }
    return nil
}
func doControlCenter(_ obj: [String: Any]) -> [String: Any] {
    let action = ((obj["action"] as? String) ?? "open").lowercased()
    let t0 = nowSec()
    let visible = controlCenterVisible()
    if action == "close" {
        if !visible { return ["ok": true, "opened": false, "already_closed": true] }
    } else if visible {
        return ["ok": true, "opened": true, "already_open": true]
    }
    guard let item = findMenuExtra("com.apple.menuextra.controlcenter") else { return ["ok": false, "error": "control_center_item_not_found"] }
    let err = AXUIElementPerformAction(item, kAXPressAction as CFString)
    var nowVisible = visible
    while nowSec() - t0 < 0.9 {
        nowVisible = controlCenterVisible()
        if action == "close" ? !nowVisible : nowVisible { break }
        usleep(30000)
    }
    return ["ok": err == .success, "opened": nowVisible, "elapsed_ms": Int(((nowSec() - t0) * 1000).rounded())]
}

func permStatus() -> [String: Any] {
    return ["ok": true, "ax": AXIsProcessTrusted(), "screen": CGPreflightScreenCaptureAccess(), "listen": CGPreflightListenEventAccess()]
}
func doRequestPerms(_ obj: [String: Any]) -> [String: Any] {
    let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
    let ax = AXIsProcessTrustedWithOptions(opts)
    let scr = CGRequestScreenCaptureAccess()
    let lis = CGRequestListenEventAccess()
    return ["ok": true, "ax": ax, "screen": scr, "listen": lis]
}
func doWatchStatus() -> [String: Any] {
    let s = snapshotSeqs()
    watcherLock.lock()
    let ready = frameWatcherReady
    watcherLock.unlock()
    return ["ok": true, "frame_seq": s.0, "ax_seq": s.1, "ws_seq": s.2, "frame_ready": ready]
}

func emitResponse(_ id: Any?, _ obj: [String: Any]) {
    var out = obj
    if let id = id { out["id"] = id }
    emit(out)
}

func handle(_ line: String) {
    guard let data = line.data(using: .utf8),
          let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
          let cmd = obj["cmd"] as? String else {
        emit(["ok": false, "error": "bad_command"])
        return
    }
    let id = obj["id"]
    switch cmd {
    case "info": emitResponse(id, doInfo(obj))
    case "sysinfo": emitResponse(id, doSysInfo(obj))
    case "axtree":
        var r: [String: Any] = [:]
        axQueue.sync { r = doAxTree(obj) }
        emitResponse(id, r)
    case "axact":
        let r = axWithWait(obj) { doAxAct(obj) }
        emitResponse(id, r)
    case "axinfo": emitResponse(id, doAxInfo(obj))
    case "element_at": emitResponse(id, doElementAt(obj))
    case "type":
        emitResponse(id, lockedAction(obj) { doType(obj) })
    case "key":
        emitResponse(id, lockedAction(obj) { doKey(obj) })
    case "capture": emitResponse(id, doCapture(obj))
    case "quickstate": emitResponse(id, quickAppState())
    case "wait_ui":
        // 流式执行：一次回复里的多个工具全部执行完后，统一等一次界面响应
        let wspec = (obj["wait"] as? [String: Any]) ?? ["max_ms": 400, "stable_ms": 70, "nochange_ms": 200]
        let bs = snapshotSeqs()
        emitResponse(id, waitForChange(wspec, base: (bs.0, bs.1, bs.2), t0: nowSec()))
    case "click":
        emitResponse(id, lockedAction(obj) { doClick(obj) })
    case "drag":
        emitResponse(id, lockedAction(obj) { doDrag(obj) })
    case "scroll":
        emitResponse(id, lockedAction(obj) { doScroll(obj) })
    case "open_app": emitResponse(id, doOpenApp(obj))
    case "open_finder": emitResponse(id, doOpenFinder(obj))
    case "dock": emitResponse(id, doDock(obj))
    case "win": emitResponse(id, doWin(obj))
    case "spotlight": emitResponse(id, lockedAction(obj) { doSpotlight(obj) })
    case "control_center": emitResponse(id, doControlCenter(obj))
    case "perms": emitResponse(id, permStatus())
    case "request_perms": emitResponse(id, doRequestPerms(obj))
    case "status": emitResponse(id, doWatchStatus())
    case "activate":
        let pid = pid_t(num(obj, "pid", -1))
        var ok = false
        if pid > 0, let app = NSRunningApplication(processIdentifier: pid) {
            ok = app.activate(options: [.activateAllWindows])
        }
        emitResponse(id, ["ok": ok])
    case "trusted": emitResponse(id, ["ok": true, "trusted": AXIsProcessTrusted(), "screen_recording": CGPreflightScreenCaptureAccess()])
    case "quit": emitResponse(id, ["ok": true]); exit(0)
    default: emitResponse(id, ["ok": false, "error": "unknown"])
    }
}

// background read loop: dispatch each command concurrently so parallel tool calls really overlap
DispatchQueue(label: "dsdivex.stdin").async {
    while let line = readLine(strippingNewline: true) {
        DispatchQueue.global(qos: .userInitiated).async { handle(line) }
    }
    exit(0)
}

// ---------------- global double-Esc detector ----------------
// Listens for two Esc key-downs within 0.7s anywhere (requires Accessibility,
// already granted for mouse injection). Emits an async event line on stdout:
// {"event":"double_esc"} which the Electron main process reads via NativeHelper.
var escTap: CFMachPort? = nil
var escLastAt: CFAbsoluteTime = 0
let escLock = NSLock()

func noteEscKeyDown() {
    let now = CFAbsoluteTimeGetCurrent()
    escLock.lock()
    let gap = now - escLastAt
    if escLastAt > 0 && gap > 0.02 && gap <= 0.70 {
        escLastAt = 0
        escLock.unlock()
        emit(["event": "double_esc", "ts": now])
    } else {
        escLastAt = now
        escLock.unlock()
    }
}

func setupDoubleEscTap() {
    // dispatchMain() does not pump CFRunLoop, so run the event tap on its own
    // thread with a dedicated run loop.
    Thread.detachNewThread {
        let mask: CGEventMask = (1 << CGEventType.keyDown.rawValue)
        let cb: CGEventTapCallBack = { _, type, event, _ in
            if type == .keyDown {
                let code = event.getIntegerValueField(.keyboardEventKeycode)
                let rep = event.getIntegerValueField(.keyboardEventAutorepeat)
                let userData = event.getIntegerValueField(.eventSourceUserData)
                let flags = event.flags
                let hasMod = flags.contains(.maskCommand) || flags.contains(.maskControl) || flags.contains(.maskAlternate)
                // 只统计真实物理 Esc（排除本 helper 注入的合成按键，以及带修饰键的组合键）
                if code == 53 && rep == 0 && userData != synthKeyMarker && !hasMod { noteEscKeyDown() }
            }
            return Unmanaged.passUnretained(event)
        }
        guard let tap = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap,
                                          options: .defaultTap, eventsOfInterest: mask,
                                          callback: cb, userInfo: nil) else {
            emit(["event": "esc_tap_unavailable"])
            return
        }
        escTap = tap
        guard let src = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0) else {
            emit(["event": "esc_tap_unavailable"])
            return
        }
        CFRunLoopAddSource(CFRunLoopGetCurrent(), src, .commonModes)
        CGEvent.tapEnable(tap: tap, enable: true)
        CFRunLoopRun()
    }
}

setupDoubleEscTap()
startWatchers()
// Run a real AppKit run loop: NSWorkspace.frontmostApplication / runningApplications and
// openApplication completions stay fresh only when the main run loop is pumped.
NSApplication.shared.setActivationPolicy(.prohibited)
NSApplication.shared.run()
