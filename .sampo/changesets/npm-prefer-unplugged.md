---
npm/hog: patch
---

The `hog` npm package now asks Yarn to unplug it, as hog's platform packages already do. Under Yarn Plug'n'Play it stayed zipped in Yarn's cache, so a tool that runs hog by its path, such as PostHog's bundler plugins, failed with `spawn ENOTDIR`.
