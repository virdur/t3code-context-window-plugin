# 🧠 T3 Code Context Window Plugin

<p align="center">
  <b>🇬🇧 English</b> &nbsp;|&nbsp; <a href="./README.ru.md">🇷🇺 Русский</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22.5-339933?logo=node.js&logoColor=white" alt="Node.js >= 22.5" />
  <img src="https://img.shields.io/badge/dependencies-0-blue" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS-0078D6?logo=apple&logoColor=white" alt="Windows | macOS" />
  <img src="https://img.shields.io/badge/patch-100%25%20reversible-brightgreen" alt="100% Reversible Patch" />
  <img src="https://img.shields.io/badge/license-MIT-lightgrey" alt="MIT License" />
</p>

A lightweight, native-feeling plugin for **T3 Code** that shows your live **context window usage** directly inside the chat UI — and adds **custom-threshold Auto-Compact** so sessions automatically run `/compact` at any token limit you choose (`100K`, `200K`, `150,000`, etc.).

Works across all T3 Code providers: **Antigravity (Gemini)**, **Codex (GPT)**, **Claude**, and **OpenCode**.

---

## 👀 Preview

A sleek progress pill sits right next to your composer controls (or in the header / as a draggable floating pill). Click it to open the **Context Inspector** with live token breakdown, turn history, and **Auto-Compact**:

<table>
  <tr>
    <td align="center"><b>🌙 Dark Theme — Codex (Full Breakdown &amp; Turn Chart)</b></td>
    <td align="center"><b>☀️ Light Theme — Antigravity (Gemini 4)</b></td>
  </tr>
  <tr>
    <td><img src="./docs/screenshots/inspector-dark.png" alt="Context Window Inspector — Dark Theme (Codex)" /></td>
    <td><img src="./docs/screenshots/inspector-light.png" alt="Context Window Inspector — Light Theme (Antigravity)" /></td>
  </tr>
</table>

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
- **Multi-language UI (11 languages)** — automatically follows your T3 Code language setting (`en`, `ru`, `de`, `es`, `fr`, `zh`, `ja`, `ko`, `pt-BR`, `pl`, `sv`).
- **Native Theme Support** — inherits T3 Code's CSS variables for dark, light, and custom themes.
- **Zero npm dependencies & 100% reversible** — pure Node.js built-ins (`node:sqlite`, `node:http`, `node:crypto`), automatic `server.asar.bak` backup with SHA-256 verification.

---

## 🚀 Quick Install (1 command, works from any folder)

### Requirements
- **T3 Code** installed on **Windows** or **macOS**.
- **Node.js 22.5+** (check with `node -v`; on macOS: `brew install node`).

### Option 1 — One-Line Install (Recommended)

**Windows (PowerShell):**
```powershell
irm https://raw.githubusercontent.com/virdur/t3code-context-window-plugin/main/scripts/bootstrap.ps1 | iex
```

**macOS (Terminal — `zsh` / `bash`):**
```bash
curl -fsSL https://raw.githubusercontent.com/virdur/t3code-context-window-plugin/main/scripts/bootstrap.sh | bash
```

This automatically downloads the plugin to `~/.t3code-context-window-plugin`, closes T3 Code cleanly, creates a `.bak` backup of `server.asar` (Windows) or `app.asar` (macOS), applies the patch, and installs the global **`t3ctx`** command into your `PATH`.

Then **reopen T3 Code** — the context window pill appears automatically in your chat composer 🎉

<details>
<summary><b>Option 2 — Manual Install (Git / ZIP)</b></summary>

1. Clone or download this repository and **`cd` into its folder**:
   ```bash
   git clone https://github.com/virdur/t3code-context-window-plugin.git
   cd t3code-context-window-plugin
   ```

2. Install the plugin (closes T3 Code automatically and registers `t3ctx`):
   - **Windows (PowerShell):**
     ```powershell
     .\install.cmd -StopT3
     ```
   - **macOS (Terminal):**
     ```bash
     ./install.sh
     ```

3. Reopen T3 Code.

> 💡 **Keep the plugin folder in place after installing** — T3 Code's local server loads the plugin bridge directly from this directory.

</details>

---

## 🖱️ Usage

