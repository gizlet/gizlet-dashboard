# 01: Auth, SSO/API key scopes, CSRF Origin defense, Security headers, Sandboxed preview, RBAC, and live role revocation

# Seed sample data
POST {{base}}/api/v1/dev/seed
HTTP 200
[Asserts]
jsonpath "$.ok" == true

# Provision test users across roles
POST {{base}}/api/v1/dev/user
Content-Type: application/json
{
  "id": "usr_admin",
  "name": "Alice Admin",
  "email": "alice@gizlet.test",
  "handle": "alice",
  "roles": ["admin"],
  "apiKeyScopes": ["publish"]
}
HTTP 201
[Captures]
admin_cookie: jsonpath "$.cookie"
admin_bearer: jsonpath "$.session_token"
admin_unscoped_key: jsonpath "$.api_key"

POST {{base}}/api/v1/dev/user
Content-Type: application/json
{
  "id": "usr_admin2",
  "name": "Second Admin",
  "email": "admin2@gizlet.test",
  "roles": ["admin"]
}
HTTP 201

POST {{base}}/api/v1/dev/user
Content-Type: application/json
{
  "id": "usr_curator",
  "name": "Carl Curator",
  "email": "carl@gizlet.test",
  "roles": ["curator"]
}
HTTP 201
[Captures]
curator_cookie: jsonpath "$.cookie"
curator_bearer: jsonpath "$.session_token"

POST {{base}}/api/v1/dev/user
Content-Type: application/json
{
  "id": "usr_editor",
  "name": "Eve Editor",
  "email": "eve@gizlet.test",
  "roles": ["editor"],
  "apiKeyScopes": ["account", "publish"]
}
HTTP 201
[Captures]
editor_cookie: jsonpath "$.cookie"
editor_bearer: jsonpath "$.session_token"
editor_api_key: jsonpath "$.api_key"

POST {{base}}/api/v1/dev/user
Content-Type: application/json
{
  "id": "usr_member",
  "name": "Mona Member",
  "email": "mona@gizlet.test",
  "roles": []
}
HTTP 201
[Captures]
member_bearer: jsonpath "$.session_token"

POST {{base}}/api/v1/dev/user
Content-Type: application/json
{
  "id": "usr_publish_cli",
  "name": "Publish CLI",
  "email": "pub@gizlet.test",
  "roles": ["admin"],
  "clientId": "gizlet-publish"
}
HTTP 201
[Captures]
publish_bearer: jsonpath "$.session_token"

# 1. Static SPA & Security Headers
GET {{base}}/
HTTP 200
[Asserts]
header "x-robots-tag" == "noindex, nofollow"
header "x-frame-options" == "DENY"
header "cache-control" == "no-store"
header "x-content-type-options" == "nosniff"
header "access-control-allow-origin" not exists
header "content-security-policy" contains "frame-ancestors 'none'"

GET {{base}}/api/v1/healthz
HTTP 200
[Asserts]
jsonpath "$.ok" == true
header "x-robots-tag" == "noindex, nofollow"
header "x-frame-options" == "DENY"
header "access-control-allow-origin" not exists

# 2. Sandboxed blog preview frame (opaque origin, NO allow-same-origin)
GET {{base}}/blog-frame/preview
HTTP 200
[Asserts]
header "content-type" startsWith "text/html"
header "content-security-policy" contains "sandbox allow-scripts"
header "content-security-policy" not contains "allow-same-origin"
header "content-security-policy" contains "frame-ancestors {{origin}}"
header "x-robots-tag" == "noindex, nofollow"
header "x-frame-options" not exists
body contains "data-preview=\"{{origin}}\""

POST {{base}}/blog-frame/preview
HTTP 405

# 3. Authentication Matrix
GET {{base}}/api/v1/session
HTTP 401
[Asserts]
header "cache-control" == "no-store"
jsonpath "$.error.code" == "unauthorized"

GET {{base}}/api/v1/session
Authorization: Bearer {{member_bearer}}
HTTP 403
[Asserts]
jsonpath "$.error.code" == "not_staff"

GET {{base}}/api/v1/session
Authorization: Bearer {{publish_bearer}}
HTTP 403
[Asserts]
jsonpath "$.error.code" == "scope"

# Personal API key missing account scope is rejected even if admin cookie is also sent (never falls back to cookie!)
GET {{base}}/api/v1/session
Authorization: Bearer {{admin_unscoped_key}}
Cookie: {{admin_cookie}}
HTTP 401

# Personal API key WITH account scope succeeds
GET {{base}}/api/v1/session
Authorization: Bearer {{editor_api_key}}
HTTP 200
[Asserts]
jsonpath "$.actor_type" == "api_key"
jsonpath "$.roles[0]" == "editor"
jsonpath "$.abilities.blog" == true
jsonpath "$.abilities.users" == false

# Operator ADMIN_TOKEN succeeds
GET {{base}}/api/v1/session
Authorization: Bearer {{admin_token}}
HTTP 200
[Asserts]
jsonpath "$.actor_type" == "admin_token"
jsonpath "$.abilities.users" == true

