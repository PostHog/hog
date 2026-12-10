---
npm/hog: patch
---

`hog setup` now tells your agent to pass `session-replay` only when you asked for session replay, and leaves it to the offers at the end of setup otherwise. When it is picked and you need to log in, the login message says that setup turns on session recording, and the agent can leave it out before you approve. With telemetry on, it also tells the agent to show you the reason it passed, which hog sent to PostHog, and how to turn telemetry off.
