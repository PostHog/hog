---
npm/hog: patch
---

hog-worker now builds with libz-sys 1.1.33, which carries zlib with the fix for CVE-2026-85091 (RUSTSEC-2026-0544). hog-worker only deflates through zlib and doesn't call the affected gzip file functions, and the symbol sets it writes are unchanged.
