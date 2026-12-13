---
npm/hog: minor
---

A person who runs `hog setup` at a terminal now gets the Wizard, PostHog's setup agent, and coding agents keep the step-by-step setup. `hog wizard`, `hog install` and `hog init` are new names for `hog setup`, and a person can pass a Wizard command and its options, as in `hog wizard error-tracking`. Like the steps, the Wizard runs only on the latest hog. The steps print as JSON, also with `-o text`. hog downloads the latest Wizard from its GitHub releases, checks it against the release's SHA-256, and keeps it in `~/.posthog/wizard/`, so it also runs offline. With TLS verification off, including through `NODE_TLS_REJECT_UNAUTHORIZED`, hog runs only a Wizard it downloaded before.