# Admin cookie session succeeds
GET {{base}}/api/v1/session
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.actor_type" == "session"
jsonpath "$.user.email" == "alice@gizlet.test"
jsonpath "$.abilities.ops_health" == true

# 4. CSRF & Sandboxed Origin: null Defense
POST {{base}}/api/v1/blog/posts
Cookie: {{admin_cookie}}
Origin: null
Content-Type: application/json
{"slug":"xss-test","title":"XSS","body":"x"}
HTTP 403
[Asserts]
jsonpath "$.error.code" == "invalid_origin"

POST {{base}}/api/v1/blog/posts
Authorization: Bearer {{admin_bearer}}
Origin: null
Content-Type: application/json
{"slug":"xss-test","title":"XSS","body":"x"}
HTTP 403
[Asserts]
jsonpath "$.error.code" == "invalid_origin"

POST {{base}}/api/v1/gizlets/github.com/gizlet/overeaten/visibility
Cookie: {{admin_cookie}}
Origin: https://evil.example
Content-Type: application/json
{"visibility":"listed"}
HTTP 403
[Asserts]
jsonpath "$.error.code" == "invalid_origin"

POST {{base}}/api/v1/gizlets/github.com/gizlet/overeaten/visibility
Cookie: {{admin_cookie}}
Content-Type: application/json
{"visibility":"listed"}
HTTP 403
[Asserts]
jsonpath "$.error.code" == "invalid_origin"

POST {{base}}/api/v1/gizlets/github.com/gizlet/overeaten/visibility
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: text/plain
{"visibility":"listed"}
HTTP 400

# 5. RBAC Cross-Role Enforcement
# Editor cannot touch gizlets, users, moderation, ops health
GET {{base}}/api/v1/gizlets
Authorization: Bearer {{editor_bearer}}
HTTP 403

GET {{base}}/api/v1/users
Authorization: Bearer {{editor_bearer}}
HTTP 403

GET {{base}}/api/v1/dmca
Authorization: Bearer {{editor_bearer}}
HTTP 403

GET {{base}}/api/v1/ops/health
Authorization: Bearer {{editor_bearer}}
HTTP 403

GET {{base}}/api/v1/blog/posts
Authorization: Bearer {{editor_bearer}}
HTTP 200

# Curator cannot touch blog, users, links, fame, ops health, blocked visibility, or hard delete
GET {{base}}/api/v1/blog/posts
Authorization: Bearer {{curator_bearer}}
HTTP 403

GET {{base}}/api/v1/users
Authorization: Bearer {{curator_bearer}}
HTTP 403

GET {{base}}/api/v1/links
Authorization: Bearer {{curator_bearer}}
HTTP 403

GET {{base}}/api/v1/fame/seasons
Authorization: Bearer {{curator_bearer}}
HTTP 403

GET {{base}}/api/v1/ops/health
Authorization: Bearer {{curator_bearer}}
HTTP 403

POST {{base}}/api/v1/gizlets/github.com/gizlet/overeaten/visibility
Authorization: Bearer {{curator_bearer}}
Content-Type: application/json
{"visibility":"blocked","reason":"curator cannot block"}
HTTP 403

DELETE {{base}}/api/v1/gizlets/github.com/gizlet/overeaten
Authorization: Bearer {{curator_bearer}}
HTTP 403

GET {{base}}/api/v1/gizlets
Authorization: Bearer {{curator_bearer}}
HTTP 200

# Curator can record an unpublished takedown, but CANNOT restore/clear it via published/listed/auto visibility
POST {{base}}/api/v1/dmca/takedowns
Authorization: Bearer {{curator_bearer}}
Content-Type: application/json
{"repo":"github.com/momo-dev/gba-companion","kind":"dmca","visibility":"unpublished","claimant":"Test Rights","reason":"Curator DMCA test"}
HTTP 201
[Captures]
curator_td_id: jsonpath "$.id"

POST {{base}}/api/v1/gizlets/github.com/momo-dev/gba-companion/visibility
Authorization: Bearer {{curator_bearer}}
Content-Type: application/json
{"visibility":"published","reason":"curator bypass attempt"}
HTTP 403
[Asserts]
jsonpath "$.error.code" == "admin_only"

POST {{base}}/api/v1/gizlets/github.com/momo-dev/gba-companion/visibility
Authorization: Bearer {{curator_bearer}}
Content-Type: application/json
{"visibility":"listed","reason":"curator bypass attempt"}
HTTP 403
[Asserts]
jsonpath "$.error.code" == "admin_only"

POST {{base}}/api/v1/gizlets/github.com/momo-dev/gba-companion/visibility
Authorization: Bearer {{curator_bearer}}
Content-Type: application/json
{"visibility":"auto","reason":"curator bypass attempt"}
HTTP 403
[Asserts]
jsonpath "$.error.code" == "admin_only"

