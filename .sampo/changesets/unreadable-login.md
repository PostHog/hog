---
npm/hog: patch
---

When hog can't read its settings file, for example in a sandbox that blocks hog's folder, the command now fails with `login_unreadable` and a hint that names the folder. Before, it failed with `internal_error` and no hint.
