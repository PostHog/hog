---
npm/hog: patch
---

`hog skills add` now refuses a skill name that is not one folder name, such as `.` or a name with a path separator, before it installs any skill. It fails with `invalid_skill_id` and exit code 2.
