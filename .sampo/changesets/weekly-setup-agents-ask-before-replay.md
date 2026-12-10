---
npm/hog: patch
---

`hog setup` now tells your agent to pass `session-replay` only when you asked for session replay, and leaves it to the offers at the end of setup otherwise. When it is picked and you need to log in, the login message says that setup turns on session recording, and the agent can leave it out before you approve. With telemetry on, that message also shows the reason your agent gave for the setup. hog sends it to PostHog only after you approve the login, and the agent can keep it on your machine instead.
