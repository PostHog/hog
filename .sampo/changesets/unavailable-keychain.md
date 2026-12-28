---
npm/hog: patch
---

When hog can't use the keychain, such as one that is locked or missing, `hog auth logout` now logs you out and names the keychain item that is left. `hog auth status` reports the problem and how to fix it instead of failing, and the `hog api` commands that list tools work.
