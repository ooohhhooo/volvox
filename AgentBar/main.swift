// AgentBar：菜单栏显示四家 Agent 的额度和任务；有事时发系统通知 + 语音提醒。
// 数据来自本机后台 http://127.0.0.1:8790/api/state（monitor.py）。
import AppKit
import AVFoundation
import UserNotifications
import WebKit

let API = URL(string: "http://127.0.0.1:8790")!
let APPS = ["claude", "codex", "gemini", "grokbuild", "grok", "chatcut", "google"]
let NAME = ["claude": "Claude Code", "codex": "Codex", "gemini": "Gemini", "grok": "Grok Bot", "grokbuild": "Grok Build", "chatcut": "ChatCut", "google": "Gemini 生图 / Flow", "doubao": "豆包语音"]
let STATUS = ["approval": "等你审批", "waiting": "等你回复", "failed": "出错了", "running": "进行中",
              "completed": "本轮结束", "interrupted": "被中断", "open": "会话开着", "idle": "空闲"]

struct Win: Decodable { let name: String; let label: String?; let used: Double; let resets: Double? }
struct Quota: Decodable { let windows: [Win]; let updated: Double; let source: String?; let extra: [String: String]? }
struct Task: Decodable { let app: String; let id: String; let title: String?; let status: String; let updated: Double; let doing: String? }
struct Event: Decodable { let id: Int; let app: String; let kind: String; let text: String; let silent: Bool? }
struct State: Decodable { let tasks: [Task]; let quota: [String: Quota?]; let events: [Event]; let health: [String: String]? }

