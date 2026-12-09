// 工作台主窗口：独立窗口 + Dock 图标 + 菜单快捷键 + 文件变动监听。
// 界面本身是 http://127.0.0.1:8790/app（WKWebView），这里只负责「像一个真正的 Mac 应用」。
import AppKit
import CoreServices
import WebKit
import UserNotifications
import AVFoundation
import Security
import UniformTypeIdentifiers

let APP_URL = URL(string: "http://127.0.0.1:8790/app")!   // 不带令牌的地址：只用来比对；真正加载用 AppToken.page("/app")
let RUNTIME = FileManager.default.homeDirectoryForCurrentUser
    .appendingPathComponent("Library/Application Support/Volvox")

/// 本机应用令牌（后台 monitor.py 生成的 app-token，只有自己能读）：调接口带 X-App-Token；加载页面带 ?k=，
/// 后台校验后种 HttpOnly cookie 并跳到不带 k 的干净地址。本机别的程序 curl /app、/api/state 拿不到东西（C1）。
enum AppToken {
    private static var cached: String?
    private static let lock = NSLock()   // 主线程、网络回调线程都可能来读 / 清缓存：加锁，不出数据竞争
    static func get() -> String? {
        lock.lock(); defer { lock.unlock() }
        if let c = cached { return c }
        guard let t = try? String(contentsOf: RUNTIME.appendingPathComponent("app-token"), encoding: .utf8)
            .trimmingCharacters(in: .whitespacesAndNewlines), t.count >= 32 else { return nil }
        cached = t
        return t
    }
    /// 后台说令牌不对（比如令牌文件重新生成过）：下次重新读文件
    static func reset() { lock.lock(); cached = nil; lock.unlock() }
    static func header(_ req: inout URLRequest) {
        if let t = get() { req.setValue(t, forHTTPHeaderField: "X-App-Token") }
    }
    /// 本机页面地址，带上 ?k=令牌（读不到令牌就不带：后台回说明页，调用方隔一会儿重试）
    static func page(_ path: String, _ query: [URLQueryItem] = []) -> URL {
        var c = URLComponents(string: "http://127.0.0.1:8790" + path)!
        var items = query
        if let t = get() { items.append(URLQueryItem(name: "k", value: t)) }
        c.queryItems = items.isEmpty ? nil : items
        return c.url!
    }
    /// 给普通浏览器用的一次性口令：写进 app-otc（0600，2 分钟内有效，后台用一次就删），浏览器历史里只留一个作废的口令
    static func oneTimeURL(_ path: String = "/app") -> URL? {
        var bytes = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else { return nil }
        let code = Data(bytes).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
        let dst = RUNTIME.appendingPathComponent("app-otc"), tmp = RUNTIME.appendingPathComponent(".app-otc.tmp")
        try? FileManager.default.removeItem(at: tmp)
        guard FileManager.default.createFile(atPath: tmp.path, contents: Data(code.utf8), attributes: [.posixPermissions: 0o600]),
              rename(tmp.path, dst.path) == 0 else { return nil }
        var c = URLComponents(string: "http://127.0.0.1:8790" + path)!
        c.queryItems = [URLQueryItem(name: "k", value: code)]
        return c.url
    }
}

/// 顶部 44pt 是自绘标题栏：空白处按住能拖动窗口、双击能缩放；按钮等由网页声明为「不可拖」区域。
final class WorkbenchWebView: WKWebView {
    var noDrag: [NSRect] = []        // 网页坐标（左上为原点）
    var dragHeight: CGFloat = 44

    override func mouseDown(with event: NSEvent) {
        let p = convert(event.locationInWindow, from: nil)
        let y = isFlipped ? p.y : bounds.height - p.y
        if y < dragHeight && !noDrag.contains(where: { $0.contains(NSPoint(x: p.x, y: y)) }) {
            if event.clickCount == 2 {
                window?.performZoom(nil)
            } else {
                window?.performDrag(with: event)
            }
            return
        }
        super.mouseDown(with: event)
    }
}

final class Workbench: NSObject, WKScriptMessageHandler, WKUIDelegate, WKNavigationDelegate, NSWindowDelegate, NSDraggingSource, AVSpeechSynthesizerDelegate, AVAudioPlayerDelegate {
    var voicePlayer: AVAudioPlayer?
    var bootOverlay: BootOverlay?   // 开机动画层（播完就撤，见 BootOverlay.swift）
    lazy var webPanel: WebPanelController = {
        let c = WebPanelController()
        c.onWidth = { [weak self] wd in
            self?.js("document.documentElement.style.setProperty('--webp','\(Int(wd))px');document.body.classList.toggle('webp-open', \(wd > 0))")
        }
        return c
    }()
    // 网页链接：默认在右边的网页侧栏打开；按住 ⌘ 点 = 用默认浏览器
    // 只认 http / https：热榜等外部内容里的 file://、javascript:、各种 App 协议一律不交给系统打开（C2）
    func openWeb(_ url: URL, external: Bool = false) {
        guard ["http", "https"].contains(url.scheme?.lowercased() ?? "") else { NSLog("Volvox openWeb 拒绝非 http(s) 链接：%@", url.scheme ?? ""); return }
        if external || window == nil { NSWorkspace.shared.open(url); return }
        webPanel.show(url, parent: window!)
    }
    /// 「用默认应用打开」不放行会直接运行的东西（.app / .command / .sh / 可执行文件 / 安装包 / 网址快捷方式等）：改成在访达里选中它（C2）
    /// 软链接 / 访达替身：系统打开的是它指向的东西，所以原路径和真正的目标都要查（readme.txt → evil.command 这种不能漏过）
    static func isRunnable(_ path: String) -> Bool {
        let orig = URL(fileURLWithPath: path)
        var targets = [orig, orig.resolvingSymlinksInPath()]
        var cur = orig
        for _ in 0..<8 {   // 替身指向替身：最多跟 8 层
            guard (try? cur.resourceValues(forKeys: [.isAliasFileKey]))?.isAliasFile == true else { break }
            guard let next = try? URL(resolvingAliasFileAt: cur) else { return true }   // 解析不了的替身：不打开，只在访达里选中
            if next == cur { break }
            targets.append(next); cur = next
        }
        return targets.contains { runnableTarget($0) }
    }
    static func runnableTarget(_ url: URL) -> Bool {
        let path = url.path
        let ext = url.pathExtension.lowercased()
        let deny: Set<String> = ["app", "command", "sh", "bash", "zsh", "csh", "ksh", "fish", "tool", "terminal", "workflow", "action",
                                 "scpt", "scptd", "applescript", "osax", "pkg", "mpkg", "jar", "jnlp", "webloc", "inetloc", "fileloc",
                                 "url", "definition", "prefpane", "saver", "qlgenerator", "appex", "kext", "plugin", "bundle", "framework",
                                 "dylib", "so", "exe", "bat", "cmd", "ps1", "dmg", "shortcut", "mobileconfig"]
        if deny.contains(ext) { return true }
        let type = (try? url.resourceValues(forKeys: [.contentTypeKey]))?.contentType
        // 「包」文件夹：只拦应用程序 / 插件这类带可执行程序的包；.pages / .key / .numbers / .rtfd 这类文档包照常用默认应用打开
        if NSWorkspace.shared.isFilePackage(atPath: path) {
            if let t = type, t.conforms(to: .applicationBundle) || t.conforms(to: .bundle) || t.conforms(to: .application) { return true }
            if Bundle(url: url)?.executableURL != nil { return true }   // 扩展名不认识、但里面有可执行程序的包
        }
        // 没有扩展名、带可执行位的普通文件：系统会用「终端」直接运行它
        var isDir: ObjCBool = false
        if ext.isEmpty, FileManager.default.fileExists(atPath: path, isDirectory: &isDir), !isDir.boolValue,
           FileManager.default.isExecutableFile(atPath: path) { return true }
        if let t = type,
           t.conforms(to: .executable) || t.conforms(to: .application) || t.conforms(to: .unixExecutable) || t.conforms(to: .shellScript) {
            return true
        }
        return false
    }
    var optPending: DispatchWorkItem?
    var optTalking = false

