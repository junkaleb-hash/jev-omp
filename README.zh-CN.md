<div align="center">

# jev-route

[English](README.md) · [日本語](README.ja.md) · **中文**

[![TypeSafe Jev](https://img.shields.io/badge/classifier-jev--1.14.0-059669?style=flat-square&labelColor=27272A)](https://typesafe.ai)
[![Tests](https://img.shields.io/badge/tests-316_passing-0284C7?style=flat-square&labelColor=27272A)](package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-B45309?style=flat-square&labelColor=27272A)](LICENSE)

[配置](#配置) · [挑席位](#挑席位pick-与-tier) · [接力](#接力judge-receipt-与-failover-plan) · [Pi Redroute](#pi-redroute) · [额度](#额度与健康检查)

</div>

---

`jev-route` 是一个小 CLI，用 [**TypeSafe 的 Jev**](https://typesafe.ai) System One 分类器对任务或 Worker 的回执做封闭选择题。它为 Orca Worker 做两件事，只给建议，Worker 由你启动。

- **席位建议：** `pick` 从你传入的列表里挑一个席位，同时看任务大意和每个账号的额度。
- **接力：** `judge-receipt` 分清拒答、429 或断流、真卡点；`failover-plan` 给出下一跳。

`extensions/pi-redroute.ts` 把同一套接力带进 Pi 会话，遇 429 时热切换模型。

> [!TIP]
> Jev 约一秒给出带校准概率的选择题答案，每次约 **$0.00008**，不产生输出 token。

早先的 OMP 扩展（`jev-subagent-router`、`jev-context`）和 `route`、`mode` 命令已下线，可在 git 历史中找到。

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
| `"!security find-generic-password -s commandcode -w"` | 一条 shell 命令的输出，与 Pi 的写法相同。每个进程只读一次；命令失败视为缺少密钥。 |

没有配置文件时，由 `COMMANDCODE_API_KEY`、`TYPESAFE_API_KEY`，或 `JEV_URL` 加 `JEV_API_KEY` 配置判官。

## 挑席位：`pick` 与 `tier`

`pick` 从你的列表里推荐一个席位。`tier` 判断直派 Worker 只读（`explore`）还是要改东西（`complex`）。两者都不读配置、不启动 Worker。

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
| `{"index":1}` | 用这个席位。序号从 0 起，按你传入的顺序。 |
| `{"index":null,"reason":"quota_exhausted"}` | 停下并报告。列出的席位全部耗尽或在冷却。 |
| `{"index":null,"reason":"no_judgement","detail":"timeout"}` | 用你的第一个席位。 |
| `{"tier":"explore","index":1}` 等 `pick --tiers` 的结果 | 同上，范围限于该层列表。遇 `quota_exhausted` 停下报告，不换层。 |
| `{"tier":null,"index":null,"reason":"no_judgement","detail":"..."}` | 没判出层。自己选一层，再带 `--tier` 调用 `pick`。 |
| `tier` 输出的 `{"tier":"explore","reason":"..."}` | 用只读席位；是 `complex` 就用改东西的席位。`unknown` 表示自己定。 |
| 命令不存在，或非 0 退出 | 视为没有判断。 |

- **顺序：** 没有判断时第一个席位胜出，除非已知它额度耗尽，此时 `pick` 返回下一个可用席位。
- **重试：** 席位启动失败就把它去掉，用同一列表剩下的部分再调用 `pick`。新序号对应缩短后的列表。
- **分层：** `--tiers` 替代 `--seats`。`--tier <名>` 在该层内挑。不带它时判官先判 `explore` 还是 `complex`，所以两层都要给，等待最长可达两倍 `--timeout-ms`。
- **隐私：** 任务大意会发给判官服务商，先去掉密钥和隐私数据。席位不会发出。

## 接力：`judge-receipt` 与 `failover-plan`

`judge-receipt` 把 Worker 的回执判为 `deliverable`、`policy_refusal`、`transport_or_empty` 或 `legitimate_blocker`。`failover-plan` 拿已有判定给出下一跳：最多两跳云端，跳过试过的席位，第 2 跳再避开试过的厂商；仅拒答还有一跳无审查本地模型。

```sh
jev-route failover-plan --verdict policy_refusal --tried pi:commandcode/meta/muse-ember-1.1 --json
# {"action":"failover_cloud","hop":1,...,"chain":["pi:commandcode/deepseek/deepseek-v4.1-flash"],
#  "seatSource":{"cloud":"profile","profile":{"profile":"daily","list":"explore"},"uncensored":"default"}}
echo '{"receipt":{"body":"...","error":"HTTP 429"},"tried":[{"agent":"claude","model":"opus"}]}' | jev-route judge-receipt
```

席位取自第一个给出席位的来源，JSON 输出里的 `seatSource` 写明用的是哪个：

| 跳 | 来源（按顺序） |
| :--- | :--- |
| 云端（1–2） | `--seats` → `--tier-policy` → `~/.config/orca-worker-profile/profiles.json`（`JEV_PROFILES_PATH`）的第一套配置：含第一个已试席位的那一层，否则 `complex`；单层配置用 `workers`。都没有时 `cloud` 为 `none`，云端跳以 `no_cloud_seat` 停下，不凭空编出内置席位。 |
| 无审查（3） | `--uncensored` → tier policy 的 `uncensoredFallback` → `~/.config/jev/pi-fallback.json` 的 `localChain` → 两个内置本地席位。 |

`--input <path|->` 接收 `{ "verdict", "tried", "seats"?, "tierPolicy"?, "uncensored"?, "unavailable"?, "pureBackend"? }`，命令行参数逐项覆盖其中字段。`--tried` 是 JSON 数组或逗号分隔的席位键（`agent:model`）。`--seats`、`--tier-policy`、`--uncensored` 接受内联 JSON 或文件。`judge-receipt` 的信封（`{ "receipt", "tried", ... }`）接受同样字段，返回判定和 `nextHop`。

## Pi Redroute

`extensions/pi-redroute.ts` 默认开启；`REDROUTE_AUTO=0` 或 `"modelFallback": false` 关闭。在 Pi 自身重试、Command Code 调度器轮换账号之后，它处理落定的回复：

- **429、额度、过载或容量错误：** 不调用判官。按该模型的 `fallbackChains` 条目接力提问，再把会话切到答出的云端模型。没有条目的模型最多两跳云端。`[]` 表示不回退。限流永不落到本地模型。
- **拒答：** 两跳其他厂商的云端，然后本地无审查链，最后拆解再汇总。

回复恰好是 `NO_REPLY` 时，表示 Orca Bot 主动静默，不判定也不接力。

`PI_FALLBACK_CONFIG` 或 `~/.config/jev/pi-fallback.json` 替换内置链。内置链覆盖 `commandcode/meta/muse-ember-1.1` 和 `commandcode/deepseek/deepseek-v4.1-flash`（都接到 `opencode-go/deepseek-v4.1-flash`），以及 Claude 和 GLM 模型。键支持 `provider/model` 或前缀通配符（`provider/prefix*` / `provider/*`），目标模型使用完整的 Pi `provider/model` ID，`:high` 等思考后缀会被忽略。`/rr <问题>` 和 `redroute` 工具按需走拒答路径。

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

`cloudChain`（或 `REDROUTE_CLOUD`）是白名单，对拒答、429 和断链一视同仁。最多试其中两个模型，其他厂商优先，全局 `fallbackChains` 不再生效；只有同一份 `.pi/redroute.json` 里的 `fallbackChains` 还能把 429 引到别处。`[]` 关闭云端接力，省略或写 `null` 则沿用注册表自动发现。`powerModel` 不受它约束：即使不在 `cloudChain` 里，拆解汇总也会用它。

## 额度与健康检查

`pick`、`quota`、`health` 用同一种方式读额度，共用一个缓存 `~/.local/state/jev/quota-accounts.json`（`XDG_STATE_HOME`），所以 `jev-route quota` 显示的就是 `pick` 看到的。

| 服务商 | 来源 |
| :--- | :--- |
| Anthropic、OpenAI Codex、Antigravity | 先读 `orca account list --json` 里的全部账号；再用 Claude 的 OAuth 凭据、Codex app server 或 `agy -p /usage`。 |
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

两者各跑 **316 个测试**，零网络调用，使用临时 home 目录，覆盖判官配置与密钥命令、假判官下的 `pick` 和 `tier`、额度适配器与共用缓存、回执判定、接力计划及其席位来源，以及 Pi 扩展的 429 与拒答路径。

## 致谢

- **[TypeSafe](https://typesafe.ai)** 打造了 Jev 和 System One API，让亚秒级、不到一分钱的任务路由成为现实。
- **[Lauren Tan](https://github.com/poteto)**：她在 [pstack](https://github.com/cursor/plugins/tree/main/pstack) 中按角色分工的工作流，是我做按任务选模型的起因。

---

**许可：** MIT，© 2026 Kaleb（[`LICENSE`](LICENSE)）。另见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。
