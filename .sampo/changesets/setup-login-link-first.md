---
npm/hog: patch
---

When an agent runs `hog setup`, the login message now puts the approval link first and names the code on the line after it, and the instructions tell the agent to keep the link on a line of its own, exactly as given. Before, an agent that shortened the message could keep the code and the host and drop the link, so the user had no link to open.
