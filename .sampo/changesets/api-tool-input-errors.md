---
npm/hog: patch
---

`hog api search` with an empty or invalid pattern and `hog api schema` with an unknown field now fail with the code `invalid_input`, exit code 2 and a hint, instead of `internal_error`.
