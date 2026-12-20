<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/hero-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/hero-light.svg">
  <img alt="jev for OMP — 基于 TypeSafe Jev 的子代理按次模型路由与多订阅额度均衡扩展" src="assets/hero-light.svg" width="100%">
</picture>

<br>

[English](README.md) · [日本語](README.ja.md) · **中文**

[![OMP Extensions](https://img.shields.io/badge/OMP-oh--my--pi-18181B?style=flat-square&labelColor=27272A)](https://github.com/can1357/oh-my-pi)
[![TypeSafe Jev](https://img.shields.io/badge/classifier-jev--1.14.0-059669?style=flat-square&labelColor=27272A)](https://typesafe.ai)
[![Tests](https://img.shields.io/badge/tests-607_passing-0284C7?style=flat-square&labelColor=27272A)](package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-B45309?style=flat-square&labelColor=27272A)](LICENSE)

[安装](#安装) · [工作原理](#工作原理) · [额度均衡](#额度均衡quota-balance) · [常用命令](#常用命令) · [pstack for OMP](https://github.com/junkaleb-hash/pstack-omp)

</div>

---

两个给 [**oh-my-pi**](https://github.com/can1357/oh-my-pi)（简称 OMP）写的原生扩展，底层接入 [**TypeSafe Jev**](https://typesafe.ai) System One 分类模型。最初是给我自己的 [**pstack for OMP**](https://github.com/junkaleb-hash/pstack-omp) 工作流写的，但不绑死 pstack——任何 OMP 代理都能单独使用。

> [!TIP]
> **为什么选 Jev？** Jev 专做文本选择题，约 1 秒返回每个选项的校准概率，无输出 token、单次成本约 **$0.00008**。这让每次派子代理都实时挑模型、按多订阅额度动态分摊变得几乎零负担。

| 扩展 | 解决什么问题 | 当前状态 |
| :--- | :--- | :--- |
| **`jev-subagent-router`** | 每次派子代理时读真实任务内容，从模型池挑最合适的模型，并按各家订阅残余额度均衡消耗。 | 日常主力在跑（`prod`） |
| **`jev-context`** | 在长日志写入历史前按块打分筛除，完整原文无损落盘供 `context_recall` 随时取回。 | 默认关闭（配置为 `off`；缺配置时回退 `shadow`） |

## 日常实测数字

| 扩展 | 实测规模 | 延迟与稳定性 | 分类成本 |
| :--- | :--- | :--- | :--- |
| **`jev-subagent-router`** *（主力，上线头 2 天）* | **149** 次派活 · **3 家厂商 11 个模型** | 中位数 **918 ms** *（p95 2.06 s）* · **0** 报错 | 约 **$0.00008** / 次 *（共 **$0.0121**）* |
| **`jev-context`** *（`shadow`，70 个活跃日）* | **1,076** 条长输出 · **375** 条裁剪建议 *（约省 66% token）* | 29 次 HTTP 400 直接放行原文 | 总计 **$0.81** |

*`shadow` 日志只记录它打算藏什么，还不能证明每次裁剪都绝对安全，因此在你主动开启前不会改动实时上下文。*

## 工作原理

<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/architecture-light.svg">
  <img alt="jev-omp 如何拦截子代理派发、调用 TypeSafe Jev 分类并均衡多订阅额度" src="assets/architecture-light.svg" width="100%">
</picture>

</div>

### `jev-subagent-router`

OMP 默认关闭 `task.perCallModel`，每个代理在 `/agents` 里只绑死一个固定模型。这个路由器在 `task` 未手动指定模型时把按次选模型补了回来：

1. **模型池与问题树：** [`config/jev-subagent-pools.json`](config/jev-subagent-pools.json) 把代理映射到不同**模型池**。池内可配一组候选模型与一棵问题树（判断说明、带标准的标签、兜底标签）；若直接用 `use` 列出候选模型、不配问题树，则跳过 Jev 直接分摊。
2. **批量分类：** 代理调 `task` 时，路由器收集所有属于模型池且未指定模型的条目，发一次 Jev 请求走完整条问题路径（超过 20 题自动按每批最多 20 题拆包），输入涵盖目标代理、任务说明、`solutionSpace`、共享上下文与引用的 `local://` 文件。
3. **置信门槛、额度优先四档与跨窗账本：** 置信分达到 `minConfidence`（默认 `0.7`）即走命中标签，否则走兜底标签。标签的 `use` 按能力先后顺序列出模型，再套一层方括号表示这几个模型并列分活：例如 `["sol", "neon", "opus"]` 在额度健康时优先 `sol`，`[["opus", "neon"], "sol"]` 优先让 `opus` 和 `neon` 分担。开启 `quotaBalance` 后，严格按「额度优先、能力排序其次」的四档（抢用 > 健康 > 吃紧 > 保底）选人。所有 OMP 窗口共用本地账本文件，并行子代理自动摊开。
4. **评审避开本轮所有作者：** 配了 `reviews` 的池子会追踪本会话上次评审以来所有写代码池用过的模型集合（若未派写代码子代理，则记录主会话自身模型），派评审时把它们全部排除，直到没有未参与写代码的健康/吃紧模型可用为止。
5. **静态升级：** 完全绕过 Jev。例如 `computer-use` 任务带 `[escalate]` 标记时，无论 Jev 路由开关状态或当前配置档是否在 `allowedOmpProfiles` 内，都直接切到指定的强模型。
6. **原生钩子与审计日志：** 选定模型在 `before_subagent_spawn` 写入，每次决策记录到 `~/.omp/agent/logs/jev-subagent-router/`。

### 额度均衡（Quota balance）

开启 `quotaBalance` 后，额度健康度永远优先于静态能力顺位。Anthropic、OpenAI Codex、OpenCode Go 通过一次 `omp usage --json` 读取，Antigravity 通过 `PATH` 里的 `agy -p "/usage"` 读取（不消耗模型轮次）；同一订阅下的模型共用读数。

| 机制 | 规则说明 |
| :--- | :--- |
| **节奏（Pace）** | 订阅最长周期（周额度）的剩余比例 ÷ 剩余时间比例：`1` 表示刚好重置前用完，`1.5` 表示到期会剩三分之一，`0.6` 表示明显超速消耗。 |
| **四档分层** | 严格从高到低选：**抢用档**（`pace >= surplusPace`，默认 `1.5`）优先消耗快作废的溢出额度；**健康档**（`pace >= healthyPace`，默认 `0.95`）按标签的 `use` 能力顺位选；**吃紧档**（`pace < healthyPace`）自动退后回血，仅在无抢用/健康候选时由全部非保底吃紧候选按节奏分担；**保底档**（任一窗口含 5 小时触及底线）停用，留给主会话，全员触底才重新参与。 |
| **底线（Floor）** | 每个窗口默认预留 `reserve`（默认 `10%`，可用 `providerReserve` 按订阅分别设，例如主窗口用的订阅留 `15%`，纯子代理订阅留 `5%` 或 `0%`），按剩余时间等比缩减至重置清零。 |
| **缓存（Cache）** | 存于 `~/.omp/agent/logs/jev-subagent-router/quota.json`，超 2 分钟在 Jev 分类同时后台刷新；超 15 分钟视作健康（`pace = 1`）；完全缺读数时最多等 15 秒。 |

这套四档分层像一只自适应温控器：哪家订阅降档或超速消耗，节奏一跌破 `healthyPace` 就自动让位休息，等节奏恢复再接活，无需人工硬编码各家订阅档位。

```json
"quotaBalance": {
  "reserve": 0.1,
  "providerReserve": { "anthropic": 0.15, "antigravity-cli": 0.15, "openai-codex": 0.05, "opencode-go": 0 },
  "healthyPace": 0.95,
  "surplusPace": 1.5
}
```

[`config/jev-subagent-pools.json`](config/jev-subagent-pools.json) 中的扁平 `"work"` 池示例——Jev 只判一次代码区域（后端 / 前端 / 混合），额度健康时按能力顺位派发，额度吃紧或溢出时自动由四档规则接管：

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

编译、测试、lint 的长日志很容易把上下文塞满。`jev-context` 在 `tool_result` **写入历史之前**拦截处理，不破坏已经缓存的提示词前缀：

- 按文件、目录、段落等结构边界切块，交由 Jev 逐块评估后续是否还需要。
- 只隐藏 Jev 很有把握用不上的块，拿不准的一律保留。*（早期原型反过来只保留 Jev 挑中的块，真实回放中有 17% 的裁剪藏掉了后面用得上的关键信息。）*
- 完整原文无损留在本地磁盘，代理随时可以调用 `context_recall` 取回。

## 安装

环境要求：**OMP**、**Bun**，以及一个配好 Jev 的模型提供方*（我自己直连 TypeSafe，模型名 `typesafe/jev-1.14.0`）*。

1. **克隆仓库并软链到 `~/.omp/agent/`：**

   ```sh
   git clone https://github.com/junkaleb-hash/jev-omp.git
   cd jev-omp
   ./bin/link
   ```

   `bin/link` 会把两个扩展、库代码和两份配置原子软链到 `~/.omp/agent/`，碰到已有非软链文件直接拒绝覆盖。*（`OMP_AGENT_DIR` 只改软链落点；运行时扩展固定读取 `~/.omp/agent/config.yml`、`~/.omp/agent/jev-subagent-pools.json` 与 `~/.omp/agent/jev-context.json`。）*

2. **在 `~/.omp/agent/config.yml` 配置 judge 模型：**

   ```yaml
   modelRoles:
     judge: typesafe/jev-1.14.0
   retry:
     fallbackChains:
       judge: []        # 可选：按顺序尝试的备用 Jev 节点
   ```

3. **按需修改 [`config/jev-subagent-pools.json`](config/jev-subagent-pools.json)** 里的代理映射、候选模型与 `allowedOmpProfiles`。
4. **重启 OMP**，运行 `/jev-router status`。API key 全部走 OMP 模型注册表，仓库内不含任何密钥。

## 独立选模建议：`pick` 与 `mode`

`jev-route` 不依赖 OMP，需要 Node 22.18 或更高版本，从 `~/.config/jev/config.json` 读取 judge 配置（`jev-route init-config` 可生成样例）。`pick` 从你给的候选里推荐一个，`mode` 推荐这件事怎么做。两者都不读 Profile，也不启动 Worker。

```sh
ln -s "$PWD/bin/jev-route.mjs" ~/.local/bin/jev-route

jev-route pick --brief "Add CSV export to the settings page" --json --seats '[
  {"agent":"claude","model":"claude-opus-5-5","effort":"high"},
  {"agent":"antigravity","model":"gemini-4-neon"}
]'
jev-route mode --brief "Sort these notes into one table" --json
```

`effort` 可以不填。你已经点名模型时直接用，不必调用 `pick`。

| 返回 | 调用方怎么做 |
| :--- | :--- |
| `{"index":1}` | 用这一项。序号从 0 起，对应你传入的顺序。 |
| `{"index":null,"reason":"quota_exhausted"}` | 停下并报告。列出的候选全部耗尽或在冷却中。 |
| `{"index":null,"reason":"no_judgement","detail":"timeout"}` | 用你排在第一的候选。 |
| `{"mode":"direct","reason":"..."}` 或 `{"mode":"poteto","reason":"..."}` | 直派一个 Worker，或沿用你已选的 Profile 走 Poteto。 |
| `{"mode":"unknown","reason":"no_judgement","detail":"..."}` | 自行决定或询问。 |
| 命令不存在，或退出码非 0 | 按无判断处理。 |

- **顺序：** 没有判断时取第一项。已知第一项额度耗尽时，`pick` 会返回下一个可用的候选。
- **重试：** 某一项启动失败后，把它去掉，用同一列表剩下的候选再调一次 `pick`。新序号对应缩短后的列表。
- **额度：** `pick` 会读取 Orca 管理的全部账号，首次读取可能超过十秒。读不到额度的候选按可用处理。
- **隐私：** 任务描述会发给你配置的 judge 服务，请先去掉密钥和隐私内容。候选列表不会外发。

## 常用命令

| 命令 / 工具 | 作用 |
| :--- | :--- |
| `/jev-router status` | 查看当前模式、各家订阅额度节奏、模型池分流权重、派发次数与最近决策 |
| `/jev-router prod` / `off` | 实时开关 Jev 分类路由*（静态升级不受影响）* |
| `/jev-context report` | 汇总 `jev-context` 评估条数、估算省下的 token、成本与报错 |
| `/jev-context mode off\|shadow\|on` | 切换当前会话的 `jev-context` 运行档位 |
| `context_recall` *（代理工具）* | 取回被 `jev-context` 隐藏（或 shadow 记录）的完整原始输出 |

## 感谢

- **[TypeSafe](https://typesafe.ai)** — 做了 Jev 和 System One API，让秒级、几乎零成本的任务路由成了现实。两个扩展都用你自己的 key 调用。
- **[Nyarlathoteppppp](https://github.com/Nyarlathoteppppp)** — `lib/jev-context` 是在 [pi-jev-context](https://github.com/Nyarlathoteppppp/pi-jev-context)（MIT）的基础上改成 OMP 写入前过滤的，详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- **[Can Bölük](https://github.com/can1357) & Stencil Labs** — OMP 是我用过最好的 agent harness，两个扩展直接挂 OMP 原生钩子就能跑。
- **[Lauren Tan](https://github.com/poteto)** — [pstack](https://github.com/cursor/plugins/tree/main/pstack) 按角色分工的思路，就是我给 OMP 写按任务路由的直接原因。

<details id="testing--privacy">
<summary><strong>测试套件与离线审计脚本隐私说明</strong></summary>

### 运行测试

```sh
bun test
npm run test:node
```

共 **34 个文件、607 条测试**（`bun test`）与 **327 条独立 Node 测试**（`npm run test:node`），全程不发任何网络请求——覆盖配置解析、请求拼装、假 judge 路由、独立 `pick`/`mode` 建议、先后顺序、额度节奏与底线、评审避开作者、兜底回退、静态升级、派活匹配与上下文裁剪。

### 离线审计脚本隐私说明（`audit-history.ts`）

`lib/jev-subagent-router/audit-history.ts` 是独立的离线批处理脚本，不属于两个扩展。它会读本机当前和归档的 OMP 会话记录，把摘录（用户提示、追问、回复和协作消息）通过 HTTPS 发给 Jev 做盲测对比完成率和成本。脚本只遮住被比较的模型名，不做其他脱敏；API key 从环境变量 `TYPESAFE_API_KEY` 读，或只读打开 `~/.omp/agent/agent.db` 获取。只对你能接受外发的会话记录运行这个脚本。

</details>

---

**许可协议：** MIT，© 2026 Kaleb（[`LICENSE`](LICENSE)）。`lib/jev-context/` 源自 MIT 许可的 `pi-jev-context`，见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。
