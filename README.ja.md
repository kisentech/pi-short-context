# pi-short-context

[English](README.md) | 日本語

低スペックマシン上のローカルLLMによるコーディング性能（品質と処理速度）を向上させるための[Pi](https://pi.dev) (`@earendil-works/pi-coding-agent`) プラグイン。  低いコンテキスト上限でコーディングの長タスクを高品質でこなすことを目指している。  
**"You don't need long context"** (arXiv:2611.05306v1) のショートコンテキスト手法をヒントにした。

## 機能の概要

- コンパクションの改善
  - コンパクション後の情報量維持
  - コンパクション後のコンテキストサイズ削減
  - 推論ホストのプロンプトキャッシュ利用による処理速度向上
- コンテキスト外への履歴等保存と検索
- ツール出力のサイズ制限
- ツール呼び出し反復ループの対策

## 対応環境・ターゲット

| 項目 | 主対象（最適化・フル機能） | その他の環境 |
|---|---|---|
| **モデル** | [Qwen3.8-27B-UD-Q6_K_M.gguf](https://huggingface.co/unsloth/Qwen3.8-27B-GGUF/blob/main/Qwen3.8-27B-UD-Q6_K_M.gguf)を逆量子化、[Qwen3.8-27B-pi-adapted LoRA](https://huggingface.co/harness-hub/Qwen3.8-27B-pi-adapted)をマージ、再量子化したモデル、Thinking OFFで調整を行った | その他のモデルでも動作する |
| **API** | `openai-completions`（`/chat/completions` + SSE） | その他の API（Anthropic / Google / OpenAI Responses 等）では一部機能がサポート外 |
| **推論ホスト** | `llama-server` (llama.cpp) / `vLLM`でも動くはずだが未確認 | その他の OpenAI 互換ホスト（Ollama / LM Studio / OpenAI / OpenRouter 等）でも基本動作 |
| **OS** | Linux / macOS | WindowsはNode.js 上で基本動作（PowerShellは未検証） |
| **ランタイム** | Node.js `>=22.19.0`、Pi (`@earendil-works/pi-coding-agent`) | — |

## インストール

npm 経由で Pi にインストール：

```sh
pi install npm:pi-short-context
```

Pi の設定を変更せず 1 セッションだけ試す場合：

```sh
pi -e npm:pi-short-context
```

ローカルのクローンから直接読み込む場合：

```sh
pi -e /path/to/pi-short-context/index.ts
```

## 推奨 Pi 設定

`~/.pi/agent/settings.json` で、使用モデルのコンテキスト長と最大出力トークン数に合わせたcompaction バジェットを明示的に設定することを推奨する：

```json
{
  "compaction": {
    "enabled": true,
    "reserveTokens": 16384,
    "keepRecentTokens": 3500
  }
}
```

`~/.pi/agent/AGENTS.md` に記載する推奨ルール：

```markdown
# Working rules
- Inspect large files selectively: search with `rg -n`, then read targeted line ranges with `read` (`offset`, `limit`).
- Long tool outputs are truncated to ~8000 characters and saved under `.pi/context/logs/`; search saved logs with `rg -n` or read slices with `read`.
- After a compaction, continue from the handoff in context. If an earlier detail is missing, use `recall_history` or read `.pi/context/sessions/`.
- Never repeat an identical failing command without changing code or testing a new hypothesis.
- Keep `.pi/context/` out of git.
```

## フラグ・環境変数

| フラグ | デフォルト | 説明 |
|---|---|---|
| `--sc-mode` | `conversation` | `conversation`（KV キャッシュ再利用）または `serialized` |
| `--sc-max-tokens` | `4500` | ハンドオフ生成の最大出力トークン上限（プロンプト目標は ~1000 トークン） |
| `--sc-keep` | `auto` | `auto`（テールが `keepRecentTokens` の 2 倍超でなければ Pi の分割を維持）、`pi`（常に Pi の分割を維持）、または `none`（クリーンリセット） |
| `--sc-thinking` | `false` | ハンドオフ生成時に推論（thinking）を有効化 |
| `--sc-fallback` | `builtin` | ハンドオフ生成失敗時の挙動：`builtin`（Pi 組み込み要約）または `cancel` |
| `--sc-task-inject-tokens` | `2000` | compaction 後に初期タスクを原文のまま再注入する上限トークン数 |
| `--sc-archive-prompt-tokens` | `4000` | ハンドオフ生成プロンプトに含めるユーザー指示アーカイブの予算トークン数 |
| `--sc-output-limit` | `8000` | モデルに返すツール出力の文字数上限（最小 `2000`） |
| `--sc-loop-guard-off` | `false` | 3 段階ループガードを無効化 |
| `--sc-no-recall-tool` | `false` | `recall_history` ツールの登録をスキップ（A/B 検証用。`PI_SC_NO_RECALL_TOOL=1` でも可） |
| `--sc-off` | `false` | アーカイブ・各種ガードは有効のまま、compaction 要約のみ Pi 組み込みに委譲 |
| `--sc-web-search-url` | `""` | 検索ゲートウェイ URL（または `PI_WEB_SEARCH_URL` + 任意の `PI_WEB_SEARCH_KEY`） |


## 開発

```sh
npm test
npm run typecheck
npm pack --dry-run
```

## 作者・ライセンス

Built by **Takuya Kisen** ([kisentech.net](https://kisentech.net/)).

Licensed under the [MIT License](LICENSE).
