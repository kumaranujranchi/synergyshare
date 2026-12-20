// macOS helper: captures a selected display, encodes it to H.264 (VideoToolbox, hardware)
// and injects remote input.
//   stdout : [4-byte BE length][1 byte kind][payload]
//              kind = 0 : H.264 Annex-B P/B access unit
//              kind = 1 : H.264 Annex-B keyframe access unit
//              kind = 2 : JSON control event (e.g. display list)
//   stdin  : one JSON command per line
//            {"t":"capture","on":true|false}   start/stop screen stream
//            {"t":"displays"}                  emit available displays (kind=2)
//            {"t":"display","id":123}          switch captured display ID
//            {"t":"keyframe"}                  force an IDR frame
//            {"t":"bitrate","bps":2000000}     change target bitrate
//            {"t":"release"}                   release held mouse buttons
//            {"t":"move","x":0..1,"y":0..1}
//            {"t":"down"|"up","x":..,"y":..,"b":0|1|2,"n":clickCount}
//            {"t":"scroll","dx":px,"dy":px}
//            {"t":"key","down":true|false,"code":"KeyA","m":["shift","ctrl","alt","meta"]}
// env: FPS (30), BITRATE (4000000), MAX_WIDTH (1920), DRY_INPUT=1 (log instead of injecting)
import Foundation
import CoreGraphics
import CoreMedia
import VideoToolbox
import ApplicationServices
import ScreenCaptureKit

let env = ProcessInfo.processInfo.environment
let fps = Int(env["FPS"] ?? "") ?? 30
let startBitrate = Int(env["BITRATE"] ?? "") ?? 4_000_000
let maxWidth = Int(env["MAX_WIDTH"] ?? "") ?? 1920
let dryInput = env["DRY_INPUT"] == "1"

func log(_ s: String) { FileHandle.standardError.write((s + "\n").data(using: .utf8)!) }

if !CGPreflightScreenCaptureAccess() {
    log("WARN: Screen Recording permission missing. Grant it in System Settings > Privacy & Security > Screen Recording.")
    CGRequestScreenCaptureAccess()
}
if !AXIsProcessTrusted() {
    log("WARN: Accessibility permission missing (needed for mouse/keyboard control). System Settings > Privacy & Security > Accessibility.")
}

// ---------- stdout framing ----------
let outLock = NSLock()
func writePacket(_ payload: Data, kind: UInt8) {
    var len = UInt32(payload.count + 1).bigEndian
    var packet = Data(bytes: &len, count: 4)
    packet.append(kind)
    packet.append(payload)
    outLock.lock(); FileHandle.standardOutput.write(packet); outLock.unlock()
}
func writeFrame(_ payload: Data, key: Bool) { writePacket(payload, kind: key ? 1 : 0) }
func writeEvent(_ obj: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: obj) {
        writePacket(data, kind: 2)
    }
}

// ---------- capture + H.264 ----------
var activeDisplayID: CGDirectDisplayID = CGMainDisplayID()
var bounds: CGRect = CGDisplayBounds(activeDisplayID)
let boundsLock = NSLock()
func setBounds(_ r: CGRect) { boundsLock.lock(); bounds = r; boundsLock.unlock() }
func getBounds() -> CGRect { boundsLock.lock(); let r = bounds; boundsLock.unlock(); return r }

final class Streamer: NSObject, SCStreamOutput, SCStreamDelegate {
    let q = DispatchQueue(label: "rd.encode")
    var stream: SCStream?
    var vt: VTCompressionSession?
    var lastBuf: CVPixelBuffer?
    var lastOut = Date.distantPast
    var wantKey = true
    var running = false
    var timer: DispatchSourceTimer?
    var bitrate = startBitrate
    var targetDisplayID: CGDirectDisplayID = CGMainDisplayID()

    func emitDisplays() async {
        var list: [[String: Any]] = []
        if let content = try? await SCShareableContent.current {
            let mainId = CGMainDisplayID()
            for (idx, d) in content.displays.enumerated() {
                list.append([
                    "id": d.displayID,
                    "index": idx,
                    "name": d.displayID == mainId ? "Main Display (\(d.width)x\(d.height))" : "Display \(idx + 1) (\(d.width)x\(d.height))",
                    "width": d.width,
                    "height": d.height,
                    "primary": d.displayID == mainId,
                    "active": d.displayID == targetDisplayID,
                ])
            }
        }
        writeEvent(["t": "displays", "displays": list])
    }

    func switchDisplay(_ id: CGDirectDisplayID) async {
        targetDisplayID = id
        activeDisplayID = id
        setBounds(CGDisplayBounds(id))
        if running {
            await stop()
            await start()
        }
        await emitDisplays()
    }

