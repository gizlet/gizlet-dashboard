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
header "access-control-allow-origin" not exists
header "x-robots-tag" == "noindex, nofollow"
header "x-frame-options" not exists
body contains "data-preview=\"{{origin}}\""
body contains "data-site="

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
jsonpath "$.is_bootstrap_admin" == false
jsonpath "$.abilities.users" == true
jsonpath "$.abilities.manage_admins" == true

# DB Admin cookie session succeeds (not a bootstrap admin)
GET {{base}}/api/v1/session
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.actor_type" == "session"
jsonpath "$.user.email" == "alice@gizlet.test"
jsonpath "$.is_bootstrap_admin" == false
jsonpath "$.abilities.ops_health" == true
jsonpath "$.abilities.manage_admins" == false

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

# Awesome toggle auth, CSRF, and RBAC (requires curator; rejects unauth, member, publish scope, editor, bad Origin/CT)
PUT {{base}}/api/v1/gizlets/github.com/gizlet/overeaten/awesome
HTTP 401
[Asserts]
jsonpath "$.error.code" == "unauthorized"

DELETE {{base}}/api/v1/gizlets/github.com/gizlet/overeaten/awesome
HTTP 401
[Asserts]
jsonpath "$.error.code" == "unauthorized"

PUT {{base}}/api/v1/gizlets/github.com/gizlet/overeaten/awesome
Authorization: Bearer {{member_bearer}}
HTTP 403
[Asserts]
jsonpath "$.error.code" == "not_staff"

DELETE {{base}}/api/v1/gizlets/github.com/gizlet/overeaten/awesome
Authorization: Bearer {{member_bearer}}
HTTP 403
[Asserts]
jsonpath "$.error.code" == "not_staff"

PUT {{base}}/api/v1/gizlets/github.com/gizlet/overeaten/awesome
Authorization: Bearer {{publish_bearer}}
HTTP 403
[Asserts]
jsonpath "$.error.code" == "scope"

PUT {{base}}/api/v1/gizlets/github.com/gizlet/overeaten/awesome
Authorization: Bearer {{editor_bearer}}
HTTP 403
[Asserts]
jsonpath "$.error.code" == "not_curator"

DELETE {{base}}/api/v1/gizlets/github.com/gizlet/overeaten/awesome
Authorization: Bearer {{editor_bearer}}
HTTP 403
[Asserts]
jsonpath "$.error.code" == "not_curator"

PUT {{base}}/api/v1/gizlets/github.com/gizlet/overeaten/awesome
Cookie: {{curator_cookie}}
Origin: null
Content-Type: application/json
{}
HTTP 403
[Asserts]
jsonpath "$.error.code" == "invalid_origin"

DELETE {{base}}/api/v1/gizlets/github.com/gizlet/overeaten/awesome
Cookie: {{curator_cookie}}
HTTP 403
[Asserts]
jsonpath "$.error.code" == "invalid_origin"

PUT {{base}}/api/v1/gizlets/github.com/gizlet/overeaten/awesome
Cookie: {{curator_cookie}}
Origin: https://evil.example
Content-Type: application/json
{}
HTTP 403
[Asserts]
jsonpath "$.error.code" == "invalid_origin"

PUT {{base}}/api/v1/gizlets/github.com/gizlet/overeaten/awesome
Cookie: {{curator_cookie}}
Origin: {{origin}}
Content-Type: text/plain
{}
HTTP 400
[Asserts]
jsonpath "$.error.code" == "bad_request"

# Curator CAN toggle awesome on and back off with valid cookie + Origin + JSON Content-Type
PUT {{base}}/api/v1/gizlets/github.com/gizlet/overeaten/awesome
Cookie: {{curator_cookie}}
Origin: {{origin}}
Content-Type: application/json
{}
HTTP 200
[Asserts]
jsonpath "$.gizlet.awesome" == true

DELETE {{base}}/api/v1/gizlets/github.com/gizlet/overeaten/awesome
Cookie: {{curator_cookie}}
Origin: {{origin}}
Content-Type: application/json
{}
HTTP 200
[Asserts]
jsonpath "$.gizlet.awesome" == false

