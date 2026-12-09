// Volvox 终端：只负责启动终端守护进程（agentterm.py）。
// 让 macOS 把「辅助功能」「屏幕录制」这类权限算在这个应用头上，而不是通用的 Python 上——
// 终端里的 Claude 打开电脑操作时，系统设置里看到的就是「Volvox 终端」。
import Foundation

let env = ProcessInfo.processInfo.environment
let runtime = FileManager.default.homeDirectoryForCurrentUser
    .appendingPathComponent("Library/Application Support/Volvox")
let python = env["AGENTTERM_PYTHON"] ?? "/usr/bin/python3"

let child = Process()
child.executableURL = URL(fileURLWithPath: python)
child.arguments = [runtime.appendingPathComponent("agentterm.py").path]
child.environment = env
child.currentDirectoryURL = FileManager.default.homeDirectoryForCurrentUser

// launchd 停我们时（SIGTERM），转给守护进程，让它把终端状态存好再退
signal(SIGTERM, SIG_IGN)
signal(SIGINT, SIG_IGN)
let term = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
term.setEventHandler { if child.isRunning { child.terminate() } }
term.resume()
let intr = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
intr.setEventHandler { if child.isRunning { child.interrupt() } }
intr.resume()

child.terminationHandler = { p in exit(p.terminationStatus) }
do { try child.run() } catch {
    FileHandle.standardError.write("启动 agentterm.py 失败：\(error)\n".data(using: .utf8)!)
    exit(1)
}
dispatchMain()
