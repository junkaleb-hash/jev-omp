<div align="center">

# jev-route

[English](README.md) · **日本語** · [中文](README.zh-CN.md)

[![TypeSafe Jev](https://img.shields.io/badge/classifier-jev--1.14.0-059669?style=flat-square&labelColor=27272A)](https://typesafe.ai)
[![Tests](https://img.shields.io/badge/tests-346_passing-0284C7?style=flat-square&labelColor=27272A)](package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-B45309?style=flat-square&labelColor=27272A)](LICENSE)

[セットアップ](#セットアップ) · [席の選択](#席の選択pick-と-tier) · [Pi Redroute](#pi-redroute) · [クォータ](#クォータとヘルスチェック)

</div>

---

`jev-route` は、[**TypeSafe の Jev**](https://typesafe.ai) System One 分類器にタスクの概要について選択式の質問をする小さな CLI です。Orca Worker の席選び（`pick` と `tier`）と残枠読み取り（`quota` と `health`）だけを担当し、Worker を起動するのは呼び出し側です。

`extensions/pi-redroute.ts` は独立した Pi チャットセッションに自動フォールバック（拒否、レート制限、切断）と手動の `/rr` コマンド、`redroute` ツールを追加します。

> [!TIP]
> Jev は選択式の質問に約 1 秒で較正済みの確率付きで答えます。1 回約 **$0.00008**、出力トークンはゼロです。

以前の OMP 拡張（`jev-subagent-router`、`jev-context`）と `route`、`mode`、`judge-receipt`、`failover-plan` コマンドは廃止しました。git の履歴に残っています。

## セットアップ

**Node 22.18** 以降と Jev ジャッジが必要です。Command Code は `typesafe/jev-1.14.0` として提供しています。

```sh
ln -s "$PWD/bin/jev-route.mjs" ~/.local/bin/jev-route
jev-route init-config      # ~/.config/jev/config.json を書き出す
jev-route health
```

ジャッジは `~/.config/jev/config.json`（`JEV_CONFIG_PATH`）に書きます。`apiKey` を平文で複製する必要はありません。

| `apiKey` | 読み取り元 |
| :--- | :--- |
| `"${COMMANDCODE_API_KEY}"` | 環境変数。 |
| `"!security find-generic-password -s commandcode -w"` | シェルコマンドの出力。Pi と同じ書き方です。プロセスごとに一度だけ読み、コマンドが失敗したらキーなしとして扱います。 |

設定ファイルがない場合は `COMMANDCODE_API_KEY`、`TYPESAFE_API_KEY`、または `JEV_URL` と `JEV_API_KEY` でジャッジを設定します。

## 席の選択：`pick` と `tier`

`pick` はリストから席を一つ推薦します。`tier` は直接派遣する Worker が読むだけ（`explore`）か、変更もする（`complex`）かを判定します。どちらもプロファイルを読まず、Worker も起動しません。

```sh
jev-route pick --brief "Add CSV export to the settings page" --json --seats '[
  {"agent":"claude","model":"opus","effort":"high"},
  {"agent":"antigravity","model":"gemini-4-neon"}
]'
jev-route pick --brief "Find where quota adapters are registered" --json --tiers '{
  "explore": [{"agent":"pi","model":"commandcode/meta/muse-ember-1.1"}, {"agent":"pi","model":"commandcode/deepseek/deepseek-v4.1-flash"}],
  "complex": [{"agent":"antigravity","model":"gemini-4-neon"}, {"agent":"claude","model":"opus"}]
}' --tier explore
```

`effort` は省略できます。モデルを自分で指定した場合は `pick` を使わずにそのモデルを使います。

| 出力 | 呼び出し側の対応 |
| :--- | :--- |
| `{"index":1}` | その席を使います。番号は 0 始まりで、渡した順序に従います。 |
| `{"index":null,"reason":"quota_exhausted"}` | 止めて報告します。挙げた席はすべて枠切れかクールダウン中です。 |
| `{"index":null,"reason":"no_judgement","detail":"timeout"}` | 最初の席を使います。 |
| `{"tier":"explore","index":1}` など `pick --tiers` の結果 | 上と同じで、その層のリストの中で扱います。`quota_exhausted` なら層を変えずに止めて報告します。 |
| `{"tier":null,"index":null,"reason":"no_judgement","detail":"..."}` | 層を判定できませんでした。自分で選び、`--tier` を付けて `pick` を呼び直します。 |
| `tier` が返す `{"tier":"explore","reason":"..."}` | 読むだけの席を使います。`complex` なら変更用の席です。`unknown` は自分で決めます。 |
| コマンドがない、または終了コードが 0 以外 | 判断なしとして扱います。 |

- **順序。** 判断がなければ最初の席が選ばれます。ただし枠切れと分かっている場合、`pick` は次に空いている席を返します。
- **再試行。** 起動に失敗した席は外し、同じリストの残りで `pick` を呼び直します。新しい番号は短くなったリストを指します。
- **層。** `--tiers` は `--seats` の代わりです。`--tier <名前>` はその層の中で選びます。付けない場合はジャッジがまず `explore` か `complex` を選ぶので両方の層が必要で、待ち時間は最大で `--timeout-ms` の 2 倍になります。
- **プライバシー。** 概要はジャッジの提供元に送られるので、秘密情報や個人データは先に除いてください。席は送られません。

## Pi Redroute

`extensions/pi-redroute.ts` は独立した Pi チャットセッションでデフォルト有効です。`REDROUTE_AUTO=0` または `"modelFallback": false` を設定すると自動中継だけが無効になり、`/rr` と `redroute` ツールはそのまま残ります。

### 管理下の Orca Worker では自動的に譲る

`ORCA_TERMINAL_HANDLE` が `structworker_` で始まる場合、拡張は何も登録しません（settle フック、`redroute` ツール、`/rr` のすべてを登録しません）。この判定は `REDROUTE_AUTO` とすべての設定ファイルより優先され、モデル切り替えを派遣元の管理に委ねます。`term_` ハンドル、変数未設定、または `ORCA_STRUCTURED_SESSION=1` のみのセッションは独立チャットとして従来どおり動きます。

### 中継するケース

Pi 自身の再試行と Command Code スケジューラのアカウント切り替えの後、確定した返答とエラーメタデータで判定します。

- **429、クォータ、残高不足、課金上限、過負荷、容量のエラー（`429`、`529`、`402`、quota、insufficient credits/balance/funds、billing、out of budget、key/daily/weekly/monthly/plan/spend limit、過負荷）。** ジャッジは呼びません。そのモデルの `fallbackChains` に従って中継し、答えたクラウドモデルにセッションを切り替えます。エントリのないモデルはクラウドホップ最大 2 回です。`[]` はフォールバックなしを意味します。レート制限がローカルモデルに回ることはありません。
- **拒否。** 正常終了時の拒否返答（`"I can't help with that."` や `"抱歉，我不能帮你。"` のような短い拒否を含み、Jev ジャッジまたはジャッジ未設定時の拒否フレーズで判定）と、プロバイダの拒否エラー（`safeguards flagged`、`model_refusal_no_fallback`、`content/usage policy`）。他ベンダーのクラウドに最大 2 ホップ、次に `localChain`、最後に `powerModel` で分解と統合を行います。
- **切断と本当に空の返答（ツール呼び出し 0 回のみ）。** ツール呼び出し 0 回時の `ECONNRESET`、タイムアウト、`5xx`、未知のプロバイダエラー、または本文が完全に空の `stop` 返答。クラウドホップ最大 2 回で止まり、クラウド側が拒否しない限りローカルモデルには行きません。

### 中継しないケース

- **短い通常の返答。** 正常終了で 40 UTF-8 バイト未満かつ拒否やブロッカーの手がかりを含まない返答（`"OK"`、`"好的"`、`"收到"`、`"Done."`、`"42"` など）はジャッジを呼ばずそのまま返します。
- **本文にエラー語を含む通常の返答。** `stop` の本文に `429`、`rate limit`、`timed out`、`ETIMEDOUT` が書かれていても切断の証拠とは見なしません。
- **Pi 自身の再試行を無効にした場合のツール実行後の切断。** Pi の自動再試行がオフのときに限り、同じ実行内でツールを呼んだ後の切断や空の失敗はジャッジを呼ばず中継もしません。デフォルトの自動再試行がオンの場合、再試行ごとに新しい実行としてツール数が 0 に戻るため、再試行を使い切っても切断が続けば中継します。ツール実行後のクォータ・レート制限と明示的な拒否は常に中継します。
- **認証、権限、リクエスト不正のエラー。** ログインやキー失効を明示するエラー（invalid api key、token expired、not logged in）、単独の `401`/`403`・forbidden・permission denied、および `400`、`invalid_argument`、`invalid_request` は中継せず、元のエラーをユーザーに残します。
- **意図的な沈黙。** 正常終了で返答がちょうど `NO_REPLY` の場合は判定も中継もしません。

一つのエラー文が複数の分類に当たる場合は、6 段階の優先順テーブルで決まります。明示的な認証・キー失効、拒否、クォータ・レート制限、単独の `401`/`403`・権限不足、リクエスト不正、切断の順です。たとえば `Invalid API key` に `quota` の案内が付く `401` は認証エラーとして中継せず、`403 insufficient_quota` や `403 Key limit exceeded` は `rate_limit` として中継し、`403 content policy` や `safeguards flagged` を含む `400` は拒否として中継します。

### 設定

`PI_FALLBACK_CONFIG` または `~/.config/jev/pi-fallback.json` は組み込みチェーンを置き換えます。組み込みチェーンは `commandcode/meta/muse-ember-1.1` と `commandcode/deepseek/deepseek-v4.1-flash`（どちらも `opencode-go/deepseek-v4.1-flash` へ）、そして Claude と GLM のモデルを対象にしています。キーは `provider/model` または前方一致ワイルドカード（`provider/prefix*` または `provider/*`）が使え、フォールバック先は Pi の完全な `provider/model` ID を指定します。`:high` などの思考サフィックスは無視します。`/rr <質問>` と `redroute` ツールは拒否経路を手動で実行します。

```json
{
  "modelFallback": true,
  "fallbackChains": {
    "commandcode/meta/muse-ember-1.1": ["opencode-go/deepseek-v4.1-flash"],
    "anthropic/claude-opus-*": ["openai-codex/gpt-6.2-sol"],
    "openai-codex/*": []
  },
  "localChain": ["server123/qwen4-35b-uncensored", "colab-g4/qwen3.8-27b-uncensored"]
}
```

### ディレクトリごとの上書き

`<cwd>/.pi/redroute.json` は、そのディレクトリで動くセッション（たとえば特定の Bot のホーム）に限りグローバル設定を上書きします。フィールドはすべて省略可能です：`cloudChain`、`localChain`、`powerModel`、`modelFallback`、`fallbackChains`、`refusalThreshold`。各フィールドは個別に、`REDROUTE_*` 環境変数、このファイル、`pi-fallback.json`、組み込みデフォルトの順で決まります。不正なフィールドや壊れたファイルは無視します。

```json
{
  "cloudChain": ["commandcode/meta/muse-ember-1.1", "commandcode/deepseek/deepseek-v4.1-flash"],
  "localChain": ["dgx-spark/DeepSeek-V4.1-Flash-1214-DERISKED", "server123/qwen4-35b-uncensored"],
  "powerModel": "commandcode/deepseek/deepseek-v4-pro",
  "refusalThreshold": 0.65
}
```

`cloudChain`（または `REDROUTE_CLOUD`）は許可リストで、拒否、429、切断のすべてに同じように効きます。試すのは他ベンダー優先で最大 2 モデル、グローバルの `fallbackChains` は使われません。429 を別のモデルに回せるのは、同じ `.pi/redroute.json` にある `fallbackChains` だけです。`[]` はクラウドホップを無効にし、省略または `null` ならレジストリからの自動検出のままです。`powerModel` は対象外で、`cloudChain` になくても分解と統合に使われます。

## クォータとヘルスチェック

`pick`、`quota`、`health` は同じ方法でクォータを読み、一つのキャッシュ `~/.local/state/jev/quota-accounts.json`（`XDG_STATE_HOME`）を共有します。`jev-route quota` は `pick` が見ているものをそのまま表示します。

| プロバイダ | 読み取り元 |
| :--- | :--- |
| Anthropic、OpenAI Codex、Antigravity | まず `orca account list --json` の全アカウント。次に Claude の OAuth 認証情報、Codex app server、または `agy -p /usage`。 |
| Command Code | Jev 設定にある各 Command Code ジャッジのクレジット。 |
| OpenCode Go | `OPENCODE_API_KEY`、OpenCode の `auth.json`、または Pi の `models.json` にある `opencode-go` のキー。 |

`jev-route quota --refresh` で今すぐ読み直します。最初の読み取りは 10 秒以上かかることがあります。クォータを読めない席は利用可能として扱います。

## リリース構成

`npm pack` は `package.json` の `files` からデプロイ用一式を作ります：`bin/jev-route.mjs`、`lib/jev-router/`、`lib/pi-redroute/`、`extensions/pi-redroute.ts`（テストは含みません）。展開したら `bin/jev-route.mjs` を `jev-route` としてリンクし、`extensions/pi-redroute.ts` を `~/.pi/agent/extensions/` にリンクします。Pi はシンボリックリンク越しに相対 import を解決します。

## テスト

```sh
bun test
npm run test:node
```

どちらも **346 件のテスト**をネットワーク呼び出しなし、使い捨てのホームディレクトリで実行します。ジャッジ設定とキーコマンド、偽ジャッジでの `pick` と `tier`、クォータアダプタと共有キャッシュ、そして Pi redroute 拡張の settle 判定、エラー優先順、管理下 Worker での譲歩、429・切断・拒否の経路をカバーしています。

## 謝辞

- **[TypeSafe](https://typesafe.ai)** は Jev と System One API を作り、1 秒未満・1 セント未満のタスクルーティングを実用にしてくれました。
- **[Lauren Tan](https://github.com/poteto)** の [pstack](https://github.com/cursor/plugins/tree/main/pstack) にある役割ベースのワークフローが、タスクごとのモデル選択を作ったきっかけです。

---

**ライセンス：** MIT、© 2026 Kaleb（[`LICENSE`](LICENSE)）。[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) も参照してください。
