---
npm/hog: patch
---

When PostHog refuses to start a symbol upload with a 401 or 403, `hog error-tracking upload` and `hog error-tracking process` now fail with `access_denied` and exit code 3, as the release lookup already does. The hint names the `error_tracking:write` scope and project access. Before, the upload failed with `upload_start_failed`, and in CI it showed no reason. Upload and release failures now also include PostHog's error code, such as `permission_denied`, as `api_error_code` in the error details.
