---
npm/hog: minor
---

A person who runs `hog setup` at a terminal now gets the Wizard, PostHog's setup agent, and coding agents keep the step-by-step setup. `hog wizard` starts the Wizard too, and passes a Wizard command and its options on, as in `hog wizard error-tracking`. hog downloads the latest Wizard from its GitHub releases, checks it against the release's SHA-256, and keeps it in `~/.posthog/wizard/`, so it also runs offline.