# Admin reverses it cleanly so subsequent tests start with zero active strikes
POST {{base}}/api/v1/dmca/takedowns/{{curator_td_id}}/reverse
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{"reason":"cleanup after RBAC regression check","restore":true}
HTTP 200
[Asserts]
jsonpath "$.strike_count" == 0

# 6. Admin Role CLI-Only & Live Role Revocation
# Web admin cannot grant admin role via web endpoint
PUT {{base}}/api/v1/staff/members/usr_member/roles/admin
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{}
HTTP 400

# Web admin cannot edit another admin's roles
PUT {{base}}/api/v1/staff/members/usr_admin2/roles/editor
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{}
HTTP 409
[Asserts]
jsonpath "$.error.code" == "is_admin"

# Web admin session cannot call ADMIN_TOKEN-only operator endpoint
PUT {{base}}/api/v1/admin/users/usr_member/roles/admin
Authorization: Bearer {{admin_bearer}}
HTTP 401

# Operator ADMIN_TOKEN CAN grant and revoke admin role
PUT {{base}}/api/v1/admin/users/usr_member/roles/admin
Authorization: Bearer {{admin_token}}
HTTP 200
[Asserts]
jsonpath "$.user.roles" contains "admin"

DELETE {{base}}/api/v1/admin/users/usr_member/roles/admin
Authorization: Bearer {{admin_token}}
HTTP 200
[Asserts]
jsonpath "$.user.roles" count == 0

# Live role grant + immediate revocation via web admin
PUT {{base}}/api/v1/staff/members/usr_member/roles/editor
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{}
HTTP 200
[Asserts]
jsonpath "$.user.roles" contains "editor"

GET {{base}}/api/v1/blog/posts
Authorization: Bearer {{member_bearer}}
HTTP 200

DELETE {{base}}/api/v1/staff/members/usr_member/roles/editor
Cookie: {{admin_cookie}}
Origin: {{origin}}
HTTP 200
[Asserts]
jsonpath "$.user.roles" count == 0

# Immediate effect: next request with same session token is 403 not_staff
GET {{base}}/api/v1/blog/posts
Authorization: Bearer {{member_bearer}}
HTTP 403
[Asserts]
jsonpath "$.error.code" == "not_staff"

# 7. Read-only session verification: aged & expired sessions must NEVER be updated or deleted in PG
POST {{base}}/api/v1/dev/user
Content-Type: application/json
{
  "id": "usr_aged",
  "name": "Aged Session Admin",
  "email": "aged@gizlet.test",
  "roles": ["admin"],
  "expiresAt": "2027-01-10T00:00:00.000Z",
  "updatedAt": "2026-01-01T00:00:00.000Z"
}
HTTP 201
[Captures]
aged_cookie: jsonpath "$.cookie"
aged_token: jsonpath "$.session_token"
aged_session_id: jsonpath "$.session_id"

GET {{base}}/api/v1/session
Cookie: {{aged_cookie}}
HTTP 200

GET {{base}}/api/v1/dev/session/{{aged_token}}
HTTP 200
[Asserts]
jsonpath "$.exists" == true
jsonpath "$.expires_at" == "2027-01-10T00:00:00.000Z"
jsonpath "$.updated_at" == "2026-01-01T00:00:00.000Z"

POST {{base}}/api/v1/dev/user
Content-Type: application/json
{
  "id": "usr_expired",
  "name": "Expired Admin",
  "email": "expired@gizlet.test",
  "roles": ["admin"],
  "expiresAt": "2020-01-01T00:00:00.000Z",
  "updatedAt": "2019-12-01T00:00:00.000Z"
}
HTTP 201
[Captures]
expired_cookie: jsonpath "$.cookie"
expired_token: jsonpath "$.session_token"

GET {{base}}/api/v1/session
Cookie: {{expired_cookie}}
HTTP 401

GET {{base}}/api/v1/dev/session/{{expired_token}}
HTTP 200
[Asserts]
jsonpath "$.exists" == true
jsonpath "$.expires_at" == "2020-01-01T00:00:00.000Z"

# 8. Sign-out deletes session and writes audit log WITHOUT leaking token
POST {{base}}/api/v1/auth/sign-out
Cookie: {{aged_cookie}}
Origin: {{origin}}
Content-Type: application/json
{}
HTTP 200
[Asserts]
jsonpath "$.ok" == true

GET {{base}}/api/v1/dev/session/{{aged_token}}
HTTP 200
[Asserts]
jsonpath "$.exists" == false

GET {{base}}/api/v1/audit-logs?action=auth.sign_out
Authorization: Bearer {{admin_token}}
HTTP 200
[Asserts]
jsonpath "$.logs[0].action" == "auth.sign_out"
jsonpath "$.logs[0].target_type" == "session"
jsonpath "$.logs[0].target_id" == "{{aged_session_id}}"
jsonpath "$.logs[0].after.revoked" == true
body not contains "{{aged_token}}"

