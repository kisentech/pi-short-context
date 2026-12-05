# pi-short-context

English | [日本語](README.ja.md)

A [Pi](https://pi.dev) (`@earendil-works/pi-coding-agent`) plugin designed to improve coding performance (both quality and throughput) with local LLMs on resource-constrained machines. It aims to handle long coding tasks with high quality under a low context limit.
Inspired by the short-context techniques from **"You don't need long context"** (arXiv:2611.05306v1).

## Overview

- Improved compaction
  - Preserves key information across compactions
  - Reduces context size after compaction
  - Improves throughput by leveraging the inference host's prompt cache
- Out-of-context history archiving and search
- Tool output size bounds
- Repeated tool-call loop protection

## Compatibility

| Axis | Primary Target (Optimized / Full Features) | Other Environments |
|---|---|---|
| **Models** | Tuned with Thinking OFF on a model built by dequantizing [Qwen3.8-27B-UD-Q6_K_M.gguf](https://huggingface.co/unsloth/Qwen3.8-27B-GGUF/blob/main/Qwen3.8-27B-UD-Q6_K_M.gguf), merging [Qwen3.8-27B-pi-adapted LoRA](https://huggingface.co/harness-hub/Qwen3.8-27B-pi-adapted), and re-quantizing | Works with other models |
| **API** | `openai-completions` (`/chat/completions` + SSE) | Other APIs (Anthropic, Google, OpenAI Responses, etc.) have partial support (some features are unsupported) |
| **Inference Host** | `llama-server` (llama.cpp); should also work with `vLLM` (unverified) | Basic functionality works with other OpenAI-compatible hosts (Ollama, LM Studio, OpenAI, OpenRouter, etc.) |
| **OS** | Linux / macOS | Windows: core works on Node.js (PowerShell untested) |
| **Runtime** | Node.js `>=22.19.0`, Pi (`@earendil-works/pi-coding-agent`) | — |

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