    // ---------- 说话转文字：豆包流式语音识别 2.0（边说边出字；对话模式开回声消除，不会把自己念的话当成你说的）----------
    var asrTask: URLSessionWebSocketTask?
    var asrToken = "", asrConvo = false
    var asrText = "", asrPartial = ""
    var asrReady = false, asrEnded = true, asrCloseWhenReady = false
    var asrPending: [Data] = []
    var asrChunk = Data()
    let asrFmt = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true)!

    // 诊断日志（只记事件和音量，不记声音和密钥）：~/Library/Application Support/Volvox/asr.log
    var asrSent = 0, asrSumSq: Double = 0, asrSamples = 0, asrLogAt = Date()
    func asrLog(_ s: String) {
        let line = "\(ISO8601DateFormatter().string(from: Date())) \(s)\n"
        let url = RUNTIME.appendingPathComponent("asr.log")
        // 超过 512 KB 就从头记（只是诊断用）；文件只有自己能读
        if let a = try? FileManager.default.attributesOfItem(atPath: url.path), (a[.size] as? Int ?? 0) > 512_000 { try? FileManager.default.removeItem(at: url) }
        if let h = try? FileHandle(forWritingTo: url) { h.seekToEndOfFile(); h.write(Data(line.utf8)); try? h.close() }
        else { FileManager.default.createFile(atPath: url.path, contents: Data(line.utf8), attributes: [.posixPermissions: 0o600]) }
    }
    func volcKey() -> String {
        guard let d = try? Data(contentsOf: RUNTIME.appendingPathComponent("voice.json")),
              let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any] else { return "" }
        return (j["volc_key"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    }
    func asrJS(_ s: String) { DispatchQueue.main.async { self.js(s) } }
    func asrHeard(_ final: Bool, err: String = "") {
        asrJS("window.Voice && Voice.heard && Voice.heard('\(asrToken)', \(jsString(asrText + asrPartial)), \(final), \(jsString(err)))")
    }
    func asrSend(_ obj: [String: Any]) {
        guard let t = asrTask, let d = try? JSONSerialization.data(withJSONObject: obj), let s = String(data: d, encoding: .utf8) else { return }
        t.send(.string(s)) { _ in }
    }
    func asrAudio(_ pcm: Data) {
        if !asrReady { asrPending.append(pcm); return }
        asrSent += pcm.count
        pcm.withUnsafeBytes { (p: UnsafeRawBufferPointer) in
            for v in p.bindMemory(to: Int16.self) { let f = Double(v) / 32768; asrSumSq += f * f }
        }
        asrSamples += pcm.count / 2
        if Date().timeIntervalSince(asrLogAt) > 2 {
            asrLogAt = Date()
            asrLog("sent \(asrSent / 32000)s rms=\(String(format: "%.4f", sqrt(asrSumSq / Double(max(1, asrSamples)))))")
            asrSumSq = 0; asrSamples = 0
        }
        asrSend(["type": "input_audio_buffer.append", "event_id": UUID().uuidString, "audio": pcm.base64EncodedString()])
    }
    func asrStart(token: String, convo: Bool) {
        if !asrEnded { asrFinish(err: "replaced") }   // 上一段还开着：先收尾（让页面那边不卡住）
        asrToken = token.filter { $0.isLetter || $0.isNumber }
        asrConvo = convo; asrText = ""; asrPartial = ""; asrReady = false; asrEnded = false; asrCloseWhenReady = false
        asrPending = []; asrChunk = Data(); asrSent = 0; asrSumSq = 0; asrSamples = 0
        asrLog("start mode=\(convo ? "convo" : "ptt")")
        let key = volcKey()
        guard !key.isEmpty else { asrFinish(err: "nokey"); return }
        let tok = asrToken
        AVCaptureDevice.requestAccess(for: .audio) { ok in
            DispatchQueue.main.async {
                guard self.asrToken == tok, !self.asrEnded else { return }
                guard ok else { self.asrFinish(err: "mic"); return }
                var req = URLRequest(url: URL(string: "wss://openspeech.bytedance.com/api/v3/speech-to-text/realtime")!)
                req.setValue(key, forHTTPHeaderField: "X-Api-Key")
                req.setValue(UUID().uuidString, forHTTPHeaderField: "X-Api-Request-Id")
                let task = URLSession.shared.webSocketTask(with: req)
                self.asrTask = task
                task.resume()
                self.asrSend(["type": "session.create", "event_id": UUID().uuidString, "session": ["type": "transcription", "audio": ["input": [
                    "format": ["type": "pcm", "rate": 16000],
                    "transcription": ["model": "seed-asr-realtime-2.0", "delay": "low"],
                    "turn_detection": ["type": "server_vad", "silence_duration_ms": convo ? 700 : 1500]]]]])
                self.asrReceive(task, tok)
                self.asrMic(tok)
            }
        }
    }
    func asrReceive(_ task: URLSessionWebSocketTask, _ tok: String) {
        task.receive { [weak self] r in
            DispatchQueue.main.async {
                guard let self = self, self.asrToken == tok, self.asrTask === task, !self.asrEnded else { return }
                switch r {
                case .failure(let e):
                    self.asrFinish(err: "net:" + e.localizedDescription)
                case .success(let m):
                    var s = ""
                    if case .string(let x) = m { s = x } else if case .data(let x) = m { s = String(data: x, encoding: .utf8) ?? "" }
                    if let j = try? JSONSerialization.jsonObject(with: Data(s.utf8)) as? [String: Any] { self.asrOn(j) }
                    if !self.asrEnded { self.asrReceive(task, tok) }
                }
            }
        }
    }
    func asrOn(_ e: [String: Any]) {
        let type = e["type"] as? String ?? ""
        if type != "conversation.item.input_audio_transcription.partial" || asrPartial.isEmpty {
            // 只记事件类型和字数 / 错误，不记你说的内容
            let said = (e["transcript"] as? String) ?? (e["partial_transcript"] as? String)
            asrLog("evt \(type) " + (said != nil ? "\(said!.count)字" : String(describing: e["error"] ?? "")).prefix(300).description)
        }
        switch type {
        case "session.created":
            asrReady = true
            let p = asrPending; asrPending = []
            for x in p { asrAudio(x) }
            if asrCloseWhenReady { asrSend(["type": "session.close", "event_id": UUID().uuidString]) }
        case "input_audio_buffer.speech_started":
            asrJS("window.Voice && Voice.asrEvt && Voice.asrEvt('\(asrToken)', 'start', '')")
        case "conversation.item.input_audio_transcription.partial":
            asrPartial = e["partial_transcript"] as? String ?? asrPartial
            asrHeard(false)
        case "conversation.item.input_audio_transcription.completed":
            let t = e["transcript"] as? String ?? asrPartial
            asrPartial = ""
            if asrConvo { asrJS("window.Voice && Voice.asrEvt && Voice.asrEvt('\(asrToken)', 'utter', \(jsString(t)))") }
            else { asrText += t; asrHeard(false); asrJS("window.Voice && Voice.asrEvt && Voice.asrEvt('\(asrToken)', 'utter', \(jsString(t)))") }
        case "session.closed":
            asrFinish()
        case "session.failed", "error":
            let msg = ((e["error"] as? [String: Any])?["message"] as? String) ?? type
            asrFinish(err: "asr:" + msg)
        default: break
        }
    }
    var asrEngine: AVAudioEngine?
    func asrMic(_ tok: String) {
        // 每次新开一个引擎：开过回声消除的引擎再关掉时系统会重新配置、把它停掉
        let eng = AVAudioEngine()
        asrEngine = eng
        let input = eng.inputNode
        try? input.setVoiceProcessingEnabled(asrConvo)   // 对话模式：系统回声消除
        let fmt = input.outputFormat(forBus: 0)
        asrLog("mic fmt \(fmt)")
        // 回声消除开着时是多声道，混音会变成静音：只取第 1 声道（人声）再转成 16k
        guard fmt.sampleRate > 0, let monoFmt = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: fmt.sampleRate, channels: 1, interleaved: false),
              let conv = AVAudioConverter(from: monoFmt, to: asrFmt) else { asrLog("converter nil"); asrFinish(err: "mic"); return }
        let outFmt = asrFmt
        input.installTap(onBus: 0, bufferSize: 2048, format: fmt) { [weak self] buf, _ in
            guard let self = self, let src = buf.floatChannelData?[0], buf.frameLength > 0 else { return }
            let n = Int(buf.frameLength)
            var sum: Float = 0; for i in 0..<n { sum += src[i] * src[i] }
            let lv = min(1, sqrt(sum / Float(n)) * 8)
            DispatchQueue.main.async {
                if Date().timeIntervalSince(self.srLevelAt) > 0.1 { self.srLevelAt = Date(); self.js("window.Voice && Voice.level && Voice.level('\(tok)', \(lv))") }
            }
            guard let mono = AVAudioPCMBuffer(pcmFormat: monoFmt, frameCapacity: buf.frameLength), let dst = mono.floatChannelData?[0] else { return }
            mono.frameLength = buf.frameLength
            dst.update(from: src, count: n)
            let cap = AVAudioFrameCount(Double(n) * 16000 / fmt.sampleRate + 64)
            guard let out = AVAudioPCMBuffer(pcmFormat: outFmt, frameCapacity: cap) else { return }
            var fed = false
            var err: NSError?
            let st = conv.convert(to: out, error: &err) { _, status in
                if fed { status.pointee = .noDataNow; return nil }
                fed = true; status.pointee = .haveData; return mono
            }
            if st == .error { DispatchQueue.main.async { if Date().timeIntervalSince(self.asrLogAt) > 2 { self.asrLogAt = Date(); self.asrLog("convert error \(String(describing: err))") } } }
            guard out.frameLength > 0, let p = out.int16ChannelData?[0] else { return }
            let d = Data(bytes: p, count: Int(out.frameLength) * 2)
            DispatchQueue.main.async {
                guard self.asrToken == tok, !self.asrEnded else { return }
                self.asrChunk.append(d)
                while self.asrChunk.count >= 3200 {   // 每 100 毫秒发一包
                    self.asrAudio(Data(self.asrChunk.prefix(3200)))
                    self.asrChunk = Data(self.asrChunk.dropFirst(3200))
                }
            }
        }
        eng.prepare()
        do { try eng.start() } catch { asrLog("engine start \(error)"); asrFinish(err: "mic") }
    }
    func asrMicStop() {
        if let e = asrEngine { if e.isRunning { e.stop() }; e.inputNode.removeTap(onBus: 0) }
        asrEngine = nil
    }
    func asrStop() {
        guard !asrEnded else { return }
        asrMicStop()
        if !asrChunk.isEmpty { asrAudio(asrChunk); asrChunk = Data() }
        if asrTask == nil { asrFinish(); return }
        if asrReady { asrSend(["type": "session.close", "event_id": UUID().uuidString]) } else { asrCloseWhenReady = true }
        let tok = asrToken
        DispatchQueue.main.asyncAfter(deadline: .now() + 4) { [weak self] in   // 最多等 4 秒最后结果
            guard let self = self, self.asrToken == tok, !self.asrEnded else { return }
            self.asrFinish()
        }
    }
    func asrFinish(err: String = "") {
        if asrEnded && err != "nokey" { return }
        asrLog("finish err=\(err) text=\((asrText + asrPartial).count)字 sent=\(asrSent / 32000)s")
        asrEnded = true
        asrMicStop()
        if asrConvo { asrPartial = "" } else { asrText += asrPartial; asrPartial = "" }
        asrHeard(true, err: err)
        asrTask?.cancel(with: .normalClosure, reason: nil); asrTask = nil
    }
    func systemSpeak(_ d: [String: Any]) {
        let text = d["text"] as? String ?? ""
        // 空文本系统不一定回「念完」：直接告诉页面念完了，不让它干等
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { speakUtt = nil; spoken(); return }
        let u = AVSpeechUtterance(string: text)
        speakUtt = u
        let lang = "zh-CN", rate = Float(d["rate"] as? Double ?? 1)
        u.voice = AVSpeechSynthesisVoice.speechVoices().filter { $0.language == lang }.sorted { $0.quality.rawValue > $1.quality.rawValue }.first ?? AVSpeechSynthesisVoice(language: lang)
        u.rate = max(AVSpeechUtteranceMinimumSpeechRate, min(AVSpeechUtteranceMaximumSpeechRate, AVSpeechUtteranceDefaultSpeechRate * rate))
        synth.speak(u)
    }
    // 播放 / 朗读的回调可能来自后台音频线程：一律切回主线程再碰 voicePlayer、speakUtt 这些状态
    func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self, player === self.voicePlayer else { return }
            self.voicePlayer = nil; self.spoken()
        }
    }
    // 豆包合成的音频解不开（坏数据）：不会再有「播完」回调，改用系统声音念同一段，页面那边照常收到「念完了」（D4）
    func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: Error?) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self, player === self.voicePlayer else { return }
            self.voicePlayer = nil
            if let d = self.speakData { self.systemSpeak(d) } else { self.spoken() }
        }
    }
    var speakData: [String: Any]?
    // 试听 / 对话模式念回复：由应用自己念，念完告诉页面
    lazy var synth: AVSpeechSynthesizer = { let s = AVSpeechSynthesizer(); s.delegate = self; return s }()
    var speakToken = ""
    var speakUtt: AVSpeechUtterance?   // 正在念的那一句：被新的一句打断时，旧句迟到的「取消」回调对不上号就不理

    var srLevelAt = Date()   // 说话音量回传给页面的节流
    func jsString(_ s: String) -> String {
        let d = (try? JSONSerialization.data(withJSONObject: [s])) ?? Data("[\"\"]".utf8)
        return (String(data: d, encoding: .utf8) ?? "[\"\"]") + "[0]"
    }
    func speechSynthesizer(_ s: AVSpeechSynthesizer, didFinish u: AVSpeechUtterance) { utteranceEnded(u) }
    func speechSynthesizer(_ s: AVSpeechSynthesizer, didCancel u: AVSpeechUtterance) { utteranceEnded(u) }
    func utteranceEnded(_ u: AVSpeechUtterance) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self, u === self.speakUtt else { return }   // 不是当前这句（被新的一句顶掉的旧句）：不报「念完了」，免得串号
            self.speakUtt = nil; self.spoken()
        }
    }
    func spoken() {
        let t = speakToken.filter { $0.isLetter || $0.isNumber }
        DispatchQueue.main.async { [weak self] in self?.js("window.Voice && Voice.spoken && Voice.spoken('\(t)')") }
    }
    // 说话转文字：只给本机的 Volvox 页面开麦克风。注意录音不一定只在本机：
    // 应用里「按住说话」走 asrStart，把录音实时发到豆包（字节跳动）的语音识别服务；只有页面退回本机 whisper 时才不上传
    // （C4，Info.plist 的麦克风说明也按这个如实写）
    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo,
                 type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        decisionHandler((origin.host == "127.0.0.1" || origin.host == "localhost") && type == .microphone ? .grant : .deny)
    }
    // 把成片 / 图片拖出到剪映、微信、访达：拖的是真文件
    func draggingSession(_ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext) -> NSDragOperation { .copy }
    var window: NSWindow?
    var web: WorkbenchWebView?
    var stream: FSEventStreamRef?
    var pendingDirs = Set<String>()
    var flushTimer: Timer?
    var loadRetry = 0

    var wasOpen: Bool {
        get { UserDefaults.standard.object(forKey: "workbenchOpen") as? Bool ?? true }
        set { UserDefaults.standard.set(newValue, forKey: "workbenchOpen") }
    }

    // MARK: 窗口
    func show() {
        if window == nil { build() }
        NSApp.setActivationPolicy(.regular)
        NSApp.activate(ignoringOtherApps: true)
        window?.makeKeyAndOrderFront(nil)
        wasOpen = true
    }

    func build() {
        let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1440, height: 900),
                         styleMask: [.titled, .closable, .resizable, .miniaturizable, .fullSizeContentView],
                         backing: .buffered, defer: false)
        w.title = "Volvox"
        w.titlebarAppearsTransparent = true
        w.titleVisibility = .hidden
        w.isReleasedWhenClosed = false
        w.minSize = NSSize(width: 980, height: 620)
        w.backgroundColor = NSColor(red: 0.067, green: 0.067, blue: 0.078, alpha: 1)
        w.appearance = NSAppearance(named: .darkAqua)
        w.tabbingMode = .disallowed
        w.delegate = self
        // 红绿灯往下挪，和 44pt 的自绘标题栏居中对齐
        w.setFrameAutosaveName("AgentWorkbench")
        if !w.setFrameUsingName("AgentWorkbench") { w.center() }

        let cfg = WKWebViewConfiguration()
        cfg.userContentController.add(self, name: "workbench")
        // 单独按住 ⌥（左右都行）约 0.3 秒 = 按住说话，松开发送；按住时按了别的键 = 在用组合键，不触发
        NSEvent.addLocalMonitorForEvents(matching: .flagsChanged) { [weak self] e in
            guard let self = self, self.window?.isKeyWindow == true else { return e }
            let mods = e.modifierFlags.intersection(.deviceIndependentFlagsMask).subtracting([.capsLock, .function, .numericPad])
            if (e.keyCode == 58 || e.keyCode == 61) && mods == .option {
                self.optPending?.cancel()
                let w = DispatchWorkItem { [weak self] in
                    guard let self = self else { return }
                    self.optTalking = true
                    self.js("window.Voice && Voice.hotkey && Voice.hotkey(true)")
                }
                self.optPending = w
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.3, execute: w)
            } else if !mods.contains(.option) || mods != .option {
                self.optPending?.cancel(); self.optPending = nil
                if self.optTalking { self.optTalking = false; self.js("window.Voice && Voice.hotkey && Voice.hotkey(false)") }
            }
            return e
        }
        NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] e in
            self?.optPending?.cancel(); self?.optPending = nil   // ⌥ + 别的键：是组合键
            return e
        }
        cfg.mediaTypesRequiringUserActionForPlayback = []
        cfg.preferences.setValue(true, forKey: "developerExtrasEnabled")
        cfg.preferences.isElementFullscreenEnabled = true
        let v = WorkbenchWebView(frame: w.contentView!.bounds, configuration: cfg)
        v.autoresizingMask = [.width, .height]
        v.setValue(false, forKey: "drawsBackground")
        v.uiDelegate = self
        v.navigationDelegate = self
        v.allowsMagnification = false
        w.contentView = v
        web = v
        window = w
        positionLights()
        v.load(URLRequest(url: AppToken.page("/app")))
        // 这次运行第一次建窗口：叠上开机动画（关窗再开不会重建窗口，⌘R 只重载下面的工作台，所以都不会再播）
        bootOverlay = BootOverlay.startIfNeeded(over: v)
        bootOverlay?.onDone = { [weak self] in self?.bootOverlay = nil }
        startWatching()
    }

    func positionLights() {
        guard let w = window else { return }
        for (i, t) in [NSWindow.ButtonType.closeButton, .miniaturizeButton, .zoomButton].enumerated() {
            guard let b = w.standardWindowButton(t), let sv = b.superview else { continue }
            b.setFrameOrigin(NSPoint(x: 16 + CGFloat(i) * 20, y: sv.bounds.height - 30))
        }
    }
    /// 菜单「重新载入」：整页从后台重新拿最新版（看起来不对劲时用）
    @objc func reloadPage() { web?.load(URLRequest(url: AppToken.page("/app"))) }
    func windowDidResize(_ n: Notification) { positionLights(); if webPanel.isOpen { webPanel.layout() } }
    func windowDidEnterFullScreen(_ n: Notification) { js("window.app && app.native('fullscreen', true)") }
    func windowDidExitFullScreen(_ n: Notification) { positionLights(); js("window.app && app.native('fullscreen', false)") }

    func windowWillClose(_ n: Notification) {
        bootOverlay?.teardown()   // 动画没播完就关窗：撤掉，声音一起停
        wasOpen = false
        NSApp.setActivationPolicy(.accessory)   // 关掉大窗口后回到只在菜单栏
    }

    // 后台还没起来（开机时）就隔几秒重试
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        // 被新的加载顶掉（-999）、被导航规则拦下（WebKit 102）都不是后台挂了，不要换成「等后台」页（D3）
        let e = error as NSError
        if (e.domain == NSURLErrorDomain && e.code == NSURLErrorCancelled) || (e.domain == "WebKitErrorDomain" && e.code == 102) { return }
        if let u = e.userInfo[NSURLErrorFailingURLErrorKey] as? URL, u.host != "127.0.0.1" { return }   // 只管自己的页面
        loadRetry += 1
        let html = "<body style='background:#111114;color:#8a8a96;font:14px -apple-system;display:grid;place-items:center;height:100vh;margin:0'>正在等后台启动…（第 \(loadRetry) 次）</body>"
        webView.loadHTMLString(html, baseURL: nil)
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) { webView.load(URLRequest(url: AppToken.page("/app"))) }
    }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if webView.url?.host == "127.0.0.1" { loadRetry = 0; authRetry = 0 }
        if webPanel.isOpen { webPanel.layout() }
    }
    // 8GB 内存吃紧时系统会杀掉网页进程：窗口会变白 / 黑，这里自动重新加载工作台（D3）
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        NSLog("Volvox 工作台网页进程被系统结束，重新加载")
        webView.load(URLRequest(url: AppToken.page("/app")))
    }
    // /app 回 401（cookie 丢了、令牌文件刚生成 / 换过）：重新读令牌再进，最多试几次；还不行就把说明页显示出来（C1）
    var authRetry = 0
    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        if navigationResponse.isForMainFrame, let r = navigationResponse.response as? HTTPURLResponse, r.statusCode == 401,
           r.url?.host == "127.0.0.1", ["/app", "/app.html"].contains(r.url?.path ?? ""), authRetry < 5 {
            authRetry += 1
            AppToken.reset()
            decisionHandler(.cancel)
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { webView.load(URLRequest(url: AppToken.page("/app"))) }
            return
        }
        decisionHandler(.allow)
    }

    // 网页里 target=_blank 的链接交给默认浏览器
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url { openWeb(url, external: navigationAction.modifierFlags.contains(.command)) }
        return nil
    }
    // 只允许停留在工作台页面里；别的地址交给系统打开
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { return decisionHandler(.cancel) }
        // 这是应用不是浏览器：「后退 / 前进」（鼠标侧键、手势、误触）一律不走，不然会退回之前加载过的旧页面（旧版本）
        if action.navigationType == .backForward { return decisionHandler(.cancel) }
        if url.host == "127.0.0.1" || url.scheme == "about" || action.targetFrame?.isMainFrame == false {
            return decisionHandler(.allow)
        }
        openWeb(url, external: action.modifierFlags.contains(.command))
        decisionHandler(.cancel)
    }

    /// 是不是工作台登记的项目文件夹（某个项目根下面一层，或「额外项目」）
    static func isProject(_ real: String) -> Bool {
        let cfgURL = URL(fileURLWithPath: NSHomeDirectory() + "/Library/Application Support/Volvox/workspace.json")
        guard let data = try? Data(contentsOf: cfgURL),
              let cfg = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return false }
        let norm = { (p: String) -> String in URL(fileURLWithPath: (p as NSString).expandingTildeInPath).resolvingSymlinksInPath().path }
        let extras = (cfg["extra_projects"] as? [String] ?? []).map(norm)
        if extras.contains(real) { return true }
        let parent = (real as NSString).deletingLastPathComponent
        return (cfg["roots"] as? [String] ?? []).map(norm).contains(parent)
    }

    // MARK: 网页 → 本机
    func userContentController(_ uc: WKUserContentController, didReceive message: WKScriptMessage) {
        // 只收工作台主页面（127.0.0.1:8790 的主框架）发来的消息：页面里嵌的预览 / 子框架、别的端口一律不理
        let origin = message.frameInfo.securityOrigin
        guard message.frameInfo.isMainFrame, message.webView === web,
              origin.host == "127.0.0.1", origin.port == 8790, origin.protocol == "http" else { return }
        guard let d = message.body as? [String: Any], let a = d["action"] as? String else { return }
        let path = d["path"] as? String ?? ""
        switch a {
        case "speak":
            speakUtt = nil   // 先放掉旧句：它被打断的「取消」回调不能算成新这句念完了
            synth.stopSpeaking(at: .immediate); voicePlayer?.stop(); voicePlayer = nil
            speakToken = d["token"] as? String ?? ""
            speakData = d
            let tok = speakToken, text = d["text"] as? String ?? "", agent = d["agent"] as? String ?? ""
            // 先要角色的豆包声音；合成不了再用系统声音
            var c = URLComponents(string: "http://127.0.0.1:8790/api/ws/voice/tts")!
            c.queryItems = [URLQueryItem(name: "text", value: text), URLQueryItem(name: "agent", value: agent)]
            c.percentEncodedQuery = c.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
            var req = URLRequest(url: c.url!)
            req.timeoutInterval = 25
            AppToken.header(&req)
            URLSession.shared.dataTask(with: req) { [weak self] data, resp, _ in
                DispatchQueue.main.async {
                    guard let self = self, self.speakToken == tok else { return }
                    if (resp as? HTTPURLResponse)?.statusCode == 403 { AppToken.reset() }
                    if let data = data, (resp as? HTTPURLResponse)?.statusCode == 200, let p = try? AVAudioPlayer(data: data) {
                        self.voicePlayer = p; p.delegate = self
                        if p.play() { return }
                        self.voicePlayer = nil   // 放不出来：别让它之后的回调再算一次「念完」
                    }
                    self.systemSpeak(d)
                }
            }.resume()
        case "speakStop":
            synth.stopSpeaking(at: .immediate)
            if voicePlayer != nil { voicePlayer?.stop(); voicePlayer = nil; spoken() }
        case "speakSystem":
            systemSpeak(d)
        case "asr":
            asrStart(token: d["token"] as? String ?? "", convo: (d["mode"] as? String) == "convo")
        case "asrStop":
            asrStop()
        case "asrLog":
            asrLog("page " + String((d["msg"] as? String ?? "").prefix(200)))
        case "noDrag":
            if let rects = d["rects"] as? [[Double]] {
                web?.noDrag = rects.compactMap { $0.count == 4 ? NSRect(x: $0[0], y: $0[1], width: $0[2], height: $0[3]) : nil }
            }
            if let h = d["height"] as? Double { web?.dragHeight = CGFloat(h) }
        case "reveal":
            if FileManager.default.fileExists(atPath: path) {
                NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
            }
        case "dragOut":
            // 网页里按住「拖出」把手：用当前这次鼠标按下开始一次系统拖拽
            let paths = (d["paths"] as? [String] ?? [path]).filter { !$0.isEmpty && FileManager.default.fileExists(atPath: $0) }
            guard let wv = web, !paths.isEmpty, let ev = NSApp.currentEvent, [.leftMouseDown, .leftMouseDragged].contains(ev.type) else { return }
            let at = wv.convert(ev.locationInWindow, from: nil)
            let items: [NSDraggingItem] = paths.enumerated().map { i, p in
                let it = NSDraggingItem(pasteboardWriter: URL(fileURLWithPath: p) as NSURL)
                let icon = NSWorkspace.shared.icon(forFile: p); icon.size = NSSize(width: 48, height: 48)
                it.setDraggingFrame(NSRect(x: at.x - 24 + CGFloat(i * 6), y: at.y - 24 - CGFloat(i * 6), width: 48, height: 48), contents: icon)
                return it
            }
            wv.beginDraggingSession(with: items, event: ev, source: self)
        case "trash":
            // 删除项目：移到废纸篓（能「放回原处」），只接受外置盘 / 家目录里足够深的文件夹
            // 规范化（去掉 .. 和软链接）后再判断；必须是工作台登记过的项目文件夹本身；最后再弹一次系统确认框
            let url = URL(fileURLWithPath: path).standardizedFileURL
            let real = url.resolvingSymlinksInPath().path
            var isLink = false
            if let v = try? url.resourceValues(forKeys: [.isSymbolicLinkKey]) { isLink = v.isSymbolicLink ?? false }
            var ok = !isLink && real == url.path
                && (real.hasPrefix("/Volumes/") || real.hasPrefix(NSHomeDirectory() + "/")) && real.split(separator: "/").count >= 3
                && Workbench.isProject(real)
            var err = ok ? "" : "这个位置不能删"
            if ok {
                let al = NSAlert()
                al.messageText = "把「\(url.lastPathComponent)」移到废纸篓？"
                al.informativeText = real + "\n\n可以在废纸篓里「放回原处」。"
                al.addButton(withTitle: "移到废纸篓"); al.addButton(withTitle: "取消")
                al.alertStyle = .warning
                if al.runModal() != .alertFirstButtonReturn { ok = false; err = "已取消" }
            }
            if ok {
                // 删的必须就是上面校验过、确认框里给你看的那个路径（规范化后的 real），不再用页面传来的原始 path（C9）；
                // 确认框开着时它若被换成软链接，就不删
                let target = URL(fileURLWithPath: real)
                let nowLink = (try? target.resourceValues(forKeys: [.isSymbolicLinkKey]))?.isSymbolicLink ?? false
                if nowLink || target.resolvingSymlinksInPath().path != real { ok = false; err = "这个位置不能删" }
                else { do { try FileManager.default.trashItem(at: target, resultingItemURL: nil) } catch { err = error.localizedDescription } }
            }
            js("window.app && app.native('trashed', \(jsonString(["path": path, "ok": err.isEmpty, "error": err])))")
        case "openExternal":
            guard FileManager.default.fileExists(atPath: path) else { break }
            if Workbench.isRunnable(path) {
                NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])   // 会直接运行的东西：只在访达里选中，由你自己决定开不开（C2）
            } else {
                NSWorkspace.shared.open(URL(fileURLWithPath: path))
            }
        case "openWeb":
            if let s = d["url"] as? String, let u = URL(string: s) { openWeb(u, external: d["external"] as? Bool ?? false) }
        case "openURL":
            if let s = d["url"] as? String, let u = URL(string: s), ["http", "https", "grokbot", "x-apple.systempreferences"].contains(u.scheme?.lowercased() ?? "") {   // grokbot:// 只用来打开 Grok Bot 应用；协议名不分大小写
                NSWorkspace.shared.open(u)
            }
        case "badge":
            let n = d["count"] as? Int ?? 0
            NSApp.dockTile.badgeLabel = n > 0 ? "\(n)" : nil
        case "attention":
            if !(NSApp.isActive) { NSApp.requestUserAttention(.informationalRequest) }
        case "copy":
            if let t = d["text"] as? String {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(t, forType: .string)
            }
        case "theme":
            let light = (d["mode"] as? String) == "light"
            window?.appearance = NSAppearance(named: light ? .aqua : .darkAqua)
            window?.backgroundColor = light ? NSColor(red: 0.925, green: 0.937, blue: 0.96, alpha: 1)
                                            : NSColor(red: 0.067, green: 0.067, blue: 0.078, alpha: 1)
        case "notify":
            // Codex / Gemini 等你、跑完了：应用不在前台时发系统通知（点通知回到工作台）
            guard !NSApp.isActive else { break }
            let c = UNMutableNotificationContent()
            c.title = d["title"] as? String ?? "Volvox"
            c.body = d["body"] as? String ?? ""
            c.sound = .default
            UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "wb-\(d["id"] as? String ?? "")-\(Date().timeIntervalSince1970)", content: c, trigger: nil))
        case "pickFolder":
            // 「添加已有文件夹」：用系统的选文件夹窗口
            let panel = NSOpenPanel()
            panel.canChooseDirectories = true
            panel.canChooseFiles = false
            panel.allowsMultipleSelection = false
            // purpose = "root"：首次引导 / 设置里选「项目总文件夹」（里面每个子文件夹是一个项目）
            let isRoot = (d["purpose"] as? String) == "root"
            panel.prompt = isRoot ? L("用这个文件夹") : L("添加为项目")
            panel.message = isRoot ? L("选一个放项目的总文件夹：里面的每个子文件夹都会是一个项目") : L("选一个文件夹，它会作为一个项目出现在工作台里")
            panel.canCreateDirectories = true
            if let w = window {
                panel.beginSheetModal(for: w) { [weak self] r in
                    if r == .OK, let url = panel.url { self?.js("window.app && app.native(\(jsonString(isRoot ? "rootPicked" : "folderPicked")), \(jsonString(url.path)))") }
                }
            }
        case "booted":   // 工作台页面 boot() 跑完：开机动画可以往下播了
            bootOverlay?.mainBooted()
        case "lang":
            let l = (d["lang"] as? String) == "en" ? "en" : "zh"
            if l != menuLang { menuLang = l; buildMainMenu(self, target: self) }
        case "title":
            window?.title = d["text"] as? String ?? "Volvox"
        default: break
        }
    }

    func js(_ code: String) { web?.evaluateJavaScript(code, completionHandler: nil) }

    /// 从访达打开的文件：网页还没加载好就过一会儿再试（刚启动时）
    func openPath(_ path: String, tries: Int = 0) {
        if tries == 0 { NSLog("AgentBar openPath %@", path) }
        show()
        window?.orderFrontRegardless()
        if #available(macOS 14.0, *) { NSApp.activate() }
        NSRunningApplication.current.activate(options: [.activateAllWindows])
        let code = "(window.app && window.S && S.projects && S.projects.length) ? (app.native('openPath', \(jsonString(path))), true) : false"
        web?.evaluateJavaScript(code) { [weak self] r, _ in
            if (r as? Bool) != true && tries < 30 {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { self?.openPath(path, tries: tries + 1) }
            }
        }
        if web == nil && tries < 30 {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in self?.openPath(path, tries: tries + 1) }
        }
    }

    // MARK: 菜单命令 → 网页
    @objc func command(_ sender: NSMenuItem) {
        guard let c = sender.representedObject as? String else { return }
        if window == nil || !(window!.isVisible) { show() }
        js("window.app && app.command(\(jsonString(c)))")
    }

    // MARK: 文件变动（FSEvents，外置盘也能用）→ 后台重扫那几个文件夹 + 通知网页刷新
    func roots() -> [String] {
        let cfg = RUNTIME.appendingPathComponent("workspace.json")
        if let data = try? Data(contentsOf: cfg),
           let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let r = obj["roots"] as? [String], !r.isEmpty {
            return r
        }
        return []   // 还没选项目文件夹（首次引导里选）：startWatching 隔一分钟再看
    }

    // 每个根目录单独看在不在：外接盘晚挂载 / 拔掉、在设置里新增或删掉根目录，都会重建监听（D1）。
    // 触发时机：磁盘挂载 / 卸载通知（立刻），加上每 30 秒看一眼 workspace.json 里的根目录和它们在不在（读一个小文件，很轻）
    var watching: [String] = []
    var watchTimer: Timer?
    func startWatching() {
        if watchTimer == nil {
            let nc = NSWorkspace.shared.notificationCenter
            for n in [NSWorkspace.didMountNotification, NSWorkspace.didUnmountNotification] {
                nc.addObserver(forName: n, object: nil, queue: .main) { [weak self] _ in
                    // 刚挂上时目录可能还没准备好：马上看一次，2 秒后再看一次
                    self?.refreshWatching()
                    DispatchQueue.main.asyncAfter(deadline: .now() + 2) { self?.refreshWatching() }
                }
            }
            let t = Timer.scheduledTimer(withTimeInterval: 30, repeats: true) { [weak self] _ in self?.refreshWatching() }
            t.tolerance = 10
            watchTimer = t
        }
        refreshWatching()
    }

    /// 要监听的根目录变了（配置改了，或某个盘挂上 / 拔掉）才重建；没变什么都不做
    func refreshWatching() {
        let paths = Array(Set(roots().map { ($0 as NSString).expandingTildeInPath }.filter { FileManager.default.fileExists(atPath: $0) })).sorted()
        guard paths != watching || (stream == nil && !paths.isEmpty) else { return }
        if let s = stream {
            FSEventStreamStop(s); FSEventStreamInvalidate(s); FSEventStreamRelease(s)
            stream = nil
        }
        watching = paths
        guard !paths.isEmpty else { return }   // 一个都不在（还没选项目文件夹 / 外接盘都没挂上）：等挂载通知或下一轮
        NSLog("Volvox 文件监听：%@", paths.joined(separator: " , "))
        var ctx = FSEventStreamContext(version: 0, info: Unmanaged.passUnretained(self).toOpaque(),
                                       retain: nil, release: nil, copyDescription: nil)
        let cb: FSEventStreamCallback = { _, info, n, paths, _, _ in
            guard let info = info else { return }
            let me = Unmanaged<Workbench>.fromOpaque(info).takeUnretainedValue()
            let arr = Unmanaged<CFArray>.fromOpaque(paths).takeUnretainedValue() as? [String] ?? []
            me.collect(Array(arr.prefix(n)))
        }
        stream = FSEventStreamCreate(nil, cb, &ctx, paths as CFArray,
                                     FSEventStreamEventId(kFSEventStreamEventIdSinceNow), 1.0,
                                     FSEventStreamCreateFlags(kFSEventStreamCreateFlagUseCFTypes))   // 路径用 CFArray 传，回调里才能按 CFArray 读
        if let s = stream {
            FSEventStreamSetDispatchQueue(s, DispatchQueue.main)
            FSEventStreamStart(s)
        }
    }

    func collect(_ dirs: [String]) {
        let skip = ["/node_modules/", "/.git/", "/__pycache__/", "/.cache/", "/.next/"]
        for d in dirs where !skip.contains(where: { d.contains($0) }) {
            pendingDirs.insert(d.hasSuffix("/") ? String(d.dropLast()) : d)
        }
        flushTimer?.invalidate()
        flushTimer = Timer.scheduledTimer(withTimeInterval: 0.8, repeats: false) { [weak self] _ in self?.flush() }
    }

    func flush() {
        let dirs = Array(pendingDirs.prefix(200))
        pendingDirs.removeAll()
        guard !dirs.isEmpty else { return }
        if AppToken.get() != nil {   // 令牌统一走 AppToken（有缓存；后台说不对就清掉下次重读）
            var req = URLRequest(url: URL(string: "http://127.0.0.1:8790/api/ws/rescan")!)
            req.httpMethod = "POST"
            AppToken.header(&req)
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try? JSONSerialization.data(withJSONObject: ["dirs": dirs])
            URLSession.shared.dataTask(with: req) { _, resp, _ in
                if (resp as? HTTPURLResponse)?.statusCode == 403 { AppToken.reset() }
            }.resume()
        }
        js("window.app && app.native('fsChanged', \(jsonString(dirs)))")
    }
}