# Hero toggle auth, CSRF, and RBAC (requires curator; rejects unauth, member, publish scope, editor, bad Origin/CT)
PUT {{base}}/api/v1/gizlets/github.com/gizlet/overeaten/hero
HTTP 401
[Asserts]
jsonpath "$.error.code" == "unauthorized"

DELETE {{base}}/api/v1/gizlets/github.com/gizlet/overeaten/hero
HTTP 401
[Asserts]
jsonpath "$.error.code" == "unauthorized"

PUT {{base}}/api/v1/gizlets/github.com/gizlet/overeaten/hero
Authorization: Bearer {{member_bearer}}
HTTP 403
[Asserts]
jsonpath "$.error.code" == "not_staff"

PUT {{base}}/api/v1/gizlets/github.com/gizlet/overeaten/hero
Authorization: Bearer {{publish_bearer}}
HTTP 403
[Asserts]
jsonpath "$.error.code" == "scope"

PUT {{base}}/api/v1/gizlets/github.com/gizlet/overeaten/hero
Authorization: Bearer {{editor_bearer}}
HTTP 403
[Asserts]
jsonpath "$.error.code" == "not_curator"

DELETE {{base}}/api/v1/gizlets/github.com/gizlet/overeaten/hero
Authorization: Bearer {{editor_bearer}}
HTTP 403
[Asserts]
jsonpath "$.error.code" == "not_curator"

PUT {{base}}/api/v1/gizlets/github.com/gizlet/overeaten/hero
Cookie: {{curator_cookie}}
Origin: null
Content-Type: application/json
{}
HTTP 403
[Asserts]
jsonpath "$.error.code" == "invalid_origin"

DELETE {{base}}/api/v1/gizlets/github.com/gizlet/overeaten/hero
Cookie: {{curator_cookie}}
HTTP 403
[Asserts]
jsonpath "$.error.code" == "invalid_origin"

PUT {{base}}/api/v1/gizlets/github.com/gizlet/overeaten/hero
Cookie: {{curator_cookie}}
Origin: {{origin}}
Content-Type: text/plain
{}
HTTP 400
[Asserts]
jsonpath "$.error.code" == "bad_request"

PUT {{base}}/api/v1/gizlets/github.com/gizlet/overeaten/hero
Cookie: {{curator_cookie}}
Origin: {{origin}}
Content-Type: application/json
{}
HTTP 200
[Asserts]
jsonpath "$.gizlet.hero" == true

DELETE {{base}}/api/v1/gizlets/github.com/gizlet/overeaten/hero
Cookie: {{curator_cookie}}
Origin: {{origin}}
Content-Type: application/json
{}
HTTP 200
[Asserts]
jsonpath "$.gizlet.hero" == false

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

# 6. Admin Role Tiered Governance & Live Role Revocation
# Invalid role name returns 400
PUT {{base}}/api/v1/staff/members/usr_member/roles/superadmin
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{}
HTTP 400
[Asserts]
jsonpath "$.error.code" == "bad_request"

# DB admin cannot grant or revoke admin role via web endpoint (403 bootstrap_admin_required)
PUT {{base}}/api/v1/staff/members/usr_member/roles/admin
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{}
HTTP 403
[Asserts]
jsonpath "$.error.code" == "bootstrap_admin_required"

DELETE {{base}}/api/v1/staff/members/usr_admin2/roles/admin
Cookie: {{admin_cookie}}
Origin: {{origin}}
HTTP 403
[Asserts]
jsonpath "$.error.code" == "bootstrap_admin_required"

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

# 9. BOOTSTRAP_ADMINS Two-Layer Governance (id:, verified email:, unverified email rejection, web admin grant/revoke, lock protection)
# Provision Bootstrap Admin by id: with EMPTY staffRole table
POST {{base}}/api/v1/dev/user
Content-Type: application/json
{
  "id": "usr_boot_id",
  "name": "Boot By ID",
  "email": "boot-id@gizlet.test",
  "emailVerified": false,
  "roles": [],
  "apiKeyScopes": ["account"]
}
HTTP 201
[Captures]
boot_id_cookie: jsonpath "$.cookie"
boot_id_bearer: jsonpath "$.session_token"
boot_id_api_key: jsonpath "$.api_key"

