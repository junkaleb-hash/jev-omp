<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/hero-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/hero-light.svg">
  <img alt="jev for OMP — TypeSafe Jev によるサブエージェントモデルルーティングと複数サブスク枠バランス拡張" src="assets/hero-light.svg" width="100%">
</picture>

<br>

[English](README.md) · **日本語** · [中文](README.zh-CN.md)

[![OMP Extensions](https://img.shields.io/badge/OMP-oh--my--pi-18181B?style=flat-square&labelColor=27272A)](https://github.com/can1357/oh-my-pi)
[![TypeSafe Jev](https://img.shields.io/badge/classifier-jev--1.14.0-059669?style=flat-square&labelColor=27272A)](https://typesafe.ai)
[![Tests](https://img.shields.io/badge/tests-607_passing-0284C7?style=flat-square&labelColor=27272A)](package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-B45309?style=flat-square&labelColor=27272A)](LICENSE)

[インストール](#インストール) · [仕組み](#仕組み) · [枠バランス](#枠バランスquota-balance) · [コマンド](#コマンド) · [pstack for OMP](https://github.com/junkaleb-hash/pstack-omp)

</div>

---

[**TypeSafe の分類モデル Jev**](https://typesafe.ai) を組み込んだ [**oh-my-pi**](https://github.com/can1357/oh-my-pi)（OMP）向けネイティブ拡張 2 本のセットです。もともとは自分の [**pstack for OMP**](https://github.com/junkaleb-hash/pstack-omp) 環境向けに作りましたが、pstack には依存しません。どの OMP エージェントでも単体で使えます。

> [!TIP]
> **なぜ Jev なのか？** Jev はテキストに関する閉集合の選択問題へ約 1 秒でキャリブレーション済み確率を返します。出力トークンゼロ、1 回あたりのコストは約 **$0.00008**。サブエージェント起動ごとのモデル選定と複数サブスク枠のペース配分をほぼ無コストで回せます。

| 拡張 | 役割 | ステータス |
| :--- | :--- | :--- |
| **`jev-subagent-router`** | サブエージェント起動ごとにタスク内容を読んでモデルプールから最適モデルを選び、複数サブスクの残枠も均等配分。 | 毎日実運用中（`prod`） |
| **`jev-context`** | 長いビルド・テストログを履歴書き込み前にブロック単位で評価し、原文は無損失保存して `context_recall` で取得可能に。 | オプトイン（設定は `off`、未設定時 `shadow`） |

## 実運用での数字

| 拡張 | 実測ボリューム | レイテンシ・信頼性 | 分類コスト |
| :--- | :--- | :--- | :--- |
| **`jev-subagent-router`** *（本番・初期 2 日間）* | **149 回**起動 · **3 プロバイダ / 11 モデル** | 中央値 **918 ms** *（p95: 2.06 s）* · エラー **0 回** | 約 **$0.00008** / 回 *（計 **$0.0121**）* |
| **`jev-context`** *（`shadow`・70 稼働日）* | 長文出力 **1,076 件** · **375 件**削減提案 *（約 66% 削減）* | HTTP 400 の 29 件は原文そのまま通過 | 合計 **$0.81** |

*`shadow` ログは「どこを隠すか」を記録するのみで全トリムの安全性を保証するものではないため、明示的に有効化するまで実コンテキストは変更しません。*

## 仕組み

<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/architecture-light.svg">
  <img alt="jev-omp がサブエージェント起動をフックし TypeSafe Jev で分類してサブスク残枠を均等配分する仕組み" src="assets/architecture-light.svg" width="100%">
</picture>

</div>

### `jev-subagent-router`

OMP はデフォルトで `task.perCallModel` がオフのため、各エージェントは `/agents` の固定モデル 1 つに縛られます。このルーターはモデル未指定の `task` 起動にタスク別モデル選定を取り戻します：

1. **プールと質問ツリー：** [`config/jev-subagent-pools.json`](config/jev-subagent-pools.json) でエージェントを**モデルプール**へ割り当てます。候補モデルと質問ツリー（指示・判定基準付きラベル・フォールバック）を定義でき、`use` だけ並べて Jev を呼ばず配分のみ行うことも可能です。
2. **一括分類：** `task` 呼び出し時にモデル未指定のプール対象項目をまとめて収集し、1 回の Jev 呼び出しで質問パスを解決します（20 問超は 1 リクエスト最大 20 問に分割）。対象エージェント、タスク内容、`solutionSpace`、共有コンテキスト、参照された `local://` ファイルを渡します。
3. **信頼度・残枠優先 4 段階・共有台帳：** `minConfidence`（デフォルト `0.7`）以上なら命中ラベルを採用、未満はフォールバック。ラベルの `use` はモデルを優先順に並べ、入れ子のリストは同じ順位で分け合うモデルを表します（例：`["sol", "neon", "opus"]` は健全時に `sol` 優先）。`quotaBalance` 有効時は常に残枠優先の 4 段階（余剰 > 健全 > 逼迫 > 下限）が適用され、健全帯の中で優先順が決まります。共有ファイル台帳により並列起動も綺麗に分散します。
4. **レビューは全作者モデルを回避：** `reviews` を持つプールは前回レビュー以降にコードを書いた全モデルの集合（未起動時はメインセッション自身のモデル）を記録し、他のモデルが下限に達していない限り全員を回避してレビューします。
5. **静的エスカレーション：** Jev を完全バイパス。例えば `computer-use` のタスクに `[escalate]` が含まれると、Jev ルーティングが無効でも `allowedOmpProfiles` 外でも即座に上位モデルへ切り替えます。
6. **ネイティブフックとログ：** 選定結果は `before_subagent_spawn` で適用され、全件を `~/.omp/agent/logs/jev-subagent-router/` に記録します。

### 枠バランス（Quota balance）

`quotaBalance` を有効にすると、常に残枠の健全度が静的な優先順より優先されます。Anthropic・OpenAI Codex・OpenCode Go は `omp usage --json`、Antigravity は `PATH` 上の `agy -p "/usage"`（モデル消費なし）から取得し、同一サブスク配下のモデルは読取値を共有します。

| 仕組み | 挙動 |
| :--- | :--- |
| **ペース（Pace）** | 最長ウィンドウ（週枠）の残割合 ÷ 残り時間割合。`1` でリセット直前に使い切るペース、`1.5` で 1/3 余るペース、`0.6` で使い過ぎペース。 |
| **4 段階制御** | 上位から順に選択：**余剰（Surplus）**（`pace >= surplusPace`、既定 `1.5`）は期限切れになる余剰枠を優先消費、**健全（Healthy）**（`pace >= healthyPace`、既定 `0.95`）は `use` の優先順に従う、**逼迫（Tight）**（`pace < healthyPace`）は他の余剰・健全候補に譲り、全員逼迫時のみ非下限候補でペース配分、**下限（Held）**（5 時間枠を含むいずれかが下限以下）はメインセッション用に停止。 |
| **下限（Floor）** | 各ウィンドウに `reserve`（既定 `10%`、`providerReserve` でプロバイダ別上書き可）を残り時間比例で確保。 |
| **キャッシュ** | `~/.omp/agent/logs/jev-subagent-router/quota.json` に保存し、2 分超で Jev 判定と並行して裏更新。15 分超の古い値は健全扱い（`pace = 1`）、初回欠損時は最大 15 秒待機。 |

消費が速いサブスクほど自動的に `healthyPace` を下回って休むフィードバック制御として機能するため、プラン変更に合わせて手動調整する必要がありません。

```json
"quotaBalance": {
  "reserve": 0.1,
  "providerReserve": { "anthropic": 0.15, "antigravity-cli": 0.15, "openai-codex": 0.05, "opencode-go": 0 },
  "healthyPace": 0.95,
  "surplusPace": 1.5
}
```

[`config/jev-subagent-pools.json`](config/jev-subagent-pools.json) のフラットな `"work"` プール実例——Jev はコード領域（backend / frontend / both）だけを 1 問で判定し、健全時は優先順、逼迫・余剰時は 4 段階ルールで自動配分します：

```json
"work": {
  "models": {
    "opus": ["anthropic/claude-opus-5-5:auto"],
    "neon": ["antigravity-cli/gemini-4-neon:xhigh"],
    "sol":  ["openai-codex/gpt-6.2-sol:auto"]
  },
  "instructions": "Where does the code this delegated assignment works on live?",
  "labels": {
    "backend":  { "criteria": "Almost all of it is server-side or non-UI code ...", "use": ["sol", "neon", "opus"] },
    "frontend": { "criteria": "Almost all of it is user-interface code ...", "use": ["opus", "neon", "sol"] },
    "both":     { "criteria": "Anything else: UI and server code change together, or no code ...", "use": [["opus", "neon"], "sol"] }
  },
  "fallback": "both"
}
```

### `jev-context`

ビルド・テスト・lint の長文ログでコンテキストが埋まるのを防ぎます。`tool_result` の**履歴書き込み前**に動くため、プロンプトキャッシュのプレフィックスを壊しません：

- ファイル・ディレクトリ・段落などの構造境界で分割し、各ブロックの必要度を Jev で判定。
- Jev が「不要」と高い確信を持ったブロックだけを隠し、迷うものは残します。*（初期プロトタイプは逆方式で、実リプレイの 17% で後から必要な事実を隠してしまいました。）*
- 原文はディスクへ無損失保存され、エージェントはいつでも `context_recall` ツールで取り戻せます。

## インストール

前提：**OMP**、**Bun**、および Jev を提供できるプロバイダ設定*（自分は TypeSafe を `typesafe/jev-1.14.0` として直接呼んでいます）*。

1. **クローンして `~/.omp/agent/` へリンク：**

   ```sh
   git clone https://github.com/junkaleb-hash/jev-omp.git
   cd jev-omp
   ./bin/link
   ```

   `bin/link` が拡張・ライブラリ・設定 2 ファイルを `~/.omp/agent/` へ原子的にシンボリックリンクします（既存の実ファイルは上書きしません）。*（`OMP_AGENT_DIR` はリンク先のみ変更し、実行時は常に `~/.omp/agent/config.yml`・`~/.omp/agent/jev-subagent-pools.json`・`~/.omp/agent/jev-context.json` を参照します。）*

2. **`~/.omp/agent/config.yml` に judge モデルを設定：**

   ```yaml
   modelRoles:
     judge: typesafe/jev-1.14.0
   retry:
     fallbackChains:
       judge: []        # 任意：フォールバック先の Jev エンドポイント
   ```

3. **[`config/jev-subagent-pools.json`](config/jev-subagent-pools.json)** を自分のエージェント・モデル・`allowedOmpProfiles` に合わせて編集。
4. **OMP を再起動**して `/jev-router status` を実行。API キーは OMP のモデルレジストリから読み込まれ、リポジトリに秘密情報は一切含まれません。

## 単体で使う提案コマンド：`pick` と `mode`

`jev-route` は OMP なしで動作し、Node 22.18 以降が必要です。judge の設定は `~/.config/jev/config.json` から読み込みます（`jev-route init-config` でサンプルを生成）。`pick` は渡した候補から 1 つを、`mode` はタスクの進め方を提案します。どちらも Profile を読まず、Worker も起動しません。

```sh
ln -s "$PWD/bin/jev-route.mjs" ~/.local/bin/jev-route

jev-route pick --brief "Add CSV export to the settings page" --json --seats '[
  {"agent":"claude","model":"claude-opus-5-5","effort":"high"},
  {"agent":"antigravity","model":"gemini-4-neon"}
]'
jev-route mode --brief "Sort these notes into one table" --json
```

`effort` は省略できます。モデルを自分で指定した場合はそのまま使い、`pick` は不要です。

| 出力 | 呼び出し側の対応 |
| :--- | :--- |
| `{"index":1}` | その候補を使う。番号は 0 始まりで、渡した順序に対応する。 |
| `{"index":null,"reason":"quota_exhausted"}` | 停止して報告する。すべての候補が枯渇またはクールダウン中。 |
| `{"index":null,"reason":"no_judgement","detail":"timeout"}` | 先頭の候補を使う。 |
| `{"mode":"direct","reason":"..."}` または `{"mode":"poteto","reason":"..."}` | Worker 1 つに直接任せる、または選択済みの Profile で Poteto を使う。 |
| `{"mode":"unknown","reason":"no_judgement","detail":"..."}` | 自分で決めるか確認する。 |
| コマンドがない、または終了コードが 0 以外 | 判定なしとして扱う。 |

- **順序：** 判定がなければ先頭の候補を使います。先頭の枯渇が分かっている場合、`pick` は次に使える候補を返します。
- **再試行：** 起動に失敗した候補を除き、同じリストの残りで `pick` を再実行します。新しい番号は短くなったリストに対応します。
- **残枠：** `pick` は Orca が管理する全アカウントを読み取ります。初回は 10 秒を超えることがあります。残枠を読めない候補は利用可能とみなします。
- **プライバシー：** タスクの説明は設定した judge サービスに送信されます。秘密情報や個人情報は事前に除いてください。候補リストは送信されません。

## コマンド

| コマンド / ツール | 用途 |
| :--- | :--- |
| `/jev-router status` | 現在モード・各サブスクの残枠ペース・プール重み・起動回数・直近判定を表示 |
| `/jev-router prod` / `off` | Jev 分類ルーティングを切り替え*（静的エスカレーションは両モードで有効）* |
| `/jev-context report` | `jev-context` の評価数・削減見込みトークン・コスト・エラーを集計表示 |
| `/jev-context mode off\|shadow\|on` | 現在セッションの `jev-context` モードを切り替え |
| `context_recall` *（エージェントツール）* | `jev-context` が隠した（または shadow 記録した）原文を完全に復元 |

## 謝辞

- **[TypeSafe](https://typesafe.ai)** — 1 秒・ほぼゼロコストでのタスクルーティングを現実にしてくれた Jev と System One API に感謝します。拡張はユーザー自身の API キーで呼び出します。
- **[Nyarlathoteppppp](https://github.com/Nyarlathoteppppp)** — `lib/jev-context` は [pi-jev-context](https://github.com/Nyarlathoteppppp/pi-jev-context)（MIT）をベースに OMP の書き込み前フィルタへ適応したものです。詳細は [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) を参照してください。
- **[Can Bölük](https://github.com/can1357) & Stencil Labs** — OMP はこれまで使った中で最高のエージェントハーネスです。2 本とも OMP のネイティブフックだけで素直に動いています。
- **[Lauren Tan](https://github.com/poteto)** — [pstack](https://github.com/cursor/plugins/tree/main/pstack) のロール分担ワークフローこそが、OMP にタスク別モデルルーティングを作った直接のきっかけです。

<details id="testing--privacy">
<summary><strong>テストとオフライン監査スクリプトのプライバシー注意</strong></summary>

### テスト実行

```sh
bun test
npm run test:node
```

ネットワーク通信なしで **34 ファイル・607 テスト**（`bun test`）と **327 件の単体 Node テスト**（`npm run test:node`）を実行し、設定パース・リクエスト構築・モック judge ルーティング・単体 `pick` / `mode` 提案・優先順・枠ペースと下限・レビュー作者回避・フォールバック・静的エスカレーション・起動マッチング・コンテキストトリムを検証します。

### オフライン監査スクリプトのプライバシー注意（`audit-history.ts`）

`lib/jev-subagent-router/audit-history.ts` は両拡張とは独立したバッチスクリプトです。ローカルの現行・アーカイブ済み OMP セッション履歴から抜粋（プロンプト・返信・協調メッセージなど）を HTTPS で Jev API に送り、モデル別の完了率とコストをブラインド比較します。マスクされるのは比較対象のモデル名のみで、本文はマスキングされません。キーは環境変数 `TYPESAFE_API_KEY` または `~/.omp/agent/agent.db`（読み取り専用）から取得します。外部送信して問題ない履歴に対してのみ実行してください。

</details>

---

**ライセンス：** MIT、© 2026 Kaleb（[`LICENSE`](LICENSE)）。`lib/jev-context/` は MIT ライセンスの `pi-jev-context` から派生しています（[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)）。