    func start() async {
        if running { q.async { self.requestKeyframe() }; return }
        guard let content = try? await SCShareableContent.current,
              let d = content.displays.first(where: { $0.displayID == targetDisplayID })
                   ?? content.displays.first(where: { $0.displayID == CGMainDisplayID() })
                   ?? content.displays.first
        else { log("ERROR: cannot enumerate displays (Screen Recording permission?)"); return }
        targetDisplayID = d.displayID
        activeDisplayID = d.displayID
        setBounds(CGDisplayBounds(d.displayID))

        let w = min(maxWidth, d.width) & ~1
        let h = (d.height * w / d.width) & ~1
        guard makeSession(w, h) else { return }

        let cfg = SCStreamConfiguration()
        cfg.width = w; cfg.height = h
        cfg.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(fps))
        cfg.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        cfg.showsCursor = true
        cfg.queueDepth = 3
        let s = SCStream(filter: SCContentFilter(display: d, excludingWindows: []), configuration: cfg, delegate: self)
        do {
            try s.addStreamOutput(self, type: .screen, sampleHandlerQueue: q)
            try await s.startCapture()
        } catch { log("ERROR: capture failed: \(error)"); return }
        stream = s
        running = true
        wantKey = true
        let t = DispatchSource.makeTimerSource(queue: q)
        t.schedule(deadline: .now() + 1, repeating: 1)
        t.setEventHandler { [weak self] in
            guard let self = self, let b = self.lastBuf, Date().timeIntervalSince(self.lastOut) > 1.5 else { return }
            self.wantKey = true
            self.encode(b)
        }
        t.resume()
        timer = t
        log("streaming display \(d.displayID) \(w)x\(h) @\(fps)fps \(bitrate / 1000)kbps")
    }

    func stop() async {
        guard running else { return }
        running = false
        timer?.cancel(); timer = nil
        try? await stream?.stopCapture()
        stream = nil
        q.sync {
            if let v = vt { VTCompressionSessionInvalidate(v) }
            vt = nil; lastBuf = nil
        }
    }

    func makeSession(_ w: Int, _ h: Int) -> Bool {
        var session: VTCompressionSession?
        let st = VTCompressionSessionCreate(allocator: nil, width: Int32(w), height: Int32(h),
                                            codecType: kCMVideoCodecType_H264, encoderSpecification: nil,
                                            imageBufferAttributes: nil, compressedDataAllocator: nil,
                                            outputCallback: nil, refcon: nil, compressionSessionOut: &session)
        guard st == noErr, let s = session else { log("ERROR: VTCompressionSessionCreate \(st)"); return false }
        func set(_ k: CFString, _ v: CFTypeRef) { VTSessionSetProperty(s, key: k, value: v) }
        set(kVTCompressionPropertyKey_RealTime, kCFBooleanTrue)
        set(kVTCompressionPropertyKey_ProfileLevel, kVTProfileLevel_H264_ConstrainedBaseline_AutoLevel)
        set(kVTCompressionPropertyKey_AllowFrameReordering, kCFBooleanFalse)
        set(kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, NSNumber(value: 2))
        set(kVTCompressionPropertyKey_ExpectedFrameRate, NSNumber(value: fps))
        vt = s
        applyBitrate(bitrate)
        VTCompressionSessionPrepareToEncodeFrames(s)
        return true
    }

    func applyBitrate(_ bps: Int) {
        guard let s = vt else { return }
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_AverageBitRate, value: NSNumber(value: bps))
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_DataRateLimits,
                             value: [NSNumber(value: bps * 3 / 16), NSNumber(value: 1)] as CFArray)
    }

    func setBitrate(_ bps: Int) {
        bitrate = min(max(bps, 300_000), 20_000_000)
        applyBitrate(bitrate)
        log("bitrate -> \(bitrate / 1000)kbps")
    }

    func requestKeyframe() {
        wantKey = true
        if let b = lastBuf { encode(b) }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sb: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, sb.isValid else { return }
        if let arr = CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
           let raw = arr.first?[.status] as? Int, SCFrameStatus(rawValue: raw) != .complete { return }
        guard let pb = CMSampleBufferGetImageBuffer(sb) else { return }
        lastBuf = pb
        encode(pb)
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        log("stream stopped: \(error)")
        running = false
    }

    func encode(_ pb: CVPixelBuffer) {
        guard let s = vt else { return }
        var props: CFDictionary? = nil
        if wantKey { props = [kVTEncodeFrameOptionKey_ForceKeyFrame: true] as CFDictionary; wantKey = false }
        lastOut = Date()
        VTCompressionSessionEncodeFrame(s, imageBuffer: pb, presentationTimeStamp: CMClockGetTime(CMClockGetHostTimeClock()),
                                        duration: .invalid, frameProperties: props, infoFlagsOut: nil) { [weak self] status, _, sbuf in
            guard status == noErr, let sbuf = sbuf else { return }
            self?.emit(sbuf)
        }
    }

    func emit(_ sb: CMSampleBuffer) {
        guard let bb = CMSampleBufferGetDataBuffer(sb) else { return }
        var isKey = true
        if let arr = CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: false) as? [[CFString: Any]],
           let a = arr.first { isKey = !((a[kCMSampleAttachmentKey_NotSync] as? Bool) ?? false) }
        let sc: [UInt8] = [0, 0, 0, 1]
        var out = Data()
        if isKey, let fd = CMSampleBufferGetFormatDescription(sb) {
            for i in 0..<2 {
                var ptr: UnsafePointer<UInt8>? = nil; var size = 0; var count = 0
                if CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fd, parameterSetIndex: i, parameterSetPointerOut: &ptr,
                       parameterSetSizeOut: &size, parameterSetCountOut: &count, nalUnitHeaderLengthOut: nil) == noErr, let p = ptr {
                    out.append(contentsOf: sc); out.append(p, count: size)
                }
            }
        }
        var total = 0; var base: UnsafeMutablePointer<CChar>? = nil
        guard CMBlockBufferGetDataPointer(bb, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: &total, dataPointerOut: &base) == kCMBlockBufferNoErr,
              let b = base else { return }
        var off = 0
        while off + 4 <= total {
            var n: UInt32 = 0
            memcpy(&n, b + off, 4)
            let len = Int(UInt32(bigEndian: n)); off += 4
            if len <= 0 || off + len > total { break }
            out.append(contentsOf: sc)
            out.append(UnsafeBufferPointer(start: UnsafeRawPointer(b + off).assumingMemoryBound(to: UInt8.self), count: len))
            off += len
        }
        writeFrame(out, key: isKey)
    }
}
let streamer = Streamer()

