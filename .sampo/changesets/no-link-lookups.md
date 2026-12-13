---
npm/hog: patch
---

On Windows, `hog error-tracking` no longer follows a link from a build folder to a network share or device other than the build's own when it looks for sourcemaps. It skips that sourcemap and names the link in a skip line.
