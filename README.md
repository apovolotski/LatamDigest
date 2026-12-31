# Latam Digest public feed service

This repository serves the existing mobile apps. It hosts the scheduled feed
publisher, validation and recovery code, the public catalogue and static site.
Mobile development has moved to a separate repository. Earlier public commits
remain public. Keep app projects, signing material and private records out of
this repository.

## Stable client addresses

- [JSON manifest](https://raw.githubusercontent.com/apovolotski/LatamDigest/main/docs/api/manifest.json)
- [Country catalogue](https://apovolotski.github.io/LatamDigest/api/countries.json)
- [LATAM support](https://apovolotski.github.io/LatamDigest/support) and [privacy](https://apovolotski.github.io/LatamDigest/privacy)
- [Japan iOS support](https://apovolotski.github.io/LatamDigest/japan/support.html) and [privacy](https://apovolotski.github.io/LatamDigest/japan/privacy.html)
- [Japan Android support](https://apovolotski.github.io/LatamDigest/japan/android-support.html) and [privacy](https://apovolotski.github.io/LatamDigest/japan/android-privacy.html)

Keep the repository name, public visibility, main branch and Pages source
(`/docs`) stable. The file `LatamDigest/Resources/Countries.json` is an input
to the feed service and its tests. Preserve it at its current path.

## Operations

[Backend documentation](backend/README.md) covers the server and static feeds.
Refresh Static Feeds is the sole scheduled publisher. Hosted Maintenance owns
recovery and the public monitoring ledger. Backend Checks handles compatible
security fixes. Keep all existing tests, security audits and publication gates.
Do not manually copy local feeds over a newer publication.
