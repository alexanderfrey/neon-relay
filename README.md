# Neon Relay

[![Node.js 22+](https://img.shields.io/badge/node-%3E%3D22-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-0ea5e9)](#architecture)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**A zero-dependency terminal coding agent for Gemini 4 Neon with full step-by-step audit protocoling and ready-to-train Linux/shell dataset export.**

Neon Relay runs straight from Node.js 22+ with no build step and no `node_modules`. Use it as a fast interactive terminal agent—and automatically capture structured, secret-redacted trajectories of every reasoning trace, tool call, shell command, approval decision, and exit code so you can train or evaluate your own command-line agents.

---

## Highlights

- **Zero dependencies, instant startup** — Pure Node.js 22+ ES modules (`node:test`, native `fetch`, `parseArgs`, `parseEnv`).
- **Non-blocking terminal UX** — A pinned status bar stays at the bottom while streamed replies and tool logs render cleanly above your active `you ›` prompt. Queue follow-up instructions in FIFO order while a task is still running.
- **Step-by-step audit protocol (`neon.audit.v1`)** — Every session is automatically logged to append-only JSONL (`~/.neon/audit/`) with monotonic sequence numbers, latencies, token usage, reasoning traces, shell outputs, and Git/OS environment snapshots.
- **Offline training dataset export** — Convert any audit file or directory into SFT/RL/RLHF datasets in two built-in formats (`trajectories` and `shell`) with zero API calls required.
- **Live human feedback tagging** — Label turns inline during a session (`/audit tag good`, `/audit tag bad "wrong flag"`) for filtering and preference datasets.
- **Smart tool execution** — Batches independent read-only tools (`list_directory`, `read_file`, `search_files`) in parallel while running `shell` commands sequentially with optional interactive approval (`--confirm`) and collapsible previews (`/expand`).
- **400k-token context compaction** — Automatically summarizes older history inline or in the background at the 400,000-token threshold without losing your active request.
- **Remote control via Telegram** — Run `neon-relay --telegram` on a remote Linux/macOS machine and control it from your iPhone (text + voice notes, inline shell approval buttons, live step updates, 👍/👎 training tags) with outbound long-polling and zero open ports.
- **Voice input & multiline paste** — Supports bracketed paste, stdin piping, Telegram voice notes, and `/voice` recording via FFmpeg on macOS.

---

## Quick Start

### Requirements

- **Node.js 22+**
- A Gemini API key (`GEMINI_API_KEY` or `GOOGLE_API_KEY`)
- *(Optional)* `ffmpeg` on your `PATH` for `/voice` input on macOS

### Install & Run

```sh
git clone https://github.com/alexanderfrey/neon-relay.git
cd neon-relay
cp .env.example .env
# Add your GEMINI_API_KEY to .env (or export GEMINI_API_KEY=...)
```

Start an interactive session inside any project:

```sh
cd ~/Projects/my-project
~/Projects/neon-relay/neon.mjs
```

Or link it globally as `neon-relay`:

```sh
cd ~/Projects/neon-relay
npm link

cd ~/Projects/my-project
neon-relay
```

### Single-Shot & Piped Usage

Run a single prompt against a workspace (progress logs go to `stderr`, streamed reply goes to `stdout`):

```sh
neon-relay -C ~/Projects/my-project "Inspect the repository and explain how tests are structured."
```

Pipe text alongside a prompt:

```sh
pbpaste | neon-relay "Make this email clearer and warmer:"
git diff | neon-relay --confirm "Review this diff for potential bugs."
```

---

## CLI Options & Environment Variables

| Flag | Environment Variable | Default | Description |
| --- | --- | --- | --- |
| `-C, --workspace <dir>` | — | `.` | Target workspace directory |
| `--effort <level>` | `NEON_EFFORT` | `default` | Thinking effort: `default`, `minimal`, `low`, `medium`, `high` |
| `-y, --yes` | `NEON_AUTO_APPROVE=1` | enabled | Auto-approve shell commands without prompting |
| `--confirm` | `NEON_AUTO_APPROVE=0` | — | Prompt before running each shell command (`y`/`N`/`a`/`v`); declines in non-interactive runs |
| `--audit <file\|dir\|off>` | `NEON_AUDIT_FILE` / `NEON_AUDIT_DIR` | `~/.neon/audit` | Audit log destination (`.jsonl` file or directory) or `off` |
| `--no-audit` | `NEON_AUDIT=0` | — | Disable session audit logging |
| `--export-audit <file\|dir>` | — | — | Export raw audit JSONL file(s) to training JSONL and exit (offline) |
| `--export-format <fmt>` | — | `trajectories` | Export format: `trajectories` or `shell` |
| `--export-out <file>` | — | `stdout` | Output file for `--export-audit` |
| `--telegram` | — | off | Run as a remote Telegram bot relay (outbound long-polling, no open ports) |
| `--telegram-token <tok>` | `TELEGRAM_BOT_TOKEN` | — | Bot token from `@BotFather` |
| `--telegram-user <id>` | `TELEGRAM_ALLOWED_USERS` | — | Allowlisted numeric Telegram user ID(s) (repeatable or comma-separated) |
| `-h, --help` | — | — | Show CLI usage and slash commands |
| — | `NO_COLOR=1` | — | Disable ANSI colors for monochrome output |

---

## Interactive Commands

While running interactively, slash commands take effect immediately even if a background task is active:

| Command | Description |
| --- | --- |
| `/effort [level]` | Show or change thinking effort (`default`, `minimal`, `low`, `medium`, `high`) |
| `/auto [on\|off]` | Toggle shell command auto-approval |
| `/queue [clear]` | Inspect or clear queued follow-up instructions |
| `/expand [id\|list]` | Show the full text of collapsed multiline or long shell commands |
| `/audit [status]` | Show audit log path, session ID, and live event/shell counters |
| `/audit off` / `/audit on` | Pause or resume audit logging mid-session |
| `/audit tag <label> [note]` | Tag the last turn (e.g. `/audit tag good` or `/audit tag bad wrong flags`) |
| `/audit note <text>` | Attach a free-form note to the last turn |
| `/audit export [trajectories\|shell] [file]` | Flush and export the current session log to a training dataset |
| `/voice [seconds]` | Record audio from the default macOS mic (1–60s, default 10s; Enter/Space to send) |
| `/cancel` | Cancel the active turn and clear queued instructions |
| `/reset` | Cancel active work, clear conversation history, and start a fresh trajectory segment |
| `/exit` | Flush the audit log and end the session |
| `/help` | Show available commands |

**Keyboard shortcuts:**
- **Ctrl-C with text in prompt** — clears your current draft without interrupting running background work
- **Ctrl-C on empty prompt** — cancels the active turn and clears queued instructions
- **Ctrl-C twice while idle** (or **Ctrl-D**) — exits cleanly

---

## Remote Control via Telegram (iPhone / Mobile)

Run `neon-relay` on a remote Linux or macOS server and control it from Telegram on your phone—no public IP, no firewall ports, and no extra npm packages required (uses outbound HTTPS long-polling).

### 1. Create your bot (~2 minutes)

1. Message **`@BotFather`** on Telegram → run `/newbot` → copy your bot token.
2. Add it to `.env` on your remote machine:
   ```sh
   GEMINI_API_KEY=...
   TELEGRAM_BOT_TOKEN=123456789:AA...
   ```
3. Start Neon Relay in Telegram mode (leave `TELEGRAM_ALLOWED_USERS` unset the first time if you don't know your numeric user ID yet):
   ```sh
   neon-relay --telegram -C ~/Projects/my-project
   ```
4. Send any message to your new bot on Telegram. Because no allowlist is set yet, it **refuses to run anything** and replies with your numeric Telegram user ID.
5. Lock the bot strictly to your ID in `.env` and restart:
   ```sh
   TELEGRAM_ALLOWED_USERS=123456789
   ```

### 2. Run persistently on a remote machine

```sh
# Inside tmux (recommended for quick setup)
tmux new -s neon 'neon-relay --telegram --confirm -C ~/Projects/my-project'
```

Pass `--confirm` (or run `/auto off` in Telegram) to get **✅ Run / ⚡ Always / ❌ Decline** inline buttons before shell commands execute.

### What works from Telegram

- **Text & iPhone voice notes** — Send text prompts or record Telegram voice notes (downloaded and sent natively to Gemini as `audio/ogg`, no `ffmpeg` required).
- **Live progress updates** — Typing indicator + editable status message tracking each round, file read, search, and shell exit code.
- **Training feedback buttons** — Every completed reply includes **👍 Good / 👎 Bad** buttons that write `turn.annotation` events straight into your `~/.neon/audit/` JSONL log.
- **Slash commands** — `/status`, `/effort`, `/auto`, `/queue`, `/audit`, `/cancel`, `/reset`, `/help`.

---

## Audit Protocol & Training Data Export

Every session is recorded step-by-step as an append-only JSONL stream (`neon.audit.v1`) under `~/.neon/audit/<timestamp>_<sessionId>.jsonl`.

### Captured Events

| Event | What It Records |
| --- | --- |
| `session.start` / `session.end` | Model, effort, OS/arch/kernel/Node version, shell, workspace, Git branch/commit/dirty state, system prompt, tool declarations, session totals |
| `turn.start` / `turn.end` | Input source (`interactive`, `voice`, `cli`, `stdin`), user prompt parts, round/tool/shell counts, duration, final status (`completed`, `cancelled`, `error`) |
| `model.request` / `model.retry` / `model.response` / `model.error` | Context size, retry attempts, thinking trace (`thoughts`), visible text, tool calls, token usage metadata, latency |
| `tool.call` / `tool.approval` / `tool.result` | Tool arguments, parallel flag, approval decision (`auto_approved`, `approved`, `approved_always`, `declined`, `cancelled`) & wait time, exact shell command, `cwd`, `exitCode`, `signal`, `timedOut`, `stdout`/`stderr` (up to 64 KiB each with byte counts), and workspace tool outputs |
| `context.compressed` | Inline or background compaction before/after token counts and summary |
| `session.setting` / `session.reset` | Mid-session `/effort`, `/auto`, and `/reset` boundaries |
| `turn.annotation` | Human labels and notes added via `/audit tag` or `/audit note` |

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
| `agent.mjs` | Shared Gemini streaming client, retry/backoff, 24-round tool loop, shell execution, context compaction |
| `telegram.mjs` | Zero-dependency Telegram Bot API long-polling relay, allowlist auth, voice download, inline approval & feedback buttons |
| `audit.mjs` | Append-only JSONL audit logger, secret/blob sanitization, OS/Git environment capture, offline trajectory & shell dataset exporter |
| `tools.mjs` | Workspace-sandboxed `list_directory`, `read_file`, `search_files`, protected-path filtering, parallel batch scheduler |
| `context.mjs` | Token accounting, 400k-token compression planning, transcript serialization, background compactor |
| `gemini-stream.mjs` | UTF-8/SSE parser for Gemini streams and chunk-safe API key redaction |
| `terminal.mjs` | Pinned ANSI status bar, live prompt redraw engine, collapsible command previews, progress spinners |
| `queue.mjs` | Non-blocking FIFO turn queue with per-task `AbortController` cancellation |
| `*.test.mjs` | Native `node:test` test suites covering every module |

---

## Security & Privacy

- **Secret redaction**: API keys are redacted from streamed output, tool results sent back to Gemini, and audit logs. The audit logger also scrubs common token formats (`AIza...`, `ghp_...`, `github_pat_...`, `sk-...`, `Bearer ...`, `x-goog-api-key`) and replaces binary audio / opaque thought signatures with SHA-256 digests and byte lengths.
- **Owner-only audit files**: Audit directories are created with mode `0700` and JSONL files with mode `0600`.
- **Workspace path protection**: Built-in file tools block traversal outside the workspace and skip sensitive paths (`.env*`, `.git`, `.ssh`, `.npmrc`, `id_rsa`, `id_ed25519`, `*.pem`, `*.key`, `*.p12`).
- **Shell execution permissions**: Shell commands execute under your local user permissions with a 60-second timeout. Use `--confirm` or `/auto off` whenever you want to review commands before execution.
- **Data sent to Gemini**: Prompts, voice recordings, read file contents, and tool outputs are sent to the Gemini API. Chat history stays in memory until `/reset` or `/exit`.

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
