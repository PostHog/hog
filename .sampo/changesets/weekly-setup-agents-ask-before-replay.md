---
npm/hog: patch
---

`hog setup` now tells your agent to pass `session-replay` only when you asked for session replay, and leaves it to the offers at the end of setup otherwise. The login message your agent sends is shorter, so Claude Code shows it whole, with the link on its own line. When session replay is picked, the message says that setup turns on session recording, and the agent can leave it out before you approve. With telemetry on, the message also shows the reason your agent gave for the setup, in at most 35 characters. hog sends it to PostHog only after you approve the login, and the agent can keep it on your machine instead.