// ---------- input ----------
let keymap: [String: CGKeyCode] = [
    "KeyA":0,"KeyS":1,"KeyD":2,"KeyF":3,"KeyH":4,"KeyG":5,"KeyZ":6,"KeyX":7,"KeyC":8,"KeyV":9,"KeyB":11,
    "KeyQ":12,"KeyW":13,"KeyE":14,"KeyR":15,"KeyY":16,"KeyT":17,"Digit1":18,"Digit2":19,"Digit3":20,
    "Digit4":21,"Digit6":22,"Digit5":23,"Equal":24,"Digit9":25,"Digit7":26,"Minus":27,"Digit8":28,
    "Digit0":29,"BracketRight":30,"KeyO":31,"KeyU":32,"BracketLeft":33,"KeyI":34,"KeyP":35,"Enter":36,
    "KeyL":37,"KeyJ":38,"Quote":39,"KeyK":40,"Semicolon":41,"Backslash":42,"Comma":43,"Slash":44,
    "KeyN":45,"KeyM":46,"Period":47,"Tab":48,"Space":49,"Backquote":50,"Backspace":51,"Escape":53,
    "MetaRight":54,"MetaLeft":55,"ShiftLeft":56,"CapsLock":57,"AltLeft":58,"ControlLeft":59,
    "ShiftRight":60,"AltRight":61,"ControlRight":62,"Function":63,
    "NumpadDecimal":65,"NumpadMultiply":67,"NumpadAdd":69,"NumLock":71,"NumpadDivide":75,"NumpadEnter":76,
    "NumpadSubtract":78,"Numpad0":82,"Numpad1":83,"Numpad2":84,"Numpad3":85,"Numpad4":86,
    "Numpad5":87,"Numpad6":88,"Numpad7":89,"Numpad8":91,"Numpad9":92,
    "ArrowLeft":123,"ArrowRight":124,"ArrowDown":125,"ArrowUp":126,
    "F1":122,"F2":120,"F3":99,"F4":118,"F5":96,"F6":97,"F7":98,"F8":100,"F9":101,"F10":109,"F11":103,"F12":111,
    "ContextMenu":110,"Insert":114,"Home":115,"End":119,"PageUp":116,"PageDown":121,"Delete":117,
]

func flags(_ m: [String]) -> CGEventFlags {
    var f = CGEventFlags()
    if m.contains("shift") { f.insert(.maskShift) }
    if m.contains("ctrl")  { f.insert(.maskControl) }
    if m.contains("alt")   { f.insert(.maskAlternate) }
    if m.contains("meta")  { f.insert(.maskCommand) }
    return f
}

