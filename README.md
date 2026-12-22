<div align="center">

# jev-route

**English** · [日本語](README.ja.md) · [中文](README.zh-CN.md)

[![TypeSafe Jev](https://img.shields.io/badge/classifier-jev--1.14.0-059669?style=flat-square&labelColor=27272A)](https://typesafe.ai)
[![Tests](https://img.shields.io/badge/tests-316_passing-0284C7?style=flat-square&labelColor=27272A)](package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-B45309?style=flat-square&labelColor=27272A)](LICENSE)

[Setup](#setup) · [Pick a Seat](#pick-a-seat-pick-and-tier) · [Failover](#failover-judge-receipt-and-failover-plan) · [Pi Redroute](#pi-redroute) · [Quota](#quota-and-health)

</div>

---

`jev-route` is a small CLI that asks [**TypeSafe's Jev**](https://typesafe.ai) System One classifier closed questions about a task or a worker's reply. It does two jobs for Orca workers, and it only advises: you launch the worker.

- **Seat advice:** `pick` chooses one seat from the list you pass, weighing the brief and every account's quota.
- **Failover:** `judge-receipt` tells a refusal, a 429 or dropped stream, and a real blocker apart; `failover-plan` names the next hop.

`extensions/pi-redroute.ts` brings the same failover into a Pi session, and hot-switches the model on a 429.

> [!TIP]
> Jev answers multiple-choice questions with calibrated probabilities in about a second, for roughly **$0.00008 per call** with zero output tokens.

The earlier OMP extensions (`jev-subagent-router`, `jev-context`) and the `route` and `mode` commands were retired; they remain in the git history.

## Setup

Requirements: **Node 22.18** or later and a Jev judge. Command Code serves it as `typesafe/jev-1.14.0`.

```sh
ln -s "$PWD/bin/jev-route.mjs" ~/.local/bin/jev-route
jev-route init-config      # writes ~/.config/jev/config.json
jev-route health
```

Judges live in `~/.config/jev/config.json` (`JEV_CONFIG_PATH`). An `apiKey` never has to be a plaintext copy:

| `apiKey` | Read from |
| :--- | :--- |
| `"${COMMANDCODE_API_KEY}"` | The environment. |
| `"!security find-generic-password -s commandcode -w"` | The output of a shell command, as in Pi. The key is read once per process; a failing command counts as a missing key. |

Without a config file, `COMMANDCODE_API_KEY`, `TYPESAFE_API_KEY`, or `JEV_URL` with `JEV_API_KEY` configure the judges.

## Pick a Seat: `pick` and `tier`

`pick` recommends one seat from your list. `tier` says whether a direct worker only reads (`explore`) or also changes things (`complex`). Neither reads a profile or starts a worker.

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

`effort` is optional. If you name a model yourself, use it and skip `pick`.

| Output | What the caller does |
| :--- | :--- |
| `{"index":1}` | Use that seat. The index starts at 0 and follows the order you passed. |
| `{"index":null,"reason":"quota_exhausted"}` | Stop and report. Every listed seat is spent or cooling down. |
| `{"index":null,"reason":"no_judgement","detail":"timeout"}` | Use your first seat. |
| `{"tier":"explore","index":1}` and other `pick --tiers` results | Same as the rows above, within that tier's list. On `quota_exhausted`, stop and report instead of switching tiers. |
| `{"tier":null,"index":null,"reason":"no_judgement","detail":"..."}` | No tier was judged. Choose one and call `pick` again with `--tier`. |
| `{"tier":"explore","reason":"..."}` from `tier` | Use your read-only seats, or with `complex`, your seats for work that changes things. `unknown` means decide yourself. |
| Command missing, or a non-zero exit | Treat it as no judgement. |

- **Order:** without a judgement, the first seat wins unless its quota is known to be spent. `pick` then returns the next open seat.
- **Retries:** if a seat fails at launch, remove it and call `pick` again with the rest of the same list. The new index refers to the shorter list.
- **Tiers:** `--tiers` replaces `--seats`. `--tier <name>` picks inside that tier. Without it, the judge first chooses `explore` or `complex`, so both lists must be present and the wait can reach twice `--timeout-ms`.
- **Privacy:** the brief goes to your judge provider, so remove secrets and private data first. Seats are not sent.

## Failover: `judge-receipt` and `failover-plan`

`judge-receipt` judges a worker's reply as `deliverable`, `policy_refusal`, `transport_or_empty`, or `legitimate_blocker`. `failover-plan` takes a verdict and returns the next hop: up to two cloud hops that skip tried seats and, on hop 2, tried vendors, then one uncensored hop for refusals only.

```sh
jev-route failover-plan --verdict policy_refusal --tried pi:commandcode/meta/muse-ember-1.1 --json
# {"action":"failover_cloud","hop":1,...,"chain":["pi:commandcode/deepseek/deepseek-v4.1-flash"],
#  "seatSource":{"cloud":"profile","profile":{"profile":"daily","list":"explore"},"uncensored":"default"}}
echo '{"receipt":{"body":"...","error":"HTTP 429"},"tried":[{"agent":"claude","model":"opus"}]}' | jev-route judge-receipt
```

Seats come from the first source that names any, and `seatSource` in the JSON output says which:

| Hop | Sources, in order |
| :--- | :--- |
| Cloud (1–2) | `--seats` → `--tier-policy` → the first profile in `~/.config/orca-worker-profile/profiles.json` (`JEV_PROFILES_PATH`): the tier holding the first tried seat, else `complex`, or its `workers` list. With none, `cloud` is `none` and a cloud hop stops with `no_cloud_seat`; no built-in seats are made up. |
| Uncensored (3) | `--uncensored` → the tier policy's `uncensoredFallback` → `localChain` in `~/.config/jev/pi-fallback.json` → the two built-in local seats. |

`--input <path|->` takes `{ "verdict", "tried", "seats"?, "tierPolicy"?, "uncensored"?, "unavailable"?, "pureBackend"? }`; flags override its fields one by one. `--tried` is a JSON array or a comma list of seat keys (`agent:model`). `--seats`, `--tier-policy`, and `--uncensored` take inline JSON or a file. A `judge-receipt` envelope (`{ "receipt", "tried", ... }`) accepts the same fields and returns the judgement with `nextHop`.

## Pi Redroute

`extensions/pi-redroute.ts` is on by default; `REDROUTE_AUTO=0` or `"modelFallback": false` turns it off. After Pi's own retries, and after the Command Code scheduler has rotated accounts, it acts on the settled reply:

- **429, quota, overload, or capacity error:** no judge call. It relays the question through the model's `fallbackChains` entry, then switches the session to the cloud model that answered. A model without an entry gets up to two cloud hops. `[]` means no fallback. Rate limits never reach a local model.
- **Refusal:** two cloud hops on other vendors, then the local uncensored chain, then a decompose-and-merge pass.

A reply that is exactly `NO_REPLY` is an Orca Bot choosing silence; it is neither judged nor relayed.

`PI_FALLBACK_CONFIG` or `~/.config/jev/pi-fallback.json` replaces the built-in chains, which cover `commandcode/meta/muse-ember-1.1` and `commandcode/deepseek/deepseek-v4.1-flash` (both to `opencode-go/deepseek-v4.1-flash`) and the Claude and GLM models. Keys are `provider/model` or prefix wildcards (`provider/prefix*` / `provider/*`), while target models use full Pi `provider/model` IDs; thinking suffixes such as `:high` are ignored. `/rr <question>` and the `redroute` tool run the refusal path on demand.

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

### Per-directory overrides

`<cwd>/.pi/redroute.json` overrides the global file for sessions in that directory, such as one Bot's home. Every field is optional: `cloudChain`, `localChain`, `powerModel`, `modelFallback`, `fallbackChains`, `refusalThreshold`. Each field resolves on its own: `REDROUTE_*` environment variables, then this file, then `pi-fallback.json`, then the built-in defaults. Malformed fields, or a malformed file, are ignored.

```json
{
  "cloudChain": ["commandcode/meta/muse-ember-1.1", "commandcode/deepseek/deepseek-v4.1-flash"],
  "localChain": ["dgx-spark/DeepSeek-V4.1-Flash-1214-DERISKED", "server123/qwen4-35b-uncensored"],
  "powerModel": "commandcode/deepseek/deepseek-v4-pro",
  "refusalThreshold": 0.65
}
```

`cloudChain` (or `REDROUTE_CLOUD`) is an allowlist for refusals, 429s, and disconnects alike. At most two of its models are tried, other vendors first, and the global `fallbackChains` no longer apply; only `fallbackChains` in the same `.pi/redroute.json` can still route a 429 elsewhere. `[]` turns cloud hops off, and omitting it or using `null` keeps registry discovery. `powerModel` is separate: it runs the decompose-and-merge pass even when it is not in `cloudChain`.

## Quota and Health

`pick`, `quota`, and `health` read quota the same way and share one cache, `~/.local/state/jev/quota-accounts.json` (`XDG_STATE_HOME`), so `jev-route quota` shows what `pick` sees.

| Provider | Read from |
| :--- | :--- |
| Anthropic, OpenAI Codex, Antigravity | Every account in `orca account list --json` first; then Claude's OAuth credentials, the Codex app server, or `agy -p /usage`. |
| Command Code | The credits of each Command Code judge in your Jev config. |
| OpenCode Go | `OPENCODE_API_KEY`, OpenCode's `auth.json`, or the `opencode-go` key in Pi's `models.json`. |

`jev-route quota --refresh` reads again now. The first read can take over ten seconds. A seat whose quota cannot be read counts as available.

## Release Layout

`npm pack` builds the deployable set from `files` in `package.json`: `bin/jev-route.mjs`, `lib/jev-router/`, `lib/pi-redroute/`, and `extensions/pi-redroute.ts`, without tests. Unpack it, link `bin/jev-route.mjs` as `jev-route`, and link `extensions/pi-redroute.ts` into `~/.pi/agent/extensions/`. Pi resolves the relative imports through the symlink.

## Testing

```sh
bun test
npm run test:node
```

Both run **316 tests** with zero network calls and a throwaway home directory, covering judge config and key commands, fake-judge `pick` and `tier` advice, quota adapters and the shared cache, receipt judging, failover plans and their seat sources, and the Pi extension's 429 and refusal paths.

## Thank You

- **[TypeSafe](https://typesafe.ai)** built Jev and the System One API, which make sub-second, sub-cent task routing practical.
- **[Lauren Tan](https://github.com/poteto)**: her role-based workflow in [pstack](https://github.com/cursor/plugins/tree/main/pstack) is why I built per-task model routing.

---

**License:** MIT, © 2026 Kaleb ([`LICENSE`](LICENSE)). See [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