func jsonString(_ v: Any) -> String {
    if let s = v as? String, let d = try? JSONSerialization.data(withJSONObject: [s]),
       let t = String(data: d, encoding: .utf8) { return String(t.dropFirst().dropLast()) }
    if let d = try? JSONSerialization.data(withJSONObject: v), let t = String(data: d, encoding: .utf8) { return t }
    return "null"
}

/// 菜单语言：网页启动时 / 切语言时告诉原生层（native('lang')），英文下菜单也换成英文
var menuLang = "zh"
let MENU_EN: [String: String] = [
    "关于 Volvox": "About Volvox", "隐藏": "Hide Volvox", "退出 Volvox": "Quit Volvox",
    "文件": "File", "新建 Claude 终端": "New Claude Terminal", "新建 Codex 终端": "New Codex Terminal", "新建 Gemini 终端": "New Gemini Terminal",
    "新建普通终端": "New Shell", "保存": "Save", "新建项目…": "New Project…", "派个新任务…": "New Task…", "快速打开文件…": "Quick Open…",
    "在访达中显示": "Reveal in Finder", "关闭格子": "Close Pane",
    "编辑": "Edit", "撤销": "Undo", "重做": "Redo", "剪切": "Cut", "拷贝": "Copy", "粘贴": "Paste", "全选": "Select All", "查找": "Find",
    "视图": "View", "工作台": "Workbench", "全部任务": "All Tasks", "额度": "Quota", "左右分格": "Split Right", "上下分格": "Split Down",
    "放大当前格子": "Zoom Pane", "下一个格子": "Next Pane", "上一个格子": "Previous Pane", "显示/隐藏侧栏": "Toggle Sidebar",
    "切换浅色 / 深色": "Toggle Light / Dark", "语言：中文 / English": "Language: 中文 / English", "主题…": "Themes…",
    "演示模式（录屏用）": "Demo Mode (for recording)", "重新载入": "Reload", "新建 Grok Build 终端": "New Grok Build Terminal", "用这个文件夹": "Use This Folder", "添加为项目": "Add as Project", "选一个放项目的总文件夹：里面的每个子文件夹都会是一个项目": "Choose a folder for your projects: each subfolder becomes a project", "选一个文件夹，它会作为一个项目出现在工作台里": "Choose a folder to add as a project", "设置…": "Settings…", "新手引导…": "Getting Started…", "放大字号": "Bigger Text", "缩小字号": "Smaller Text", "默认字号": "Default Text Size", "进入全屏": "Enter Full Screen",
    "项目": "Project", "切换项目…": "Switch Project…", "下一个项目": "Next Project", "上一个项目": "Previous Project",
    "窗口": "Window", "最小化": "Minimize", "缩放": "Zoom",
]
func L(_ zh: String) -> String { menuLang == "en" ? (MENU_EN[zh] ?? zh) : zh }

