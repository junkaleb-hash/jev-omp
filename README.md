<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/hero-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/hero-light.svg">
  <img alt="jev for OMP — Per-spawn subagent model routing and quota balancing powered by TypeSafe Jev" src="assets/hero-light.svg" width="100%">
</picture>

<br>

**English** · [日本語](README.ja.md) · [中文](README.zh-CN.md)

[![OMP Extensions](https://img.shields.io/badge/OMP-oh--my--pi-18181B?style=flat-square&labelColor=27272A)](https://github.com/can1357/oh-my-pi)
[![TypeSafe Jev](https://img.shields.io/badge/classifier-jev--1.14.0-059669?style=flat-square&labelColor=27272A)](https://typesafe.ai)
[![Tests](https://img.shields.io/badge/tests-618_passing-0284C7?style=flat-square&labelColor=27272A)](package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-B45309?style=flat-square&labelColor=27272A)](LICENSE)

[Install](#install) · [How It Works](#how-it-works) · [Quota Balance](#quota-balance) · [Commands](#commands) · [pstack for OMP](https://github.com/junkaleb-hash/pstack-omp)

</div>

---

Two native [**oh-my-pi**](https://github.com/can1357/oh-my-pi) (OMP) extensions powered by [**TypeSafe's Jev**](https://typesafe.ai) System One classifier. Built for my [**pstack for OMP**](https://github.com/junkaleb-hash/pstack-omp) workflow, yet completely standalone—any OMP setup can run either extension on its own.

> [!TIP]
> **Why Jev?** Jev answers closed multiple-choice questions about a task brief with calibrated probabilities in roughly a second—at about **$0.00008 per call** with zero output tokens. That makes per-spawn subagent routing and cross-subscription quota pacing practically free.

| Extension | What It Does | Status |
| :--- | :--- | :--- |
| **`jev-subagent-router`** | Picks the right model from a closed pool on every subagent spawn from the actual task brief, and paces consumption across subscriptions. | Daily production (`prod`) |
| **`jev-context`** | Scores blocks of long build/test/lint outputs inside `tool_result` before history write, storing lossless originals for `context_recall`. | Opt-in (`off` in config; defaults to `shadow` if absent) |

## Numbers from Daily Use

| Extension | Observed Volume | Latency &amp; Reliability | Classifier Cost |
| :--- | :--- | :--- | :--- |
| **`jev-subagent-router`** *(prod, first 2 days)* | **149** spawns across **11 models / 3 providers** | **918 ms** median *(2.06 s p95)* · **0** errors | **~$0.00008** / spawn *(**$0.0121** total)* |
| **`jev-context`** *(`shadow`, 70 active days)* | **1,076** long outputs · **375** trim proposals *(~66% fewer tokens)* | 29 HTTP 400 calls passed through untouched | **$0.81** total |

*Shadow logs record what `jev-context` would hide rather than proving every trim is safe, so live context stays untouched until you opt in.*

## How It Works

<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/architecture-light.svg">
  <img alt="How jev-omp intercepts subagent spawns, classifies via TypeSafe Jev, and balances subscription quotas" src="assets/architecture-light.svg" width="100%">
</picture>

</div>

### `jev-subagent-router`

OMP leaves `task.perCallModel` off by default, locking each agent to one static model in `/agents`. This router restores per-spawn model selection whenever a `task` item does not pin its own model:

1. **Pools & question trees:** [`config/jev-subagent-pools.json`](config/jev-subagent-pools.json) maps agents to **pools**. A pool pairs candidate models with a question tree (instructions, labels with criteria, fallback label)—or lists members directly under `use` to skip Jev and balance only.
2. **Batch classification:** When an agent calls `task`, the router gathers every pooled item without an explicit model and resolves each question path via Jev (trees over 20 questions batch at 20 per HTTP request), sending the target agent, task brief, `solutionSpace`, shared context, and linked `local://` files.
3. **Confidence, quota-first tiers & shared ledger:** Answers meeting `minConfidence` (default `0.7`) follow that label; lower confidence takes the fallback. A label's `use` lists members in order of preference, and a nested list puts members in one shared place: `["sol", "neon", "opus"]` prefers `sol` when subscriptions are healthy, and `[["opus", "neon"], "sol"]` splits across `opus` and `neon` first. With `quotaBalance`, subscription health always comes first (`surplus` > `healthy` > `tight` > `held`), and preference order decides within the healthy tier. A file-backed ledger coordinates across all open OMP tabs so parallel spawns spread cleanly instead of piling onto one model.
4. **Reviews skip all wave authors:** A pool with `reviews` (listing the code-writing pools) tracks every model that wrote code in the session since its last review (falling back to the main session's model when no code subagent ran) and excludes all of them unless no untouched model has quota above its floor.
5. **Static escalations:** Bypass Jev completely. For example, a `computer-use` task carrying `[escalate]` jumps straight to a fixed stronger model even when Jev routing is `off` or the active profile is outside `allowedOmpProfiles`.
6. **Native hook & audit log:** Chosen models apply inside `before_subagent_spawn`, and every decision logs to `~/.omp/agent/logs/jev-subagent-router/`.

### Quota Balance

Enable `quotaBalance` so subscription health always takes precedence over static preference order. Reads Anthropic, OpenAI Codex, and OpenCode Go via `omp usage --json`, and Antigravity via `agy -p "/usage"` on `PATH` (no model turn). Models sharing a subscription share one reading.

| Mechanism | Behavior |
| :--- | :--- |
| **Pace** | Remaining share of the longest window (weekly) divided by time left in that window (`1` hits zero at reset; `1.5` leaves a third unused; `0.6` burns ahead of schedule). |
| **Four tiers** | Checked strictly in order: **Surplus** (`pace >= surplusPace`, default `1.5`) burns expiring allowance first across all surplus candidates; **Healthy** (`pace >= healthyPace`, default `0.95`) follows the label's `use` preference order; **Tight** (`pace < healthyPace`) only runs when no candidate is surplus or healthy, splitting across all non-held tight candidates by pace; **Held** (any window including 5h at or below its floor) is skipped until every candidate is held. |
| **Floor** | Reserves `reserve` (default `10%`, overridable per provider via `providerReserve`) of each window for your main session, scaled by time left so it reaches zero at reset. |
| **Cache** | Stored in `~/.omp/agent/logs/jev-subagent-router/quota.json`, refreshed in the background after 2 minutes while Jev answers. Readings older than 15 minutes default to healthy (`pace = 1`); missing readings wait up to 15 seconds. |

Because a spawn's exact token spend is unknown upfront, the pace tiers act as an automatic thermostat: whichever subscription drains faster drops below `healthyPace` and steps aside until its pace recovers, adapting naturally to different plan sizes.

```json
"quotaBalance": {
  "reserve": 0.1,
  "providerReserve": { "anthropic": 0.15, "antigravity-cli": 0.15, "openai-codex": 0.05, "opencode-go": 0 },
  "healthyPace": 0.95,
  "surplusPace": 1.5
}
```

Example `"work"` pool from [`config/jev-subagent-pools.json`](config/jev-subagent-pools.json)—flat single-question routing by code area, with preference order deciding while subscriptions are healthy and quota tiers taking over whenever a subscription runs tight or has expiring surplus:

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

Long build, test, and lint logs flood context with lines never read again. `jev-context` intercepts `tool_result` **before** history write so the cached prompt prefix stays intact:

- Splits output along structural boundaries (files, directories, paragraphs) and scores each block with Jev.
- Hides only blocks Jev is confident are unneeded; uncertain blocks stay visible. *(An earlier prototype kept only Jev-selected blocks and hid facts needed later in 17% of trims across real replays.)*
- Writes the full verbatim original losslessly to disk; the agent can pull it back anytime with `context_recall`.

## Install

Requirements: **OMP**, **Bun**, and a configured provider serving Jev *(I call TypeSafe directly as `typesafe/jev-1.14.0`)*.

1. **Clone and link into `~/.omp/agent/`:**

   ```sh
   git clone https://github.com/junkaleb-hash/jev-omp.git
   cd jev-omp
   ./bin/link
   ```

   `bin/link` atomically symlinks both extensions, libraries, and config files into `~/.omp/agent/` and refuses to overwrite existing non-symlink files. *(`OMP_AGENT_DIR` only redirects symlink placement; at runtime the extensions read `~/.omp/agent/config.yml`, `~/.omp/agent/jev-subagent-pools.json`, and `~/.omp/agent/jev-context.json`.)*

2. **Configure the judge model in `~/.omp/agent/config.yml`:**

   ```yaml
   modelRoles:
     judge: typesafe/jev-1.14.0
   retry:
     fallbackChains:
       judge: []        # optional fallback Jev endpoints tried in order
   ```

3. **Adapt [`config/jev-subagent-pools.json`](config/jev-subagent-pools.json)** to your agents, models, and `allowedOmpProfiles`.
4. **Restart OMP** and run `/jev-router status`. API keys come from OMP's model registry—no secrets live in this repository.

## Standalone Advice: `pick`, `mode`, and `tier`

`jev-route` works without OMP on Node 22.18 or later. It reads judges from `~/.config/jev/config.json` (`jev-route init-config` writes a sample). `pick` recommends one seat from your list, `mode` recommends how to run the task, and `tier` says whether a direct worker only reads (`explore`) or also changes things (`complex`). None of them reads a profile or starts a worker.

```sh
ln -s "$PWD/bin/jev-route.mjs" ~/.local/bin/jev-route

jev-route pick --brief "Add CSV export to the settings page" --json --seats '[
  {"agent":"claude","model":"claude-opus-5-5","effort":"high"},
  {"agent":"antigravity","model":"gemini-4-neon"}
]'
jev-route mode --brief "Sort these notes into one table" --json
jev-route tier --brief "Find where quota adapters are registered" --json
jev-route pick --brief "Find where quota adapters are registered" --json --tiers '{
  "explore": [{"agent":"pi","model":"commandcode/meta/muse-ember-1.1"}, {"agent":"pi","model":"commandcode/deepseek/deepseek-v4.1-flash"}],
  "complex": [{"agent":"antigravity","model":"gemini-4-neon"}, {"agent":"claude","model":"claude-opus-5-5"}]
}'
```

`effort` is optional. If you name a model yourself, use it and skip `pick`.

| Output | What the caller does |
| :--- | :--- |
| `{"index":1}` | Use that seat. The index starts at 0 and follows the order you passed. |
| `{"index":null,"reason":"quota_exhausted"}` | Stop and report. Every listed seat is spent or cooling down. |
| `{"index":null,"reason":"no_judgement","detail":"timeout"}` | Use your first seat. |
| `{"tier":"explore","index":1}` and other `pick --tiers` results | Same as the rows above, within that tier's list. On `quota_exhausted`, stop and report instead of switching tiers. |
| `{"tier":null,"index":null,"reason":"no_judgement","detail":"..."}` | No tier was judged. Choose one and call `pick` again with `--tier`. |
| `{"mode":"direct","reason":"..."}` or `{"mode":"poteto","reason":"..."}` | Run it with one worker, or through Poteto with the profile you already chose. |
| `{"tier":"explore","reason":"..."}` or `{"tier":"complex","reason":"..."}` | Use your read-only seats, or your seats for work that changes things. |
| `{"mode":"unknown",...}` or `{"tier":"unknown",...}` | Decide yourself or ask. |
| Command missing, or a non-zero exit | Treat it as no judgement. |

- **Order:** without a judgement, the first seat wins unless its quota is known to be spent. `pick` then returns the next open seat.
- **Retries:** if a seat fails at launch, remove it and call `pick` again with the rest of the same list. The new index refers to the shorter list.
- **Tiers:** `--tiers` replaces `--seats` with seat lists by tier name. `--tier <name>` picks inside that tier. Without it, the judge first chooses `explore` or `complex`, so both lists must be present and the wait can reach twice `--timeout-ms`. Only the chosen tier's seats are read and ranked.
- **Quota:** `pick` reads every account Orca manages, plus Command Code credits for each Command Code judge in your config. The first read can take over ten seconds. A seat whose quota cannot be read counts as available.
- **Privacy:** the brief goes to your judge provider, so remove secrets and private data first. Seats are not sent.

## Failover: `judge-receipt`, `failover-plan`, and Pi Redroute

`judge-receipt` judges a worker's reply (`deliverable`, `policy_refusal`, `transport_or_empty`, `legitimate_blocker`). `failover-plan` takes a verdict you already have and returns the next hop: up to two cloud hops that skip tried seats and, on hop 2, tried vendors, then one uncensored hop for refusals only.

```sh
jev-route failover-plan --verdict policy_refusal --tried codex:gpt-6.2-sol
# failover_cloud hop 1: claude:claude-opus-5-5 (chain: claude:claude-opus-5-5, antigravity:gemini-4-neon)
jev-route failover-plan --input plan.json --unavailable pi:server123/qwen4-35b-uncensored --json
```

`--input <path|->` takes `{ "verdict", "tried", "seats"?, "uncensored"?, "unavailable"?, "pureBackend"? }`; flags override its fields. `--tried` is a JSON array or a comma list of seat keys. `--seats` and `--uncensored` (JSON or a file) replace the default cloud and uncensored seats. A `judge-receipt` envelope (`{ "receipt", "tried", ... }`) accepts the same fields and returns the judgement with `nextHop`.

**Pi redroute** (`extensions/pi-redroute.ts`) brings the same chain into a Pi session. It is on by default; `REDROUTE_AUTO=0` or `"modelFallback": false` turns it off. After Pi's own retries, and after the Command Code scheduler has rotated accounts, it acts on the settled reply:

- **429, quota, overload, or capacity error:** no judge call. It relays the question through the model's `fallbackChains` entry, then switches the session to the cloud model that answered. A model without an entry gets up to two cloud hops. `[]` means no fallback. Rate limits never reach a local model.
- **Refusal:** two cloud hops on other vendors, then the local uncensored chain, then a decompose-and-merge pass.

Chains come from `PI_FALLBACK_CONFIG` or `~/.config/jev/pi-fallback.json`, else from `retry.fallbackChains` in `~/.omp/agent/config.yml`, else built-in defaults. Keys are `provider/model` or `provider/*`; thinking suffixes such as `:high` are ignored.

```json
{
  "modelFallback": true,
  "fallbackChains": {
    "anthropic/claude-opus-5-5": ["openai-codex/gpt-6.2-sol"],
    "commandcode/deepseek/deepseek-v4.1-flash": ["opencode-go/deepseek-v4.1-flash"],
    "openai-codex/*": []
  },
  "localChain": ["server123/qwen4-35b-uncensored", "colab-g4/qwen3.8-27b-uncensored"]
}
```

**Release layout:** `npm pack` builds the deployable set from `files` in `package.json`: `bin/jev-route.mjs`, `lib/jev-router/`, `lib/pi-redroute/`, and `extensions/pi-redroute.ts`, without tests. Unpack it, link `bin/jev-route.mjs` as `jev-route`, and link `extensions/pi-redroute.ts` into `~/.pi/agent/extensions/`. Pi resolves the relative imports through the symlink.

## Commands

| Command / Tool | Purpose |
| :--- | :--- |
| `/jev-router status` | Inspect active mode, provider quota pace, pool weights, dispatch counts, and recent decisions |
| `/jev-router prod` / `off` | Toggle Jev classification live *(static escalations stay active in both modes)* |
| `/jev-context report` | Summarize `jev-context` evaluations, estimated token savings, cost, and errors |
| `/jev-context mode off\|shadow\|on` | Switch `jev-context` for the current session |
| `context_recall` *(agent tool)* | Retrieve the full verbatim output hidden (or shadow-logged) by `jev-context` |

## Thank You

- **[TypeSafe](https://typesafe.ai)** — Built Jev and the System One API, making sub-second, sub-cent task routing practical. Both extensions call it with your own key.
- **[Nyarlathoteppppp](https://github.com/Nyarlathoteppppp)** — `lib/jev-context` started from [pi-jev-context](https://github.com/Nyarlathoteppppp/pi-jev-context) (MIT) and adapts it to OMP write-time filtering. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
- **[Can Bölük](https://github.com/can1357) & Stencil Labs** — OMP is the best agent harness I have used, and both extensions plug straight into its native hooks.
- **[Lauren Tan](https://github.com/poteto)** — Her role-based workflow in [pstack](https://github.com/cursor/plugins/tree/main/pstack) is why I built per-task model routing for OMP.

<details id="testing--privacy">
<summary><strong>Testing &amp; Offline Audit Privacy Note</strong></summary>

### Test Suite

```sh
bun test
npm run test:node
```

Runs **641 tests across 36 files** (`bun test`) and **361 standalone Node tests** (`npm run test:node`) with zero network calls—covering config parsing, request building, fake-judge routing, standalone `pick`, `mode`, and `tier` advice, failover plans, Pi rate-limit fallback, member order, quota pacing and floors, review authorship, fallbacks, static escalation, spawn matching, and context trimming.

### Privacy Note for Offline Auditing (`audit-history.ts`)

`lib/jev-subagent-router/audit-history.ts` is a standalone offline batch script, separate from both extensions. It reads local current and archived OMP transcripts and sends excerpts (user prompts, follow-ups, replies, coordination messages) over HTTPS to the Jev API for blinded completion and cost comparisons. Only the compared model names are masked; nothing else is redacted. It reads `TYPESAFE_API_KEY` from the environment or opens `~/.omp/agent/agent.db` read-only. Only run it on history you are comfortable sending externally.

</details>

---

**License:** MIT, © 2026 Kaleb ([`LICENSE`](LICENSE)). `lib/jev-context/` is derived from `pi-jev-context` under the MIT License ([`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)).
