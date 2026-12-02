# Gemini Neon

A small terminal coding agent for Gemini 4 Neon. Start it from the project you want to work on. It uses Node.js 22+ and reads the Google API key from `GOOGLE_API_KEY` or `GEMINI_API_KEY`, falling back to a local `.env` file next to `neon.mjs` when it starts.

```sh
cd ~/Projects/my-project
../neon-relay/neon.mjs
```

Ask a question, request a change, or type `/voice` and speak for up to ten seconds (press Enter or Space to finish early, or Esc/Ctrl-C to cancel). Use `/voice 20` for a longer request. Voice input uses the default macOS microphone and FFmpeg on your PATH. Allow microphone access for your terminal when macOS prompts. Neon replies in text.

To revise an email, type `Make this email clearer and warmer: ` at the `you ›` prompt, paste the draft, then press Enter. In terminals with bracketed paste support, the whole draft stays in the prompt with its paragraph breaks. On macOS you can also copy the draft and pipe it alongside a prompt: `pbpaste | ../neon-relay/neon.mjs "Make this email clearer and warmer:"`.

In interactive sessions, sending an instruction announces that a numbered background task has started (or queued if another task is running) and immediately returns to the `you ›` prompt. Tool logs and streamed replies render cleanly above the active prompt, and the status bar shows the active task number, live spinner, elapsed time, and queue count. Any follow-up instructions you submit while a turn is running are queued in FIFO order (use `/queue` to inspect or `/queue clear` to clear), while slash commands like `/effort`, `/auto`, `/help`, and `/cancel` take effect immediately. Press Ctrl-C with text in the prompt to clear your draft without interrupting background work, press Ctrl-C on an empty prompt (or type `/cancel`) to cancel the active turn and clear queued items, or press Ctrl-C twice while idle (or Ctrl-D / `/exit`) to quit cleanly. Progress goes to standard error, so you can redirect the streamed reply to a file.

During a tool round, Neon shows the current step, the path it is inspecting, and the result, such as bytes read or a command’s exit code. The status line updates when Neon sends tool results back to Gemini. Transient API errors (HTTP 429/5xx) are retried automatically with backoff. Set `NO_COLOR=1` for a monochrome interface.

The status bar stays at the bottom of the terminal while the chat scrolls above it. It shows the active model, thinking effort level, current token count against the 400,000-token compression threshold, and, when space permits, the current activity. Use `--effort` (`default`, `minimal`, `low`, `medium`, `high`), `NEON_EFFORT`, or `/effort [level]` during a session to change the effort level. Basic terminals show the status line at the prompt. A `~` marks an estimate. At the threshold, Neon asks Gemini to summarize older history and shows the before-and-after counts. Post-turn compression runs in the background while you read or type at the prompt (updating the status bar when complete). It keeps the pending request verbatim and can compress between tool rounds. A single oversized request stays intact while Gemini answers it. If compression fails, Neon keeps the original history. `/reset` clears the conversation and the meter.

The agent can list directories, read text files, and search text across files in the selected workspace (running independent read-only tool calls in parallel while keeping shell commands sequential). By default, shell commands are auto-approved so edits and tests run without interruption (press Ctrl-C anytime to cancel a running command). Multiline or long shell commands (such as inline edit scripts or heredocs) are collapsed into a single summary line to keep the terminal uncluttered—type `/expand` (or `/expand <id>` / `/expand list`) to inspect the full command. Pass `--confirm`, set `NEON_AUTO_APPROVE=0`, or type `/auto off` during a session to review each command first (`y` once, `v` to expand a collapsed command, `a` to re-enable auto-approve). Commands run with your local account permissions. Prompts, recordings, file contents read by the agent, and command results go to the Gemini API. Chat history stays in process memory until you type `/reset` or exit with `/exit`.

For a single request, pass a prompt, pipe stdin, or combine both, with an optional workspace. Pass `--confirm` (or `NEON_AUTO_APPROVE=0`) in non-interactive runs to decline shell commands.

```sh
~/Projects/neon-relay/neon.mjs -C ~/Projects/my-project "Read the README and summarize the setup."
```

### Working with Neon from Codex

Ask Codex to start a Neon session for the workspace and reuse it for follow-up tasks. Codex launches `./neon.mjs -C .` in an interactive terminal, sends each task at the `you ›` prompt, and reads the streamed reply. It can review a proposed shell command at the approval prompt before continuing. Keeping that terminal process open carries the conversation and any compressed summary from one task to the next. Exiting the process ends that session.

### Audit Protocol & Training Data Export

By default, every session is protocoled step-by-step as an append-only JSONL audit log (`neon.audit.v1`) under `~/.neon/audit/<timestamp>_<sessionId>.jsonl` (owner-only permissions `0700`/`0600`, with API keys and common tokens redacted and binary/signature blobs summarized by SHA-256 and byte length).

Recorded events capture the complete agent trajectory:
- `session.start` / `session.end` (model, effort, OS/arch/shell/git workspace snapshot, system prompt, tool declarations, totals)
- `turn.start` / `turn.end` (input source, prompt parts, rounds, tool & shell counts, duration, final status)
- `model.request` / `model.retry` / `model.response` / `model.error` (thinking trace, visible text, tool calls, token usage, latency)
- `tool.call` / `tool.approval` / `tool.result` (exact Linux/shell commands, approval decision & latency, exit code, signal, timeout flag, stdout/stderr up to 64 KiB each with byte counts, and workspace tool outputs)
- `context.compressed`, `session.setting`, `session.reset`, and `turn.annotation`

Control logging via flags or environment variables:
- `--audit <file.jsonl|dir>` (or `NEON_AUDIT_FILE` / `NEON_AUDIT_DIR`) to choose where logs are written
- `--no-audit` (or `--audit off` / `NEON_AUDIT=0`) to disable logging
- Inside interactive sessions: `/audit` (status & counters), `/audit off` / `/audit on`, `/audit tag <label> [note]` (rate/label the last turn for filtering/RLHF), and `/audit export [trajectories|shell] [out.jsonl]`

Convert any audit log or directory of logs into ready-to-train JSONL datasets (offline, no API key required):

```sh
# Multi-turn chat + tool-calling trajectories (OpenAI/HF messages + reasoning + tool_calls + stats + tags)
./neon.mjs --export-audit ~/.neon/audit --export-format trajectories --export-out trajectories.jsonl

# Per-shell-command steps (user goal, reasoning, prior commands, command, approval, exit code, stdout/stderr)
./neon.mjs --export-audit ~/.neon/audit --export-format shell --export-out shell-steps.jsonl
```
