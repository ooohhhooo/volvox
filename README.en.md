# Volvox

[简体中文](README.md) | **English**

A multi-agent dispatch desk for the Mac: assign work to **Claude Code, Codex, Gemini (agy) and Grok Build**, watch progress, approve actions and review output, all from one window.
Everything runs on your own computer using the subscriptions you already have; the backend listens on `127.0.0.1` only.

> **License: source-available, free for noncommercial use.**
> Volvox is licensed under [PolyForm Noncommercial 1.0.0](LICENSE). Personal use, study, research, hobby projects, and use by charities, educational institutions, public-interest and government organizations are free, including modifying and redistributing it.
> **Any commercial use is prohibited**, including selling the software or a modified version, offering it as a paid service, or using it for for-profit work inside a company. Contact the author for a commercial license.
> Because of the noncommercial restriction this is not "open source" under the OSI definition; strictly speaking it is a source-available project.

![Volvox home: the squad, the dispatcher, project cards, today's briefing and who's doing what](docs/screenshots/en-overview.jpg)

---

## Contents

- [What it is](#what-it-is)
- [Features](#features)
- [Installation](#installation)
- [Tutorial](#tutorial)
- [Keyboard shortcuts](#keyboard-shortcuts)
- [Where data lives](#where-data-lives)
- [Optional external services](#optional-external-services)
- [Uninstall](#uninstall)
- [Project layout (developers)](#project-layout-developers)
- [Security · License · Third-party components](#security--license--third-party-components)

---

## What it is

Using several AI agents at once usually means a pile of terminal windows, losing track of who is doing what, not knowing how much quota is left, not being sure who changed which files, and re-explaining everything when another agent takes over.

Volvox puts all of that in one place:

- **One dispatcher.** Tell it what you want; it creates the project, breaks it into tasks, and assigns each to the best-suited agent according to a routing table, switching agents automatically when quota runs out.
- **A home for every project.** Tasks, conversations, terminals, outputs, the progress checklist and project memory all live on the project page.
- **Visible and under control.** See at a glance who is working and who is waiting for your approval; approval buttons are in plain language, and deletions or dangerous commands need a second confirmation.
- **Easy review.** Step through video frame by frame, mark up images, diff documents, and send feedback back to the agent in one click.
- **Hand-offs without losing context.** Switching to a fresh conversation or to another agent writes a hand-off brief automatically; the project brain remembers decisions and dead ends.

The UI is mainly in Chinese, with an English mode (`⇧⌘E`). Some strings are not translated yet.

## Features

### 1. Dispatcher

- A long-lived agent conversation whose working directory is your projects folder; each subfolder is a project.
- For something new, it first shows a **plan card** (project name, type, milestones, definition of done, who takes the first task). Click "Create and open project ⌘↵" and Volvox creates the folder, writes `进度.md` (the progress file), and starts the first task.
- For an existing project, it works in that project directly or delegates to another agent.
- Choose who plays the dispatcher: Claude, Codex, Gemini or Grok Build, each with its own dispatcher conversation, model and reasoning effort.
- The home page also shows the squad cards (status and remaining quota), project cards, **Today's briefing**, **Needs your call** and **Who's doing what**.
- **Dispatch advisor:** under the input box it suggests which agent and model to use, based on what you wrote and each agent's quota, and warns when an agent is below 15%.

### 2. Direct chats

- Chat with one agent on its own: no dispatching, no projects, no touching project files.
- When a chat turns into real work, "hand to the dispatcher" or "continue in a project" carries the context over.
- Files produced in the chat are listed together, grouped by version.

### 3. Projects and tasks

- **Project types:** video / post / software / data / research / other. Detected automatically and editable; each type shows different sections on its home page.
- **New project** (`⇧⌘N`) or **add an existing folder**. A project can be filed under another project as linked material.
- **Project home:** start a new task, running tasks, latest outputs (final cuts, images, uncommitted changes and local web previews), to-dos from `进度.md` (click one to dispatch it), the project brain, and delivery-pack export.
- **Task page:** split into any layout of panes (`⌘D` / `⇧⌘D`), each holding a terminal, a chat view or a file. The right rail shows subtasks, an output library and pinned references.
- **Task tools:** context meter with "compact & continue", redo with another agent, mark complete, and **undo this task's changes** (restores the text-file snapshot taken at dispatch; new files are moved to `撤销时移走/`).

![Project home: new task, previews and changes, project brain, progress checklist](docs/screenshots/en-project.jpg)

![Task page: chat history, this task's outputs, subtasks and project brain](docs/screenshots/en-task.jpg)

### 4. Dispatching, competing drafts and automatic fallback

- Volvox gives every agent an MCP server called **taskmem**, so any agent can:
  - `dispatch` one job, run `dispatch_parallel` with 2–4 agents (competing drafts or split work), and wait with `dispatch_status`.
  - Use `task_open / task_read / task_write`, a task memory shared when several agents relay on one large job.
  - Use `project_memory_*` to write to the project brain.
- **Routing table:** an editable priority order and model for each of 16 job types (hardest problems, everyday coding, review, video, research, long-form Chinese writing, image generation and more). Three modes: **Save quota / Balanced / Max quality**.
- **Quota-aware with automatic fallback:** on rate limits, exhausted quota, login errors or crashes, the job moves to the next agent, and the card notes the switch.
- **Competing drafts:** parallel write jobs each run in their own git worktree (or a separate folder for non-git projects). A comparison card appears at the end; click **"Use this one"** to three-way merge it into the project and discard the other versions.
- Every dispatch keeps its prompt, full log, receipt and patch on record.

### 5. Two ways to run an agent: terminal mode and program mode

- **Terminal mode:** a real terminal (rendered with xterm.js). It survives closing the window, its log survives backend restarts, and a finished session can be resumed ("keep chatting").
- **Program mode:** no terminal. Volvox talks to each agent's program interface (Codex app-server, `claude -p` stream-json, `agy acp`, `grok agent stdio`). Approvals and questions become buttons in the chat. It stops after 20 minutes idle and resumes on your next message. The dispatcher and direct chats use it by default.
- **Chat view:** Markdown replies, collapsed tool calls, dispatch cards and changed files. Every message can be copied, asked about, pinned, **rewound to**, saved to the project brain, **sent to another agent for review**, or forwarded.
- Messages sent while the agent is busy are queued; `⌘↵` interrupts it right away.

### 6. Permissions and approvals

- **Permission levels:** read only / ask every step / edit files without asking / **auto-judge** (default) / allow all. Changing level mid-chat restarts the agent with the same conversation.
- Also toggle computer use (Claude, Codex), model, fast tier (Codex), reasoning effort, and **plan first** (`/plan`).
- **Plain-language approval buttons:** allow / allow and don't ask again for this kind / don't ask again in this chat / no, let me explain.
- High-risk actions (force-push, discarding uncommitted changes, sudo, deletion) need a **second confirmation**. Before a deletion Volvox lists the files and says whether a snapshot can restore them.
- All the "don't ask again" rules can be reviewed and revoked in one place; per-website allow/deny is available for Claude and Grok.

### 7. Viewing and reviewing output

| Viewer | What it does |
|---|---|
| Document (Markdown) | Read / WYSIWYG edit / source modes, diff against the last commit, autosave, send selected lines to the agent |
| Code / text | Monaco editor (the editor core from VS Code) |
| **Video review** | Frame stepping, boxes (M), notes (P), A-B loop (I/O), final mark (S); reads subtitles in the same folder (click a line to jump, send selected lines to the agent); Douyin / Xiaohongshu safe zones; version comparison |
| **Image review canvas** | Boxes and pins become a numbered review list; the agent receives the original, a marked-up copy and the text list. New versions are detected automatically. Compare as single / slider / side by side / overlay / difference; verify round by round, mark final |
| Image wall | Folder thumbnails; multi-select and send to the agent |
| Spreadsheet | xlsx / csv; double-click a cell to send it to the agent |
| PDF, audio, web | Web pages open in a sandbox; enter a port number to view a local service |

- **Find files** (`⌘P`): search across all projects; `⌘↵` inserts `@path` into the terminal.
- **Plugins:** put a `plugin.json` and an `index.html` in `~/Library/Application Support/Volvox/plugins/<id>/` to add a custom viewer for a file type (runs in a sandbox).

![Image review: boxes, pins, review stage](docs/screenshots/en-image-review.jpg)

![Video review: frame stepping, linked subtitles, final mark, send to agent](docs/screenshots/en-video-review.jpg)

### 8. Project brain and progress file

- **Project brain:** long-term memory per project, split into decisions / to-dos / dead ends / key files / notes. It is written into the project's `AGENTS.md`, so all four agents read it when they start.
- **Playbooks (Skills):** project-specific skills; create new ones or copy existing ones in.
- **`进度.md` (progress file):** one per project, with a title, one-line goal, status line and `- [ ]` to-dos. Project cards and the home page read it. Projects without one can have an agent write it in one click.
- **New conversation:** when the context is nearly full, Volvox has the agent write a **hand-off brief** (goal / decisions / what was done / what's left / pitfalls / your preferences) and opens a new conversation that reads it.
- **Hand off to another agent:** writes an "A to B" brief and lets another agent continue in the same task. Volvox offers this when an agent's quota is running low.

### 9. Schedules and the daily briefing

- **Schedules:** pick a time, days of the week, project, agent and prompt; "run once now" is available. The Mac must be awake with the Volvox backend running.
- **Today's briefing:** at 08:30 every day an agent goes through all your projects and writes `巡检/<date>.md` (one-line summary / done yesterday / stuck or waiting on you / suggested first steps today / quota warnings). The conclusion appears on the home page.

### 10. Quota (`⌘3`)

- One page for the 5-hour and weekly windows of Claude, Codex, Gemini and Grok Build, plus Grok Bot, ChatCut, Doubao TTS and Google Flow (Chrome extension required).
- Daily usage, model share, the projects using the most quota, pace against an even-usage line, and a **refilling soon** timetable.
- The menu-bar icon shows the highest usage percentage and turns red at 85% or more.

![Quota page: daily usage, model share, top projects, per-agent windows and refill timetable](docs/screenshots/en-quota.jpg)

### 11. Toolbox (`⌘4`)

- All the **MCP servers, Skills and command-line tools** installed for each agent, in one place.
- MCP: test (list its tools), set each tool to always allow / ask / disable, turn off or on, delete, copy to another agent.
- Skills: choose which agents can use them. CLI tools: update, uninstall. Configs are backed up before every change.

### 12. More

- **All-tasks big screen** (`⌘2`): every task in every project (including sessions started outside Volvox), who took what and each step.
- **Mobile page** (off by default): on the same Wi-Fi, check progress, approve actions and send a line to an idle conversation from your phone.
- **Feishu (Lark) bot** (off by default): when you are away, approvals, completions and failures are pushed to Feishu, where you can reply, dispatch and approve.
- **Voice:** hold `⌥` to talk; have each character read out conclusions in its own voice; hands-free conversation mode in the app.
- **Themes:** light / dark, 10 character theme families (the wallpaper follows whoever you are chatting with), or your own image.
- **Guided tour:** walks you through the real UI step by step, using a practice project; terms have explanation popups.
- **Demo mode** (`⇧⌘H`): for screen recordings; shows only the current project and masks paths and folder names.

![All-tasks big screen: every task, task details, each step](docs/screenshots/en-all-tasks.jpg)

![Light mode with a character theme](docs/screenshots/en-theme.jpg)

> Screenshots are taken from a demo environment with sample data only. Some parts of the UI are not translated into English yet.

---

## Installation

There are two ways to install: **most people should use the installer** (download, drag, done; nothing else to install). Use the source install if you want to change the code.

### Requirements

- macOS 13 or later (Apple silicon or Intel)
- At least one agent: [Claude Code](https://docs.anthropic.com/claude-code), the Codex CLI, Gemini (the `agy` CLI from Antigravity) or Grok Build. Don't have one yet? You can install and sign in from the Volvox onboarding.

### Option 1: Installer (recommended)

The installer bundles its own Python. **You don't need to install Python or the Xcode Command Line Tools.**

**1. Download**

Download `Volvox.dmg` from the [Releases page](https://github.com/ooohhhooo/volvox/releases/latest). One file works on both Apple silicon and Intel.

**2. Drag it into Applications**

Double-click `Volvox.dmg`. In the window that opens, drag the **Volvox** icon onto the **Applications** folder next to it. You can then eject and delete the DMG.

> Always drag it into Applications before opening it. If you open it straight from the DMG, macOS runs it from a temporary location and launch-at-login and updates won't work (Volvox will remind you to move it first).

**3. First launch: allow it to run**

Volvox doesn't have a paid Apple Developer signature, so macOS blocks it the first time. Do this once for your macOS version; after that it opens normally:

- **macOS 15 and later:**
  1. Double-click Volvox in Applications. When the "cannot be opened" message appears, click **Done**.
  2. Open **System Settings → Privacy & Security** and scroll to the bottom.
  3. Next to "Volvox was blocked", click **Open Anyway**, enter your login password, then click **Open**.
- **macOS 13 and 14:** In Applications, **right-click** (or Control-click) Volvox → **Open** → click **Open** again.

**4. Let it set up the backend**

On first launch Volvox installs its backend into `~/Library/Application Support/Volvox/` (about ten seconds). When it's done, the Volvox icon (three arcs around a dot) appears at the top right of the menu bar and the main window shows the onboarding. Continue with the [Tutorial](#tutorial) below.

**Updating:** download the new `Volvox.dmg`, drag it in as in step 2, choose **Replace**, and open it once. Your settings, task history and custom themes are kept.

**Optional: git.** Change diffs and competing drafts need git. Without it, those two features are unavailable and everything else works. To enable them, run `xcode-select --install` in Terminal to install Apple's Command Line Tools (which include git), or install git with Homebrew.

**Troubleshooting:**

| Problem | What to do |
|---|---|
| "Volvox is damaged and can't be opened" | macOS most likely quarantined the download. Run `xattr -dr com.apple.quarantine /Applications/Volvox.app` in Terminal, then open it again |
| "Volvox 没装好" (setup failed) | Paste the message text into an [issue](https://github.com/ooohhhooo/volvox/issues). Volvox retries setup the next time it opens |
| No menu-bar icon | With many menu-bar icons it can be hidden behind the notch; you can also just open Volvox again from Applications |

### Option 2: Install from source

Requires Python 3.9+ and the Xcode Command Line Tools (`xcode-select --install`, needed to compile the Swift shell).

```sh
git clone https://github.com/ooohhhooo/volvox.git
cd volvox
bash install.sh
```

`install.sh` will:

1. Install the backend and web UI into `~/Library/Application Support/Volvox/`
2. Build `~/Applications/Volvox 终端.app` (the terminal daemon) and `~/Applications/Volvox.app` (the main app)
3. Register three services that start at login: `local.volvox.backend` (8790), `local.volvox.term` (8791) and `local.volvox.app`
4. Start the backend and check that it is healthy

After changing code, run it again. To restart the terminal daemon as well (open terminals will disconnect):

```sh
AGENTTERM_RESTART=1 bash install.sh
```

> The app is ad-hoc signed and not notarized by Apple. A build you compile yourself won't be blocked; for a package built by someone else, the first launch needs "Open Anyway" in System Settings → Privacy & Security.

### Building the installer yourself

```sh
bash packaging/package.sh
```

The output is `dist/<time>/Volvox-<time>.dmg`, universal for Apple silicon and Intel. The script:

1. Builds the Swift shell as a universal binary and bundles the backend, web UI and themes
2. Builds a trimmed universal Python with `packaging/build-python.sh` (from [python-build-standalone](https://github.com/astral-sh/python-build-standalone): one download per architecture, merged into one; the first run downloads about 45 MB, later runs use the cache in `~/Library/Caches/volvox-build/`), then runs `packaging/check-backend.py` to confirm the backend works on it
3. Ad-hoc signs everything and creates the DMG

While creating the DMG it asks Finder to lay out the window icons, so the first run asks to "control Finder". If you decline, the build still works and the icons use the default arrangement. To skip the prompt: `DMG_PLAIN=1 bash packaging/package.sh`.

On first launch the installer runs `packaging/bootstrap.sh`, which places the bundled Python in `~/Library/Application Support/Volvox/python/`. The backend service, the terminal daemon and the hooks registered with each agent all use it. The user-facing guide shipped in the DMG is `packaging/安装说明.txt`.

---

## Tutorial

This walk-through takes about 15 minutes. Alternatively, click **Guided tour** in the title bar to be led through the real UI step by step.

### Step 1: Choose a projects folder

Onboarding appears on first launch. Choose a folder for your projects (or click the button to create `~/Volvox`); every subfolder is treated as a project. You can add more later in Settings (`⌘,`) → Projects folder.

### Step 2: Connect your agents

Under "AI Helper" there is one row per agent:

- **Install / Sign in:** do it here if the agent is missing or signed out.
- **Connect:** registers a few status hooks in Claude (`~/.claude/settings.json`), Codex (`~/.codex/hooks.json`) and the others, and registers the taskmem dispatch tools. Original files are backed up to `~/Library/Application Support/Volvox/backups/`, and "Disconnect" removes only the entries Volvox added.

The hooks only report states such as working / stopped / waiting for approval. They never send conversation content and never approve anything for you. Volvox works without connecting, but you won't see live status and agents can't delegate to each other.

### Step 3: Tell the dispatcher your first job

Go to the home page (`⌘1`) and type something you want done into "Send to Dispatcher", for example:

> Build me a small budgeting web page where I can add income and expenses and see monthly totals.

The dispatcher replies with a **plan card**. Check the project name, milestones and who takes the first task, then click **"Create and open project ⌘↵"**, or "Keep refining in chat" to change it.

### Step 4: Watch it work and approve actions

Inside the project, the first task is already running:

- The left sidebar lists the project's tasks: waiting for approval / in progress / done.
- The middle shows the chat view; click "Terminal view" to see the raw terminal.
- When it wants to run a command or edit files (depending on the permission level), approval buttons appear. "Allow, and don't ask again for this kind" saves a lot of clicks.
- Deleting files, force-pushing and similar actions always need a second confirmation, and Volvox tells you whether they can be undone.

### Step 5: Review the output

- Click any file name in the chat to open it alongside; the "Outputs" library in the right rail lists everything this task produced.
- Diff documents, circle problems on images, annotate video frames or pick subtitle lines, and send it all back.
- Not happy with the whole task? **"Undo this task's changes"** in the task header restores the state from before it was dispatched.
- When you're satisfied, click **"Mark complete"**.

### Step 6: Let several agents compete

In "New task" (`⌘L`) on the project home, turn on multi-select and tick two or three agents; the button becomes "Compare N side by side". Each agent works in its own isolated workspace, and a comparison card appears at the end. Pick one and click **"Use this one"** to merge it into the project.

You can also just tell the dispatcher: "Have Codex and Claude each make a version of the home page and compare them."

### Step 7: Relay on long tasks

- The task header shows context usage. When it's nearly full, Volvox suggests a **new conversation**: the agent writes a hand-off brief first, a new conversation continues from it, and the old one is kept.
- When an agent is low on quota, a "Hand to X" prompt appears; you can also use "Hand off ▾" at any time.
- For things worth remembering long term ("the palette is dark blue", "this API is a dead end"), click "Save to project brain" on a message; every agent will read it from then on.

### Step 8: Morning briefing (optional)

Turn on the scheduled briefing from "Today's briefing" in the home page's right column. At 08:30 every day an agent reviews all projects and tells you what got done yesterday, what is stuck, what to do first today, and whether quota is enough.

### Going further

- Casual chat with one agent: "Direct chats" in the sidebar, or click a squad card on the home page.
- See everything at once: the `⌘2` big screen.
- Tune who is good at what: Settings → Dispatcher · Routing table.
- Approve while away from your Mac: enable the mobile page or the Feishu bot in Settings (read [SECURITY.md](SECURITY.md) first).

---

## Keyboard shortcuts

| Action | Shortcut |
|---|---|
| Workbench / All tasks / Quota / Toolbox / Trending | `⌘1` – `⌘5` |
| Switch project / previous, next project | `⌘K` / `⇧⌘[`, `⇧⌘]` |
| New task | `⌘L` |
| New project | `⇧⌘N` |
| Find files (quick open) | `⌘P` |
| New Claude / Codex / Gemini terminal | `⌘T` / `⇧⌘T` / `⇧⌘G` |
| New shell | `⌥⌘N` |
| Split right / split down / zoom pane | `⌘D` / `⇧⌘D` / `⇧⌘↩` |
| Next, previous pane / close pane | `⌘]`, `⌘[` / `⌘W` |
| Show / hide sidebar | `⌘B` |
| Find (in chat or terminal) | `⌘F` |
| Reveal in Finder | `⇧⌘R` |
| Light / dark, Chinese / English, themes | `⇧⌘L`, `⇧⌘E`, `⌥⌘T` |
| Demo mode (for recordings) | `⇧⌘H` |
| Settings | `⌘,` |
| Font size bigger / smaller / default | `⌘=` / `⌘-` / `⌘0` |
| Push to talk | hold `⌥` alone (`Esc` cancels) |
| Input: send / newline / interrupt | `↵` / `⇧↵` / `⌘↵` |
| Input: reference a file / slash commands | `@` / `/` |
| Video review: play, step (⇧ = 10 frames), box, note, A-B loop, final | `Space`, `←→`, `M`, `P`, `I/O`, `S` |
| Image review: box, pin, review stage, zoom, switch version | `M`, `P`, `F`, `+ - 0`, `←→` |

---

## Where data lives

| Location | Contents |
|---|---|
| `~/Library/Application Support/Volvox/` | Backend, settings (`workspace.json`), workbench state, routing table (`routing.json`), dispatch records (`dispatch/`), terminal logs (`terms/`), shared task memory (`task-memory/`), file index, tokens, config backups |
| `<project>/进度.md` | Project progress and to-dos |
| `<project>/AGENTS.md` | Project brain (Volvox manages a marked section) |
| `<project>/.volvox/` | Project memory, hand-off briefs, image reviews, competing-draft records |
| `<project>/交付包/`, `<project>/撤销时移走/` | Exported delivery packs; new files moved aside by undo |

---

## Optional external services

None of these are required; the main features work without them.

| Feature | Requires |
|---|---|
| Trending (`⌘5`) | A separately deployed scraper service (**not included in this repository**), by default at `http://127.0.0.1:4319` |
| Character voices, voice input in the app | A Volcengine "Doubao Speech" API key (paid; text and audio are uploaded). Voice input in a browser can use local whisper.cpp + ffmpeg instead |
| Feishu (Lark) bot | `lark-cli` and your own Feishu app / bot |
| Google Flow / Gemini web quota | Load `~/Library/Application Support/Volvox/chrome-extension/` manually in Chrome (Developer mode → Load unpacked) |
| Grok Bot cloud routines, ChatCut credits | The corresponding accounts and apps |

> Model names shown in the UI (specific Opus / Sonnet / Haiku, GPT, Gemini and Grok versions) are defined in `agents.py`, `dispatch.py` and `panel/app/overview.js` and need updating when vendors release new models.

---

## Uninstall

1. Disconnect each agent in Volvox: Settings (`⌘,`) → AI Helper → "Disconnect" (removes only the hooks and taskmem entries Volvox added).
2. Menu-bar Volvox icon → Quit.
3. Stop the background services:
   ```sh
   for s in app backend term; do launchctl bootout gui/$(id -u)/local.volvox.$s 2>/dev/null; done
   rm -f ~/Library/LaunchAgents/local.volvox.{app,backend,term}.plist
   ```
4. Delete `~/Applications/Volvox.app` (or `/Applications/Volvox.app` for the packaged version), `~/Applications/Volvox 终端.app` and `~/Library/Application Support/Volvox/` (for the packaged version this also removes its bundled Python).

---

## Project layout (developers)

| Part | Location | Notes |
|---|---|---|
| Backend | `monitor.py` and others (see `backend-files.txt`) | Port 8790: quotas, task graph, workbench API |
| Terminal daemon | `agentterm.py`, `codexchat.py`, `progchat.py` | Port 8791: terminal sessions and program-mode sessions |
| Dispatching | `dispatch.py`, `parallel.py`, `gitmerge.py`, `taskmem_mcp.py` | Routing table, fallback, competing drafts, three-way merge, taskmem MCP |
| Task graph | `taskgraph.py`, `sessions.py` | Reads each agent's session logs to find tasks, subtasks and delegation |
| Agent integration | `agents.py`, `connect.py`, `hook.py`, `delguard.py`, `allowrules.py`, `onboard.py` | Launch flags, hooks, delete guard, permission rules, install and sign-in |
| Other backend modules | `workspace.py`, `projbrain.py`, `review.py`, `quotas.py`, `toolbox.py`, `mobile.py`, `feishu.py`, `voice.py`, `xuanti.py` | Files, project brain, image review, quotas, toolbox, mobile, Feishu, voice, trending proxy |
| Web UI | `panel/` | Workbench `panel/app`, boot animation `panel/boot`, big screen `panel/bigscreen`, mobile page |
| macOS shell | `AgentBar/` (Swift), `AgentTerm/` | Main window, menu bar, native menus, notifications; terminal-daemon wrapper |
| Themes | `themes/` | UI skins and character art |
| Chrome extension | `chrome-extension/` | Reads usage on the Google Flow / Gemini web pages |
| Packaging | `packaging/` | DMG build (`package.sh`), bundled universal Python (`build-python.sh`, `check-backend.py`), first-launch setup (`bootstrap.sh`) |
| Bundled Python libraries | `pylib/` | pyte, wcwidth (terminal rendering) |

Backend code must stay compatible with Python 3.9 (a source install uses the system Python; the installer bundles 3.13). The web UI has no build step; after `bash install.sh` open pages reload automatically.

---

## Security · License · Third-party components

- **Security:** Volvox drives agents that have full access to your user account. Read [SECURITY.md](SECURITY.md) before use, and report vulnerabilities privately as described there.
- **License:** [PolyForm Noncommercial 1.0.0](LICENSE); commercial use is prohibited.
- **Third-party components:** bundled libraries and fonts keep their own licenses; see [NOTICE.md](NOTICE.md). Claude, Codex, Gemini, Grok and related names and logos belong to their respective companies; this project is not affiliated with them.
