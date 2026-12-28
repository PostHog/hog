---
npm/hog: patch
---

When PostHog refuses a login with `login_failed`, the JSON error now has the HTTP status in `http_status` and PostHog's OAuth error code in `api_error_code`. hog's anonymous error report carries both too.