# Provision Bootstrap Admin by verified email: (case-insensitive) with EMPTY staffRole
POST {{base}}/api/v1/dev/user
Content-Type: application/json
{
  "id": "usr_boot_email",
  "name": "Boot By Email",
  "email": "BOOT-EMAIL@GIZLET.TEST",
  "emailVerified": true,
  "roles": []
}
HTTP 201
[Captures]
boot_email_bearer: jsonpath "$.session_token"

# Provision unverified user whose email matches BOOTSTRAP_ADMINS email: -> MUST NOT get admin
POST {{base}}/api/v1/dev/user
Content-Type: application/json
{
  "id": "usr_unverified_boot",
  "name": "Unverified Email Spoof",
  "email": "unverified-boot@gizlet.test",
  "emailVerified": false,
  "roles": []
}
HTTP 201
[Captures]
unverified_boot_bearer: jsonpath "$.session_token"

# Provision Bootstrap Admin with gizlet-publish session & publish-only API key -> still rejected by scope checks
POST {{base}}/api/v1/dev/user
Content-Type: application/json
{
  "id": "usr_boot_pub",
  "name": "Boot Publish Scoped",
  "email": "boot-pub@gizlet.test",
  "roles": [],
  "clientId": "gizlet-publish",
  "apiKeyScopes": ["publish"]
}
HTTP 201
[Captures]
boot_pub_bearer: jsonpath "$.session_token"
boot_pub_api_key: jsonpath "$.api_key"

# Bootstrap Admin (id:) works via cookie with zero DB rows
GET {{base}}/api/v1/session
Cookie: {{boot_id_cookie}}
HTTP 200
[Asserts]
jsonpath "$.actor_type" == "session"
jsonpath "$.roles" count == 1
jsonpath "$.roles[0]" == "admin"
jsonpath "$.is_bootstrap_admin" == true
jsonpath "$.abilities.users" == true
jsonpath "$.abilities.manage_admins" == true

# Bootstrap Admin (id:) works via account-scoped personal API key
GET {{base}}/api/v1/session
Authorization: Bearer {{boot_id_api_key}}
HTTP 200
[Asserts]
jsonpath "$.actor_type" == "api_key"
jsonpath "$.roles[0]" == "admin"
jsonpath "$.is_bootstrap_admin" == true
jsonpath "$.abilities.manage_admins" == true

# Bootstrap Admin (verified email:, uppercase) works with zero DB rows
GET {{base}}/api/v1/session
Authorization: Bearer {{boot_email_bearer}}
HTTP 200
[Asserts]
jsonpath "$.roles[0]" == "admin"
jsonpath "$.is_bootstrap_admin" == true
jsonpath "$.abilities.manage_admins" == true

# Unverified email matching BOOTSTRAP_ADMINS email: is REJECTED (403 not_staff)
GET {{base}}/api/v1/session
Authorization: Bearer {{unverified_boot_bearer}}
HTTP 403
[Asserts]
jsonpath "$.error.code" == "not_staff"

# Bootstrap Admin still cannot bypass gizlet-publish session or unscoped API key restrictions
GET {{base}}/api/v1/session
Authorization: Bearer {{boot_pub_bearer}}
HTTP 403
[Asserts]
jsonpath "$.error.code" == "scope"

GET {{base}}/api/v1/session
Authorization: Bearer {{boot_pub_api_key}}
HTTP 401

# GET /api/v1/users reports roles, db_roles, is_bootstrap_admin accurately
GET {{base}}/api/v1/users?q=usr_boot_id
Cookie: {{boot_id_cookie}}
HTTP 200
[Asserts]
jsonpath "$.users[0].id" == "usr_boot_id"
jsonpath "$.users[0].roles[0]" == "admin"
jsonpath "$.users[0].db_roles" count == 0
jsonpath "$.users[0].is_bootstrap_admin" == true

