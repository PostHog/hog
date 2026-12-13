---
npm/hog: patch
---

On Windows, `hog error-tracking upload --include-source` skips a source file whose debug info path is on a network share or device other than the one the uploaded folder is on, and prints a warning that names it, instead of looking the file up.
