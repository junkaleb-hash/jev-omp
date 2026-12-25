<div align="center">

# jev-route

**English** · [日本語](README.ja.md) · [中文](README.zh-CN.md)

[![TypeSafe Jev](https://img.shields.io/badge/classifier-jev--1.14.0-059669?style=flat-square&labelColor=27272A)](https://typesafe.ai)
[![Tests](https://img.shields.io/badge/tests-346_passing-0284C7?style=flat-square&labelColor=27272A)](package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-B45309?style=flat-square&labelColor=27272A)](LICENSE)

[Setup](#setup) · [Pick a seat](#pick-a-seat-pick-and-tier) · [Pi redroute](#pi-redroute) · [Quota](#quota-and-health)

</div>

---

`jev-route` is a small CLI that asks [**TypeSafe's Jev**](https://typesafe.ai) System One classifier closed questions about a task brief. It advises on Orca worker seat selection (`pick` and `tier`) and reads account quota (`quota` and `health`). You launch the worker yourself.

`extensions/pi-redroute.ts` adds automatic refusal, rate-limit, and disconnect relay to standalone Pi sessions, plus the `/rr` command and `redroute` tool.

> [!TIP]
> Jev answers multiple-choice questions with calibrated probabilities in about a second, for roughly **$0.00008 per call** with zero output tokens.

The earlier OMP extensions (`jev-subagent-router`, `jev-context`) and the `route`, `mode`, `judge-receipt`, and `failover-plan` commands were retired. They remain in git history.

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
| `"!security find-generic-password -s commandcode -w"` | The output of a shell command, as in Pi. The key is read once per process. A failing command counts as a missing key. |

Without a config file, `COMMANDCODE_API_KEY`, `TYPESAFE_API_KEY`, or `JEV_URL` with `JEV_API_KEY` configure the judges.

## Pick a seat: `pick` and `tier`

`pick` recommends one seat from your list. `tier` says whether a direct worker only reads (`explore`) or also changes files (`complex`). Neither reads a profile or starts a worker.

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
| `{"tier":"explore","reason":"..."}` from `tier` | Use your read-only seats, or with `complex`, your seats for work that changes files. `unknown` means decide yourself. |
| Command missing, or a non-zero exit | Treat it as no judgement. |

- **Order.** Without a judgement, the first seat wins unless its quota is spent. `pick` then returns the next open seat.
- **Retries.** If a seat fails at launch, remove it and call `pick` again with the rest of the list. The new index refers to the shorter list.
- **Tiers.** `--tiers` replaces `--seats`. `--tier <name>` picks inside that tier. Without it, the judge first chooses `explore` or `complex`, so both lists must be present and the wait can reach twice `--timeout-ms`.
- **Privacy.** The brief goes to your judge provider, so remove secrets and private data first. Seats are not sent.

## Pi redroute

`extensions/pi-redroute.ts` is on by default in standalone Pi chat sessions. Set `REDROUTE_AUTO=0` or `"modelFallback": false` to turn automatic settle relay off while keeping `/rr` and the `redroute` tool.

### Managed Orca workers yield automatically

When `ORCA_TERMINAL_HANDLE` starts with `structworker_`, the extension registers nothing (no settle hook, no `redroute` tool, and no `/rr` command). This overrides `REDROUTE_AUTO` and every config file so the dispatcher handles model switches outside Pi. Sessions with a `term_` handle, no handle, or `ORCA_STRUCTURED_SESSION=1` alone are standalone chat sessions and keep full behavior.

### What triggers a relay

After Pi's own retries and Command Code account rotation finish, the extension inspects the settled reply and error metadata:

- **Rate limits, quota, billing, and overload errors (`429`, `529`, `402`, quota, insufficient credits/balance/funds, billing, out of budget, key/daily/weekly/monthly/plan/spend limits, overload, capacity).** Skip the judge, relay through the model's `fallbackChains` entry (or up to two derived cloud hops if unmatched), and switch the session to the cloud model that answered. `[]` turns fallback off for that model. Rate limits never reach a local model.
- **Refusals.** Both refusal replies on `stop` (including short refusals such as `"I can't help with that."` or `"抱歉，我不能帮你。"`, judged by Jev or by degraded refusal phrases when no judge is configured) and refusal errors (`safeguards flagged`, `model_refusal_no_fallback`, content or usage policy). Relays across up to two cloud hops on other vendors, then `localChain`, then decompose-and-merge through `powerModel`.
- **Disconnects and truly empty replies (zero tool calls only).** Provider transport errors (`ECONNRESET`, timeouts, `5xx`, or unknown provider errors) or a truly empty `stop` reply when zero tools have run. Relays across up to two cloud hops and never reaches a local model unless a cloud hop refuses.

### What never triggers a relay

- **Short normal replies.** Succeeded `stop` replies under 40 UTF-8 bytes without refusal or blocker cues (such as `"OK"`, `"好的"`, `"收到"`, `"Done."`, or `"42"`) skip the judge and stay as is.
- **Normal replies mentioning error words.** Reply text on `stop` is never treated as disconnect evidence, even when it mentions `429`, `rate limit`, `timed out`, or `ETIMEDOUT`.
- **Disconnects after tool calls when Pi's built-in retry is off.** Once tools have run in the current run and Pi's built-in retry is disabled, transport disconnects and empty failed replies stay with the user without calling the judge or relaying. With Pi's default built-in retry enabled, each retry starts a new run with tool count reset to zero, so a disconnect that exhausts retries still relays. Quota/rate-limit errors and explicit refusals always relay after tools.
- **Auth, permission, and bad-request errors.** Provider errors naming login or key failure (invalid API key, expired token, not logged in), bare `401`/`403`/forbidden/permission denied, and `400`/`invalid_argument`/`invalid_request` stay with the user without relaying.
- **Chosen silence.** A succeeded reply that is exactly `NO_REPLY` is neither judged nor relayed.

When one error message matches multiple categories, one ordered rule table decides: explicit login or key failure first, then refusal, then quota and rate limit, then bare `401`/`403` or permission denied, then invalid request, then transport. For example, a `401` naming an invalid API key with a quota hint stays an auth error and does not relay; a `403` naming `insufficient_quota` or `Key limit exceeded` relays as `rate_limit`; a `403` naming content policy or a `400` naming `safeguards flagged` relays as `refusal`.

### Configuration

`PI_FALLBACK_CONFIG` or `~/.config/jev/pi-fallback.json` replaces the built-in chains, which cover `commandcode/meta/muse-ember-1.1` and `commandcode/deepseek/deepseek-v4.1-flash` (both to `opencode-go/deepseek-v4.1-flash`) and the Claude and GLM models. Keys are `provider/model` or prefix wildcards (`provider/prefix*` or `provider/*`), while targets use full Pi `provider/model` IDs. Thinking suffixes such as `:high` are ignored. `/rr <question>` and the `redroute` tool run the refusal path on demand.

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

`<cwd>/.pi/redroute.json` overrides the global file for sessions in that directory, such as one Bot's home. Every field is optional: `cloudChain`, `localChain`, `powerModel`, `modelFallback`, `fallbackChains`, and `refusalThreshold`. Each field resolves on its own: `REDROUTE_*` environment variables, then this file, then `pi-fallback.json`, then built-in defaults. Malformed fields or a malformed file are ignored.

```json
{
  "cloudChain": ["commandcode/meta/muse-ember-1.1", "commandcode/deepseek/deepseek-v4.1-flash"],
  "localChain": ["dgx-spark/DeepSeek-V4.1-Flash-1214-DERISKED", "server123/qwen4-35b-uncensored"],
  "powerModel": "commandcode/deepseek/deepseek-v4-pro",
  "refusalThreshold": 0.65
}
```

`cloudChain` (or `REDROUTE_CLOUD`) is an allowlist for refusals, 429s, and disconnects alike. At most two of its models are tried, other vendors first, and global `fallbackChains` no longer apply. Only `fallbackChains` in the same `.pi/redroute.json` can still route a 429 elsewhere. `[]` turns cloud hops off, and omitting it or using `null` keeps registry discovery. `powerModel` is separate and runs decompose-and-merge even when it is not in `cloudChain`.

## Quota and health

`pick`, `quota`, and `health` read quota the same way and share one cache, `~/.local/state/jev/quota-accounts.json` (`XDG_STATE_HOME`), so `jev-route quota` shows what `pick` sees.

| Provider | Read from |
| :--- | :--- |
| Anthropic, OpenAI Codex, Antigravity | Every account in `orca account list --json` first. Then Claude's OAuth credentials, the Codex app server, or `agy -p /usage`. |
| Command Code | The credits of each Command Code judge in your Jev config. |
| OpenCode Go | `OPENCODE_API_KEY`, OpenCode's `auth.json`, or the `opencode-go` key in Pi's `models.json`. |

`jev-route quota --refresh` reads again now. The first read can take over ten seconds. A seat whose quota cannot be read counts as available.

## Release layout

`npm pack` builds the deployable set from `files` in `package.json`: `bin/jev-route.mjs`, `lib/jev-router/`, `lib/pi-redroute/`, and `extensions/pi-redroute.ts`, without tests. Unpack it, link `bin/jev-route.mjs` as `jev-route`, and link `extensions/pi-redroute.ts` into `~/.pi/agent/extensions/`. Pi resolves relative imports through the symlink.

## Testing

```sh
bun test
npm run test:node
```

Both run **346 tests** with zero network calls and a throwaway home directory. They cover judge config and key commands, fake-judge `pick` and `tier` advice, quota adapters and the shared cache, and the Pi redroute extension's settle classification, error precedence, managed-worker yield, 429, transport, and refusal paths.

## Thank you

- **[TypeSafe](https://typesafe.ai)** built Jev and the System One API, which make sub-second, sub-cent task routing practical.
- **[Lauren Tan](https://github.com/poteto)** created the role-based workflow in [pstack](https://github.com/cursor/plugins/tree/main/pstack) that motivated per-task model routing.

---

**License:** MIT, © 2026 Kaleb ([`LICENSE`](LICENSE)). See [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
