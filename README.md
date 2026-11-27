# jev for OMP

Two [oh-my-pi (OMP)](https://github.com/can1357/oh-my-pi) extensions built on Jev, TypeSafe's classifier model. Jev answers multiple-choice questions about text with a probability for each answer, in about a second, for a fraction of a cent.

- **jev-subagent-router** picks the model for each subagent spawn from a closed pool, based on what the assignment actually is. It runs in production.
- **jev-context** proposes which parts of a long tool output can be hidden before the output enters the context. It runs in shadow mode: it logs what it would hide and changes nothing.

I wrote these for my own setup, pstack for OMP, where each pstack role is an OMP agent. They do not depend on pstack, though. Any OMP agent can be routed.

中文说明见 [README.zh-CN.md](README.zh-CN.md).

## Credits

- **TypeSafe** builds Jev and its System One API. Both extensions call it with your own key.
- **[pi-jev-context](https://github.com/Nyarlathoteppppp/pi-jev-context)** by Nyarlathoteppppp (MIT) is the base of `lib/jev-context`. It was adapted for OMP and for write-time filtering. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
- **Can Bölük and Stencil Labs** build OMP. The router only needs OMP's extension hooks.
- **Lauren Tan**'s pstack defines the roles the router serves in my setup.

## jev-subagent-router

By default OMP's `task` tool takes no model (its `task.perCallModel` setting is off). Each agent carries one model, set in `/agents`. Cursor, which pstack was written for, picks a model per spawn instead. The router brings that back for every spawn that does not name a model itself.

1. [`config/jev-subagent-pools.json`](config/jev-subagent-pools.json) assigns agents to **pools**. A pool is a closed set of models plus a question tree. Each question has instructions, labels with criteria, and a fallback label. A label either names the pool members that take that kind of work or asks a narrower question.
2. When the agent calls `task`, the router takes each item whose agent belongs to a pool and has no explicit model. One Jev call answers the item's whole question path; a tree with more than 20 questions goes out as several HTTP requests of at most 20. The request includes the requested agent, the assignment, the solution space, the shared context, and any linked `local://` briefs.
3. Jev returns a confidence for each answer. If it reaches the question's threshold (the question's own `minConfidence`, else the config-wide one, 0.7 here), the spawn follows that label. Otherwise it follows the question's fallback label, which also names pool members. When several members share a label, a usage ledger has them take turns, and `nonSpawnerShare` gives members other than the spawning session's own model more turns.
4. A **static escalation** skips Jev. For example, a `computer-use` task whose text or solution space contains `[escalate]` goes straight to a fixed stronger model. Static escalations apply even when Jev routing is off or the profile is not in `allowedOmpProfiles`.
5. The model is applied in `before_subagent_spawn`. Every decision is logged to `~/.omp/agent/logs/jev-subagent-router/`.

A pool from my config, trimmed:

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

`/jev-router status` shows the pools, the judges, and the last decisions. `/jev-router prod` and `/jev-router off` switch Jev classification on and off; static escalations are not affected.

## jev-context

Long build, test, and lint output fills the context with lines the agent never reads again. jev-context runs in `tool_result`, before the output enters the context, so the cached prompt prefix stays valid.

- It splits the output along its own structure (files, directories, paragraphs) and asks Jev, for each block, how likely it is to be needed.
- A block is hidden only when Jev is confident that it is not needed. Uncertain blocks stay. The first version did the opposite: it kept only the blocks Jev selected. In replays of real sessions, that version hid facts the agent used later in 17% of trims.
- The original is stored losslessly, and the agent can fetch it with the `context_recall` tool.
- Modes are `off`, `shadow`, and `on`. `/jev-context report` summarizes the logged decisions.

## Evidence

These numbers come from the logs on my own machine, read on 2026-11-28. They describe one person's daily use. They are not a benchmark.

**Router**, in production on 2026-11-26 and 11-27 (two days so far):

| Measure | Value |
|---|---|
| Spawns routed | 149 |
| Followed Jev's answer / below the confidence threshold | 127 / 22 |
| Of those 22: kept the role's own model (first version) / took the question's fallback label (current version) | 8 / 14 |
| Classifier errors or timeouts | 0 |
| Added latency per spawn, median / p95 | 918 ms / 2.06 s |
| Classifier cost, total / per spawn | $0.0121 / $0.00008 |
| Distinct models chosen | 11, across 3 providers |

**jev-context**, in shadow mode from 2026-09-19 to 2026-11-27 (70 active days):

| Measure | Value |
|---|---|
| Long outputs judged | 1,076 |
| Outputs with a proposal to hide something | 375 |
| Estimated tokens in those outputs: before / proposed to keep | 2,258,994 / 766,411 (66% hidden) |
| Outputs left whole | 701 (most often: nothing was confidently unneeded) |
| Classifier cost, total | $0.81 |
| Calls that failed (HTTP 400), output left untouched | 29 |

The shadow numbers say what jev-context would hide. They do not prove that hiding it is safe. That is why it is not turned on yet.

## Install

You need OMP and an OMP provider that serves Jev. I use TypeSafe's API as `typesafe/jev-1.14.0`.

1. Clone this repository and run `bin/link`. It symlinks the extensions, their code, and the two config files into `~/.omp/agent/`. It refuses to overwrite anything that is not already a symlink. `OMP_AGENT_DIR` changes only where `bin/link` puts the links: at runtime the extensions always read `~/.omp/agent/config.yml`, `~/.omp/agent/jev-subagent-pools.json`, and `~/.omp/agent/jev-context.json`.
2. Set the judge in `~/.omp/agent/config.yml`. The extensions read the same judge chain OMP uses:

   ```yaml
   modelRoles:
     judge: typesafe/jev-1.14.0
   retry:
     fallbackChains:
       judge: []        # optional: more Jev endpoints to try in order
   ```

3. Edit `config/jev-subagent-pools.json` for your own agents and models. `allowedOmpProfiles` limits Jev routing to the listed OMP profiles.
4. Restart OMP and run `/jev-router status`.

The extensions get the key from OMP's model registry. No key is stored in this repository.

`lib/jev-subagent-router/audit-history.ts` is a separate batch script, not part of either extension. It reads your local OMP session history (current and archived sessions) and sends excerpts to the Jev API over HTTPS: user tasks and follow-ups, assistant deliverables, and coordination messages. Only the names of the models being compared are masked; nothing else is redacted. It compares, blinded, how often different models finished complex tasks and what they cost. It reads the key from `TYPESAFE_API_KEY`, or read-only from OMP's local credential store (`~/.omp/agent/agent.db`). Run it only on history you are willing to send.

## Test

```sh
bun test
```

The tests cover config parsing, request building, routing with a fake judge, fallbacks, static escalation, spawn matching, and the filtering decisions. They make no network calls.

## License

MIT, © 2026 Kaleb ([LICENSE](LICENSE)). `lib/jev-context/` is derived from pi-jev-context, MIT. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
