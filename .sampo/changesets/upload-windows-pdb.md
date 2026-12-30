---
npm/hog: minor
---

`hog error-tracking upload` now finds and uploads native Windows PDB files, so PostHog can show readable stack traces for C, C++ and Rust programs on Windows. `--include-source` bundles the source files they name, and `--kind pdb` picks only PDB files.
