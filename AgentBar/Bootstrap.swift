// 打包版（Volvox.app 里带着 Resources/payload）第一次打开 / 升级后打开时，自己把后台装好：
// 复制后台和界面文件到 ~/Library/Application Support/Volvox、建两个后台服务、设成登录时自动打开。
// 用 install.sh 装的开发版没有 payload，这里什么都不做。
import AppKit
import ServiceManagement

enum Bootstrap {
    static var payload: URL? {
        guard let u = Bundle.main.resourceURL?.appendingPathComponent("payload"),
              FileManager.default.fileExists(atPath: u.appendingPathComponent("bootstrap.sh").path) else { return nil }
        return u
    }

    static func alert(_ title: String, _ text: String, _ buttons: [String]) -> NSApplication.ModalResponse {
        NSApp.activate(ignoringOtherApps: true)
        let a = NSAlert()
        a.messageText = title
        a.informativeText = text
        for b in buttons { a.addButton(withTitle: b) }
        return a.runModal()
    }

    static func run(_ path: String, _ args: [String]) -> (Int32, String) {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: path)
        p.arguments = args
        let pipe = Pipe()
        p.standardOutput = pipe
        p.standardError = pipe
        do { try p.run() } catch { return (-1, "\(error)") }
        // 先读完输出再等退出：输出多时先 wait 会和子进程互相卡住（管道写满）
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        p.waitUntilExit()
        let out = String(data: data, encoding: .utf8) ?? ""
        return (p.terminationStatus, out)
    }

    static func runIfNeeded() {
        guard let payload = payload else { return }
        let app = Bundle.main.bundlePath
        // 还在「下载」里、被系统隔离运行（路径是随机的只读位置）：先拖进「应用程序」
        if app.contains("/AppTranslocation/") {
            _ = alert("先把 Volvox 拖进「应用程序」文件夹", "现在它是从下载的位置直接打开的，macOS 会把它放在临时位置运行，登录自启和更新都会失效。\n\n请在访达里把 Volvox 拖进「应用程序」文件夹，再从那里打开。", ["好"])
            exit(0)
        }
        let want = (try? String(contentsOf: payload.appendingPathComponent("VERSION"), encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let have = (try? String(contentsOf: RUNTIME.appendingPathComponent(".payload-version"), encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let monitorThere = FileManager.default.fileExists(atPath: RUNTIME.appendingPathComponent("monitor.py").path)
        if want == have && monitorThere { registerLogin(); return }
        // 包里自带 Python（payload/python）就不用苹果命令行工具；只有没带的老包才要它里面的 Python
        let bundledPython = FileManager.default.isExecutableFile(atPath: payload.appendingPathComponent("python/bin/python3").path)
        if !bundledPython && run("/usr/bin/xcode-select", ["-p"]).0 != 0 {
            let r = alert("还需要装一个苹果官方组件", "Volvox 的后台用的是「命令行开发者工具」里自带的 Python（免费，苹果官方，约几百 MB）。\n\n点「安装」会弹出系统的安装窗口，装完再打开 Volvox。", ["安装", "退出"])
            if r == .alertFirstButtonReturn { _ = run("/usr/bin/xcode-select", ["--install"]) }
            exit(0)
        }
        let (code, out) = run("/bin/bash", [payload.appendingPathComponent("bootstrap.sh").path, payload.path, app])
        if code != 0 {
            _ = alert("Volvox 没装好", "安装后台时出错了：\n\n" + String(out.suffix(600)) + "\n\n下次打开 Volvox 会自动重试；还不行可以把这段文字发给作者。", ["好"])
            return
        }
        registerLogin()
    }

    // 登录时自动打开（系统设置 →「通用 → 登录项」里能看到、能关）
    static func registerLogin() {
        if #available(macOS 13.0, *) {
            let s = SMAppService.mainApp
            if s.status != .enabled { try? s.register() }
        }
    }
}
