# Neon Relay

[![Node.js 22+](https://img.shields.io/badge/node-%3E%3D22-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Chalk Colors](https://img.shields.io/badge/terminal-Chalk%20Truecolor-0ea5e9)](#architecture)
[![Telegram Remote](https://img.shields.io/badge/remote-Telegram%20Bot-26A5E4?logo=telegram&logoColor=white)](#remote-control-via-telegram-iphone--mobile)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**A lightweight terminal coding agent for Gemini 4 Neon—controllable locally in your terminal or remotely from your phone via Telegram, with rich Chalk terminal Markdown rendering, full step-by-step audit protocoling, and ready-to-train Linux/shell dataset export.**

Neon Relay runs straight from Node.js 22+ with no build step and just one tiny dependency (`chalk`) for rich Truecolor/256-color terminal rendering. Start it on your laptop or on a remote Linux server, control it from your iPhone via Telegram with **no public IP or open firewall ports**, and automatically capture secret-redacted JSONL trajectories of every reasoning trace, tool call, shell command, approval decision, and exit code for training command-line agents.

---

## Highlights

- **Remote control from your phone via Telegram** — Start `neon-relay --telegram` on any remote Linux/macOS box and control it from Telegram on iPhone/Android (text + voice notes, live step updates, inline question & shell-approval buttons, optional 👍/👎 training tags) using outbound long-polling—no open ports, no webhooks, no ngrok.
- **Rich terminal Markdown & Truecolor styling** — Powered by `chalk` with automatic 24-bit/256-color/16-color detection, streaming Markdown headings/tables/lists/links, and syntax-colored code blocks & diffs (automatically raw Markdown when piped or with `NO_COLOR=1`).
- **Step-by-step audit protocol (`neon.audit.v1`)** — Every local and Telegram session is automatically logged to append-only JSONL (`~/.neon/audit/`) with monotonic sequence numbers, latencies, token usage, reasoning traces, shell outputs, and Git/OS environment snapshots.
- **Offline training dataset export** — Convert any audit file or directory into SFT/RL/RLHF datasets in two built-in formats (`trajectories` and `shell`) with zero API calls required.
- **Dual-control terminal + Telegram & live usage stats** — Starting `--telegram` in an interactive terminal keeps the local `you ›` prompt active alongside Telegram on the same shared session and FIFO queue (and falls back cleanly to headless relay mode under `systemd`/non-TTY). The pinned status bar displays live cumulative token usage (`↑in ↓out`) plus optional USD cost estimates.
- **Smart tool execution & 400k compaction** — Parallel read-only tool batching (`list_directory`, `read_file`, `search_files`), sequential `shell` execution with optional approval (`--confirm`), and automatic inline/background history summarization at 400,000 tokens.

---

## Quick Start

### Requirements

- **Node.js 22+**
- A Gemini API key (`GEMINI_API_KEY` or `GOOGLE_API_KEY`)
- *(Optional)* A Telegram bot token from `@BotFather` for [remote mobile control](#remote-control-via-telegram-iphone--mobile)
- *(Optional)* `ffmpeg` on your `PATH` for local `/voice` recording on macOS *(not needed for Telegram voice notes)*

### Install

```sh
git clone https://github.com/alexanderfrey/neon-relay.git
cd neon-relay
npm install
cp .env.example .env
chmod 600 .env
# Add your GEMINI_API_KEY to .env (or export GEMINI_API_KEY=...)
```

*(Optional)* Link it globally as `neon-relay`:

```sh
npm link
```

### Run Locally in Your Terminal

```sh
cd ~/Projects/my-project
neon-relay
# or without npm link: ~/Projects/neon-relay/neon.mjs
```

Single-shot or piped usage (progress logs go to `stderr`, streamed reply goes to `stdout`):

```sh
neon-relay -C ~/Projects/my-project "Inspect the repository and explain how tests are structured."
git diff | neon-relay --confirm "Review this diff for potential bugs."
```

---

## Remote Control via Telegram (iPhone / Mobile)

Run `neon-relay` on a remote Linux server (or your workstation at home) and control it directly from Telegram on your phone. Because Neon Relay uses **outbound HTTPS long-polling**, your machine does **not** need a public IP, domain, SSL cert, or open firewall ports.

### Step 1: Create a Telegram bot & copy the token (~1 minute)

1. Open Telegram and message **`@BotFather`**.
2. Send `/newbot`, choose a display name and username (e.g. `my_neon_bot`).
3. `@BotFather` replies with your **HTTP API token** (looks like `1234567890:AAxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx`). Tap to copy it.
   - *(Need to find it again later? Send `/mybots` to `@BotFather` → pick your bot → **API Token**.)*

### Step 2: Add your keys to `.env` on the remote machine

```sh
cat <<'EOF' > ~/neon-relay/.env
GEMINI_API_KEY=your_gemini_api_key
TELEGRAM_BOT_TOKEN=1234567890:AAxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
EOF
chmod 600 ~/neon-relay/.env
```

### Step 3: Pair & lock the bot to your Telegram account

Start Neon Relay once without `TELEGRAM_ALLOWED_USERS` set:

```sh
~/neon-relay/neon.mjs --telegram --confirm -C ~/Projects/my-project
```

You'll see:

```text
◆ Neon Relay (Telegram)  @your_bot_name
  workspace · ~/Projects/my-project
  audit · ~/.neon/audit/...
  ⚠ Setup mode: TELEGRAM_ALLOWED_USERS is empty. Message your bot to get your user ID; commands are blocked until allowlisted.
```

1. Open your bot in Telegram and tap **Start** (or send `hi`).
2. It safely **refuses to run anything** and replies with your numeric Telegram user ID (e.g. `123456789`).
3. Press `Ctrl-C` in the terminal, add your user ID to `.env`, and restart:

```sh
echo "TELEGRAM_ALLOWED_USERS=123456789" >> ~/neon-relay/.env
```

From now on, **only** your allowlisted Telegram user ID(s) can interact with the bot—everyone else is ignored.

### Step 4: Keep it running persistently on a remote server

**Option A — `tmux` (fastest):**

```sh
tmux new -s neon '~/neon-relay/neon.mjs --telegram --confirm -C ~/Projects/my-project'
# Detach with Ctrl-B then D; reattach later with: tmux attach -t neon
```

**Option B — `systemd` user service (auto-restarts & survives reboots on Linux):**

```ini
# ~/.config/systemd/user/neon-relay.service
[Unit]
Description=Neon Relay Telegram Agent
After=network-online.target

[Service]
Type=simple
WorkingDirectory=%h/neon-relay
ExecStart=/usr/bin/env node %h/neon-relay/neon.mjs --telegram --confirm -C %h/Projects/my-project
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

Enable and start it:

```sh
systemctl --user daemon-reload
systemctl --user enable --now neon-relay
journalctl --user -u neon-relay -f
```

### What you can do from Telegram

- **Text, voice notes, screenshots & files** — Send text, hold the mic icon for a voice note (`audio/ogg`—no `ffmpeg` needed), attach screenshots/photos, or upload PDFs and UTF-8 code/log files.
- **Mobile-optimized HTML formatting** — Replies render with Telegram HTML (`<pre><code>` blocks with Telegram’s Copy button, mobile-friendly tables, `•`/`✅` lists, inline code, links with web previews disabled, and blockquotes), with automatic plain-text fallback. Shell approvals, `ask_user` prompts, `/status`, and `/help` use structured HTML cards, and finished task step logs automatically collapse into native expandable cards (`<blockquote expandable>`).
- **Interactive questions with buttons** — When Neon needs clarification or a decision (`ask_user`), it sends tappable inline buttons in Telegram (and you can always reply with custom text instead).
- **Interactive shell approvals** — Start with `--confirm` (or toggle `/auto off` in chat) to review proposed shell commands with **✅ Run / ⚡ Always / ❌ Decline** buttons before execution.
- **Live step updates, one-tap cancel & queuing** — See typing status and a live progress message with a **⛔ Cancel** button updating on each round, file read, search, and shell exit code. Send follow-up prompts while a task is running to queue them in order.
- **Optional 👍/👎 training tags** — Completed replies include **👍 Good / 👎 Bad** buttons that write `turn.annotation` labels directly into your audit JSONL log. Toggle them off/on anytime with `/feedback off` / `/feedback on` (or start with `--no-feedback-buttons` / `TELEGRAM_FEEDBACK_BUTTONS=0`).
- **Native `/` command menu & button pickers** — Commands auto-populate Telegram’s `/` menu on startup (`setMyCommands`); `/effort` and `/auto` open tappable inline button pickers.

---

## CLI Options & Environment Variables

| Flag | Environment Variable | Default | Description |
| --- | --- | --- | --- |
| `-C, --workspace <dir>` | — | `.` | Target workspace directory |
| `--effort <level>` | `NEON_EFFORT` | `default` | Thinking effort: `default`, `minimal`, `low`, `medium`, `high` |
| `-y, --yes` | `NEON_AUTO_APPROVE=1` | enabled | Auto-approve shell commands without prompting |
| `--confirm` | `NEON_AUTO_APPROVE=0` | — | Prompt before running each shell command (`y`/`N`/`a`/`v` in CLI, buttons in Telegram); declines in non-interactive runs |
| `--telegram` | — | off | Enable Telegram remote control (hybrid terminal + Telegram in a TTY, headless relay when non-TTY) |
| `--telegram-token <tok>` | `TELEGRAM_BOT_TOKEN` | — | Bot token from `@BotFather` |
| `--telegram-user <id>` | `TELEGRAM_ALLOWED_USERS` | — | Allowlisted numeric Telegram user ID(s) (repeatable or comma-separated) |
| `--no-feedback-buttons` | `TELEGRAM_FEEDBACK_BUTTONS=0` | on | Hide 👍/👎 training feedback buttons on Telegram replies (also toggleable via `/feedback`) |
| `--audit <file\|dir\|off>` | `NEON_AUDIT_FILE` / `NEON_AUDIT_DIR` | `~/.neon/audit` | Audit log destination (`.jsonl` file or directory) or `off` |
| `--no-audit` | `NEON_AUDIT=0` | — | Disable session audit logging |
| `--export-audit <file\|dir>` | — | — | Export raw audit JSONL file(s) to training JSONL and exit (offline) |
| `--export-format <fmt>` | — | `trajectories` | Export format: `trajectories` or `shell` |
| `--export-out <file>` | — | `stdout` | Output file for `--export-audit` |
| `-h, --help` | — | — | Show CLI usage and slash commands |
| — | `NEON_INPUT_COST_PER_M` / `NEON_OUTPUT_COST_PER_M` | — | Optional USD per 1M input/output tokens to display estimated session cost in status bar and `/status` |
| — | `NEON_CACHED_INPUT_COST_PER_M` | input rate | Optional USD per 1M cached input tokens |
| — | `NO_COLOR=1` | — | Disable ANSI colors for monochrome output |

---

## Interactive Commands

Slash commands take effect immediately even while a background task is running:

| Command | CLI | Telegram | Description |
| --- | :-: | :-: | --- |
| `/status` | ✓ | ✓ | Show model, workspace, context tokens, cumulative token usage/cost, queue, and audit counters |
| `/effort [level]` | ✓ | ✓ | Show or change thinking effort (`default`, `minimal`, `low`, `medium`, `high`) |
| `/auto [on\|off]` | ✓ | ✓ | Toggle shell command auto-approval |
| `/feedback [on\|off]` | — | ✓ | Toggle 👍/👎 training feedback buttons on completed replies |
| `/queue [clear]` | ✓ | ✓ | Inspect or clear queued follow-up instructions |
| `/expand [id\|list]` | ✓ | — | Show the full text of collapsed multiline or long shell commands |
| `/audit [status]` | ✓ | ✓ | Show audit log path, session ID, and live event/shell counters |
| `/audit off` / `/audit on` | ✓ | ✓ | Pause or resume audit logging mid-session |
| `/audit tag <label> [note]` | ✓ | ✓ | Tag the last turn (e.g. `/audit tag good` or `/audit tag bad wrong flags`) |
| `/audit note <text>` | ✓ | ✓ | Attach a free-form note to the last turn |
| `/audit export [trajectories\|shell] [file]` | ✓ | ✓ | Flush and export the current session log to a training dataset |
| `/voice [seconds]` | ✓ | — | Record audio from the default macOS mic (1–60s, default 10s; Enter/Space to send) |
| `/cancel` | ✓ | ✓ | Cancel the active turn and clear queued instructions |
| `/reset` | ✓ | ✓ | Cancel active work, clear conversation history, and start a fresh trajectory segment |
| `/exit` | ✓ | — | Flush the audit log and end the session |
| `/help` | ✓ | ✓ | Show available commands |

**Terminal keyboard shortcuts:**
- **Ctrl-C with text in prompt** — clears your current draft without interrupting running background work
- **Ctrl-C on empty prompt** — cancels the active turn and clears queued instructions
- **Ctrl-C twice while idle** (or **Ctrl-D**) — exits cleanly

---

## Audit Protocol & Training Data Export

Every session (local CLI or Telegram) is recorded step-by-step as an append-only JSONL stream (`neon.audit.v1`) under `~/.neon/audit/<timestamp>_<sessionId>.jsonl`.

### Captured Events

| Event | What It Records |
| --- | --- |
| `session.start` / `session.end` | Model, effort, interface (`cli`/`telegram`), OS/arch/kernel/Node version, shell, workspace, Git branch/commit/dirty state, system prompt, tool declarations, session totals |
| `turn.start` / `turn.end` | Input source (`interactive`, `voice`, `telegram`, `telegram_voice`, `cli`, `stdin`), user prompt parts, round/tool/shell counts, duration, final status (`completed`, `cancelled`, `error`) |
| `model.request` / `model.retry` / `model.response` / `model.error` | Context size, retry attempts, thinking trace (`thoughts`), visible text, tool calls, token usage metadata, latency |
| `tool.call` / `tool.approval` / `tool.result` | Tool arguments, parallel flag, approval decision (`auto_approved`, `approved`, `approved_always`, `declined`, `cancelled`) & wait time, exact shell command, `cwd`, `exitCode`, `signal`, `timedOut`, `stdout`/`stderr` (up to 64 KiB each with byte counts), and workspace tool outputs |
| `context.compressed` | Inline or background compaction before/after token counts and summary |
| `session.setting` / `session.reset` | Mid-session `/effort`, `/auto`, `/feedback`, and `/reset` boundaries |
| `turn.annotation` | Human labels and notes added via Telegram 👍/👎 buttons, `/audit tag`, or `/audit note` |

### Exporting Datasets (Offline)

No API key is required to export saved logs:

```sh
# 1. Multi-turn chat + tool-calling trajectories (OpenAI / HuggingFace style)
neon-relay --export-audit ~/.neon/audit \
  --export-format trajectories \
  --export-out trajectories.jsonl

# 2. Per-shell-command steps (for Linux command SFT / RL / filtering)
neon-relay --export-audit ~/.neon/audit \
  --export-format shell \
  --export-out shell-steps.jsonl
```

#### Example: `trajectories` record (`neon.training.trajectory.v1`)

```json
{
  "schema": "neon.training.trajectory.v1",
  "sessionId": "abc12345-...",
  "segmentIndex": 0,
  "turnIds": [1],
  "environment": { "os": "linux", "arch": "x64", "shell": "/bin/sh", "workspace": "/repo", "git": { "branch": "main", "commit": "...", "dirty": false, "dirtyFiles": 0 } },
  "model": "gemini-4-neon",
  "effort": "medium",
  "messages": [
    { "role": "system", "content": "You are a concise, collaborative terminal assistant..." },
    { "role": "user", "content": "Count lines in *.log files" },
    {
      "role": "assistant",
      "content": "",
      "reasoning": "I should use find and wc -l.",
      "tool_calls": [
        { "id": "call_1_1_0", "type": "function", "function": { "name": "shell", "arguments": "{\"command\":\"find . -name '*.log' -exec wc -l {} +\"}" } }
      ]
    },
    { "role": "tool", "tool_call_id": "call_1_1_0", "name": "shell", "content": "{\"exitCode\":0,\"signal\":null,\"stdout\":\"42 ./app.log\\n\",\"stderr\":\"\"}" },
    { "role": "assistant", "content": "There are 42 lines in `./app.log`." }
  ],
  "stats": { "turns": 1, "completedTurns": 1, "toolCalls": 1, "shellCalls": 1, "shellSuccesses": 1, "shellFailures": 0, "declinedShellCalls": 0 },
  "annotations": [{ "turnId": 1, "label": "good", "note": "clean one-liner" }]
}
```

#### Example: `shell` record (`neon.training.shell-step.v1`)

```json
{
  "schema": "neon.training.shell-step.v1",
  "sessionId": "abc12345-...",
  "turnId": 1,
  "round": 1,
  "callIndex": 0,
  "userGoal": "Count lines in *.log files",
  "reasoning": "I should use find and wc -l.",
  "priorCommands": [],
  "command": "find . -name '*.log' -exec wc -l {} +",
  "cwd": "/repo",
  "approval": "auto_approved",
  "status": "ok",
  "exitCode": 0,
  "signal": null,
  "timedOut": false,
  "stdout": "42 ./app.log\n",
  "stderr": "",
  "stdoutBytes": 13,
  "stderrBytes": 0,
  "durationMs": 18,
  "succeeded": true,
  "annotations": [{ "turnId": 1, "label": "good", "note": "clean one-liner" }]
}
```

---

## Architecture

| File | Responsibility |
| --- | --- |
| `neon.mjs` | CLI entrypoint, interactive terminal UI, voice capture, flag routing (`--telegram`, `--export-audit`) |
| `agent.mjs` | Shared Gemini streaming client, retry/backoff, tool loop, shell execution, context compaction |
| `telegram.mjs` | Zero-dependency Telegram Bot API long-polling relay, allowlist auth, voice download, inline approval & feedback buttons |
| `audit.mjs` | Append-only JSONL audit logger, secret/blob sanitization, OS/Git environment capture, offline trajectory & shell dataset exporter |
| `tools.mjs` | Workspace-sandboxed `list_directory`, `read_file`, `search_files`, protected-path filtering, parallel batch scheduler |
| `context.mjs` | Token accounting, 400k-token compression planning, transcript serialization, background compactor |
| `gemini-stream.mjs` | UTF-8/SSE parser for Gemini streams and chunk-safe API key redaction |
| `terminal.mjs` | Chalk-powered Truecolor theme, streaming Markdown/code/table renderer, pinned status bar, live prompt redraw engine |
| `queue.mjs` | Non-blocking FIFO turn queue with per-task `AbortController` cancellation |
| `*.test.mjs` | Native `node:test` test suites covering every module |

---

## Security & Privacy

- **Strict Telegram allowlist (fail-closed)**: If `TELEGRAM_ALLOWED_USERS` is unset, `--telegram` runs in setup mode and refuses to execute any prompt or command until your numeric user ID is explicitly allowlisted.
- **Secret redaction**: Gemini API keys and Telegram bot tokens are redacted from streamed output, Telegram messages, error logs, tool results sent back to Gemini, and audit files. The audit logger also scrubs common token formats (`AIza...`, `ghp_...`, `github_pat_...`, `sk-...`, `Bearer ...`, `x-goog-api-key`, Telegram bot tokens) and replaces binary audio / opaque thought signatures with SHA-256 digests and byte lengths.
- **Owner-only audit files**: Audit directories are created with mode `0700` and JSONL files with mode `0600`.
- **Workspace path protection**: Built-in file tools block traversal outside the workspace and skip sensitive paths (`.env*`, `.git`, `.ssh`, `.npmrc`, `id_rsa`, `id_ed25519`, `*.pem`, `*.key`, `*.p12`).
- **Shell execution permissions**: Shell commands execute under your local user permissions with a 60-second timeout. Use `--confirm` or `/auto off` whenever you want to review commands before execution.
- **External APIs**: Prompts, voice recordings, read file contents, and tool outputs are sent to the Gemini API (and in `--telegram` mode, messages and command summaries pass through the Telegram Bot API). Chat history stays in memory until `/reset` or `/exit`.

---

## Working with Neon from Codex

You can launch and reuse an interactive Neon session from Codex (`./neon.mjs -C .`), send follow-up tasks at the `you ›` prompt, review shell approvals when running with `--confirm`, and keep conversation history (plus automatic context summaries) alive across tasks until the process exits.

---

## Development & Testing

Run the full test suite and syntax checks:

```sh
npm test
npm run check
```

---

## License

[MIT](LICENSE)
