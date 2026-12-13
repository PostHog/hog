---
npm/hog: patch
---

On Windows, `hog schema pull` saves the module path in `posthog.json` with forward slashes, so the file also works on macOS and Linux.
