# 第三方组件

下面这些随附在仓库里的第三方代码和字体各自适用自己的许可证，**不受**本项目的 PolyForm Noncommercial 许可证约束。

| 组件 | 位置 | 许可证 | 来源 |
|---|---|---|---|
| DOMPurify 3.5.1 | `panel/vendor/purify.js` | Apache-2.0 或 MPL-2.0 | https://github.com/cure53/DOMPurify |
| SheetJS Community Edition 0.20.3 | `panel/vendor/xlsx.js` | Apache-2.0 | https://git.sheetjs.com/sheetjs/sheetjs |
| marked 15.0.12 | `panel/vendor/marked.js` | MIT | https://github.com/markedjs/marked |
| highlight.js 11.11.1 | `panel/vendor/highlight.js` | BSD-3-Clause | https://github.com/highlightjs/highlight.js |
| qrcode-generator 1.4.4 | `panel/vendor/qrcode-generator-1.4.4.js` | MIT | https://github.com/kazuhikoarase/qrcode-generator |
| xterm.js 及插件（fit、links、search、unicode11、webgl） | `panel/vendor/xterm*.js`、`xterm.css` | MIT | https://github.com/xtermjs/xterm.js |
| Monaco Editor | `panel/vendor/monaco/` | MIT | https://github.com/microsoft/monaco-editor |
| Vditor（含 Lute） | `panel/vendor/vditor/` | MIT | https://github.com/Vanessa219/vditor |
| three.js r170 及 examples/jsm 后期处理模块 | `panel/bigscreen/vendor/` | MIT | https://github.com/mrdoob/three.js |
| Chakra Petch、Rajdhani 字体 | `panel/bigscreen/fonts/` | SIL Open Font License 1.1 | https://fonts.google.com |
| pyte | `pylib/pyte/`（许可证原文：`pylib/pyte/LICENSE`） | LGPL-3.0 | https://github.com/selectel/pyte |
| wcwidth 0.9.6（只带纯 Python 部分） | `pylib/wcwidth/`（许可证原文：`pylib/wcwidth/LICENSE`） | MIT | https://github.com/jquast/wcwidth |
| CPython 3.13（python-build-standalone 构建，含 OpenSSL、SQLite、libffi、zlib、XZ、bzip2、mpdecimal 等） | 不在仓库里：打安装包时由 `packaging/build-python.sh` 下载，装在 `Volvox.app/Contents/Resources/payload/python/`（许可证原文：`python/lib/python3.13/LICENSE.txt`） | Python 软件基金会许可证 2.0；所含各库分别为 Apache-2.0（OpenSSL）、公有领域（SQLite）、MIT（libffi）等 | https://github.com/astral-sh/python-build-standalone |

## 商标

Claude、Claude Code 是 Anthropic 的商标；Codex 是 OpenAI 的商标；Gemini 是 Google 的商标；Grok 是 xAI 的商标。
界面里出现的这些名称和标志只用于说明 Volvox 能对接哪些工具，不代表这些公司认可或赞助本项目。