final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate, NSPopoverDelegate, UNUserNotificationCenterDelegate, WKUIDelegate, WKNavigationDelegate, WKScriptMessageHandler, AVAudioPlayerDelegate, AVSpeechSynthesizerDelegate {
    // 语音提醒：先用角色的豆包声音（后台合成 mp3），不行再用系统声音；一条念完再念下一条
    // 队列有上限：只留最近 SAY_MAX 条，排队超过 SAY_STALE 秒的不念了（事件一多，提醒不会拖到几分钟后才念）（D4）
    let SAY_MAX = 4
    let SAY_STALE: TimeInterval = 90
    var sayPlayer: AVAudioPlayer?
    var sayUtt: AVSpeechUtterance?
    var sayText = ""
    var sayGen = 0            // 每念一条加一：迟到的回调 / 看门狗对不上号就不理
    var sayQueue: [(String, String, Date)] = []
    var saying = false
    func sayEvent(_ text: String, agent: String) {
        sayQueue.append((text, agent, Date()))
        if sayQueue.count > SAY_MAX { sayQueue.removeFirst(sayQueue.count - SAY_MAX) }
        if !saying { nextSay() }
    }
    func nextSay() {
        sayGen += 1
        let gen = sayGen
        sayPlayer = nil; sayUtt = nil
        sayQueue.removeAll { Date().timeIntervalSince($0.2) > SAY_STALE }
        guard !sayQueue.isEmpty else { saying = false; return }
        saying = true
        let (text, agent, _) = sayQueue.removeFirst()
        sayText = text
        // 看门狗：合成最多等 25 秒 + 念的时间；到点还没念完（坏音频、系统声音没回调）就跳过这条，后面的照常念
        DispatchQueue.main.asyncAfter(deadline: .now() + 40 + Double(text.count) * 0.4) { [weak self] in
            guard let self = self, self.sayGen == gen else { return }
            self.sayPlayer?.stop()
            if self.sayUtt != nil { self.sayUtt = nil; self.speech.stopSpeaking(at: .immediate) }
            self.nextSay()
        }
        var c = URLComponents(url: API.appendingPathComponent("api/ws/voice/tts"), resolvingAgainstBaseURL: false)!
        c.queryItems = [URLQueryItem(name: "text", value: text), URLQueryItem(name: "agent", value: agent)]
        c.percentEncodedQuery = c.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        var req = URLRequest(url: c.url!)
        req.timeoutInterval = 25
        AppToken.header(&req)
        URLSession.shared.dataTask(with: req) { data, resp, _ in
            DispatchQueue.main.async {
                guard self.sayGen == gen else { return }
                if (resp as? HTTPURLResponse)?.statusCode == 403 { AppToken.reset() }
                if let data = data, (resp as? HTTPURLResponse)?.statusCode == 200, let p = try? AVAudioPlayer(data: data) {
                    self.sayPlayer = p; p.delegate = self
                    if !p.play() { self.sayPlayer = nil; self.systemSay(text) }
                } else { self.systemSay(text) }
            }
        }.resume()
    }
    // 播放 / 朗读的回调常在后台音频线程来：一律切回主线程再碰 sayQueue / sayGen 这些状态（只在主线程读写，不用加锁）
    func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self, player === self.sayPlayer else { return }
            self.nextSay()
        }
    }
    // 音频解码出错不会有「播完」回调：改用系统声音念这一条，不卡住后面的（D4）
    func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: Error?) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self, player === self.sayPlayer else { return }
            self.sayPlayer = nil
            self.systemSay(self.sayText)
        }
    }
    func speechSynthesizer(_ s: AVSpeechSynthesizer, didFinish u: AVSpeechUtterance) {
        DispatchQueue.main.async { [weak self] in if let self = self, u === self.sayUtt { self.nextSay() } }
    }
    func speechSynthesizer(_ s: AVSpeechSynthesizer, didCancel u: AVSpeechUtterance) {
        DispatchQueue.main.async { [weak self] in if let self = self, u === self.sayUtt { self.nextSay() } }
    }
    func systemSay(_ text: String) {
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { nextSay(); return }
        let u = AVSpeechUtterance(string: text)
        sayUtt = u
        var rate: Float = 1
        if let d = try? Data(contentsOf: URL(fileURLWithPath: NSHomeDirectory() + "/Library/Application Support/Volvox/voice.json")),
           let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any] { rate = Float(j["rate"] as? Double ?? 1) }
        u.voice = AVSpeechSynthesisVoice.speechVoices().filter { $0.language == "zh-CN" }.sorted { $0.quality.rawValue > $1.quality.rawValue }.first
            ?? AVSpeechSynthesisVoice(language: "zh-CN")
        u.rate = max(AVSpeechUtteranceMinimumSpeechRate, min(AVSpeechUtteranceMaximumSpeechRate, AVSpeechUtteranceDefaultSpeechRate * rate))
        speech.delegate = self
        speech.speak(u)
    }
    // 左键：弹出 CodexBar 风格的面板（网页 /popover）；右键：原来的文字菜单（备用）
    let popover = NSPopover()
    var popWeb: WKWebView?          // 第一次点开才建（B11）；关着超过 POP_IDLE 秒就释放，下次点开再建
    var popNeedsLoad = true         // 还没加载成功 / 网页进程被系统杀了：下次点开时重新加载
    var popRelease: DispatchWorkItem?
    var popReauthAt = Date.distantPast
    let POP_IDLE: TimeInterval = 600

    func setupPopover() {
        popover.contentSize = NSSize(width: 360, height: 560)
        popover.behavior = .transient
        popover.appearance = NSAppearance(named: .darkAqua)
        popover.delegate = self
    }
    func popURL() -> URL { AppToken.page("/popover", [URLQueryItem(name: "voice", value: voiceOn ? "1" : "0")]) }
    func ensurePopWeb() -> WKWebView {
        if let w = popWeb { return w }
        let cfg = WKWebViewConfiguration()
        cfg.userContentController.add(self, name: "agentbar")
        let w = WKWebView(frame: NSRect(x: 0, y: 0, width: 360, height: 560), configuration: cfg)
        w.setValue(false, forKey: "drawsBackground")
        w.uiDelegate = self
        w.navigationDelegate = self
        let vc = NSViewController()
        vc.view = w
        popover.contentViewController = vc
        popWeb = w
        popNeedsLoad = true
        return w
    }
    /// 关着很久了：把弹窗的网页（单独一个网页进程）整个放掉，省内存
    func releasePopWeb() {
        guard !popover.isShown, let w = popWeb else { return }
        w.stopLoading()
        w.navigationDelegate = nil; w.uiDelegate = nil
        w.configuration.userContentController.removeScriptMessageHandler(forName: "agentbar")   // 不拆的话它和 AppDelegate 互相持有，放不掉
        popover.contentViewController = nil
        popWeb = nil
    }

    @objc func statusClicked(_ sender: NSStatusBarButton) {
        if NSApp.currentEvent?.type == .rightMouseUp {
            buildMenu()
            item.menu = menu
            item.button?.performClick(nil)
            item.menu = nil
            return
        }
        if popover.isShown {
            popover.performClose(nil)
        } else {
            popRelease?.cancel(); popRelease = nil
            let w = ensurePopWeb()
            if popNeedsLoad || w.url == nil {
                popNeedsLoad = false
                popAuthRetry = 0   // 每次重新点开，401 重试次数重新算
                w.load(URLRequest(url: popURL()))
            } else {
                w.evaluateJavaScript("window.popShown ? popShown() : (typeof load === 'function' && load())", completionHandler: nil)   // 打开时立刻拉一次最新数据，并恢复轮询
            }
            popover.show(relativeTo: sender.bounds, of: sender, preferredEdge: .minY)
            NSApp.activate(ignoringOtherApps: true)
            w.window?.makeFirstResponder(w)   // 让 ⌘O / ⌘T / ⌘R 在面板里直接生效
        }
    }
    // 弹窗关了：页面停止轮询；一段时间没再点开就把网页放掉（B11）
    func popoverDidClose(_ notification: Notification) {
        popWeb?.evaluateJavaScript("window.popHidden && popHidden()", completionHandler: nil)
        let job = DispatchWorkItem { [weak self] in self?.releasePopWeb() }
        popRelease?.cancel(); popRelease = job
        DispatchQueue.main.asyncAfter(deadline: .now() + POP_IDLE, execute: job)
    }

    // 面板里的按钮发来的动作
    func userContentController(_ uc: WKUserContentController, didReceive message: WKScriptMessage) {
        // 只收弹窗本页（127.0.0.1:8790 的主框架）发来的：页面被导航走、或里面嵌了别的东西，都不理（C3）
        let origin = message.frameInfo.securityOrigin
        guard let w = popWeb, message.webView === w, message.frameInfo.isMainFrame,
              origin.host == "127.0.0.1", origin.port == 8790, origin.protocol == "http" else { return }
        guard let d = message.body as? [String: Any], let a = d["action"] as? String else { return }
        switch a {
        case "openPanel": popover.performClose(nil); openPanel()
        case "openWork": popover.performClose(nil); openWork()
        case "openTasks": popover.performClose(nil); openTasks()
        case "openInBrowser": popover.performClose(nil); openInBrowser()
        case "toggleVoice": toggleVoice()
        case "quit": quit()
        case "reauth":
            // 页面读 /api/state 被拒（cookie 丢了 / 令牌换过）：重新带令牌加载一次，10 秒内最多一次
            guard Date().timeIntervalSince(popReauthAt) > 10 else { break }
            popReauthAt = Date()
            AppToken.reset()
            w.load(URLRequest(url: popURL()))
        case "resize":
            if let h = d["height"] as? Double {
                popover.contentSize = NSSize(width: 360, height: min(max(h, 220), 780))
            }
        default: break
        }
    }

    // 只有 http / https 的新窗口链接（「去 Flow 看」这类）交给默认浏览器；别的协议一律不开（C3）
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url, ["http", "https"].contains(url.scheme?.lowercased() ?? "") { NSWorkspace.shared.open(url) }
        return nil
    }
    // 弹窗只停留在本机的 /popover 页：点到外部 http(s) 链接交给默认浏览器，其它地址一律不走（C3）
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { return decisionHandler(.cancel) }
        if url.scheme == "about" || (url.scheme == "http" && url.host == "127.0.0.1" && url.port == 8790 && ["/popover", "/popover.html"].contains(url.path)) {
            return decisionHandler(.allow)
        }
        if action.navigationType == .linkActivated, ["http", "https"].contains(url.scheme?.lowercased() ?? "") {
            NSWorkspace.shared.open(url)
        }
        decisionHandler(.cancel)
    }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let e = error as NSError
        if (e.domain == NSURLErrorDomain && e.code == NSURLErrorCancelled) || (e.domain == "WebKitErrorDomain" && e.code == 102) { return }
        popNeedsLoad = true   // 后台还没起来：下次点开再加载（D3）
    }
    // /popover 回 401（缓存的令牌过时了：令牌文件重新生成过）：说明页没有脚本，不会自己发 reauth。
    // 这里重读令牌再进，每次点开最多试 3 次；还不行就显示说明页，并记下下次点开重新加载（不再卡到网页被释放）
    var popAuthRetry = 0
    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        guard webView === popWeb, navigationResponse.isForMainFrame, let r = navigationResponse.response as? HTTPURLResponse,
              r.statusCode == 401, r.url?.host == "127.0.0.1", ["/popover", "/popover.html"].contains(r.url?.path ?? "") else {
            return decisionHandler(.allow)
        }
        AppToken.reset()
        guard popAuthRetry < 3 else { popNeedsLoad = true; return decisionHandler(.allow) }
        popAuthRetry += 1
        decisionHandler(.cancel)
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { [weak self] in
            guard let self = self, self.popWeb === webView else { return }
            if self.popover.isShown { webView.load(URLRequest(url: self.popURL())) } else { self.popNeedsLoad = true }
        }
    }
    // 第一次点开、页面还没加载完就关了：当时调的 popHidden 落空了，加载完补一次，免得关着也每 3 秒轮询
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard webView === popWeb, !popover.isShown else { return }
        webView.evaluateJavaScript("window.popHidden && popHidden()", completionHandler: nil)
    }
    // 网页进程被系统杀掉（内存吃紧）：开着就马上重载，关着就等下次点开（D3）
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        guard webView === popWeb else { return }
        if popover.isShown { webView.load(URLRequest(url: popURL())) } else { popNeedsLoad = true }
    }

    /// 在普通浏览器里打开工作台：带一个一次性口令（2 分钟内有效、用一次作废），后台换成 cookie 后跳到干净的 /app（C1）
    @objc func openInBrowser() {
        if let u = AppToken.oneTimeURL("/app") { NSWorkspace.shared.open(u) }
    }

    let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    let menu = NSMenu()
    let speech = AVSpeechSynthesizer()
    var state: State?
    var online = false
    var lastEvent: Int? = nil
    let workbench = Workbench()
    var voiceOn: Bool {
        get { UserDefaults.standard.object(forKey: "voice") as? Bool ?? true }
        set { UserDefaults.standard.set(newValue, forKey: "voice") }
    }

    func applicationDidFinishLaunching(_ n: Notification) {
        menu.delegate = self
        item.button?.target = self
        item.button?.action = #selector(statusClicked(_:))
        item.button?.sendAction(on: [.leftMouseUp, .rightMouseUp])
        setupPopover()
        item.button?.image = Self.menuIcon()
        syncDockIcon()
        appearanceObs = NSApp.observe(\.effectiveAppearance) { [weak self] _, _ in DispatchQueue.main.async { self?.syncDockIcon() } }
        item.button?.imagePosition = .imageLeading
        item.button?.title = " …"
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        center.requestAuthorization(options: [.alert, .sound]) { _, _ in }
        poll()
        let t = Timer.scheduledTimer(withTimeInterval: 3, repeats: true) { [weak self] _ in self?.poll() }
        t.tolerance = 1   // 允许系统把唤醒和别的定时器合并，省电（B11）
        buildMainMenu(workbench, target: self)
        if workbench.wasOpen { workbench.show() }   // 上次关机时开着，开机就恢复
    }

    // 菜单栏图标：品牌记号的单色版（模板图，跟着菜单栏深浅自动变色）
    static func menuIcon() -> NSImage? {
        if let p = Bundle.main.path(forResource: "MenuIcon", ofType: "png"), let img = NSImage(contentsOfFile: p) {
            img.size = NSSize(width: 18, height: 18); img.isTemplate = true; return img
        }
        return NSImage(systemSymbolName: "gauge.with.dots.needle.33percent", accessibilityDescription: "Agent 额度")
    }
    // Dock 图标统一用夜蓝底那一版（和顶栏、开机动画一致；12-06 用户要求统一，不再分深浅）。
    // 包里的 AppIcon.icns 也是同一张图做的；这里再设一次，免得系统图标缓存还显示旧的纸白版
    var appearanceObs: NSKeyValueObservation?
    func syncDockIcon() {
        if let p = Bundle.main.path(forResource: "AppIcon-dark", ofType: "png"), let img = NSImage(contentsOfFile: p) {
            NSApp.applicationIconImage = img
        } else { NSApp.applicationIconImage = nil }
    }

    // 点 Dock 图标：打开工作台
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        workbench.show(); return true
    }
    // 关掉窗口不退出：菜单栏还在，终端也照跑
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    // 双击 .md（工作台是默认打开方式）：在工作台里切到它所在的项目，所见即所得打开
    func application(_ application: NSApplication, open urls: [URL]) {
        let logURL = URL(fileURLWithPath: NSHomeDirectory() + "/Library/Application Support/Volvox/open-file.log")
        let line = "\(Date()) open \(urls.map { $0.path })\n"
        if let h = try? FileHandle(forWritingTo: logURL) { h.seekToEndOfFile(); h.write(line.data(using: .utf8)!); try? h.close() } else { try? line.write(to: logURL, atomically: true, encoding: .utf8) }
        for u in urls where u.isFileURL { workbench.openPath(u.path) }
    }

    // 通知在前台也要显示
    func userNotificationCenter(_ c: UNUserNotificationCenter, willPresent n: UNNotification,
                                withCompletionHandler h: @escaping (UNNotificationPresentationOptions) -> Void) {
        h([.banner, .sound])
    }
    func userNotificationCenter(_ c: UNUserNotificationCenter, didReceive r: UNNotificationResponse,
                                withCompletionHandler h: @escaping () -> Void) {
        // 通知的编号是「wb-<终端或任务编号>-<时间>」：点开直接跳到那个任务
        let rid = r.notification.request.identifier
        if rid.hasPrefix("wb-"), let cut = rid.range(of: "-", options: .backwards), cut.lowerBound > rid.index(rid.startIndex, offsetBy: 3) {
            let id = String(rid[rid.index(rid.startIndex, offsetBy: 3)..<cut.lowerBound])
            let safe = id.filter { $0.isLetter || $0.isNumber || "-_:.".contains($0) }
            workbench.show()
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { [weak self] in
                self?.workbench.js("window.Notif ? Notif.open('\(safe)') : (window.app && app.command('mode-work'))")
            }
        } else { openWork() }
        h()
    }

    func poll() {
        var req = URLRequest(url: API.appendingPathComponent("api/state"))
        req.timeoutInterval = 2.5
        AppToken.header(&req)   // /api/state 现在要令牌（C1）
        URLSession.shared.dataTask(with: req) { [weak self] data, resp, _ in
            let s = data.flatMap { try? JSONDecoder().decode(State.self, from: $0) }
            let denied = (resp as? HTTPURLResponse)?.statusCode == 403
            DispatchQueue.main.async { if denied { AppToken.reset() }; self?.update(s) }
        }.resume()
    }

    func update(_ s: State?) {
        online = s != nil
        if let s = s { state = s; handleEvents(s.events) }
        renderTitle()
    }

    func handleEvents(_ events: [Event]) {
        let maxId = events.map(\.id).max() ?? 0
        guard let last = lastEvent, maxId >= last else { lastEvent = maxId; return }  // 首次启动或后台重启：不补发旧提醒
        for e in events where e.id > last {
            let content = UNMutableNotificationContent()
            content.title = NAME[e.app] ?? e.app
            content.body = e.text
            content.sound = .default
            UNUserNotificationCenter.current().add(
                UNNotificationRequest(identifier: "agent-\(e.id)", content: content, trigger: nil))
            if voiceOn && e.silent != true { sayEvent(e.text, agent: e.app) }
        }
        lastEvent = maxId
    }

    // 菜单栏：最紧张的那个额度百分比；有事要你处理时加红点和数量
    func renderTitle() {
        guard let button = item.button else { return }
        guard online, let s = state else {
            button.attributedTitle = NSAttributedString(string: " 离线", attributes: [.foregroundColor: NSColor.secondaryLabelColor])
            return
        }
        let maxUsed = s.quota.values.compactMap { $0 }.flatMap(\.windows).map(\.used).max()
        let hot = s.tasks.filter { ["approval", "waiting", "failed"].contains($0.status) }.count
        let running = s.tasks.filter { $0.status == "running" }.count
        let t = NSMutableAttributedString(string: maxUsed.map { " \(Int($0.rounded()))%" } ?? " --",
            attributes: [.font: NSFont.monospacedDigitSystemFont(ofSize: 13, weight: .medium),
                         .foregroundColor: (maxUsed ?? 0) >= 85 ? NSColor.systemRed : NSColor.labelColor])
        if hot > 0 {
            t.append(NSAttributedString(string: " ●\(hot)", attributes: [.foregroundColor: NSColor.systemRed,
                .font: NSFont.systemFont(ofSize: 12, weight: .bold)]))
        } else if running > 0 {
            t.append(NSAttributedString(string: " ▸\(running)", attributes: [.foregroundColor: NSColor.systemGreen,
                .font: NSFont.systemFont(ofSize: 12, weight: .semibold)]))
        }
        button.attributedTitle = t
        button.toolTip = "最高额度占用 \(maxUsed.map { "\(Int($0))%" } ?? "未知") · 要你处理 \(hot) · 进行中 \(running)"
    }

    func menuNeedsUpdate(_ menu: NSMenu) { buildMenu() }

    func info(_ text: String, color: NSColor = .labelColor, size: CGFloat = 13, bold: Bool = false, indent: Int = 0) {
        let mi = NSMenuItem(title: text, action: nil, keyEquivalent: "")
        mi.attributedTitle = NSAttributedString(string: text, attributes: [
            .foregroundColor: color, .font: bold ? NSFont.boldSystemFont(ofSize: size) : NSFont.menuFont(ofSize: size)])
        mi.indentationLevel = indent
        menu.addItem(mi)
    }

    func resetText(_ t: Double?) -> String {
        guard let t = t else { return "" }
        let d = t - Date().timeIntervalSince1970
        if d <= 0 { return "" }
        let h = Int(d / 3600), m = Int(d.truncatingRemainder(dividingBy: 3600) / 60)
        return h >= 48 ? " · \(h / 24) 天后重置" : h >= 1 ? " · \(h) 小时 \(m) 分后重置" : " · \(m) 分后重置"
    }

    func ago(_ t: Double) -> String {
        let d = Date().timeIntervalSince1970 - t
        return d < 60 ? "刚刚" : d < 3600 ? "\(Int(d / 60)) 分钟前" : d < 86400 ? "\(Int(d / 3600)) 小时前" : "\(Int(d / 86400)) 天前"
    }

    func buildMenu() {
        menu.removeAllItems()
        guard online, let s = state else {
            info("后台没连上（monitor.py 未运行）", color: .systemRed)
            menu.addItem(.separator())
            addActions(); return
        }
        info("额度", color: .secondaryLabelColor, size: 12, bold: true)
        for app in APPS {
            let name = NAME[app] ?? app
            guard let q = s.quota[app] ?? nil, !q.windows.isEmpty else {
                info("\(name)  暂无数据", color: .secondaryLabelColor); continue
            }
            info("\(name)  · \(ago(q.updated))\(q.extra?["balance"].map { " · " + $0 } ?? "")", bold: true)
            if let rc = q.extra?["reset_cards"] { info("🎟 " + rc, color: .systemOrange, indent: 1) }
            for w in q.windows {
                let color: NSColor = w.used >= 85 ? .systemRed : w.used >= 60 ? .systemOrange : .labelColor
                info("\(w.label ?? w.name)  已用 \(Int(w.used.rounded()))%\(resetText(w.resets))", color: color, indent: 1)
            }
        }
        let hot = s.tasks.filter { ["approval", "waiting", "failed"].contains($0.status) }
        let running = s.tasks.filter { $0.status == "running" }
        for (title, list) in [("要你处理", hot), ("正在跑", running)] where !list.isEmpty {
            menu.addItem(.separator())
            info("\(title) · \(list.count)", color: .secondaryLabelColor, size: 12, bold: true)
            for t in list.prefix(8) {
                let status = STATUS[t.status] ?? t.status
                info("\(NAME[t.app] ?? t.app) · \(t.title ?? "未命名")  [\(status)]",
                     color: title == "要你处理" ? .systemRed : .labelColor)
                if let d = t.doing, !d.isEmpty { info(d, color: .secondaryLabelColor, size: 12, indent: 1) }
            }
        }
        if hot.isEmpty && running.isEmpty {
            menu.addItem(.separator()); info("现在没有在跑的任务", color: .secondaryLabelColor)
        }
        menu.addItem(.separator())
        addActions()
    }

    func addActions() {
        let work = NSMenuItem(title: "打开工作台", action: #selector(openWork), keyEquivalent: "w")
        work.target = self; menu.addItem(work)
        let browser = NSMenuItem(title: "在浏览器打开工作台", action: #selector(openInBrowser), keyEquivalent: "")
        browser.target = self; menu.addItem(browser)
        let open = NSMenuItem(title: "打开额度", action: #selector(openPanel), keyEquivalent: "o")
        let tasks = NSMenuItem(title: "打开任务", action: #selector(openTasks), keyEquivalent: "t")
        let refresh = NSMenuItem(title: "立刻刷新 Gemini 额度", action: #selector(refreshGemini), keyEquivalent: "r")
        let voice = NSMenuItem(title: "语音提醒", action: #selector(toggleVoice), keyEquivalent: "")
        voice.state = voiceOn ? .on : .off
        let quit = NSMenuItem(title: "退出 Volvox", action: #selector(quit), keyEquivalent: "q")
        for mi in [open, tasks, refresh, voice] { mi.target = self; menu.addItem(mi) }
        menu.addItem(.separator())
        quit.target = self; menu.addItem(quit)
    }

    @objc func openPanel() { openMode("quota") }
    @objc func openTasks() { openMode("tasks") }
    @objc func openWork() { openMode("work") }
    func openMode(_ m: String) {
        workbench.show()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { [weak self] in
            self?.workbench.js("window.app && app.command('mode-\(m)')")
        }
    }

    @objc func refreshGemini() {
        var req = URLRequest(url: API.appendingPathComponent("api/refresh"))
        req.httpMethod = "POST"
        AppToken.header(&req)   // 令牌统一走 AppToken；后台说不对就清缓存，下次重读
        URLSession.shared.dataTask(with: req) { _, resp, _ in
            if (resp as? HTTPURLResponse)?.statusCode == 403 { AppToken.reset() }
        }.resume()
    }

    @objc func toggleVoice() { voiceOn.toggle() }
    @objc func quit() { NSApp.terminate(nil) }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
Bootstrap.runIfNeeded()   // 打包版第一次打开：先把后台装好（开发版什么都不做）
app.run()
