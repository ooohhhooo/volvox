# Volvox

Mac 上的多 Agent 调度台：在一个地方给 Claude Code、Codex、Gemini（agy）、Grok Build 派活、看进展、验收产出。
全部在本机跑，用的是各家你自己已有的订阅；后台只监听 127.0.0.1。

> **许可说明：源码公开，非商业使用免费。**
> 本项目采用 [PolyForm Noncommercial 1.0.0](LICENSE)：个人使用、学习、研究、爱好项目，以及慈善、教育、公益、政府机构使用都可以免费使用、修改、再分发；
> **禁止任何商业用途**（包括把它或改过的版本拿去卖、做成付费服务、在公司里用于营利业务）。需要商用授权请联系作者。
> 带「禁止商用」条款的许可证不符合 OSI 的「开源」定义，严格说这是「源码公开（source-available）」项目。

## 组成

| 部分 | 位置 | 说明 |
|---|---|---|
| 后台 | `monitor.py` 等（清单见 `backend-files.txt`） | 端口 8790：额度、任务图、工作台接口；launchd `local.volvox.backend` |
| 终端守护 | `agentterm.py`、`codexchat.py`、`progchat.py` | 端口 8791：各家 Agent 的终端会话和「程序模式」会话；launchd `local.volvox.term` |
| 任务图 | `taskgraph.py` | 读各家会话记录，认出大任务、子任务、派活关系 |
| 网页界面 | `panel/` | 工作台（`panel/app`）、开机动画（`panel/boot`）、大屏（`panel/bigscreen`）、手机端 |
| 菜单栏应用 | `AgentBar/`（Swift） | 编译成 `~/Applications/Volvox.app` |
| 主题 | `themes/` | 界面皮肤和角色图 |
| Chrome 扩展 | `chrome-extension/` | 读 Flow / Gemini 网页上的用量 |
| 打包 | `packaging/` | 给别的电脑用的安装包（`package.sh`）和首次启动脚本 |
| 自带的 Python 库 | `pylib/` | pyte、wcwidth（终端渲染用） |

热榜页（⌘5）需要另外部署的抓取服务，开源版没有附带；不装的话热榜页会显示「连不上抓取服务」，其他功能不受影响。

## 需要

- macOS 13 或更新（Apple 芯片、Intel 都行），Python 3.9+，Xcode 命令行工具（编译 Swift 外壳）
- 至少装好并登录一家 Agent：Claude Code、Codex 命令行、Gemini（agy）或 Grok Build

## 从源码安装

```sh
bash install.sh                      # 装后台 + 网页 + 菜单栏应用，重启后台
AGENTTERM_RESTART=1 bash install.sh  # 连终端守护一起重启（开着的终端会断开）
```

运行文件装到 `~/Library/Application Support/Volvox`。卸载方法见 `packaging/安装说明.txt`。

第一次打开有新手引导：选项目文件夹 → 连接各家 Agent（会在 `~/.claude/settings.json`、`~/.codex/hooks.json` 里登记状态钩子，改前自动备份）→ 派第一个活。

## 安全

使用前请先读 [SECURITY.md](SECURITY.md)：Volvox 能替你在终端里驱动有完整本机权限的 Agent，请只在你信任的项目和网络里用。

## 第三方组件

随附的第三方库和素材各自保留原许可证，见 [NOTICE.md](NOTICE.md)。PolyForm 许可证只适用于本项目自己的代码和素材。
