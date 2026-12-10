---
npm/hog: patch
---

The install script and `hog upgrade` now pick the glibc build on a glibc Linux machine that also has musl installed. Before, they installed the musl build there, which could fail to start because musl's C++ runtime was missing.
