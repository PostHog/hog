---
npm/hog: patch
---

`hog error-tracking` now says what to do when it can't read or write a build file, or can't create its temporary folder, such as on a full disk. These failures have the error codes `build_file_failed` and `temp_folder_failed` instead of `internal_error`.
