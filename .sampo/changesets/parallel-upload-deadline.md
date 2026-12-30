---
npm/hog: patch
---

`hog error-tracking upload` and `process` no longer time out on a slow connection while data is still moving. An upload that stalls now fails sooner for large files, and an upload that waits longer than its upload URL lasts gets a new one.