GET {{base}}/api/v1/users?q=usr_unverified_boot
Cookie: {{boot_id_cookie}}
HTTP 200
[Asserts]
jsonpath "$.users[0].id" == "usr_unverified_boot"
jsonpath "$.users[0].email_verified" == false
jsonpath "$.users[0].roles" count == 0
jsonpath "$.users[0].is_bootstrap_admin" == false

# GET /api/v1/staff/members includes BOOTSTRAP_ADMINS sorted first and excludes unverified email match
GET {{base}}/api/v1/staff/members
Cookie: {{boot_id_cookie}}
HTTP 200
[Asserts]
jsonpath "$.members[0].is_bootstrap_admin" == true
jsonpath "$.members[0].roles" contains "admin"
body contains "usr_boot_id"
body contains "usr_boot_email"
body not contains "usr_unverified_boot"

# Bootstrap Admin CAN grant database admin role to a regular user via web endpoint
PUT {{base}}/api/v1/staff/members/usr_member/roles/admin
Cookie: {{boot_id_cookie}}
Origin: {{origin}}
Content-Type: application/json
{}
HTTP 200
[Asserts]
jsonpath "$.user.roles" contains "admin"
jsonpath "$.user.db_roles" contains "admin"
jsonpath "$.user.is_bootstrap_admin" == false

# Newly promoted DB Admin immediately accesses admin endpoints, but manage_admins is false
GET {{base}}/api/v1/session
Authorization: Bearer {{member_bearer}}
HTTP 200
[Asserts]
jsonpath "$.roles[0]" == "admin"
jsonpath "$.is_bootstrap_admin" == false
jsonpath "$.abilities.users" == true
jsonpath "$.abilities.manage_admins" == false

GET {{base}}/api/v1/users?q=usr_member
Authorization: Bearer {{member_bearer}}
HTTP 200
[Asserts]
jsonpath "$.users[0].roles[0]" == "admin"
jsonpath "$.users[0].db_roles[0]" == "admin"
jsonpath "$.users[0].is_bootstrap_admin" == false

# Promoted DB Admin CANNOT grant or revoke admin on others
PUT {{base}}/api/v1/staff/members/usr_editor/roles/admin
Authorization: Bearer {{member_bearer}}
Content-Type: application/json
{}
HTTP 403
[Asserts]
jsonpath "$.error.code" == "bootstrap_admin_required"

DELETE {{base}}/api/v1/staff/members/usr_admin2/roles/admin
Authorization: Bearer {{member_bearer}}
HTTP 403
[Asserts]
jsonpath "$.error.code" == "bootstrap_admin_required"

# Verify immutable audit log recorded role.grant with before/after roles
GET {{base}}/api/v1/audit-logs?action=role.grant&target_id=usr_member
Cookie: {{boot_id_cookie}}
HTTP 200
[Asserts]
jsonpath "$.logs[0].actor_user_id" == "usr_boot_id"
jsonpath "$.logs[0].action" == "role.grant"
jsonpath "$.logs[0].before.roles" count == 0
jsonpath "$.logs[0].after.roles[0]" == "admin"

# Bootstrap Admin CAN revoke database admin role from usr_member and revocation takes effect immediately
DELETE {{base}}/api/v1/staff/members/usr_member/roles/admin
Cookie: {{boot_id_cookie}}
Origin: {{origin}}
HTTP 200
[Asserts]
jsonpath "$.user.roles" count == 0
jsonpath "$.user.db_roles" count == 0

GET {{base}}/api/v1/session
Authorization: Bearer {{member_bearer}}
HTTP 403
[Asserts]
jsonpath "$.error.code" == "not_staff"