func point(_ x: Double, _ y: Double) -> CGPoint {
    let r = getBounds()
    return CGPoint(x: r.origin.x + min(max(x, 0), 1) * r.width,
                   y: r.origin.y + min(max(y, 0), 1) * r.height)
}

var buttonsDown = Set<Int>()
var keysDown = Set<String>()
var lastPoint = CGPoint(x: 0, y: 0)
var chain: Task<Void, Never>? = nil

func post(_ e: CGEvent?, _ desc: String) {
    if dryInput { log("DRY \(desc)"); return }
    e?.post(tap: .cghidEventTap)
}

func releaseAll() {
    for code in Array(keysDown) {
        if let kc = keymap[code] {
            post(CGEvent(keyboardEventSource: nil, virtualKey: kc, keyDown: false), "release key \(code)")
        }
    }
    keysDown.removeAll()
    for b in Array(buttonsDown) {
        let type: CGEventType = b == 2 ? .rightMouseUp : b == 1 ? .otherMouseUp : .leftMouseUp
        let btn: CGMouseButton = b == 2 ? .right : b == 1 ? .center : .left
        post(CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: lastPoint, mouseButton: btn), "release b\(b)")
    }
    buttonsDown.removeAll()
}

func handle(_ c: [String: Any]) {
    guard let t = c["t"] as? String else { return }
    let x = (c["x"] as? Double) ?? 0, y = (c["y"] as? Double) ?? 0
    let b = (c["b"] as? Int) ?? 0
    switch t {
    case "capture":
        let on = (c["on"] as? Bool) ?? false
        chain = Task { [prev = chain] in
            await prev?.value
            if on { await streamer.start() } else { releaseAll(); await streamer.stop() }
        }
    case "displays":
        chain = Task { [prev = chain] in
            await prev?.value
            await streamer.emitDisplays()
        }
    case "display":
        if let id = c["id"] as? UInt32 {
            chain = Task { [prev = chain] in
                await prev?.value
                await streamer.switchDisplay(id)
            }
        } else if let idNum = c["id"] as? Int {
            chain = Task { [prev = chain] in
                await prev?.value
                await streamer.switchDisplay(UInt32(idNum))
            }
        }
    case "keyframe":
        streamer.q.async { streamer.requestKeyframe() }
    case "bitrate":
        if let bps = c["bps"] as? Int { streamer.q.async { streamer.setBitrate(bps) } }
    case "release":
        releaseAll()
    case "move":
        let pt = point(x, y); lastPoint = pt
        let type: CGEventType = buttonsDown.contains(0) ? .leftMouseDragged
                              : buttonsDown.contains(2) ? .rightMouseDragged
                              : buttonsDown.contains(1) ? .otherMouseDragged
                              : .mouseMoved
        let btn: CGMouseButton = buttonsDown.contains(2) ? .right : buttonsDown.contains(1) ? .center : .left
        post(CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: pt, mouseButton: btn), "move \(x),\(y)")
    case "down", "up":
        let isDown = t == "down"
        let pt = point(x, y); lastPoint = pt
        let type: CGEventType = b == 2 ? (isDown ? .rightMouseDown : .rightMouseUp)
                              : b == 1 ? (isDown ? .otherMouseDown : .otherMouseUp)
                              : (isDown ? .leftMouseDown : .leftMouseUp)
        let btn: CGMouseButton = b == 2 ? .right : b == 1 ? .center : .left
        if isDown { buttonsDown.insert(b) } else { buttonsDown.remove(b) }
        let e = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: pt, mouseButton: btn)
        e?.setIntegerValueField(.mouseEventClickState, value: Int64(max(1, (c["n"] as? Int) ?? 1)))
        post(e, "\(t) b\(b)")
    case "scroll":
        let dx = Int32(-((c["dx"] as? Double) ?? 0)), dy = Int32(-((c["dy"] as? Double) ?? 0))
        post(CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0), "scroll \(dx),\(dy)")
    case "key":
        guard let code = c["code"] as? String, let kc = keymap[code] else { return }
        let isDown = (c["down"] as? Bool) ?? true
        if isDown { keysDown.insert(code) } else { keysDown.remove(code) }
        let e = CGEvent(keyboardEventSource: nil, virtualKey: kc, keyDown: isDown)
        e?.flags = flags((c["m"] as? [String]) ?? [])
        post(e, "key \(code)")
    default: break
    }
}

DispatchQueue.global().async {
    while let line = readLine(strippingNewline: true) {
        if let d = line.data(using: .utf8),
           let obj = try? JSONSerialization.jsonObject(with: d) as? [String: Any] { handle(obj) }
    }
    releaseAll()
    exit(0)
}
dispatchMain()
