# 🧠 T3 Code Context Window Plugin

<p align="center">
  <b>🇬🇧 English</b> &nbsp;|&nbsp; <a href="./README.ru.md">🇷🇺 Русский</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22.5-339933?logo=node.js&logoColor=white" alt="Node.js >= 22.5" />
  <img src="https://img.shields.io/badge/dependencies-0-blue" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/platform-Windows-0078D6?logo=windows&logoColor=white" alt="Windows" />
  <img src="https://img.shields.io/badge/patch-100%25%20reversible-brightgreen" alt="100% Reversible Patch" />
  <img src="https://img.shields.io/badge/license-MIT-lightgrey" alt="MIT License" />
</p>

A lightweight, native-feeling plugin for **T3 Code** that shows your live **context window usage** directly inside the chat UI — and adds **custom-threshold Auto-Compact** so sessions automatically run `/compact` at any token limit you choose (`100K`, `200K`, `150,000`, etc.).

Works across all T3 Code providers: **Antigravity (Gemini)**, **Codex (GPT)**, **Claude**, and **OpenCode**.

---

## 👀 Preview

A sleek progress pill sits right next to your composer controls (or in the header / as a draggable floating pill):

```text
╭───────────────────────────────────╮
│  ◔  201K / 1.05M · 19%   ⚡200K  │
╰───────────────────────────────────╯
```

Click the pill to open the **Context Inspector**:

```text
╭──────────────────────────────────────────╮
│ Context Window                      19%  │
│ Antigravity · gemini-4-neon              │
│ ████░░░░░░░░░│░░░░░░░░░░░░░░░░░░░░░░░░░  │
│                                          │
│ [    Used    ] [ Remaining ] [  Limit ]  │
│ [   200,885  ] [  847,691  ] [  1.05M ]  │
│ ──────────────────────────────────────── │
│ Auto-Compact Session         [On · 200K] │
│ [100K] [150K] [200K] [300K] [500K]       │
│ [ 200K                  ] [  Set   ]     │
│ ──────────────────────────────────────── │
│ Token Breakdown · Turn History Chart     │
│ Position: [Composer | Header | Floating] │
│ Format:   [All      |   %    | Tokens  ] │
│ Alt+Shift+C       [Compact now]    [↻]   │
╰──────────────────────────────────────────╯
```

---

## ✨ Features

- **Always-visible Context Pill** with an SVG progress ring and color-coded severity thresholds:
  - Normal `< 75%`, Yellow `75–84%`, Orange `85–91%`, Red `≥ 92%`.
- **Custom-Threshold Auto-Compact (any token count)**:
  - One-click presets (`100K`, `150K`, `200K`, `300K`, `500K`) or any custom value (`120k`, `180,000`, `1.5m`, minimum `10K`).
  - **Never interrupts streaming**: if the model is still replying, Auto-Compact waits until the turn finishes (`idle`) before compacting.
  - **3-second cancelable countdown**: shows `⚡3s` with a **Cancel** button before firing so switching to an old thread never surprises you.
  - **Anti-loop protection**: built-in 90s cooldown + high-water mark check prevents repeated compaction loops if context stays above threshold.
- **One-click "Compact now"** button to trigger T3 Code's native `/compact` manually.
- **Detailed Token Inspector** — exact used / remaining / max tokens, `Input / Cached / Output / Reasoning` breakdown + cache hit rate (when reported by the provider), mini turn-by-turn bar chart, and compaction counter.
- **Native Theme Support** — inherits T3 Code's CSS variables for dark, light, and custom themes.
- **Zero npm dependencies & 100% reversible** — pure Node.js built-ins (`node:sqlite`, `node:http`, `node:crypto`), automatic `server.asar.bak` backup with SHA-256 verification.

---

## 🚀 Quick Install (1 minute)

### Requirements
- **T3 Code** installed on Windows.
- **Node.js 22.5+** (check with `node -v`).

### Steps

1. **Clone or download this repository:**
   ```powershell
   git clone https://github.com/virdur/t3code-context-window-plugin.git
   cd t3code-context-window-plugin
   ```

2. **Install the plugin** (close T3 Code first, or pass `-StopT3` to close it automatically):
   ```powershell
   .\install.cmd -StopT3
   ```

3. **Reopen T3 Code** — the context window pill appears automatically in your chat composer 🎉

> 💡 **Keep this folder in place after installing** — T3 Code's local server loads the plugin bridge directly from this directory.

---

## 🖱️ Usage

- **Click the pill** to open or close the Context Inspector.
- **Set Auto-Compact** — pick any preset (`100K`, `200K`, …) or enter a custom number (e.g. `175k` or `175000`) and click **Set**.
- **Move the widget** — switch between **Composer**, **Header**, or **Floating** (draggable anywhere on screen; position is saved).
- **Toggle visibility** — press **`Alt + Shift + C`**.

---

## 🔄 Updating & Uninstalling

| Action | Command |
|---|---|
| Check installation status | `.\status.cmd` |
| Re-apply after a T3 Code update | `.\reapply.cmd -StopT3` |
| **Cleanly uninstall (byte-for-byte restore)** | `.\uninstall.cmd -StopT3` |
| Safe dry-run test (never touches live T3 Code) | `node scripts/patcher.mjs dry-run` |

---

## ❓ FAQ

**Is this safe? Does it read my chats or auth tokens?**
Yes, it is 100% local and read-only. It never sends any network requests outside `127.0.0.1`, never touches auth/secret tables, and only reads numeric token counters, model metadata, and run status from `statev2.sqlite`.

**Why does T3 Code need to be closed during install?**
Windows locks `resources\server.asar` while `T3 Code (Beta).exe` is running. Passing `-StopT3` cleanly closes T3 Code before patching and creating `server.asar.bak`.

**What happens when T3 Code updates?**
An app update replaces `server.asar` with the new version, so the plugin simply disappears without breaking anything. Run `.\reapply.cmd -StopT3` to re-enable it.

**What if I delete the plugin folder without uninstalling first?**
The `bin.mjs` hook is wrapped in a fail-safe `try / catch`, so T3 Code still boots normally. Still, running `.\uninstall.cmd -StopT3` first is recommended to restore a clean `server.asar`.

**Doesn't T3 Code already have a context window bar?**
T3 Code has a minimal hidden row inside the *Thread Details* sidebar (disabled by default). This plugin adds a persistent live meter right in the chat UI, turn-by-turn history, and **custom-threshold Auto-Compact** across every provider.

---

## 🛠️ Development & Architecture

- Zero external runtime dependencies (pure Node.js + built-in `node:sqlite`).
- Run the full automated test suite (12 tests, including a real `server.asar` copy dry-run):
  ```powershell
  node --test tests/*.test.mjs
  ```
- Deep dive into the internals (Electron `t3code://app/`, CSP, streaming ASAR repacking, `http.createServer` ESM hook, React Fiber `onCompactContext`, and Auto-Compact state machine): **[ARCHITECTURE.md](./ARCHITECTURE.md)** *(in Russian)*.

---

## 📄 License

[MIT](./LICENSE)
