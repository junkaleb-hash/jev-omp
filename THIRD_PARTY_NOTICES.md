# Third-party notices

This repository's own code is released under the MIT License (see `LICENSE`).

## TypeSafe Jev API (external service, not redistributed)

`jev-route` and the Pi redroute extension call TypeSafe's hosted Jev classifier
(`api.typesafe.ai`, or a compatible gateway such as Command Code) with the user's own
API key. The key is resolved at runtime from the user's Jev config, environment, or a
key command; no key, token or endpoint credential ships in this repository. Use of the
service is subject to TypeSafe's own terms. TypeSafe and Jev are names of their
respective owners; this project is not affiliated with TypeSafe.

## Earlier OMP extensions

Earlier versions shipped `lib/jev-context/`, derived from
[pi-jev-context](https://github.com/Nyarlathoteppppp/pi-jev-context) (MIT, Copyright (c)
2026 Nyarlathoteppppp). It was removed together with the OMP extensions; see the git
history for the original notice and license text.
