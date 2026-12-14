# Production smoke checks for https://dashboard.gizlet.io

GET https://dashboard.gizlet.io/
HTTP 200
[Asserts]
header "x-robots-tag" == "noindex, nofollow"
header "x-frame-options" == "DENY"
header "x-content-type-options" == "nosniff"
header "cache-control" == "no-store"
header "access-control-allow-origin" not exists
header "content-security-policy" contains "frame-ancestors 'none'"

GET https://dashboard.gizlet.io/api/v1/healthz
HTTP 200
[Asserts]
jsonpath "$.ok" == true
jsonpath "$.service" == "gizlet-dashboard"
header "x-robots-tag" == "noindex, nofollow"
header "x-frame-options" == "DENY"
header "cache-control" == "no-store"
header "access-control-allow-origin" not exists

GET https://dashboard.gizlet.io/api/v1/session
HTTP 401
[Asserts]
header "cache-control" == "no-store"
header "x-robots-tag" == "noindex, nofollow"
header "access-control-allow-origin" not exists
jsonpath "$.error.code" == "unauthorized"

POST https://dashboard.gizlet.io/api/v1/blog/posts
Origin: null
Content-Type: application/json
{"slug":"prod-probe-{{run}}","title":"Probe","body":"x"}
HTTP 403
[Asserts]
jsonpath "$.error.code" == "invalid_origin"

GET https://dashboard.gizlet.io/blog-frame/preview
HTTP 200
[Asserts]
header "content-type" startsWith "text/html"
header "content-security-policy" contains "sandbox allow-scripts"
header "content-security-policy" not contains "allow-same-origin"
header "content-security-policy" contains "frame-ancestors https://dashboard.gizlet.io"
header "x-robots-tag" == "noindex, nofollow"
header "x-frame-options" not exists

POST https://dashboard.gizlet.io/blog-frame/preview
HTTP 405

POST https://dashboard.gizlet.io/api/v1/dev/seed
HTTP 404
