---
npm/hog: patch
---

`hog endpoints diff` and `hog endpoints pull` now compare variable types with PostHog when your login or key can read the project's variables. `diff` reports a variable whose type differs, as `push --dry-run` does, so a file from posthog-cli with `type: string` for a Date variable now shows as changed. `pull` updates a file whose only difference is a variable type, and keeps the type a file gives a variable whose type it can't read. When a type differs, `push` now says to set it in the file or change it in PostHog.
