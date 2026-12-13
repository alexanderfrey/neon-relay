<div align="center">

# ◆ Neon Relay

### Control your coding agent from your terminal *and* your phone — on Gemini, OpenRouter, or your own vLLM GPUs.

[![Node.js 22+](https://img.shields.io/badge/node-%3E%3D22-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Backends](https://img.shields.io/badge/backends-Gemini%20%C2%B7%20OpenRouter%20%C2%B7%20vLLM-8b5cf6)](#attach-any-backend-gemini-openrouter-vllm)
[![Telegram Remote](https://img.shields.io/badge/remote-Telegram%20Bot-26A5E4?logo=telegram&logoColor=white)](#remote-control-via-telegram-iphone--mobile)
[![Truecolor Markdown](https://img.shields.io/badge/terminal-Chalk%20Truecolor-0ea5e9)](#why-neon-relay)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[Features](#why-neon-relay) · [Quick Start](#quick-start) · [Backends](#attach-any-backend-gemini-openrouter-vllm) · [Telegram Mobile](#remote-control-via-telegram-iphone--mobile) · [Audit & Training Export](#audit-protocol--training-data-export) · [CLI Reference](#cli-options--environment-variables)

</div>

---

## Why Neon Relay?

Neon Relay is a fast, lightweight Node.js 22+ coding agent with **no build step** and just **one dependency** (`chalk`). Start it locally or on a remote GPU/Linux box, control the **same live session** from both your terminal and Telegram on your phone (with **no public IP or open firewall ports**), switch freely between **Gemini**, **OpenRouter**, and **vLLM**, and automatically record secret-redacted JSONL trajectories ready for SFT/RL training.

| | Feature | What You Get |
| :-: | --- | --- |
| 📱 | **Dual-Control Terminal + Telegram** | Run `--telegram` in a terminal to type locally at `you ›` **and** control the exact same conversation & FIFO queue from your phone. Runs headless automatically under `systemd` / non-TTY. |
| 🔌 | **Any Model Backend** | Works out of the box with **Gemini** (`gemini-4-neon`), **OpenRouter** (hundreds of models with automatic live USD cost), **vLLM** (auto-discovers model & `max_model_len`, no key needed), or any OpenAI-compatible API. |
| 💬 | **Native Mobile Controls** | Send text, iPhone voice notes, screenshots, PDFs, or log files. Answer Neon’s `ask_user` questions and `--confirm` approvals with tappable inline buttons, cancel live tasks with `/cancel`, and read formatted code blocks + collapsible task logs. |
| 🎨 | **Truecolor Terminal UX** | Chalk-powered streaming Markdown with syntax-highlighted code blocks & diffs, aligned tables, non-blocking live prompt, collapsible shell commands (`/expand`), and a pinned status bar showing **context size + token usage + USD cost**. |
| 🧾 | **Audit Log & Dataset Export** | Every session is automatically logged to `~/.neon/audit/` (`neon.audit.v1`) with reasoning traces, tool calls, shell outputs, exit codes, Git/OS snapshots, and 👍/👎 labels—exportable offline to `trajectories` or `shell` JSONL datasets. |
| ⚡ | **Built for Real Coding Work** | Unlimited tool rounds, workspace-sandboxed editing tools (`edit_file`, `multi_edit`, `write_file`, `delete_file`, `move_file`), parallel read & distinct-path write batching, ripgrep-accelerated `find_files`/`search_files`, auto-loaded `NEON.md`/`AGENTS.md`/`CLAUDE.md` + workspace/Git priming, mid-turn `/steer`, `--resume` from audit logs, micro-compaction + prompt caching, and strict secret redaction across output, tool results, and logs. |

```text
◆ Neon  anthropic/claude-sonnet-4 · effort: default  auto-approve
  ~/Projects/my-app
  backend · openrouter (https://openrouter.ai/api/v1) · ctx 128k
  telegram · @my_neon_bot (allowed: 123456789)
  audit · ~/.neon/audit/2026-04-12_18-30-00Z_a1b2c3d4.jsonl

▸ Background task #1 started · [tg] Run the test suite and fix the failing parser test
[telegram] Task #1 completed (3 rounds · 2 shell · 6.4s · ctx 14,200/128k (11%) · ↑24.8k ↓3.1k · $0.084)

you › Now add a regression test for empty input and commit
────────────────────────────────────────────────────────────────────────────────────────────────────
anthropic/claude-sonnet-4 · ctx 14,200 / 128k · ↑24.8k ↓3.1k · $0.084 · Ready · auto · tg
```

---

## Quick Start

### Requirements

- **Node.js 22+**
- Credentials for your chosen backend: **Gemini** (`GEMINI_API_KEY`), **OpenRouter** (`OPENROUTER_API_KEY`), or a local/remote **vLLM** server (no key required)
- *(Optional)* A Telegram bot token from `@BotFather` for [remote mobile control](#remote-control-via-telegram-iphone--mobile)
- *(Optional)* `ffmpeg` on `PATH` for local macOS `/voice` recording *(not needed for Telegram voice notes)*

### Install (macOS & Linux)

**Option 1 — One-line global install (run `neon` from any directory):**

```sh
# On macOS (if you don't have Node 22+ yet): brew install node
npm install -g github:alexanderfrey/neon-relay
```

**Option 2 — Clone & link for local development:**

```sh
git clone https://github.com/alexanderfrey/neon-relay.git
cd neon-relay
npm install
npm link
```

Both options install the `neon` (and `neon-relay`) command globally so you can launch it from **any project directory** just by typing `neon`.

### Configure Keys (Global `~/.neon/.env`)

Put your API keys in `~/.neon/.env` once so `neon` works from any directory (shell env vars and a repo-local `.env` also work and take precedence):

```sh
mkdir -p ~/.neon && chmod 700 ~/.neon
cat <<'EOF' > ~/.neon/.env
GEMINI_API_KEY=your_gemini_api_key
# OPENROUTER_API_KEY=sk-or-v1-...
# TELEGRAM_BOT_TOKEN=1234567890:AA...
# TELEGRAM_ALLOWED_USERS=123456789
EOF
chmod 600 ~/.neon/.env
```

### Run From Any Directory

```sh
# 1. Start in your current project directory (default: Gemini)
cd ~/Projects/my-project
neon

# 2. Hybrid terminal + Telegram session (control from desk AND phone!)
neon --telegram

# 3. Single-shot or piped CLI (raw Markdown when piped/redirected)
neon "Inspect the repo and explain how tests are structured."
git diff | neon --confirm "Review this diff for potential bugs."
```

---

## Attach Any Backend (Gemini, OpenRouter, vLLM)

Switch models or providers per command without changing code—all features (tools, streaming Markdown, Telegram remote, audit logs, compaction) work identically across backends.

```sh
# Gemini (default: gemini-4-neon, 400k context)
neon-relay -C ~/Projects/my-project
neon-relay -m gemini-2.5-pro -C ~/Projects/my-project

# OpenRouter (automatic live USD cost tracking from OpenRouter usage metadata)
OPENROUTER_API_KEY=sk-or-v1-... neon-relay --provider openrouter -m anthropic/claude-sonnet-4
neon-relay --provider openrouter -m qwen/qwen3-coder --telegram -C ~/Projects/my-project

# Local or remote vLLM (auto-discovers served model & max_model_len if -m is omitted; no API key required)
neon-relay --provider vllm -C ~/Projects/my-project
neon-relay --provider vllm --base-url http://gpu-box:8000/v1 -m Qwen/Qwen3-32B --telegram

# Any other OpenAI-compatible server (Ollama, LiteLLM, LM Studio, OpenAI)
neon-relay --provider openai --base-url http://localhost:11434/v1 -m qwen2.5-coder:32b
```

**Smart auto-detection:**
- Passing `--base-url http://my-gpu:8000/v1` (or setting `VLLM_BASE_URL`) automatically selects `vllm` (or `openrouter` if the URL contains `openrouter.ai`).
- Setting `OPENROUTER_API_KEY` with an `org/model` name (e.g. `-m anthropic/claude-sonnet-4`) automatically selects `openrouter`.
- On **OpenRouter**, exact per-request USD cost is read straight from the API response. On **Gemini** or **vLLM**, you can optionally set `NEON_INPUT_COST_PER_M` and `NEON_OUTPUT_COST_PER_M` to display estimated USD costs in the status bar and `/status`.

---

## Remote Control via Telegram (iPhone / Mobile)

Run `neon-relay --telegram` on your laptop or a remote Linux/GPU server and control it straight from Telegram on your phone. Because it uses **outbound HTTPS long-polling**, you need **no public IP, no domain, no webhooks, and no open firewall ports**.

### Mobile Experience Highlights

- **Text, voice notes, screenshots & files** — Type instructions, hold the mic icon for native voice notes (`audio/ogg`, no `ffmpeg` needed), send UI bug screenshots/photos, or upload PDFs and UTF-8 code/log files.
- **Mobile-optimized HTML formatting** — Code blocks render in `<pre><code>` with Telegram’s built-in **Copy** button; narrow tables render in aligned monospace and wide tables automatically become scannable mobile cards; noisy web link previews are disabled.
- **Collapsible live progress cards** — Watch tool steps live and cancel anytime with `/cancel`; once finished, tool steps collapse automatically into a native expandable card (`<blockquote expandable>`).
- **Clean chat with question-only inline buttons** — Inline buttons appear only when Neon needs your input (`ask_user` questions or `--confirm` approvals), keeping replies uncluttered.
- **Native `/` command menu** — Commands auto-register in Telegram’s `/` menu on startup.
- **Shared terminal + phone session (live mirrored)** — When launched in an interactive terminal, both your local `you ›` prompt and Telegram share the same session, memory, settings, and FIFO queue. Local CLI prompts, live working/approval status, tool steps, and full replies mirror silently to Telegram in real time, and `/history [n|all]` lets you pull the full conversation history anytime.

### Setup in 3 Steps

1. **Create a bot:** Message **`@BotFather`** on Telegram → `/newbot` → copy the HTTP API token.
2. **Add keys to `.env`:**
   ```sh
   cat <<'EOF' > ~/neon-relay/.env
   GEMINI_API_KEY=your_gemini_api_key
   TELEGRAM_BOT_TOKEN=1234567890:AAxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
   EOF
   chmod 600 ~/neon-relay/.env
   ```
3. **Pair & lock to your Telegram account (fail-closed):**
   ```sh
   ~/neon-relay/neon.mjs --telegram --confirm -C ~/Projects/my-project
   ```
   Message your bot once in Telegram—in setup mode it safely blocks execution and replies with your numeric user ID. Add it to `.env` and restart:
   ```sh
   echo "TELEGRAM_ALLOWED_USERS=123456789" >> ~/neon-relay/.env
   ```
   From then on, **only** your allowlisted user ID(s) can talk to the bot.

<details>
<summary><strong>Running persistently on a remote server (<code>tmux</code> or <code>systemd</code>)</strong></summary>

**Option A — `tmux` (keeps hybrid interactive prompt available when you reattach):**

```sh
tmux new -s neon '~/neon-relay/neon.mjs --telegram -C ~/Projects/my-project'
# Detach: Ctrl-B then D · Reattach: tmux attach -t neon
```

**Option B — `systemd` user service (headless daemon, auto-restarts on boot):**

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

```sh
systemctl --user daemon-reload
systemctl --user enable --now neon-relay
journalctl --user -u neon-relay -f
```

</details>

---

## Audit Protocol & Training Data Export

Every session (local, hybrid, or headless Telegram—across Gemini, OpenRouter, and vLLM) is logged step-by-step as an append-only JSONL stream (`neon.audit.v1`) under `~/.neon/audit/<timestamp>_<sessionId>.jsonl` with `0700`/`0600` permissions and automatic secret/blob sanitization.

Export saved logs offline (no API key required) into ready-to-train **multi-turn tool-calling trajectories** or **per-command Linux/shell steps**:

```sh
# 1. Multi-turn chat + reasoning + tool-calling trajectories (SFT / RLHF)
neon-relay --export-audit ~/.neon/audit \
  --export-format trajectories \
  --export-out trajectories.jsonl

# 2. Per-shell-command steps (Linux command SFT / RL / filtering)
neon-relay --export-audit ~/.neon/audit \
  --export-format shell \
  --export-out shell-steps.jsonl
```

<details>
<summary><strong>Captured event types & example exported JSONL records</strong></summary>

| Event | What It Records |
| --- | --- |
| `session.start` / `session.end` | Provider, model, base URL, context limit, effort, interface, OS/arch/kernel/Node version, workspace, Git branch/commit/dirty state, system prompt, tool schemas, totals |
| `turn.start` / `turn.end` | Input source (`interactive`, `voice`, `telegram`, `telegram_voice`, `telegram_photo`, `telegram_document`, `cli`, `stdin`), prompt parts, round/tool/shell counts, duration, status |
| `model.request` / `model.retry` / `model.response` / `model.error` | Context size, retries, reasoning trace (`thoughts`), visible text, tool calls, token usage metadata, latency |
| `workspace.baseline` | Pre-session working-tree state (Git commit/branch, pre-existing dirty/untracked file diffs, hashes; protected files redacted) |
| `tool.call` / `tool.approval` / `tool.result` | Tool arguments, parallel flag, approval decision & wait time, structured `read_file` line ranges (`startLine`/`endLine`/`totalLines`), shell command, `cwd`, `exitCode`, `signal`, `timedOut`, `stdout`/`stderr` (up to 64 KiB each), `ask_user` answers |
| `file.changes` | Exact per-edit and per-shell file deltas (added/modified/deleted files, unified diffs, SHA-256 hashes, byte counts, Git branch/commit transitions; binaries & protected files safely summarized) |
| `context.compressed` | Inline or background compaction token counts and summary |
| `session.setting` / `session.reset` | Mid-session `/effort`, `/auto`, `/feedback`, and `/clear` boundaries |
| `review.request` / `review.result` / `review.error` | Codex reviewer prompts, persistent thread IDs, verdicts (`lgtm`/`suggestions`/`issues`), critiques, and latencies |
| `turn.annotation` | Human labels/notes from Telegram 👍/👎 buttons, `/audit tag`, or `/audit note` |

**`trajectories` record (`neon.training.trajectory.v1`):**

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

**`shell` record (`neon.training.shell-step.v1`):**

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

</details>

---

## Interactive Commands

Slash commands execute immediately—even while a background task is running:

| Command | CLI | Telegram | Description |
| --- | :-: | :-: | --- |
| `/status` | ✓ | ✓ | Model, backend, workspace, live CLI/Telegram task phase & elapsed time, context tokens, cumulative token usage/cost, queue & audit stats |
| `/history [n\|all]` | — | ✓ | Show full conversation history in Telegram (last 10 turns by default, `/history <n>`, or `/history all` including compacted summary and active task) |
| `/version` | ✓ | ✓ | Show Neon version, install mode, Node/platform runtime, and active model |
| `/stats [range] [metric]` | ✓ | ✓ | Historical usage stats rendered as a GitHub contribution chart (`30d`, `12w`, `6m`, `1y`; `tokens`, `calls`, `turns`, `cost`) |
| `/effort [level]` | ✓ | ✓ | Show or set thinking effort (`default`, `minimal`, `low`, `medium`, `high`) |
| `/auto [on\|off]` | ✓ | ✓ | Show or toggle shell auto-approval |
| `/feedback [on\|off]` | — | ✓ | Toggle opt-in 👍/👎 training feedback buttons on completed Telegram replies |
| `/queue [msg\|clear]` | ✓ | ✓ | Inspect, clear, or add queued follow-up instructions (while busy: `Tab` + `Enter` in terminal or `/queue <msg>` in Telegram queues instead of steering) |
| `/steer <note>` | ✓ | ✓ | Inject live guidance into the currently running turn (also the default for plain text while busy in both terminal and Telegram) |
| `/undo` | ✓ | ✓ | Revert file changes made during the last turn |
| `/bg [list\|watch\|pin\|unpin\|logs\|stop\|clear]` | ✓ | ✓ | Watch live output (`/bg watch [id]` or `Ctrl+O`), pin an inline tail (`/bg pin [id] [lines]`), inspect logs, stop, or clear tracked background processes |
| `/update [apply]` | ✓ | ✓ (check) | Check local version vs. latest upstream release (and optionally apply updates) |
| `/expand [id\|list]` | ✓ | — | Show full text of collapsed multiline or long shell commands |
| `/review [cmd]` | ✓ | ✓ | Run reviewer (`[focus]`, `apply`, `auto [on\|off\|issues\|all]`, `rounds <n>`, `codex`/`api`/`on`/`off`, `changes`/`always`/`manual`, `status`, `reset`) |
| `/plan [cmd]` | ✓ | ✓ | Draft & autonomously execute an overnight action plan (`.neon/plan.md`): `/plan <goal>`, `/plan status`, `/plan run`, `/plan pause`, `/plan edit <note>`, `/plan clear` |
| `/audit [cmd]` | ✓ | ✓ | `status`, `on`/`off`, `tag <label> [note]`, `note <text>`, or `export [trajectories\|shell] [file]` |
| `/voice [seconds]` | ✓ | — | Record audio from default macOS mic (1–60s, default 10s; Enter/Space to send) |
| `/compact [focus]` | ✓ | ✓ | Summarize conversation history on demand to free context space |
| `/resume [target]` | ✓ | ✓ | List recent sessions or resume a previous session (`latest`, `list`, `all`, number, ID prefix, or file) |
| `/cancel` | ✓ | ✓ | Cancel the active turn and clear queued instructions |
| `/clear` | ✓ | ✓ | Cancel active work, clear the screen (CLI), and reset conversation history |
| `/exit` | ✓ | — | Flush audit log, stop Telegram polling, and exit cleanly |
| `/help` | ✓ | ✓ | Show available commands |

**Terminal shortcuts:** `Tab` / `Shift+Tab` autocompletes `/` commands, subcommands, and `/bg` job IDs (and while busy on non-slash input, toggles `steer › ` ↔ `queue › `) · `Shift+Enter` (or `Alt+Enter` / `Ctrl-J`) inserts a newline · `Ctrl+O` opens fullscreen live watch mode for background tasks (press `q`/`Esc` to return to chat, `p` to pin inline tail) · `Esc` cancels the current active request (without losing your draft text) · `Ctrl-C` with text clears your draft without interrupting background tasks · `Ctrl-C` on an empty prompt cancels the active task & queue · `Ctrl-C` twice while idle (or `Ctrl-D`) exits cleanly.

---

## CLI Options & Environment Variables

| Flag | Environment Variable | Default | Description |
| --- | --- | --- | --- |
| `--provider <name>` | `NEON_PROVIDER` | `gemini` | Backend: `gemini`, `openrouter`, `vllm`, or `openai` (auto-inferred when unambiguous) |
| `-m, --model <id>` | `NEON_MODEL` | `gemini-4-neon` | Model ID (auto-discovered from `/v1/models` on vLLM if omitted) |
| `--compact-model <id>` | `NEON_COMPACT_MODEL` | primary model | Optional cheaper/faster model used for context compaction summaries |
| `--resume [latest\|file]` | — | — | Resume conversation context from the latest workspace audit log or a specific JSONL file |
| `--base-url <url>` | `NEON_BASE_URL` / `VLLM_BASE_URL` | provider default | Custom API base URL (e.g. `http://localhost:8000/v1`) |
| `--api-key <key>` | `GEMINI_API_KEY` / `OPENROUTER_API_KEY` / `VLLM_API_KEY` / `OPENAI_API_KEY` | — | Backend API key (optional for unauthenticated local vLLM) |
| `--context-limit <n>` | `NEON_CONTEXT_LIMIT` | `400000` / `128000` / vLLM `max_model_len` | Context compaction threshold in tokens |
| `-C, --workspace <dir>` | — | `.` | Target workspace directory |
| `--add-dir <dir>` | `NEON_ADD_DIRS` | — | Mount extra read-only directory (repeatable; accessible to `read_file`, `list_directory`, `find_files`, `search_files`) |
| `--effort <level>` | `NEON_EFFORT` | `default` | Thinking effort: `default`, `minimal`, `low`, `medium`, `high` |
| `-y, --yes` | `NEON_AUTO_APPROVE=1` | enabled | Auto-approve shell commands without prompting |
| `--confirm` | `NEON_AUTO_APPROVE=0` | — | Prompt before running each shell command (`y`/`N`/`a`/`v` in CLI, inline buttons in Telegram) |
| `--telegram` | — | off | Enable Telegram remote control (hybrid terminal + Telegram in TTY, headless when non-TTY) |
| `--telegram-token <tok>` | `TELEGRAM_BOT_TOKEN` | — | Bot token from `@BotFather` |
| `--telegram-user <id>` | `TELEGRAM_ALLOWED_USERS` | — | Allowlisted numeric Telegram user ID(s) (repeatable or comma-separated) |
| `--feedback-buttons` | `TELEGRAM_FEEDBACK_BUTTONS=1` | off | Show 👍/👎 training feedback buttons on Telegram replies (`--no-feedback-buttons` to force off) |
| `--audit <file\|dir\|off>` | `NEON_AUDIT_FILE` / `NEON_AUDIT_DIR` | `~/.neon/audit` | Audit log destination (`.jsonl` file or directory) or `off` |
| `--no-audit` | `NEON_AUDIT=0` | — | Disable session audit logging |
| `--reviewer <codex\|api\|off>` | `NEON_REVIEWER` | `off` | Attach a read-only code reviewer (`codex` CLI or `api` LLM backend) |
| `--review-mode <mode>` | `NEON_REVIEW_MODE` | `changes` | Auto-review trigger: `changes` (turns with file edits), `always`, or `manual` |
| `--no-review-auto-apply` | `NEON_REVIEW_AUTO_APPLY` | `on` | Automatically hand off reviewer feedback to Neon (`--review-auto-apply` / `--no-review-auto-apply`) |
| `--review-auto-apply-level <lvl>` | `NEON_REVIEW_AUTO_APPLY_LEVEL` | `issues` | Auto-apply threshold: `issues` (real issues only) or `all` (issues + suggestions) |
| `--review-max-rounds <n>` | `NEON_REVIEW_MAX_ROUNDS` | `3` | Max automatic Neon ↔ reviewer rounds per user turn (`1`–`10`) |
| `--reviewer-model <id>` | `NEON_REVIEWER_MODEL` | backend default | Optional model override passed to Codex CLI or API reviewer |
| `--codex-bin <path>` | `NEON_CODEX_BIN` | `codex` | Optional path to the `codex` CLI binary |
| `--export-audit <file\|dir>` | — | — | Export raw audit JSONL file(s) to training JSONL and exit (offline) |
| `--export-format <fmt>` | — | `trajectories` | Export format: `trajectories`, `shell`, `edit-steps`, or `preference` (DPO/critic pairs) |
| `--export-out <file>` | — | `stdout` | Output file for `--export-audit` |
| `--only-completed`, `--verified-only`, `--verdict <v>`, `--label <tag>`, `--min-turns <n>`, `--min-version <ver>`, `--context-mode <full\|exact>` | — | — | Optional quality/version filters & exact post-compaction context mode for `--export-audit` |
| — | `NEON_POST_EDIT_CHECK` | `1` | Fast post-edit check (`node --check`, `JSON.parse`, `ruff` / `py_compile`), `0` to disable, or custom command |
| — | `NEON_OFFLINE_WAIT_SECONDS` | `1800` | Seconds to wait & auto-resume on network disconnect (`0` to disable, `infinite` to wait forever) |
| — | `NEON_BELL` | `1` | Terminal bell / OSC 9 notification on approvals, long turns (≥15s), and background job exits (`0` to disable) |
| — | `NEON_HISTORY_FILE` | `~/.neon/history` | Persistent CLI prompt history file (`0` or `off` to disable) |
| — | `NEON_INPUT_COST_PER_M` / `NEON_OUTPUT_COST_PER_M` | — | Optional USD per 1M input/output tokens for cost estimation in status bar & `/status` |
| — | `NEON_CACHED_INPUT_COST_PER_M` | input rate | Optional USD per 1M cached input tokens |
| — | `NO_COLOR=1` | — | Disable ANSI colors and render plain text |
| `-h, --help` | — | — | Show CLI usage and slash commands |

---

## Architecture & Security

<details>
<summary><strong>Module map</strong></summary>

| File | Responsibility |
| --- | --- |
| `neon.mjs` | CLI entrypoint, hybrid terminal + Telegram orchestration, voice capture, flag routing |
| `agent.mjs` | Multi-provider agent engine (`gemini`, `openrouter`, `vllm`, `openai`), retries, tool loop, usage/cost tracker, compaction |
| `gemini-stream.mjs` | UTF-8/SSE parser for Gemini streams and chunk-safe secret redaction |
| `openai-stream.mjs` | OpenAI-compatible Chat Completions SSE client (tool calls, reasoning traces, multimodal parts, `/v1/models` discovery) |
| `stats.mjs` | Historical usage aggregator from audit logs and GitHub contribution heatmap renderer (terminal & Telegram) |
| `telegram.mjs` | Telegram Bot API long-polling relay, HTML/table/expandable formatting, media handling, inline buttons & pickers |
| `terminal.mjs` | Chalk Truecolor theme, streaming Markdown/code/diff/table renderer, pinned status bar, live prompt redraw engine |
| `audit.mjs` | Append-only JSONL audit logger, secret/blob sanitization, OS/Git environment capture, offline dataset exporter |
| `tools.mjs` | Workspace-sandboxed `list_directory`, `find_files`, `read_file` (UTF-8 + multimodal PNG/JPEG/WebP/GIF/BMP/AVIF/PDF/audio), `search_files`, `web_fetch` (HTML→text/JSON with SSRF guard), `--add-dir` read-only mounts, `edit_file`, `multi_edit`, `write_file`, `delete_file`, `move_file`, ripgrep acceleration, protected-path filtering, parallel batch scheduler |
| `context.mjs` | Token accounting, dynamic-threshold context compaction, transcript serialization, background compactor |
| `queue.mjs` | Non-blocking FIFO turn queue with per-task `AbortController` cancellation |
| `reviewer.mjs` | Persistent read-only Codex CLI reviewer (`codex exec` / `codex exec resume`), verdict parsing, audit integration |
| `*.test.mjs` | Native `node:test` test suites covering every module |

</details>

- **Strict Telegram allowlist (fail-closed):** Without `TELEGRAM_ALLOWED_USERS`, `--telegram` refuses to run any prompt until your numeric user ID is explicitly allowlisted.
- **Secret redaction:** API keys (`GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `VLLM_API_KEY`, `OPENAI_API_KEY`, `TELEGRAM_BOT_TOKEN`) and common token patterns (`AIza…`, `sk-…`, `ghp_…`, `Bearer …`) are scrubbed from output, tool results, and audit logs; binary media and opaque signatures are stored as SHA-256 digests.
- **Workspace sandboxing & owner-only logs:** Built-in file tools block workspace traversal and skip sensitive files (`.env*`, `.git`, `.ssh`, `.npmrc`, `id_rsa`, `*.pem`, `*.key`, `*.p12`). Audit directories/files are created with modes `0700`/`0600`.
- **Shell safety:** Shell commands run with your local user permissions and a configurable timeout (default 60s, up to 600s); pass `--confirm` or run `/auto off` anytime to review commands before execution.

---

## Development & Testing

```sh
npm test        # Run all unit & integration tests (node --test)
npm run check   # Syntax-check all ES modules
```

## License

[MIT](LICENSE)
