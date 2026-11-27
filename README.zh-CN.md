# jev for OMP

两个基于 Jev 的 [oh-my-pi（OMP）](https://github.com/can1357/oh-my-pi) 扩展。Jev 是 TypeSafe 的分类模型：针对一段文本回答选择题，给出每个选项的概率，大约一秒出结果，每次花费不到一美分。

- **jev-subagent-router**：每次派子代理时，按任务实际是什么，从一个封闭的模型池里挑模型。已在日常使用中开启。
- **jev-context**：在长的工具输出进入上下文之前，提出哪些部分可以隐藏。目前是影子模式：只记录它会隐藏什么，不改动任何内容。

这两个扩展是为我自己的 pstack for OMP 环境写的，那里每个 pstack 角色都是一个 OMP 代理。不过它们不依赖 pstack，任何 OMP 代理都能被路由。

English: [README.md](README.md)

## 致谢

- **TypeSafe** 做了 Jev 和 System One API。两个扩展都用你自己的 key 调用它。
- Nyarlathoteppppp 的 **[pi-jev-context](https://github.com/Nyarlathoteppppp/pi-jev-context)**（MIT）是 `lib/jev-context` 的基础，这里改成了适配 OMP 的写入时过滤。详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- **Can Bölük 和 Stencil Labs** 做了 OMP。路由器只用到 OMP 的扩展钩子。
- **Lauren Tan** 的 pstack 定义了路由器在我的环境里服务的那些角色。

## jev-subagent-router

OMP 的 `task` 默认不收模型（`task.perCallModel` 设置默认关闭），每个代理只带一个模型，在 `/agents` 里设。pstack 原本写给 Cursor，而 Cursor 每次派活都能指定模型。这个路由器给每一次没有自己指定模型的派活补回这一点。

1. [`config/jev-subagent-pools.json`](config/jev-subagent-pools.json) 把代理分到各个**模型池**。一个池是一组封闭的模型加一棵问题树。每个问题有说明、带判断标准的选项和兜底选项；一个选项要么指定由池里哪些成员接这类活，要么接着问一个更细的问题。
2. 代理调用 `task` 时，路由器挑出属于某个池、且没有显式指定模型的每一项，用一次 Jev 调用把这一项要走的整条问题路径答完；问题树超过 20 题时，会拆成几次 HTTP 请求，每次最多 20 题。请求里有被请求的代理、任务内容、方案空间、共享上下文，以及任务里引用的 `local://` 简报。
3. Jev 给每个答案一个置信度。达到这个问题的门槛（问题自己的 `minConfidence`，没有就用全局的，这里是 0.7），就按该选项走；否则走这个问题的兜底选项，兜底选项同样指定池里的成员。同一选项有多个成员时，用一本用量账轮流分配；`nonSpawnerShare` 让发起会话自身所用模型以外的成员多分到几轮。
4. **静态升级**不经过 Jev。比如任务正文或方案空间里带 `[escalate]` 的 `computer-use` 任务，直接交给一个固定的更强模型。即使关掉了 Jev 路由，或当前配置档不在 `allowedOmpProfiles` 里，静态升级照样生效。
5. 模型在 `before_subagent_spawn` 里生效，每次决策都记录在 `~/.omp/agent/logs/jev-subagent-router/`。

我配置里的一个池（有删节）：

```json
"light": {
  "models": {
    "terra": ["openai-codex/gpt-6.1-terra:xhigh"],
    "hydrogen": ["antigravity-cli/gemini-4-hydrogen:xhigh"]
  },
  "instructions": "Classify this lightweight worker assignment by what the worker mainly does.",
  "labels": {
    "run_and_collect": { "criteria": "Carry out steps that are already given and record what happened ...", "use": "terra" },
    "read_and_judge":  { "criteria": "Read code or documents and reach conclusions that need judgment ...", "use": "hydrogen" },
    "visual_review":   { "criteria": "Judge the visual quality of screenshots or recordings ...", "use": "hydrogen" }
  },
  "fallback": "read_and_judge"
}
```

`/jev-router status` 查看模型池、判定模型和最近几次决策；`/jev-router prod`、`/jev-router off` 开关 Jev 分类，不影响静态升级。

## jev-context

构建、测试、lint 的长输出，会把上下文塞满代理之后再也不看的行。jev-context 在 `tool_result` 阶段运行，输出进入上下文之前就处理，所以已缓存的提示词前缀不会失效。

- 它顺着输出本身的结构（文件、目录、段落）切块，逐块问 Jev 这一块被用到的可能性有多大。
- 只有 Jev 有把握认为“用不到”的块才会隐藏，拿不准的都保留。第一版的做法正相反：只保留 Jev 选中的块。用真实会话回放检验，那一版有 17% 的裁剪藏掉了代理后来要用的内容。
- 原文无损保存，代理可以用 `context_recall` 工具取回。
- 模式有 `off`、`shadow`、`on`。`/jev-context report` 汇总记录下来的决策。

## 实测数据

以下数字取自我本机的日志，读取时间 2026-11-28。它们反映的是一个人的日常使用，不是基准测试。

**路由器**，2026-11-26 和 11-27 正式使用（目前两天）：

| 项目 | 数值 |
|---|---|
| 被路由的派活 | 149 次 |
| 按 Jev 的答案走 / 低于置信门槛 | 127 / 22 |
| 这 22 次里：沿用角色自己的模型（第一版）/ 走问题的兜底选项（当前版本） | 8 / 14 |
| 分类器出错或超时 | 0 次 |
| 每次派活增加的延迟，中位数 / p95 | 918 ms / 2.06 s |
| 分类器花费，合计 / 每次 | $0.0121 / $0.00008 |
| 选到过的不同模型 | 11 个，来自 3 个提供方 |

**jev-context**，影子模式，2026-09-19 至 2026-11-27（70 个活跃日）：

| 项目 | 数值 |
|---|---|
| 判断过的长输出 | 1,076 条 |
| 提出要隐藏部分内容的 | 375 条 |
| 这些输出的估算 token：原有 / 建议保留 | 2,258,994 / 766,411（隐藏 66%） |
| 原样保留的 | 701 条（最常见原因：没有哪部分能确定用不到） |
| 分类器花费合计 | $0.81 |
| 调用失败（HTTP 400），输出原样保留 | 29 次 |

影子模式的数字说明的是 jev-context 会隐藏什么，并不能证明隐藏是安全的。所以它还没有正式开启。

## 安装

需要 OMP，以及一个能提供 Jev 的 OMP 模型提供方。我用的是 TypeSafe 的 API，模型写作 `typesafe/jev-1.14.0`。

1. 克隆本仓库，运行 `bin/link`。它把扩展、代码和两份配置文件以软链接放进 `~/.omp/agent/`，遇到不是软链接的同名文件会拒绝覆盖。`OMP_AGENT_DIR` 只改变 `bin/link` 把链接放在哪；运行时扩展始终读取 `~/.omp/agent/config.yml`、`~/.omp/agent/jev-subagent-pools.json` 和 `~/.omp/agent/jev-context.json`。
2. 在 `~/.omp/agent/config.yml` 里设判定模型。扩展读取的就是 OMP 自己那条 judge 链：

   ```yaml
   modelRoles:
     judge: typesafe/jev-1.14.0
   retry:
     fallbackChains:
       judge: []        # 可选：按顺序尝试的其他 Jev 端点
   ```

3. 按你自己的代理和模型修改 `config/jev-subagent-pools.json`。`allowedOmpProfiles` 限定只在列出的 OMP 配置档里做 Jev 路由。
4. 重启 OMP，运行 `/jev-router status`。

扩展从 OMP 的模型注册表取 key，本仓库不保存任何 key。

`lib/jev-subagent-router/audit-history.ts` 是独立的批处理脚本，不属于任何一个扩展。它读取本地 OMP 会话历史（当前和归档的会话），把摘录通过 HTTPS 发给 Jev API：用户的任务和追问、助手的交付内容、协调消息。只遮盖了被比较的模型名，其余内容不做脱敏。它以盲评方式比较不同模型完成复杂任务的比例和花费。它从 `TYPESAFE_API_KEY` 读 key，或以只读方式从 OMP 本地的凭据库（`~/.omp/agent/agent.db`）读取。只在你愿意发送出去的历史上运行它。

## 测试

```sh
bun test
```

测试覆盖配置解析、请求构造、用假判定模型做路由、兜底、静态升级、派活匹配，以及过滤决策，不发任何网络请求。

## 许可

MIT，版权归 2026 Kaleb（[LICENSE](LICENSE)）。`lib/jev-context/` 源自 pi-jev-context，MIT，见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
