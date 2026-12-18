---
npm/hog: patch
---

`hog error-tracking upload` and `process` with `--include-source` now bundle only the source files inside your project for native binaries and dSYMs: the folder of `posthog.json`, or else the git repository, or else the folder hog runs in. hog warns with the number of source files it left out. If your sources are in another folder, pass it with `--source-root <folder>`.
