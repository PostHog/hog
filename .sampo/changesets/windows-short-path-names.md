---
npm/hog: patch
---

On Windows, `hog error-tracking` applies the ignore patterns in `posthog.json` to sourcemaps, and shows each map's path relative to the working folder, when that folder is given with a short name such as `C:\Users\RUNNER~1`.
