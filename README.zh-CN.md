<div align="center">

# jev-route

[English](README.md) · [日本語](README.ja.md) · **中文**

[![TypeSafe Jev](https://img.shields.io/badge/classifier-jev--1.14.0-059669?style=flat-square&labelColor=27272A)](https://typesafe.ai)
[![Tests](https://img.shields.io/badge/tests-346_passing-0284C7?style=flat-square&labelColor=27272A)](package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-B45309?style=flat-square&labelColor=27272A)](LICENSE)

[配置](#配置) · [挑席位](#挑席位pick-与-tier) · [Pi Redroute](#pi-redroute) · [额度](#额度与健康检查)

</div>

---

`jev-route` 是一个小 CLI，用 [**TypeSafe 的 Jev**](https://typesafe.ai) System One 分类器对任务大意做封闭选择题。它只负责挑席位（`pick`、`tier`）和读额度（`quota`、`health`），Worker 由调用方自己启动。

`extensions/pi-redroute.ts` 为独立 Pi 聊天会话提供自动拒答、限流、断链接力，以及手工 `/rr` 命令和 `redroute` 工具。

> [!TIP]
> Jev 约一秒给出带校准概率的选择题答案，每次约 **$0.00008**，不产生输出 token。

早先的 OMP 扩展（`jev-subagent-router`、`jev-context`）以及 `route`、`mode`、`judge-receipt`、`failover-plan` 命令已下线，可在 git 历史中找到。

## 配置

需要 **Node 22.18** 或更高版本，以及一个 Jev 判官。Command Code 以 `typesafe/jev-1.14.0` 提供。

```sh
ln -s "$PWD/bin/jev-route.mjs" ~/.local/bin/jev-route
jev-route init-config      # 写入 ~/.config/jev/config.json
jev-route health
```

判官写在 `~/.config/jev/config.json`（`JEV_CONFIG_PATH`）。`apiKey` 不必是明文副本：

| `apiKey` | 来源 |
| :--- | :--- |
| `"${COMMANDCODE_API_KEY}"` | 环境变量。 |
| `"!security find-generic-password -s commandcode -w"` | 一条 shell 命令的输出，与 Pi 的写法相同。每个进程只读一次。命令失败视为缺少密钥。 |

没有配置文件时，由 `COMMANDCODE_API_KEY`、`TYPESAFE_API_KEY`，或 `JEV_URL` 加 `JEV_API_KEY` 配置判官。

## 挑席位：`pick` 与 `tier`

`pick` 从你的列表里推荐一个席位。`tier` 判断直派 Worker 只读（`explore`）还是要改东西（`complex`）。两者都不读配置，也不启动 Worker。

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

`effort` 可省略。自己点名了模型就直接用，不必调用 `pick`。

| 输出 | 调用方怎么做 |
| :--- | :--- |
| `{"index":1}` | 用这个席位。序号从 0 起，按传入顺序计数。 |
| `{"index":null,"reason":"quota_exhausted"}` | 停下并报告。列出的席位全部耗尽或在冷却。 |
| `{"index":null,"reason":"no_judgement","detail":"timeout"}` | 用第一个席位。 |
| `{"tier":"explore","index":1}` 等 `pick --tiers` 的结果 | 同上，范围限于该层列表。遇 `quota_exhausted` 停下报告，不换层。 |
| `{"tier":null,"index":null,"reason":"no_judgement","detail":"..."}` | 没判出层。自己选一层，再带 `--tier` 调用 `pick`。 |
| `tier` 输出的 `{"tier":"explore","reason":"..."}` | 用只读席位。是 `complex` 就用改东西的席位。`unknown` 表示自己定。 |
| 命令不存在，或非 0 退出 | 视为没有判断。 |

- **顺序。** 没有判断时第一个席位胜出，除非已知它额度耗尽，此时 `pick` 返回下一个可用席位。
- **重试。** 席位启动失败就把它去掉，用同一列表剩下的部分再调用 `pick`。新序号对应缩短后的列表。
- **分层。** `--tiers` 替代 `--seats`。`--tier <名>` 在该层内挑。不带它时判官先判 `explore` 还是 `complex`，所以两层都要给，等待最长可达两倍 `--timeout-ms`。
- **隐私。** 任务大意会发给判官服务商，先去掉密钥和隐私数据。席位不会发出。

## Pi Redroute

`extensions/pi-redroute.ts` 在独立 Pi 聊天窗里默认开启。设置 `REDROUTE_AUTO=0` 或 `"modelFallback": false` 只关闭自动接力，`/rr` 和 `redroute` 工具仍保留。

### 受管工人里自动让位

只要 `ORCA_TERMINAL_HANDLE` 以 `structworker_` 开头，扩展什么都不注册，不挂 settle 钩子，也不注册 `redroute` 工具和 `/rr`。这条规则优先于 `REDROUTE_AUTO` 和所有配置文件，把换模型完全交给外层派工方。`term_` 句柄、没有该变量，或只有 `ORCA_STRUCTURED_SESSION=1` 的会话都属于独立聊天窗，行为照旧。

### 哪些情况会接力

在 Pi 自身重试、Command Code 调度器轮换账号之后，扩展按结构化的回复状态和报错决定是否接力：

- **429、额度、余额、计费限额、过载或容量错误（`429`、`529`、`402`、quota、insufficient credits/balance/funds、余额不足、billing、out of budget、key/daily/weekly/monthly/plan/spend limit、过载）。** 不调判官。按该模型的 `fallbackChains` 接力提问，再把会话热切到答出的云端模型。没有条目的模型最多两跳云端。`[]` 表示不回退。限流永不落到本地模型。
- **拒答。** 包含正常结束里的拒答（包括 `"I can't help with that."`、`"抱歉，我不能帮你。"` 这类短拒答，先走 Jev 判官，无判官时走降级短语）以及服务商拒答报错（`safeguards flagged`、`model_refusal_no_fallback`、`content/usage policy`）。最多两跳其他厂商云端，再走 `localChain`，最后由 `powerModel` 拆解汇总。
- **断链和真正为空的回复（仅 0 工具调用）。** 0 工具调用时的 `ECONNRESET`、超时、`5xx`、未知服务商报错，或 0 工具调用且正文真为空的 `stop` 回复。最多两跳云端，除非云端跳本身拒答，否则不切本地模型。

### 哪些情况不会接力

- **正常短回复。** 正常结束且不足 40 字节、不含拒答或阻塞线索的正文（如 `"OK"`、`"好的"`、`"收到"`、`"Done."`、`"42"`）直接放行，不接力也不调判官。
- **正文里提到报错词。** 正常结束的正文里出现 `429`、`rate limit`、`timed out`、`ETIMEDOUT`，不当作断线证据。
- **关闭 Pi 自带重试时，动过工具后的断链。** 仅在关闭 Pi 自带重试时，本轮调用过工具之后再断网或空失败，才直接不接力也不调判官。Pi 默认开启自带重试，每次重试会作为新的一次运行把工具计数清零，重试用尽后仍断线会照常接力。用过工具后遇到额度/限流或明确拒答，一律照旧接力。
- **登录、权限或参数错误。** 明说密钥或登录失效（invalid api key、token expired、not logged in、未登录、登录失效），裸 `401`/`403`、forbidden、permission denied，以及 `400`、`invalid_argument`、`invalid_request` 不接力，原报错留给用户。
- **主动静默。** 正常结束且正文恰好是 `NO_REPLY` 时，不判定也不接力。

一条报错同时命中多类时，按 6 级顺序表判定：明说登录或密钥失效优先，其次拒答，其次额度与限流，其次裸 `401`/`403` 与权限不足，其次参数错，最后断链。比如带 `quota` 提示的 `Invalid API key` 仍按密钥失效处理不接力，`403 insufficient_quota` 或 `403 Key limit exceeded` 走限流接力并热切，`403 content policy` 或带 `safeguards flagged` 的 `400` 走拒答接力。

### 配置

`PI_FALLBACK_CONFIG` 或 `~/.config/jev/pi-fallback.json` 替换内置链。内置链覆盖 `commandcode/meta/muse-ember-1.1` 和 `commandcode/deepseek/deepseek-v4.1-flash`（都接到 `opencode-go/deepseek-v4.1-flash`），以及 Claude 和 GLM 模型。键支持 `provider/model` 或前缀通配符（`provider/prefix*` 或 `provider/*`），目标模型使用完整的 Pi `provider/model` ID，`:high` 等思考后缀会被忽略。`/rr <问题>` 和 `redroute` 工具按需走拒答路径。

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

### 按目录覆盖

`<cwd>/.pi/redroute.json` 只对在该目录运行的会话（例如某个 Bot 的家目录）覆盖全局文件。字段全部可选：`cloudChain`、`localChain`、`powerModel`、`modelFallback`、`fallbackChains`、`refusalThreshold`。每个字段单独取值，顺序是 `REDROUTE_*` 环境变量、本文件、`pi-fallback.json`、内置默认值。写错的字段或整个写坏的文件会被忽略。

```json
{
  "cloudChain": ["commandcode/meta/muse-ember-1.1", "commandcode/deepseek/deepseek-v4.1-flash"],
  "localChain": ["dgx-spark/DeepSeek-V4.1-Flash-1214-DERISKED", "server123/qwen4-35b-uncensored"],
  "powerModel": "commandcode/deepseek/deepseek-v4-pro",
  "refusalThreshold": 0.65
}
```

`cloudChain`（或 `REDROUTE_CLOUD`）是白名单，对拒答、429 和断链一视同仁。最多试其中两个模型，其他厂商优先，全局 `fallbackChains` 不再生效。只有同一份 `.pi/redroute.json` 里的 `fallbackChains` 还能把 429 引到别处。`[]` 关闭云端接力，省略或写 `null` 则沿用注册表自动发现。`powerModel` 不受它约束，即使不在 `cloudChain` 里，拆解汇总也会用它。

## 额度与健康检查

`pick`、`quota`、`health` 用同一种方式读额度，共用一个缓存 `~/.local/state/jev/quota-accounts.json`（`XDG_STATE_HOME`），所以 `jev-route quota` 显示的就是 `pick` 看到的。

| 服务商 | 来源 |
| :--- | :--- |
| Anthropic、OpenAI Codex、Antigravity | 先读 `orca account list --json` 里的全部账号。再用 Claude 的 OAuth 凭据、Codex app server 或 `agy -p /usage`。 |
| Command Code | Jev 配置里每个 Command Code 判官的额度。 |
| OpenCode Go | `OPENCODE_API_KEY`、OpenCode 的 `auth.json`，或 Pi `models.json` 中的 `opencode-go` 密钥。 |

`jev-route quota --refresh` 立即重读。首次读取可能超过十秒。读不到额度的席位视为可用。

## 发布布局

`npm pack` 按 `package.json` 的 `files` 打出可部署集合：`bin/jev-route.mjs`、`lib/jev-router/`、`lib/pi-redroute/` 和 `extensions/pi-redroute.ts`，不含测试。解包后把 `bin/jev-route.mjs` 链接为 `jev-route`，把 `extensions/pi-redroute.ts` 链接进 `~/.pi/agent/extensions/`。Pi 会通过软链接解析相对导入。

## 测试

```sh
bun test
npm run test:node
```

两者各跑 **346 个测试**，零网络调用，使用临时 home 目录。测试覆盖判官配置与密钥命令、假判官下的 `pick` 和 `tier`、额度适配器与共用缓存，以及 Pi redroute 扩展的 settle 判定、报错优先级、受管工人让位、429、断链与拒答路径。

## 致谢

- **[TypeSafe](https://typesafe.ai)** 打造了 Jev 和 System One API，让亚秒级、不到一分钱的任务路由成为现实。
- **[Lauren Tan](https://github.com/poteto)** 在 [pstack](https://github.com/cursor/plugins/tree/main/pstack) 中按角色分工的工作流，是按任务选模型的起因。

---

**许可：** MIT，© 2026 Kaleb（[`LICENSE`](LICENSE)）。另见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。