/// 主菜单：快捷键交给网页处理（app.command(名字)）
func buildMainMenu(_ wb: Workbench, target: AnyObject) {
    let main = NSMenu()
    func item(_ title: String, _ cmd: String, _ key: String, _ mods: NSEvent.ModifierFlags = .command) -> NSMenuItem {
        let mi = NSMenuItem(title: title, action: #selector(Workbench.command(_:)), keyEquivalent: key)
        mi.keyEquivalentModifierMask = mods
        mi.representedObject = cmd
        mi.target = wb
        return mi
    }
    let appMenu = NSMenu()
    appMenu.addItem(withTitle: L("关于 Volvox"), action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
    appMenu.addItem(.separator())
    appMenu.addItem(withTitle: L("隐藏"), action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
    appMenu.addItem(.separator())
    let q = NSMenuItem(title: L("退出 Volvox"), action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    appMenu.addItem(q)
    let appItem = NSMenuItem(); appItem.submenu = appMenu; main.addItem(appItem)

    let file = NSMenu(title: L("文件"))
    file.addItem(item(L("新建 Claude 终端"), "new-claude", "t"))
    file.addItem(item(L("新建 Codex 终端"), "new-codex", "t", [.command, .shift]))
    file.addItem(item(L("新建 Gemini 终端"), "new-gemini", "g", [.command, .shift]))
    file.addItem(item(L("新建 Grok Build 终端"), "new-grokbuild", "", []))
    file.addItem(item(L("新建普通终端"), "new-shell", "n", [.command, .option]))
    file.addItem(.separator())
    file.addItem(item(L("保存"), "save", "s"))
    file.addItem(item(L("新建项目…"), "new-project", "n", [.command, .shift]))
    file.addItem(item(L("派个新任务…"), "dispatch", "l"))
    file.addItem(item(L("快速打开文件…"), "quick-open", "p"))
    file.addItem(item(L("在访达中显示"), "reveal", "r", [.command, .shift]))
    file.addItem(.separator())
    file.addItem(item(L("关闭格子"), "close-pane", "w"))
    let fileItem = NSMenuItem(); fileItem.submenu = file; main.addItem(fileItem)

    let edit = NSMenu(title: L("编辑"))
    edit.addItem(withTitle: L("撤销"), action: Selector(("undo:")), keyEquivalent: "z")
    edit.addItem(withTitle: L("重做"), action: Selector(("redo:")), keyEquivalent: "Z")
    edit.addItem(.separator())
    edit.addItem(withTitle: L("剪切"), action: #selector(NSText.cut(_:)), keyEquivalent: "x")
    edit.addItem(withTitle: L("拷贝"), action: #selector(NSText.copy(_:)), keyEquivalent: "c")
    edit.addItem(withTitle: L("粘贴"), action: #selector(NSText.paste(_:)), keyEquivalent: "v")
    edit.addItem(withTitle: L("全选"), action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
    edit.addItem(.separator())
    edit.addItem(item(L("查找"), "find", "f"))
    let editItem = NSMenuItem(); editItem.submenu = edit; main.addItem(editItem)

    let view = NSMenu(title: L("视图"))
    view.addItem(item(L("工作台"), "mode-work", "1"))
    view.addItem(item(L("全部任务"), "mode-tasks", "2"))
    view.addItem(item(L("额度"), "mode-quota", "3"))
    view.addItem(item(L("工具箱"), "mode-toolbox", "4"))
    view.addItem(item(L("热榜"), "mode-hot", "5"))
    view.addItem(.separator())
    view.addItem(item(L("左右分格"), "split-right", "d"))
    view.addItem(item(L("上下分格"), "split-down", "d", [.command, .shift]))
    view.addItem(item(L("放大当前格子"), "zoom-pane", "\r", [.command, .shift]))
    view.addItem(item(L("下一个格子"), "next-pane", "]"))
    view.addItem(item(L("上一个格子"), "prev-pane", "["))
    view.addItem(.separator())
    view.addItem(item(L("显示/隐藏侧栏"), "toggle-side", "b"))
    view.addItem(item(L("切换浅色 / 深色"), "toggle-theme", "l", [.command, .shift]))
    view.addItem(item(L("语言：中文 / English"), "toggle-lang", "e", [.command, .shift]))
    view.addItem(item(L("主题…"), "pick-theme", "t", [.command, .option]))
    view.addItem(item(L("演示模式（录屏用）"), "demo", "h", [.command, .shift]))
    view.addItem(NSMenuItem.separator())
    view.addItem(item(L("设置…"), "settings", ","))
    view.addItem(item(L("新手引导…"), "onboarding", ""))
    let rl = NSMenuItem(title: L("重新载入"), action: #selector(Workbench.reloadPage), keyEquivalent: "r"); rl.target = wb; view.addItem(rl)
    view.addItem(.separator())
    view.addItem(item(L("放大字号"), "font-up", "="))
    view.addItem(item(L("缩小字号"), "font-down", "-"))
    view.addItem(item(L("默认字号"), "font-reset", "0"))
    view.addItem(.separator())
    let fs = NSMenuItem(title: L("进入全屏"), action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f")
    fs.keyEquivalentModifierMask = [.command, .control]
    view.addItem(fs)
    let viewItem = NSMenuItem(); viewItem.submenu = view; main.addItem(viewItem)

    let proj = NSMenu(title: L("项目"))
    proj.addItem(item(L("切换项目…"), "switch-project", "k"))
    proj.addItem(item(L("下一个项目"), "next-project", "]", [.command, .shift]))
    proj.addItem(item(L("上一个项目"), "prev-project", "[", [.command, .shift]))
    let projItem = NSMenuItem(); projItem.submenu = proj; main.addItem(projItem)

    let win = NSMenu(title: L("窗口"))
    win.addItem(withTitle: L("最小化"), action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
    win.addItem(withTitle: L("缩放"), action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
    let winItem = NSMenuItem(); winItem.submenu = win; main.addItem(winItem)
    NSApp.windowsMenu = win
    NSApp.mainMenu = main
}

// ---------- 网页侧栏：对话里点网页链接，在 Volvox 窗口右边打开（不跳到 Chrome）；Volvox 的内容让出右边这块 ----------
final class WebPanel: NSPanel { override var canBecomeKey: Bool { true } }

final class WebPanelController: NSObject, WKNavigationDelegate, WKUIDelegate {
    var panel: WebPanel?
    var web: WKWebView!
    let titleLabel = NSTextField(labelWithString: "")
    var back: NSButton!, fwd: NSButton!
    weak var parent: NSWindow?
    var onWidth: ((CGFloat) -> Void)?
    var isOpen: Bool { panel?.isVisible == true }
    let bg = NSColor(calibratedRed: 0.016, green: 0.04, blue: 0.086, alpha: 1)

    func width(for f: NSRect) -> CGFloat { min(max(f.width * 0.40, 420), 820) }

    func build() {
        let p = WebPanel(contentRect: NSRect(x: 0, y: 0, width: 600, height: 800), styleMask: [.borderless], backing: .buffered, defer: false)
        p.hasShadow = true
        p.appearance = NSAppearance(named: .darkAqua)   // 深色：按钮在深色底上看得清
        p.backgroundColor = bg
        p.isMovable = false
        let root = NSView(frame: NSRect(x: 0, y: 0, width: 600, height: 800))
        root.wantsLayer = true
        root.layer?.backgroundColor = bg.cgColor
        let barH: CGFloat = 40
        let bar = NSStackView(frame: NSRect(x: 0, y: 800 - barH, width: 600, height: barH))
        bar.orientation = .horizontal
        bar.spacing = 6
        bar.edgeInsets = NSEdgeInsets(top: 0, left: 12, bottom: 0, right: 10)
        bar.autoresizingMask = [.width, .minYMargin]
        func btn(_ t: String, _ tip: String, _ sel: Selector) -> NSButton {
            let b = NSButton(title: t, target: self, action: sel)
            b.bezelStyle = .texturedRounded
            b.toolTip = tip
            return b
        }
        back = btn("‹", "后退", #selector(goBack))
        fwd = btn("›", "前进", #selector(goFwd))
        let reload = btn("↻", "刷新", #selector(doReload))
        let ext = btn("在浏览器打开", "用默认浏览器打开这个网页", #selector(openExt))
        let close = btn("✕", "关掉网页侧栏", #selector(doClose))
        titleLabel.textColor = NSColor(white: 0.86, alpha: 1)
        titleLabel.font = .systemFont(ofSize: 12, weight: .medium)
        titleLabel.lineBreakMode = .byTruncatingTail
        titleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        titleLabel.setContentHuggingPriority(.defaultLow, for: .horizontal)
        for v in [back!, fwd!, reload, titleLabel, ext, close] as [NSView] { bar.addArrangedSubview(v) }
        let line = NSView(frame: NSRect(x: 0, y: 0, width: 1, height: 800))
        line.wantsLayer = true
        line.layer?.backgroundColor = NSColor(calibratedRed: 0.435, green: 0.906, blue: 1, alpha: 0.35).cgColor
        line.autoresizingMask = [.height]
        let cfg = WKWebViewConfiguration()
        web = WKWebView(frame: NSRect(x: 1, y: 0, width: 599, height: 800 - barH), configuration: cfg)
        web.autoresizingMask = [.width, .height]
        web.navigationDelegate = self
        web.uiDelegate = self
        web.allowsBackForwardNavigationGestures = true
        web.customUserAgent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15"
        root.addSubview(web)
        root.addSubview(bar)
        root.addSubview(line)
        p.contentView = root
        panel = p
    }

    func show(_ url: URL, parent w: NSWindow) {
        if panel == nil { build() }
        parent = w
        layout()
        if panel!.parent == nil { w.addChildWindow(panel!, ordered: .above) }
        panel!.orderFront(nil)
        titleLabel.stringValue = url.host ?? url.absoluteString
        web.load(URLRequest(url: url))
    }

    func layout() {
        guard let p = panel, let w = parent, p.isVisible || p.parent != nil else { return }
        let f = w.frame, wd = width(for: f)
        p.setFrame(NSRect(x: f.maxX - wd, y: f.minY, width: wd, height: f.height), display: true)
        onWidth?(wd)
    }

    func refresh() {
        back?.isEnabled = web?.canGoBack ?? false
        fwd?.isEnabled = web?.canGoForward ?? false
        if let t = web?.title, !t.isEmpty { titleLabel.stringValue = t } else if let h = web?.url?.host { titleLabel.stringValue = h }
    }

    @objc func goBack() { web.goBack() }
    @objc func goFwd() { web.goForward() }
    @objc func doReload() { web.reload() }
    // 只把 http / https 网页交给默认浏览器；侧栏里万一停在别的协议（file:// 之类）不交给系统打开（C2）
    @objc func openExt() { if let u = web.url, ["http", "https"].contains(u.scheme?.lowercased() ?? "") { NSWorkspace.shared.open(u) } }
    @objc func doClose() {
        if let p = panel { parent?.removeChildWindow(p); p.orderOut(nil) }
        web?.load(URLRequest(url: URL(string: "about:blank")!))
        onWidth?(0)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { refresh() }
    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) { refresh() }
    // 网页里 target=_blank 的链接：在侧栏里接着打开
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        webView.load(navigationAction.request)
        return nil
    }
}
