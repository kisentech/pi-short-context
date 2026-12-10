# pi-short-context

English | [日本語](README.ja.md)

A [Pi](https://pi.dev) (`@earendil-works/pi-coding-agent`) plugin designed to improve coding performance (both quality and throughput) with local LLMs on resource-constrained machines. It aims to handle long coding tasks with high quality under a low context limit.
Inspired by the short-context techniques from **"You don't need long context"** (arXiv:2611.05306v1).

## Overview

- **Improved compaction (EoCC handoffs)**
  - Preserves key information across compactions in a validated 7-section handoff
  - Reduces context size after compaction with adaptive tail retention (`--sc-keep auto`)
  - Improves throughput by reusing the inference host's warm prompt KV cache
- **Out-of-context history archiving and search** (`recall_history`)
- **Tool output size bounds** (`output-guard` with automatic spill to `.pi/context/logs/`)
- **3-stage repeated tool-call loop protection** (`loop-guard`)
- **Modular opt-out flags**: Every major component can be toggled off independently (`--sc-off`, `--sc-loop-guard-off`, `--sc-no-recall-tool`), so as models or Pi improve you can disable individual guards while keeping the rest.

## How It Works

### KV Cache Reuse (`conversation` mode)

In the default `conversation` mode, `pi-short-context` captures the exact provider request payload sent on the previous turn. When compaction triggers, it replays that prefix plus only the new tail entries and a handoff instruction (with `tool_choice: "none"`), letting inference hosts such as `llama-server` reuse the warm KV cache instead of re-prefilling the whole conversation from scratch. If the context overflows, the server returns an error, or a tool-tuned model emits a stray `<tool_call>`, it automatically retries in `serialized` mode.

### 3-Stage Loop Guard

When a local model gets stuck repeating an identical tool call (normalized across whitespace and heredoc delimiter variations), the loop guard escalates through three stages:

```text
Repeated tool call
  -> Stage 1: Block              (reject repeated call; ask for a new approach)
  -> Stage 2: Forced Reflection  (one-shot tool_choice="none" + presence_penalty=1.0)
  -> Stage 3: Clean Reset        (keep=none handoff recording Dead ends & Remaining plan)
```

Any successful state-changing edit resets the escalation counter, and a hard continuation cap prevents infinite recovery loops.

### Context Storage, Privacy & Log Retention

Session archives, handoffs, telemetry logs, and truncated tool outputs are stored under `.pi/context/` in the workspace:

- `.pi/context/.gitignore` (containing `*`) is **auto-generated** whenever `.pi/context/` is created to prevent accidentally committing local logs or sensitive command output.
- Generated files under `.pi/context/` are written with owner-only permissions (`0600` on POSIX).
- Spilled tool logs under `.pi/context/logs/` are automatically pruned (oldest first) when they exceed **200 files** or **100 MiB** total.

### Optional `web_search` Tool

`web_search` is **opt-in** and is only registered when `PI_WEB_SEARCH_URL` or `--sc-web-search-url` is set (zero prompt/tool overhead otherwise). It is bundled here so search results automatically go through the same `output-guard` size cap and `.pi/context/logs/` spill pipeline as `bash` and other verbose tools.

## Compatibility

| Axis | Primary Target (Optimized / Full Features) | Other Environments |
|---|---|---|
| **Models** | OpenAI-compatible local LLMs (primarily tuned with Thinking OFF on [Qwen3.8-27B-UD-Q6_K_M](https://huggingface.co/unsloth/Qwen3.8-27B-GGUF/blob/main/Qwen3.8-27B-UD-Q6_K_M.gguf) merged with [Qwen3.8-27B-pi-adapted LoRA](https://huggingface.co/harness-hub/Qwen3.8-27B-pi-adapted)) | Works with other models (use `--sc-loop-guard-off` / `--sc-off` to disable unneeded guards) |
| **API** | `openai-completions` (`/chat/completions` + SSE) | Other APIs (Anthropic, Google, OpenAI Responses, etc.) have partial support (some features are unsupported) |
| **Inference Host** | `llama-server` (llama.cpp); should also work with `vLLM` (unverified) | Basic functionality works with other OpenAI-compatible hosts (Ollama, LM Studio, OpenAI, OpenRouter, etc.) |
| **OS** | Linux / macOS | Windows: core works on Node.js (PowerShell untested) |
| **Runtime** | Node.js `>=22.19.0`, Pi (`@earendil-works/pi-coding-agent` `^1.7.0`) | — |

## Install

Install into Pi via npm:

```sh
pi install npm:pi-short-context
```

Or try it for a single session without modifying your Pi settings:

```sh
pi -e npm:pi-short-context
```

Or load directly from a local clone:

```sh
pi -e /path/to/pi-short-context/index.ts
```

## Recommended Pi Configuration

In `~/.pi/agent/settings.json`, explicitly set compaction budgets suited to your model's context window and max output tokens:

```json
{
  "compaction": {
    "enabled": true,
    "reserveTokens": 16384,
    "keepRecentTokens": 3500
  }
}
```

Recommended working rules in `~/.pi/agent/AGENTS.md`:

```markdown
# Working rules
- Inspect large files selectively: search with `rg -n`, then read targeted line ranges with `read` (`offset`, `limit`).
- Long tool outputs are truncated to ~8000 characters and saved under `.pi/context/logs/`; search saved logs with `rg -n` or read slices with `read`.
- After a compaction, continue from the handoff in context. If an earlier detail is missing, use `recall_history` or read `.pi/context/sessions/`.
- Never repeat an identical failing command without changing code or testing a new hypothesis.
- Keep `.pi/context/` out of git.
```

## Flags & Environment Variables

| Flag | Default | Description |
|---|---|---|
| `--sc-mode` | `conversation` | `conversation` (KV cache reuse) or `serialized` |
| `--sc-max-tokens` | `4500` | Hard output token cap for handoff generation (prompt targets ~1000 tok) |
| `--sc-keep` | `auto` | `auto` (keep Pi's cut unless tail > 2×`keepRecentTokens`), `pi` (always keep Pi's cut), or `none` (clean reset) |
| `--sc-thinking` | `false` | Enable reasoning during handoff generation |
| `--sc-fallback` | `builtin` | `builtin` (Pi's summarizer) or `cancel` |
| `--sc-task-inject-tokens` | `2000` | Re-inject original task verbatim up to this token count |
| `--sc-archive-prompt-tokens` | `4000` | Budget for archived user wording in the handoff prompt |
| `--sc-output-limit` | `8000` | Character limit for tool outputs returned to the model (min `2000`) |
| `--sc-loop-guard-off` | `false` | Disable the 3-stage loop guard |
| `--sc-no-recall-tool` | `false` | Skip registering `recall_history` (for A/B ablation; also `PI_SC_NO_RECALL_TOOL=1`) |
| `--sc-off` | `false` | Keep archives/guards active, delegate compaction summary to Pi |
| `--sc-web-search-url` | `""` | Search gateway URL (or `PI_WEB_SEARCH_URL` + optional `PI_WEB_SEARCH_KEY`) |

## Development

```sh
npm test
npm run typecheck
npm pack --dry-run
```

## Author & License

Built by **Takuya Kisen** ([kisentech.net](https://kisentech.net/)).

Licensed under the [MIT License](LICENSE).