- **Click the pill** to open or close the Context Inspector.
- **Set Auto-Compact** — pick any preset (`100K`, `200K`, …) or enter a custom number (e.g. `175k` or `175000`) and click **Set**.
- **Move the widget** — switch between **Composer**, **Header**, or **Floating** (draggable anywhere on screen; position is saved).
- **Toggle visibility** — press **`Alt + Shift + C`** (Windows) or **`Option + Shift + C`** (macOS).

---

## 🔄 Managing, Updating & Uninstalling

After installing, the global **`t3ctx`** command works from **any terminal window** on both Windows and macOS (no `cd` needed — open a new terminal tab or run `source ~/.zshrc` on macOS):

| Action | Command (from any folder) |
|---|---|
| Check installation status | `t3ctx status` |
| Re-apply after a T3 Code update | `t3ctx reapply` |
| Pull latest plugin updates & re-apply | `t3ctx update` |
| **Cleanly uninstall (byte-for-byte restore)** | `t3ctx uninstall` |
| Uninstall & remove `t3ctx` from `PATH` | `t3ctx uninstall -RemoveCli` *(Win)* / `t3ctx uninstall --remove-cli` *(macOS)* |
| Safe dry-run test (never touches live T3 Code) | `t3ctx dry-run` |

<sub>Prefer local scripts? `cd` into the plugin folder and run `.\status.cmd` / `.\reapply.cmd -StopT3` / `.\uninstall.cmd -StopT3` (Windows) or `./status.sh` / `./reapply.sh` / `./uninstall.sh` (macOS).</sub>

---

## ❓ FAQ

**Is this safe? Does it read my chats or auth tokens?**
Yes, it is 100% local and read-only. It never sends any network requests outside `127.0.0.1`, never touches auth/secret tables, and only reads numeric token counters, model metadata, and run status from `statev2.sqlite`.

**Why does T3 Code need to be closed during install?**
Windows locks `resources\server.asar` while `T3 Code (Beta).exe` is running. Passing `-StopT3` cleanly closes T3 Code before patching and creating `server.asar.bak`.

**How does macOS support work?**
On macOS, T3 Code bundles its local server inside `Contents/Resources/app.asar` (instead of a separate `server.asar`). The patcher automatically locates `/Applications/T3 Code (Beta).app` (or `T3 Code.app` / `~/Applications/...`), backs up `app.asar` (and `Info.plist` if `ElectronAsarIntegrity` is present), updates the integrity hash, and applies ad-hoc `codesign --force --deep --sign -` so Apple Silicon launches cleanly. It only asks for `sudo` if `/Applications` is not writable by your user. *(Note: macOS support is covered by automated `.app` / `Info.plist` / `bash` tests, but has not yet been tested on physical Mac hardware — issue reports and PRs are welcome!)*

**What happens when T3 Code updates?**
An app update replaces `server.asar` (Windows) or `app.asar` (macOS) with the new version, so the plugin simply disappears without breaking anything. Run `t3ctx reapply` from any terminal to re-enable it.

**What if I delete the plugin folder without uninstalling first?**
The `bin.mjs` hook is wrapped in a fail-safe `try / catch`, so T3 Code still boots normally. Still, running `t3ctx uninstall -RemoveCli` first is recommended to restore a clean `server.asar`.

**Doesn't T3 Code already have a context window bar?**
T3 Code has a minimal hidden row inside the *Thread Details* sidebar (disabled by default). This plugin adds a persistent live meter right in the chat UI, turn-by-turn history, and **custom-threshold Auto-Compact** across every provider.

---

## 🛠️ Development & Architecture

- Zero external runtime dependencies (pure Node.js + built-in `node:sqlite`).
- Run the full automated test suite (including a real `server.asar` copy dry-run):
  ```powershell
  node --test tests/*.test.mjs
  ```
- Deep dive into the internals (Electron `t3code://app/`, CSP, streaming ASAR repacking, `http.createServer` ESM hook, React Fiber `onCompactContext`, and Auto-Compact state machine): **[ARCHITECTURE.md](./ARCHITECTURE.md)** *(in Russian)*.

---

## 📄 License

[MIT](./LICENSE)
