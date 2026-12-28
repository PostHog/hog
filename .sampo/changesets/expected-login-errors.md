---
npm/hog: patch
---

hog no longer sends an error report to PostHog when a command stops because a person has to act first, such as when nobody is logged in. The anonymous usage event still records the error code, and what hog prints and its exit codes stay the same.
