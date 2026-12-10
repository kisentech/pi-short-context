# pi-short-context

[English](README.md) | 日本語

低スペックマシン上のローカルLLMによるコーディング性能（品質と処理速度）を向上させるための[Pi](https://pi.dev) (`@earendil-works/pi-coding-agent`) プラグイン。  低いコンテキスト上限でコーディングの長タスクを高品質でこなすことを目指している。  
**"You don't need long context"** (arXiv:2611.05306v1) のショートコンテキスト手法をヒントにした。

## 機能の概要

- **コンパクションの改善（EoCC ハンドオフ）**
  - 7 セクション形式の検証済みハンドオフによる情報量維持
  - 適応的テール保持（`--sc-keep auto`）によるコンパクション後のコンテキストサイズ削減
  - 推論ホストのプロンプト KV キャッシュ再利用による処理速度向上
- **コンテキスト外への履歴保存と検索**（`recall_history`）
- **ツール出力のサイズ制限**（`output-guard` による `.pi/context/logs/` への自動退避）
- **3 段階のツール呼び出し反復ループ対策**（`loop-guard`）
- **機能ごとの柔軟な無効化**: 主要機能はフラグで個別にオフにできる（`--sc-off` / `--sc-loop-guard-off` / `--sc-no-recall-tool`）ため、モデルや Pi 本体の進化に合わせて不要になったガードだけを外して使い続けられる。

## 仕組み

### KV キャッシュ再利用（`conversation` モード）

デフォルトの `conversation` モードでは、直前ターンでプロバイダに送信したリクエストペイロードをそのまま保持しておく。コンパクション発生時は、そのプレフィックスに新規テールとハンドオフ指示（`tool_choice: "none"`）だけを追加して送信することで、`llama-server` 等の推論ホスト上で温かい KV キャッシュを再利用し、全会話の再プリフィルを避ける。コンテキスト超過・HTTP エラー・`<tool_call>` 誤出力などが起きた場合は、自動的に `serialized` モードへフォールバックする。

### 3 段階ループガード

ローカル LLM が同じツール呼び出し（空白やヒアドキュメント区切り名の揺れを正規化）を繰り返した場合、以下の 3 段階でエスカレーションする：

```text
同一ツール呼び出しの反復を検知
  -> Stage 1: Block              （呼び出しを拒否し、別アプローチを促す）
  -> Stage 2: Forced Reflection  （1 ターン限定で tool_choice="none" + presence_penalty=1.0 を強制）
  -> Stage 3: Clean Reset        （Dead ends / Remaining plan を記録した keep=none コンパクションで文脈を刷新）
```

ファイルを変更する操作が成功するとカウンターはリセットされ、無限リカバリを防ぐため連続継続回数にも上限を設けている。

### `.pi/context/` の保存・機密保護・ログローテーション

セッション履歴・ハンドオフ・テレメトリ・長大なツール出力はワークスペース配下の `.pi/context/` に保存される：

- `.pi/context/` 作成時に **`.pi/context/.gitignore`（中身 `*`）を自動生成**し、コマンド出力に含まれる機密情報やローカルログの誤コミットを防ぐ。
- `.pi/context/` 配下に作成されるファイルは、POSIX 環境で所有者のみ読み書き可能（`0600`）に設定される。
- `.pi/context/logs/` の退避ログは、**200 ファイル** または **合計 100 MiB** を超えると古いものから自動で削除される。

### 任意の `web_search` ツール

`web_search` は **オプトイン方式** であり、`PI_WEB_SEARCH_URL` または `--sc-web-search-url` を設定した場合にのみ登録される（未設定時はプロンプト・ツール定義のオーバーヘッドゼロ）。検索結果も `bash` 等と同じ `output-guard` の文字数制限・`.pi/context/logs/` 退避パイプラインを通すため、本プラグインに同梱している。

## 対応環境・ターゲット

| 項目 | 主対象（最適化・フル機能） | その他の環境 |
|---|---|---|
| **モデル** | OpenAI 互換 API で動くローカル LLM 全般（主な調整環境: [Qwen3.8-27B-UD-Q6_K_M](https://huggingface.co/unsloth/Qwen3.8-27B-GGUF/blob/main/Qwen3.8-27B-UD-Q6_K_M.gguf) + [Qwen3.8-27B-pi-adapted LoRA](https://huggingface.co/harness-hub/Qwen3.8-27B-pi-adapted) カスタムモデル / Thinking OFF） | その他のモデルでも動作（不要なガードは `--sc-loop-guard-off` / `--sc-off` で無効化可） |
| **API** | `openai-completions`（`/chat/completions` + SSE） | その他の API（Anthropic / Google / OpenAI Responses 等）では一部機能がサポート外 |
| **推論ホスト** | `llama-server` (llama.cpp) / `vLLM`でも動くはずだが未確認 | その他の OpenAI 互換ホスト（Ollama / LM Studio / OpenAI / OpenRouter 等）でも基本動作 |
| **OS** | Linux / macOS | WindowsはNode.js 上で基本動作（PowerShellは未検証） |
| **ランタイム** | Node.js `>=22.19.0`、Pi (`@earendil-works/pi-coding-agent` `^1.7.0`) | — |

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