GET {{base}}/api/v1/audit-logs?action=role.revoke&target_id=usr_member
Cookie: {{boot_id_cookie}}
HTTP 200
[Asserts]
jsonpath "$.logs[0].actor_user_id" == "usr_boot_id"
jsonpath "$.logs[0].action" == "role.revoke"
jsonpath "$.logs[0].before.roles[0]" == "admin"
jsonpath "$.logs[0].after.roles" count == 0

# Bootstrap Admin CANNOT grant or revoke admin on self or another Bootstrap Admin (409 protected_bootstrap_admin)
DELETE {{base}}/api/v1/staff/members/usr_boot_id/roles/admin
Cookie: {{boot_id_cookie}}
Origin: {{origin}}
HTTP 409
[Asserts]
jsonpath "$.error.code" == "protected_bootstrap_admin"

PUT {{base}}/api/v1/staff/members/usr_boot_id/roles/admin
Cookie: {{boot_id_cookie}}
Origin: {{origin}}
Content-Type: application/json
{}
HTTP 409
[Asserts]
jsonpath "$.error.code" == "protected_bootstrap_admin"

DELETE {{base}}/api/v1/staff/members/usr_boot_email/roles/admin
Cookie: {{boot_id_cookie}}
Origin: {{origin}}
HTTP 409
[Asserts]
jsonpath "$.error.code" == "protected_bootstrap_admin"

# Editor/curator toggles on Bootstrap Admin or DB Admin still return 409 is_admin
PUT {{base}}/api/v1/staff/members/usr_boot_email/roles/editor
Cookie: {{boot_id_cookie}}
Origin: {{origin}}
Content-Type: application/json
{}
HTTP 409
[Asserts]
jsonpath "$.error.code" == "is_admin"

PUT {{base}}/api/v1/staff/members/usr_admin2/roles/curator
Cookie: {{boot_id_cookie}}
Origin: {{origin}}
Content-Type: application/json
{}
HTTP 409
[Asserts]
jsonpath "$.error.code" == "is_admin"

# ADMIN_TOKEN CLI cannot revoke or modify admin on Bootstrap Admin (409 protected_bootstrap_admin)
DELETE {{base}}/api/v1/admin/users/usr_boot_id/roles/admin
Authorization: Bearer {{admin_token}}
HTTP 409
[Asserts]
jsonpath "$.error.code" == "protected_bootstrap_admin"

PUT {{base}}/api/v1/admin/users/usr_boot_id/roles/admin
Authorization: Bearer {{admin_token}}
HTTP 409
[Asserts]
jsonpath "$.error.code" == "protected_bootstrap_admin"

DELETE {{base}}/api/v1/staff/members/usr_boot_id/roles/admin
Authorization: Bearer {{admin_token}}
HTTP 409
[Asserts]
jsonpath "$.error.code" == "protected_bootstrap_admin"

# ADMIN_TOKEN CAN grant and revoke admin on non-bootstrap users via /api/v1/staff/members too
PUT {{base}}/api/v1/staff/members/usr_member/roles/admin
Authorization: Bearer {{admin_token}}
Content-Type: application/json
{}
HTTP 200
[Asserts]
jsonpath "$.user.roles[0]" == "admin"

DELETE {{base}}/api/v1/staff/members/usr_member/roles/admin
Authorization: Bearer {{admin_token}}
HTTP 200
[Asserts]
jsonpath "$.user.roles" count == 0

# --- HTTP Analytics RBAC & API ---

# Session advertises analytics ability only for admins
GET {{base}}/api/v1/session
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.abilities.analytics" == true

GET {{base}}/api/v1/session
Cookie: {{curator_cookie}}
HTTP 200
[Asserts]
jsonpath "$.abilities.analytics" == false

# Non-admin staff (editor/curator) receive 403 on analytics endpoints
GET {{base}}/api/v1/analytics/summary
Cookie: {{curator_cookie}}
HTTP 403
[Asserts]
jsonpath "$.error.code" == "not_admin"

GET {{base}}/api/v1/analytics/geo
Cookie: {{editor_cookie}}
HTTP 403
[Asserts]
jsonpath "$.error.code" == "not_admin"

