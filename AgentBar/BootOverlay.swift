// 开机动画：Volvox 每次重新启动后，第一次打开大窗口时播一遍（同一次运行里关窗再开、⌘R 都不再播）。
// 动画是本地网页（~/Library/Application Support/Volvox/panel/boot/，由 设计评审/开机动画样稿/装进应用.py 生成），
// 放在叠在工作台上面的透明网页层里，所以后台还没起来也能播：没好就停在 1.6 秒等，
// 工作台页面 boot() 跑完发 booted → 这里量好真顶栏 logo 的位置、读四位伙伴的额度，传给动画，再让它往下播；
// 播完（或点一下 / Esc 跳过）动画发 done → 撤掉这一层。
// 关掉：defaults write local.volvox bootAnimation -bool false
import AppKit
import WebKit

/// 网页消息通道会强引用接收者；中间隔一层弱引用，撤掉时不留循环引用
private final class WeakBootHandler: NSObject, WKScriptMessageHandler {
    weak var target: BootOverlay?
    init(_ t: BootOverlay) { target = t }
    func userContentController(_ uc: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.received(message)
    }
}

final class BootOverlay: NSObject, WKNavigationDelegate {
    static var played = false   // 只记在这次运行里：退出重开才会再播
    static var enabled: Bool { UserDefaults.standard.object(forKey: "bootAnimation") as? Bool ?? true }
    static let dir = RUNTIME.appendingPathComponent("panel/boot")

    private(set) var web: WKWebView?
    private weak var main: WKWebView?
    private var loaded = false, mainReady = false, sent = false
    var onDone: (() -> Void)?

    /// 这次运行第一次建窗口时调用；不该播（播过了 / 关了 / 文件不在）就返回 nil
    static func startIfNeeded(over main: WKWebView) -> BootOverlay? {
        guard !played, enabled else { return nil }
        let index = dir.appendingPathComponent("index.html")
        guard FileManager.default.fileExists(atPath: index.path) else { return nil }
        played = true
        let o = BootOverlay()
        o.main = main
        let cfg = WKWebViewConfiguration()
        cfg.userContentController.add(WeakBootHandler(o), name: "boot")
        cfg.mediaTypesRequiringUserActionForPlayback = []   // 配乐、配音、立绘动画不用先点一下
        let v = WKWebView(frame: main.bounds, configuration: cfg)
        v.autoresizingMask = [.width, .height]
        v.setValue(false, forKey: "drawsBackground")
        v.navigationDelegate = o
        main.addSubview(v)
        o.web = v
        v.loadFileURL(index, allowingReadAccessTo: dir)
        main.window?.makeFirstResponder(v)
        // 保险：两分钟还没撤（比如后台一直起不来、动画停在等待那里），自己撤掉，露出下面「正在等后台启动」
        DispatchQueue.main.asyncAfter(deadline: .now() + 120) { [weak o] in o?.teardown() }
        return o
    }

    /// 工作台页面 boot() 跑完了
    func mainBooted() { mainReady = true; flush() }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { loaded = true; flush() }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { teardown() }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { teardown() }
    // 只在 boot 文件夹里打开，别的链接一律不走
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        decisionHandler(action.request.url?.isFileURL == true ? .allow : .cancel)
    }
    // 动画网页的内容进程崩了：直接撤掉，别挡着工作台
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { teardown() }

    /// 两边都好了：量真顶栏的位置和额度，传给动画，再放行
    private func flush() {
        guard loaded, mainReady, !sent, let main = main, let web = web else { return }
        sent = true
        // 图标：盒子中心和宽；字标：字形墨迹的中心和宽（和动画那边 inkBox 的量法一样，才对得齐）
        let probe = """
        (() => {
          const r = s => { const e = document.querySelector(s); if (!e) return null; const b = e.getBoundingClientRect(); return b.width ? [b.left + b.width / 2, b.top + b.height / 2, b.width] : null; };
          const ink = s => {
            const el = document.querySelector(s); if (!el) return null;
            const b = el.getBoundingClientRect(); if (!b.width) return null;
            const cs = getComputedStyle(el), c = document.createElement('canvas').getContext('2d');
            c.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
            if ('letterSpacing' in c) c.letterSpacing = cs.letterSpacing;
            let t = el.textContent; if (cs.textTransform === 'uppercase') t = t.toUpperCase();
            const m = c.measureText(t), base = (b.height - m.fontBoundingBoxAscent - m.fontBoundingBoxDescent) / 2 + m.fontBoundingBoxAscent;
            const l = -m.actualBoundingBoxLeft, rr = m.actualBoundingBoxRight;
            return [b.left + (l + rr) / 2, b.top + base - (m.actualBoundingBoxAscent - m.actualBoundingBoxDescent) / 2, rr - l];
          };
          return JSON.stringify({ icon: r('.tb-icon'), word: ink('.tb-brand b'), agents: window.volvoxBootInfo ? volvoxBootInfo() : null });
        })()
        """
        main.evaluateJavaScript(probe) { res, _ in
            let json = (res as? String) ?? "{}"
            web.evaluateJavaScript("window.bootTarget && bootTarget(\(json)); Boot.setReady();", completionHandler: nil)
        }
    }

    fileprivate func received(_ message: WKScriptMessage) {
        guard message.webView === web, message.frameInfo.isMainFrame,
              let d = message.body as? [String: Any], let a = d["action"] as? String else { return }
        if a == "done" { teardown() }
    }

    /// 撤掉动画层（播完、跳过、关窗、出错都走这里）
    func teardown() {
        guard let v = web else { return }
        web = nil
        v.navigationDelegate = nil
        v.configuration.userContentController.removeScriptMessageHandler(forName: "boot")
        v.evaluateJavaScript("try { Sound.stop && Sound.stop() } catch (e) {}", completionHandler: nil)
        NSAnimationContext.runAnimationGroup({ c in
            c.duration = 0.18
            v.animator().alphaValue = 0
        }, completionHandler: {
            v.stopLoading()
            v.removeFromSuperview()
        })
        if let main = main, main.window?.firstResponder === v { main.window?.makeFirstResponder(main) }
        let f = onDone; onDone = nil; f?()
    }
}
