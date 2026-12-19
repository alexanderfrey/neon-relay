<div align="center">

# ◆ Neon Relay

### Your terminal coding agent — controllable from your desk *and* your phone.

Run on **Gemini**, **OpenRouter**, or your own **vLLM GPUs**. Mirror sessions live to **Telegram** with zero open ports, execute overnight **autonomous plans**, monitor ML training with **live sparklines**, and export **verified SFT / RL / DPO datasets** from every coding session.

[![Latest Release](https://img.shields.io/github/v/release/alexanderfrey/neon-relay?color=0ea5e9&label=release)](https://github.com/alexanderfrey/neon-relay/releases/latest)
[![Platforms](https://img.shields.io/badge/binary-macOS%20%C2%B7%20Linux%20(arm64%20%7C%20x64)-111827)](#quick-start)
[![Backends](https://img.shields.io/badge/backends-Gemini%20%C2%B7%20OpenRouter%20%C2%B7%20vLLM-8b5cf6)](#switch-backends-instantly)
[![Telegram Remote](https://img.shields.io/badge/remote-Telegram%20Bot-26A5E4?logo=telegram&logoColor=white)](#control-from-your-phone-via-telegram)
[![License: MIT](https://img.shields.io/badge/license-MIT-22c55e)](LICENSE)

[Quick Start](#quick-start) · [Why Neon Relay](#why-neon-relay) · [Backends](#switch-backends-instantly) · [Telegram Mobile](#control-from-your-phone-via-telegram) · [Plans & Reviews](#autonomous-plans-reviews--live-training-monitor) · [Training Data Export](#turn-sessions-into-training-datasets) · [Reference](#interactive-commands)

</div>

---

<p align="center">
  <img src="docs/preview.png" alt="Neon Relay running side-by-side in a macOS terminal and Telegram on iPhone — showing live CLI/Telegram sync, syntax diffs, Codex Reviewer LGTM card, autonomous /plan progress, and live ML training sparklines" width="100%" />
</p>
<p align="center">
  <sub>Dual-control Terminal + Telegram session: voice notes, live syntax diffs, read-only Codex Reviewer, autonomous <code>/plan</code> progress, live ML training sparklines (<code>/bg</code>), and verified audit export.</sub>
</p>

---

## Quick Start

### 1. Install

**Standalone binary (macOS & Linux — no Node.js required):**

```sh
curl -fsSL https://raw.githubusercontent.com/alexanderfrey/neon-relay/main/install.sh | sh
```

> Installs a SHA-256-verified binary to `~/.local/bin/neon`. Keep it up to date anytime with `neon --update` (or `/update apply` in-session).

<details>
<summary><strong>Alternative installs (npm global or local source clone)</strong></summary>

**Via npm (Node.js 22+):**

```sh
npm install -g github:alexanderfrey/neon-relay
```

**From source:**

```sh
git clone https://github.com/alexanderfrey/neon-relay.git
cd neon-relay
npm install
npm link
```

</details>

### 2. Add Your API Key Once (`~/.neon/.env`)

Store keys once in `~/.neon/.env` so `neon` works from any project directory (shell env vars and repo-local `.env` also work and take precedence):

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

### 3. Launch Anywhere

```sh
# Interactive terminal session in the current repo
cd ~/Projects/my-project
neon

# Hybrid terminal + Telegram session (control from desk AND phone!)
neon --telegram

# Single-shot or piped CLI (raw Markdown when piped/redirected)
neon "Inspect the repo and explain how tests are structured."
git diff | neon --confirm "Review this diff for potential bugs."
```

---

## How It Fits Together

```mermaid
flowchart LR
  CLI["💻 Terminal CLI\n(Truecolor Markdown · Live Prompt)"] <--> Core
  TG["📱 Telegram on Phone\n(Text · Voice · Photos · Approvals)"] <--> Core

  subgraph Core["◆ Neon Relay (Shared Session & FIFO Queue)"]
    Agent["Agent Loop\nSteer · Undo · Compaction"]
    Tools["Sandboxed Tools\nEdit · Ripgrep · Shell · Web"]
    Plan["/plan Overnight Runner\n+ /review Code Reviewer"]
    BG["/bg Process Monitor\n+ Live Training Sparklines"]
  end

  Core <--> Models["🔌 Model Backends\nGemini · OpenRouter · vLLM · OpenAI"]
  Core --> Audit["🧾 Secret-Redacted Audit JSONL\n(~/.neon/audit/*.jsonl)"]
  Audit --> Export["📦 Offline Dataset Exporter\nSFT · Shell · Edit Steps · DPO Pairs"]
```

---

## Why Neon Relay?

| | Capability | Why Developers Use It |
| :-: | --- | --- |
| 📱 | **Desk + Phone Dual Control** | Start a coding session in your terminal and walk away — your prompts, live progress, approvals, and replies mirror cleanly to Telegram over outbound long-polling (**no public IP, no webhooks, no open ports**). |
| 🔌 | **Zero Vendor Lock-In** | One interface across **Gemini** (400k context), **OpenRouter** (256k default + exact live USD cost), **vLLM** (auto-discovers model & `max_model_len`, no key needed), and any OpenAI-compatible endpoint (Ollama, LM Studio, LiteLLM). |
| 🧭 | **Autonomous Overnight Plans & Reviewer Loop** | Turn a roadmap into `.neon/plan.md` with `/plan` for milestone-by-milestone execution with verification checks, and attach a read-only `/review` agent (Codex CLI or API) that catches bugs and auto-applies fixes. |
| 📈 | **Built for ML & Long-Running Jobs** | Launch background commands with `/bg`, watch live output fullscreen (`Ctrl+O`), pin a live tail to your status bar, and get automatic **loss/metric sparklines** for training scripts. |
| 🧾 | **Training-Data-Grade Audit & Export** | Every session records ordered reasoning traces, tool calls, diffs, shell exit codes, steers, and review critiques — exportable offline into **SFT trajectories, shell steps, edit steps, and DPO preference pairs** with strict verification and version filtering. |
| 🛡️ | **Lightweight & Hardened** | Zero build step, **one** runtime dependency (`chalk`), strict fail-closed Telegram allowlist, private-chat gating for sensitive commands, multi-layer secret redaction, workspace/symlink sandboxing, and fingerprint-verified LIFO `/undo`. |

---

## Switch Backends Instantly

All tools, streaming Markdown, Telegram remote controls, compaction, and audit exports work identically across providers:

```sh
# Gemini (default: gemini-4-neon, 400k context)
neon -C ~/Projects/my-project
neon -m gemini-2.5-pro -C ~/Projects/my-project

# OpenRouter (256k default context + live USD cost tracking)
OPENROUTER_API_KEY=sk-or-v1-... neon --provider openrouter -m anthropic/claude-sonnet-4
neon --provider openrouter -m qwen/qwen3-coder --telegram -C ~/Projects/my-project

# Local or remote vLLM (auto-discovers served model & max_model_len; no API key required)
neon --provider vllm -C ~/Projects/my-project
neon --provider vllm --base-url http://gpu-box:8000/v1 --telegram

# Any OpenAI-compatible server (Ollama, LM Studio, LiteLLM, OpenAI)
neon --provider openai --base-url http://localhost:11434/v1 -m qwen2.5-coder:32b
```

**Smart auto-detection:**
- `--base-url http://gpu-box:8000/v1` (or `VLLM_BASE_URL`) automatically selects `vllm` (or `openrouter` for `openrouter.ai`).
- `OPENROUTER_API_KEY` + an `org/model` slug (e.g. `anthropic/claude-sonnet-4`) automatically selects `openrouter`.
- **Two-stage auto-compaction:** At 65% of effective context limit, old/superseded tool outputs are pruned with zero LLM calls; at 100%, conversation history is summarized automatically (inline or in the background) while preserving recent work.

---

## Control From Your Phone via Telegram

Run `neon --telegram` on your laptop or a remote GPU/Linux server and manage the **same live session** from Telegram.

- **Multimodal input:** Type instructions, hold the mic for native voice notes (`audio/ogg`, no `ffmpeg` needed), snap screenshots of UI bugs, or upload PDFs and log files.
- **Live CLI mirroring & `/history`:** Local terminal turns mirror silently to your private chat in real time with live working/approval status; run `/history [n|all]` anytime to catch up.
- **Mobile-friendly formatting:** Syntax code blocks with Telegram's native **Copy** button, collapsible tool-step cards (`<blockquote expandable>`), and tappable inline buttons strictly when Neon asks a question (`ask_user`) or requests `--confirm` approval.
- **Privacy by default:** Fail-closed user allowlist, and private-chat-only gating for CLI mirroring, `/history`, `/resume`, `/bg`, `/plan status`, and prompt previews in `/status` & `/queue`.

### 3-Step Telegram Setup

1. **Create a bot:** Message **`@BotFather`** in Telegram → `/newbot` → copy the bot token.
2. **Save the token** in `~/.neon/.env`:
   ```sh
   echo "TELEGRAM_BOT_TOKEN=1234567890:AAxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" >> ~/.neon/.env
   ```
3. **Pair your account (fail-closed):**
   ```sh
   neon --telegram --confirm -C ~/Projects/my-project
   ```
   Send any message to your bot — in setup mode it blocks execution and replies with your numeric Telegram user ID. Add it and restart:
   ```sh
   echo "TELEGRAM_ALLOWED_USERS=123456789" >> ~/.neon/.env
   ```

<details>
<summary><strong>Running persistently on a remote server (<code>tmux</code> or <code>systemd</code>)</strong></summary>

**Option A — `tmux` (keeps hybrid interactive terminal available whenever you reattach):**

```sh
tmux new -s neon 'neon --telegram -C ~/Projects/my-project'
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
ExecStart=%h/.local/bin/neon --telegram --confirm -C %h/Projects/my-project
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

## Autonomous Plans, Reviews & Live Training Monitor

### 🧭 Overnight Action Plans (`/plan`)
Draft a multi-milestone blueprint into `.neon/plan.md` with explicit verification checks and fallback guardrails, then let Neon execute milestone-by-milestone unattended (from terminal or Telegram):

```text
/plan Refactor the auth middleware, migrate tests to node:test, and update docs
/plan run        # Execute milestones autonomously until verified or paused
/plan status     # Inspect progress bar and milestone checklist
/plan pause      # Pause cleanly between milestones
```

### 🔍 Read-Only Code Reviewer (`/review`)
Attach a second opinion (`--reviewer codex` or `--reviewer api`) that audits Neon's edits and optionally loops automatically until LGTM:

```sh
neon --reviewer codex --review-mode changes -C ~/Projects/my-project
```
Use `/review [focus]`, `/review apply`, `/review auto [on|off|issues|all]`, or `/review rounds <n>` live in-session.

### 📈 Background Jobs, Live Progress & ML Training Sparklines (`/bg`, `Ctrl+O`)
Start servers, test suites, or GPU training runs in the background while you keep chatting:
- Live activity panels show a compact **rolling 3-line completed-step trail**, split **per-round vs total turn elapsed time**, and a **live tail + job command label** while waiting on background jobs.
- Press **`Ctrl+O`** (or `/bg watch [id]`) for a fullscreen live log viewer with scroll & job switching.
- Run **`/bg pin [id]`** to keep a live output tail pinned above your prompt.
- Training runs logging loss/metrics automatically display a **live sparkline** right in the bottom tray.

---

## Turn Sessions Into Training Datasets

Every session is automatically recorded as a secret-redacted, append-only JSONL stream under `~/.neon/audit/` (`0700`/`0600` permissions) — capturing user instructions, system prompts, tool schemas, ordered reasoning traces, tool calls/results, unified file diffs, shell exit codes, mid-turn steers, reviewer critiques, and human 👍/👎 tags.

Export offline (no API key required) into **4 training dataset formats**:

```sh
# 1. Verified SFT / RL multi-turn trajectories (exact context replay + version filter)
neon --export-audit ~/.neon/audit \
  --export-format trajectories \
  --only-completed --verified-only \
  --context-mode exact --min-version 0.1.23 \
  --export-out sft-verified.jsonl

#    Or export strictly gold-tier trajectories only
neon --export-audit ~/.neon/audit \
  --export-format trajectories \
  --gold-only --context-mode exact --min-version 0.1.23 \
  --export-out sft-gold.jsonl

# 2. DPO / critic preference pairs (reviewer loops, /undo, action-linked declined approvals, and tagged mid-turn steers)
neon --export-audit ~/.neon/audit \
  --export-format preference \
  --min-version 0.1.31 \
  --export-out dpo-pairs.jsonl

# 3. Per-command Linux/shell steps
neon --export-audit ~/.neon/audit --export-format shell --export-out shell-steps.jsonl

# 4. Per-file edit steps (with pre/post diffs & first-try success signals)
neon --export-audit ~/.neon/audit --export-format edit-steps --export-out edit-steps.jsonl
```

> **Scope & fidelity bounds:** Audit logs record bounded text observations, bounded unified diffs (up to 64 KiB/file, 128 KiB/turn net patch), and Git/host metadata — not full container images or raw binary media bytes. Strict filters (`--gold-only`, `--verified-only`, `--only-completed`) automatically exclude no-op edits, truncated shell outputs or diffs, loop-guard hits, failed/unverified background jobs, cancelled/incomplete turns, sequence anomalies, and omitted multimodal payloads. In `preference` exports, mid-turn `human_steer` pairs are tagged as `conditioning: "steer_conditioned"` (`dpoEligible: false`, with `chosenContextMessages` preserved) rather than same-context DPO pairs, and `declined_approval` pairs require shell/edit action lineage. `--resume` ranks sessions by last activity (`updatedAt` → `mtimeMs`), isolates automatic `latest` resume strictly to the current workspace, restores bounded tool observations, and reconciles interrupted turns without fabricating a final reply.

<details>
<summary><strong>Captured event schema & example exported JSONL records</strong></summary>

| Event | What It Records |
| --- | --- |
| `session.start` / `session.end` | `appVersion`, provider, model, base URL, context limit, effort, OS/arch/Node version, workspace, Git state, system prompt, tool schemas, cumulative usage/cost |
| `turn.start` / `turn.end` | Input source (`interactive`, `voice`, `telegram`, `telegram_voice`, `telegram_photo`, `telegram_document`, `cli`, `stdin`), prompt parts, multimodal flags, round/tool counts, duration, status |
| `model.request` / `model.response` / `model.error` / `model.auxiliary` | Context size, request flags (`includeThoughts`, `declaredTools`, `promptCaching`, `reasoningParam`), ordered `parts`, `thoughts` / `reasoningDetails`, `finishReason`, partial interrupted stream outputs, malformed `rawArgs` (up to 64 KiB), token usage & auxiliary compaction/review usage |
| `tool.call` / `tool.approval` / `tool.result` / `tool.responses` | Deterministic internal `callId` + `providerCallId`, `callIndex`, tool args, sanitized model-facing `tool.responses` envelopes, approval decision & latency, `read_file` line ranges, `web_fetch` content (up to 64 KiB), bounded shell `exitCode`/`stdout`/`stderr`, `snapshotStatus`, cancelled & steer-skipped results |
| `file.changes` / `turn.patch` / `workspace.baseline` | Bounded per-step & net-turn unified diffs (up to 64 KiB/file, 128 KiB/turn), SHA-256 hashes, Git transitions (protected files & external symlinks never read) |
| `context.pruned` / `context.compressed` / `session.resumed` / `turn.undo` | Exact `prunedItems`, `keptMessages`, `restoredContents`, and undo notes for bounded `--context-mode exact` reconstruction of retained post-compaction context |
| `subagent.trace` | `delegate_explore` child tool declarations, messages, raw events, parent linkage, status, and usage (with declared-tool validation) |
| `review.request` / `review.result` / `review.error` & `turn.annotation` | Reviewer verdicts (`lgtm`/`suggestions`/`issues`), critiques, and human 👍/👎 or `/audit tag` labels |

**`trajectories` record (`neon.training.trajectory.v1`):**

```json
{
  "schema": "neon.training.trajectory.v1",
  "sessionId": "abc12345-...",
  "appVersion": "0.1.21",
  "segmentIndex": 0,
  "turnIds": [1],
  "model": "gemini-4-neon",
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
  "signals": { "tier": "gold", "verifiedAfterLastEdit": true, "textOnlyComplete": true }
}
```

</details>

---

## Interactive Commands

Slash commands execute immediately — even while a task is running:

| Command | CLI | Telegram | Description |
| --- | :-: | :-: | --- |
| `/status` | ✓ | ✓ | Model, backend, workspace, live task phase & elapsed time, context bar, token usage/cost, queue & audit stats |
| `/history [n\|all]` | — | ✓ | Show full conversation history in Telegram (private chat only; includes summary & active task) |
| `/steer <note>` | ✓ | ✓ | Inject live mid-turn guidance (also the default for plain text while busy) |
| `/queue [msg\|clear]` | ✓ | ✓ | Inspect, clear, or add queued follow-ups (`Tab` toggles `steer ›` ↔ `queue ›` while busy in CLI) |
| `/undo` | ✓ | ✓ | Safely revert file changes from the last turn (fingerprint-verified LIFO restoration) |
| `/plan [cmd]` | ✓ | ✓ | Draft & run autonomous `.neon/plan.md` blueprints (`<goal>`, `status`, `run`, `pause`, `edit`, `clear`) |
| `/review [cmd]` | ✓ | ✓ | Run code reviewer (`[focus]`, `apply`, `auto [on\|off\|issues\|all]`, `rounds <n>`, `codex`/`api`, `status`, `reset`) |
| `/bg [cmd]` | ✓ | ✓ | Track background jobs (`list`, `watch`, `pin`, `unpin`, `logs`, `stop`, `clear`) |
| `/compact [focus]` | ✓ | ✓ | Summarize conversation history on demand to free context space |
| `/resume [target]` | ✓ | ✓ | List recent sessions or resume a prior session (`latest`, `list`, `all`, `#N`, ID prefix, or file) |
| `/stats [range] [metric]` | ✓ | ✓ | Historical usage contribution heatmap (`30d`, `12w`, `6m`, `1y`; `tokens`, `calls`, `turns`, `cost`) |
| `/audit [cmd]` | ✓ | ✓ | `status`, `on`/`off`, `tag <label> [note]`, `note <text>`, or `export [format] [file]` |
| `/effort [level]` | ✓ | ✓ | Show or set thinking effort (`default`, `minimal`, `low`, `medium`, `high`) |
| `/auto [on\|off]` | ✓ | ✓ | Show or toggle shell auto-approval |
| `/feedback [on\|off]` | — | ✓ | Toggle opt-in 👍/👎 feedback buttons on completed Telegram replies |
| `/voice [seconds]` | ✓ | — | Record audio from default macOS mic (1–60s; requires `ffmpeg`) |
| `/expand [id\|list]` | ✓ | — | Show full text of collapsed multiline or long shell commands |
| `/update [apply]` | ✓ | ✓ (check) | Check for new releases and self-update standalone binary |
| `/version` · `/cancel` · `/clear` · `/exit` · `/help` | ✓ | ✓ | Runtime info, cancel active turn, reset context, exit cleanly, or show help |

**Terminal shortcuts:** `Tab` / `Shift+Tab` autocompletes commands & `/bg` job IDs (or toggles `steer ›` ↔ `queue ›` while busy) · `Shift+Enter` / `Alt+Enter` / `Ctrl-J` inserts a newline · `Ctrl+O` opens fullscreen `/bg` live watch mode (`q`/`Esc` to return, `p` to pin) · `Esc` cancels the active request without losing your draft · `Ctrl-C` clears draft (or cancels when empty; twice while idle exits).

---

## CLI Options & Environment Variables

<details>
<summary><strong>Full CLI flags &amp; environment variables reference</strong></summary>

| Flag | Environment Variable | Default | Description |
| --- | --- | --- | --- |
| `--provider <name>` | `NEON_PROVIDER` | `gemini` | Backend: `gemini`, `openrouter`, `vllm`, or `openai` (auto-inferred when unambiguous) |
| `-m, --model <id>` | `NEON_MODEL` | `gemini-4-neon` | Model ID (auto-discovered from `/v1/models` on vLLM if omitted) |
| `--compact-model <id>` | `NEON_COMPACT_MODEL` | primary model | Optional cheaper/faster model used for context compaction summaries |
| `--resume [latest\|file]` | — | — | Resume conversation context from the latest workspace audit log or a specific JSONL file |
| `--base-url <url>` | `NEON_BASE_URL` / `VLLM_BASE_URL` | provider default | Custom API base URL (e.g. `http://localhost:8000/v1`) |
| `--api-key <key>` | `GEMINI_API_KEY` / `OPENROUTER_API_KEY` / `VLLM_API_KEY` / `OPENAI_API_KEY` | — | Backend API key (optional for unauthenticated local vLLM) |
| `--context-limit <n>` | `NEON_CONTEXT_LIMIT` | `400000` (Gemini) / `256000` (OpenRouter) / `128000` / vLLM `max_model_len` | Context compaction threshold in tokens |
| `-C, --workspace <dir>` | — | `.` | Target workspace directory |
| `--add-dir <dir>` | `NEON_ADD_DIRS` | — | Mount extra read-only directory (repeatable; accessible to `read_file`, `list_directory`, `find_files`, `search_files`) |
| `--effort <level>` | `NEON_EFFORT` | `default` | Thinking effort: `default`, `minimal`, `low`, `medium`, `high` |
| `-y, --yes` / `--confirm` | `NEON_AUTO_APPROVE=1\|0` | auto-approve | Auto-approve shell commands or prompt before running each command |
| `--telegram` | — | off | Enable Telegram remote control (hybrid terminal + Telegram in TTY, headless when non-TTY) |
| `--telegram-token <tok>` | `TELEGRAM_BOT_TOKEN` | — | Bot token from `@BotFather` |
| `--telegram-user <id>` | `TELEGRAM_ALLOWED_USERS` | — | Allowlisted numeric Telegram user ID(s) (repeatable or comma-separated) |
| `--feedback-buttons` | `TELEGRAM_FEEDBACK_BUTTONS=1` | off | Show 👍/👎 training feedback buttons on Telegram replies (`--no-feedback-buttons` to force off) |
| `--audit <file\|dir\|off>` | `NEON_AUDIT_FILE` / `NEON_AUDIT_DIR` | `~/.neon/audit` | Audit log destination (`.jsonl` file or directory) or `off` (`--no-audit` / `NEON_AUDIT=0`) |
| `--reviewer <codex\|api\|off>` | `NEON_REVIEWER` | `off` | Attach a read-only code reviewer (`codex` CLI or `api` LLM backend) |
| `--review-mode <mode>` | `NEON_REVIEW_MODE` | `changes` | Auto-review trigger: `changes`, `always`, or `manual` |
| `--review-auto-apply` / `--no-review-auto-apply` | `NEON_REVIEW_AUTO_APPLY` | `on` | Automatically hand off reviewer feedback to Neon (`--review-auto-apply-level issues\|all`, `--review-max-rounds 1-10`) |
| `--reviewer-model <id>` / `--codex-bin <path>` | `NEON_REVIEWER_MODEL` / `NEON_CODEX_BIN` | default | Reviewer model or Codex CLI binary override |
| `--export-audit <file\|dir>` | — | — | Export raw audit JSONL file(s) to training JSONL and exit (offline) |
| `--export-format <fmt>` | — | `trajectories` | Export format: `trajectories`, `shell`, `edit-steps`, or `preference` |
| `--export-out <file>` | — | `stdout` | Output file for `--export-audit` |
| `--only-completed`, `--verified-only`, `--gold-only`, `--verdict <v>`, `--label <tag>`, `--min-turns <n>`, `--min-version <ver>`, `--context-mode <full\|exact>` | — | — | Quality/version filters & exact post-compaction context replay for `--export-audit` |
| `--update` / `-v, --version` / `-h, --help` | — | — | Self-update standalone binary, print version, or print CLI help |
| — | `NEON_POST_EDIT_CHECK` | `1` | Fast post-edit check (`node --check`, `JSON.parse`, `ruff` / `py_compile`), `0` to disable, or custom command |
| — | `NEON_OFFLINE_WAIT_SECONDS` | `1800` | Seconds to wait & auto-resume on network disconnect (`0` to disable, `infinite` to wait forever) |
| — | `NEON_REQUEST_TIMEOUT_SECONDS` | `300` | Seconds to wait for initial API response headers (`0` to disable) |
| — | `NEON_STREAM_IDLE_TIMEOUT_SECONDS` | `600` | Seconds of stream inactivity before timing out (resets on every received chunk; `0` to disable) |
| — | `NEON_STREAM_PROGRESS_TIMEOUT_SECONDS` | `1200` | Max seconds without meaningful model events (guards against keepalive-only zombies; `0` to disable) |
| — | `NEON_PLAN_MAX_RETRIES` | `8` | Max automatic retries per plan milestone on transient errors (`0` to disable, `infinite` to retry indefinitely) |
| — | `NEON_BELL` | `1` | Terminal bell / OSC 9 notification on approvals, long turns (≥15s), and background job exits (`0` to disable) |
| — | `NEON_HISTORY_FILE` | `~/.neon/history` | Persistent CLI prompt history file (`0` or `off` to disable) |
| — | `NEON_INPUT_COST_PER_M` / `NEON_OUTPUT_COST_PER_M` / `NEON_CACHED_INPUT_COST_PER_M` | — | Optional USD per 1M token pricing for status bar & `/status` |
| — | `NO_COLOR=1` | — | Disable ANSI colors and render plain text |

</details>

---

## Security & Architecture

- **Fail-closed Telegram security:** Without `TELEGRAM_ALLOWED_USERS`, `--telegram` refuses to execute prompts until your numeric user ID is explicitly allowlisted; group chats never receive mirrored CLI traffic or private session history.
- **Multi-layer secret redaction:** API keys, bearer tokens, DB URL credentials, private keys, cookies, and password/secret assignments are scrubbed across streamed fragments, tool outputs, labels, and audit logs without corrupting normal user-visible code replies.
- **Workspace & symlink sandboxing:** Built-in file tools, workspace snapshots, `AGENTS.md` loaders, and `/undo` enforce workspace containment, refuse symlink escapes, and protect sensitive files (`.env*`, `.git`, `.ssh`, `.npmrc`, `*.pem`, `*.key`, `*.p12`). Audit files use `0700`/`0600` permissions.
- **Shell safety:** Configurable timeouts (60s default, up to 600s) and instant opt-in confirmation via `--confirm` or `/auto off`.

<details>
<summary><strong>Module map</strong></summary>

| File | Responsibility |
| --- | --- |
| `neon.mjs` | CLI entrypoint, hybrid terminal + Telegram orchestration, voice capture, flag routing |
| `agent.mjs` | Multi-provider agent engine (`gemini`, `openrouter`, `vllm`, `openai`), tool loop, usage/cost tracker, safe LIFO `/undo`, compaction |
| `gemini-stream.mjs` | UTF-8/SSE parser for Gemini streams and chunk-safe secret redaction |
| `openai-stream.mjs` | OpenAI-compatible Chat Completions SSE client (tool calls, reasoning traces, multimodal parts, `/v1/models` discovery) |
| `telegram.mjs` | Telegram Bot API long-polling relay, live CLI mirroring, HTML/table/expandable formatting, media handling, inline buttons |
| `terminal.mjs` | Chalk Truecolor theme, streaming Markdown/code/diff/table renderer, pinned status bar, training sparklines, fullscreen `/bg watch` |
| `audit.mjs` | Append-only JSONL audit logger, secret/blob sanitization, OS/Git snapshots, session resume, offline SFT/RL/DPO exporter |
| `tools.mjs` | Workspace-sandboxed file/search/edit tools, multimodal `read_file`, SSRF-guarded `web_fetch`, ripgrep acceleration, parallel batch scheduler |
| `context.mjs` | Token accounting, two-stage pruning + summarization compaction, background compactor |
| `plan.mjs` | `.neon/plan.md` blueprint parser, formatter, and autonomous milestone runner |
| `reviewer.mjs` | Persistent read-only Codex CLI & API code reviewer with verdict parsing and auto-apply loop |
| `queue.mjs` · `stats.mjs` · `update.mjs` | FIFO turn queue, usage contribution heatmaps, SHA-256-verified self-updater |
| `*.test.mjs` | Native `node:test` test suite (260 tests covering every module) |

</details>

---

## Development & Testing

```sh
npm test        # Run all 260 unit & integration tests (node --test)
npm run check   # Syntax-check all ES modules
```

## License

[MIT](LICENSE)