GET {{base}}/api/v1/analytics/funnels
Cookie: {{curator_cookie}}
HTTP 403
[Asserts]
jsonpath "$.error.code" == "not_admin"

GET {{base}}/api/v1/analytics/funnels
Cookie: {{editor_cookie}}
HTTP 403
[Asserts]
jsonpath "$.error.code" == "not_admin"

# Admin can query install & real/unregistered user funnels
GET {{base}}/api/v1/analytics/funnels?range=7d&site=all&exclude_staff=1
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
header "Cache-Control" == "no-store"
jsonpath "$.configured" == true
jsonpath "$.exclude_staff" == true
jsonpath "$.install_funnel.intent.install_page_ips" == 14
jsonpath "$.install_funnel.intent.direct_download_ips" == 8
jsonpath "$.install_funnel.client_reach.handheld_devices" == 4
jsonpath "$.install_funnel.unique_users_estimate.recommended" >= 1
jsonpath "$.install_funnel.unique_users_estimate.low" <= 10
jsonpath "$.user_funnel.purity.real_ips" == 25
jsonpath "$.user_funnel.purity.total_ips" == 34
jsonpath "$.user_funnel.stages.unregistered_product_users" >= 1
jsonpath "$.parameters.ip_drift.overall" >= 1
jsonpath "$.parameters.low_cardinality_ip_max" == 5
jsonpath "$.daily_trend" count >= 2

# Admin can query summary, agents, geo (with IP drill-down), routes, and overview HTTP summary
GET {{base}}/api/v1/analytics/summary?range=7d&site=all
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
header "Cache-Control" == "no-store"
jsonpath "$.configured" == true
jsonpath "$.totals.requests" == 120
jsonpath "$.totals.active_handhelds" == 12
jsonpath "$.totals.desktop_windows" == 6
jsonpath "$.totals.desktop_macos" == 4

GET {{base}}/api/v1/analytics/agents?range=7d
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.handheld_models[0].device_model" == "R36MAX2 1024x768"
jsonpath "$.top_user_agents[0].category" == "gizlet_os"

GET {{base}}/api/v1/analytics/geo?range=7d&country=CN&ip=113.87.1.1
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.countries[0].country" == "CN"
jsonpath "$.ip_detail[0].route_group" == "api.os_latest"

# Invalid IP or country filters are rejected with 400
GET {{base}}/api/v1/analytics/geo?ip=not-an-ip'OR'1=1
Cookie: {{admin_cookie}}
HTTP 400
[Asserts]
jsonpath "$.error.code" == "bad_request"

GET {{base}}/api/v1/analytics/geo?country=INVALID
Cookie: {{admin_cookie}}
HTTP 400
[Asserts]
jsonpath "$.error.code" == "bad_request"

GET {{base}}/api/v1/analytics/routes?range=7d&category=gizlet_os
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.routes[0].route_group" == "api.os_latest"
jsonpath "$.top_targets[0].target_key" == "github.com/gizlet/overeaten"

GET {{base}}/api/v1/overview?range=7d
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.accounts.active_devices_by_client.os" >= 0
jsonpath "$.http_activity.configured" == true
jsonpath "$.http_activity.requests_7d" == 120
jsonpath "$.registrations" count == 7
jsonpath "$.registrations[6].users" >= 1
jsonpath "$.publishes" count == 7
jsonpath "$.publishes[*].new_apps" contains 5
jsonpath "$.publishes[*].releases" contains 4
jsonpath "$.publishes[*].releases" contains 1

# Overview RBAC: curator sees app publishes but NEVER user registrations; editor sees neither
GET {{base}}/api/v1/overview?range=7d
Cookie: {{curator_cookie}}
HTTP 200
[Asserts]
jsonpath "$.registrations" == null
jsonpath "$.publishes" count == 7
jsonpath "$.publishes[*].new_apps" contains 5

GET {{base}}/api/v1/overview?range=7d
Cookie: {{editor_cookie}}
HTTP 200
[Asserts]
jsonpath "$.registrations" == null
jsonpath "$.publishes" == null




