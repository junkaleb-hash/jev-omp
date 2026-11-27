# Third-party notices

This repository's own code is released under the MIT License (see `LICENSE`).
The parts listed below come from other projects and keep their original licenses.

## pi-jev-context (MIT)

- Location: `lib/jev-context/`
- Upstream: <https://github.com/Nyarlathoteppppp/pi-jev-context>
- Version: 0.2.1, commit `bfda6c806ce3ff49aac260e70848642fefec078f`
- License: MIT, Copyright (c) 2026 Nyarlathoteppppp. The full text is kept in
  `lib/jev-context/LICENSE`; provenance is recorded in `lib/jev-context/source.json`.

What was changed for this repository: per `source.json`, the upstream library was
adapted for OMP write-time filtering only ("OMP write-time filtering only; no
old-history pruning"). The exact line-level differences from upstream 0.2.1 were not
recorded. In this repository the judge transport (`lib/jev-context/jev.ts`) authenticates
through OMP's credential resolver (`@oh-my-pi/pi-ai`), and `lib/jev-context/chain.ts`
builds the judge fallback chain from OMP's model registry and config. `jev.ts` also
carries ports noted in its own header comments (pi-heed, MIT; its answer validation was
itself borrowed from thruwire/foreman, MIT).

The upstream repository's test suite is not copied here. `lib/jev-context/verification.json`
records the results of the checks that were run when the library was adapted.

## TypeSafe Jev API (external service, not redistributed)

Both extensions (`jev-subagent-router`, `jev-context`) call TypeSafe's hosted Jev
classifier (`api.typesafe.ai`, or a compatible gateway configured in OMP) with the
user's own API key. The key is resolved at runtime from OMP's credential store or
environment; no key, token or endpoint credential ships in this repository. Use of the
service is subject to TypeSafe's own terms. TypeSafe and Jev are names of their
respective owners; this project is not affiliated with TypeSafe.
