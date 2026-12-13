---
npm/hog: patch
---

`hog upgrade` now refuses to run when `NODE_TLS_REJECT_UNAUTHORIZED` is `0`, as it already did with `--skip-ssl-verification`, because hog can't trust a download then. The update check and the version check before `hog setup` skip the release lookup in that case too.
