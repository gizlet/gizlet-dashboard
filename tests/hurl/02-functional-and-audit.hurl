# 02: Functional end-to-end flows across all 8 console domains + immutable audit trail

# Provision users (idempotent upsert)
POST {{base}}/api/v1/dev/user
Content-Type: application/json
{"id":"usr_admin","name":"Alice Admin","email":"alice@gizlet.test","handle":"alice","roles":["admin"]}
HTTP 201
[Captures]
admin_cookie: jsonpath "$.cookie"

POST {{base}}/api/v1/dev/user
Content-Type: application/json
{"id":"usr_editor","name":"Eve Editor","email":"eve@gizlet.test","roles":["editor"]}
HTTP 201
[Captures]
editor_bearer: jsonpath "$.session_token"

# 1. Overview
GET {{base}}/api/v1/overview?range=7d
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.gizlets.total" >= 6
jsonpath "$.blog.total" >= 1
jsonpath "$.probes" count == 3
jsonpath "$.probes[0].host" == "gizlet.io"
jsonpath "$.probes[0].uptime_pct" == 100
jsonpath "$.probes[1].host" == "gizlet.cc"
jsonpath "$.probes[1].uptime_pct" == 100
jsonpath "$.probes[2].host" == "gizlet.cc#ip"
jsonpath "$.probes[2].uptime_pct" == 100
jsonpath "$.awaiting[0].names['zh-CN']" == "口袋像素合成器"
jsonpath "$.awaiting[0].shelf" == "app"
jsonpath "$.registrations" count == 7
jsonpath "$.publishes" count == 7
jsonpath "$.publishes[*].new_apps" contains 5
jsonpath "$.publishes[*].releases" contains 4
jsonpath "$.publishes[*].releases" contains 1

GET {{base}}/api/v1/overview?range=30d
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.range" == "30d"
jsonpath "$.trend" count == 30
jsonpath "$.registrations" count == 30
jsonpath "$.publishes" count == 30

# 2. Gizlets, Marks, Visibility, Operator Notes & Store Featured
GET {{base}}/api/v1/gizlets?q=overeaten
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.gizlets[0].repo" == "github.com/gizlet/overeaten"
jsonpath "$.gizlets[0].names['zh-CN']" == "自助大胃王"
jsonpath "$.gizlets[0].awesome" == false

# Searching by localized Chinese name matches values in g.names without matching locale keys
GET {{base}}/api/v1/gizlets?q=%E5%A4%A7%E8%83%83%E7%8E%8B
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.gizlets" count == 1
jsonpath "$.gizlets[0].repo" == "github.com/gizlet/overeaten"

GET {{base}}/api/v1/gizlets?q=zh-CN
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.gizlets" count == 0

GET {{base}}/api/v1/gizlets/github.com/gizlet/overeaten
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.gizlet.name" == "Overeaten"
jsonpath "$.gizlet.names['zh-CN']" == "自助大胃王"
jsonpath "$.gizlet.awesome" == false
jsonpath "$.releases" count >= 1

POST {{base}}/api/v1/gizlets/gizlet.io/kuro/pixel-synth/visibility
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{"visibility":"listed"}
HTTP 200
[Asserts]
jsonpath "$.gizlet.visibility" == "listed"
jsonpath "$.gizlet.locked" == true

POST {{base}}/api/v1/notes
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{"target_type":"gizlet","target_id":"gizlet.io/kuro/pixel-synth","body":"Verified on R36S hardware"}
HTTP 201
[Captures]
note_id: jsonpath "$.note.id"

GET {{base}}/api/v1/notes?target_type=gizlet&target_id=gizlet.io/kuro/pixel-synth
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.notes[0].body" == "Verified on R36S hardware"

DELETE {{base}}/api/v1/notes/{{note_id}}
Cookie: {{admin_cookie}}
Origin: {{origin}}
HTTP 204

# Awesome toggle (GitHub + hosted keys), runtime/not-found errors, filtering, and Store Featured sync
PUT {{base}}/api/v1/gizlets/github.com/gizlet/overeaten/awesome
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{}
HTTP 200
[Asserts]
jsonpath "$.gizlet.awesome" == true
jsonpath "$.gizlet.marks" count == 1
jsonpath "$.gizlet.marks[0]" == "scanned"
jsonpath "$.gizlet.score" == 92
jsonpath "$.gizlet.flame" == 4820

PUT {{base}}/api/v1/gizlets/gizlet.io/kuro/pixel-synth/awesome
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{}
HTTP 200
[Asserts]
jsonpath "$.gizlet.awesome" == true

# Idempotent repeat PUT succeeds
PUT {{base}}/api/v1/gizlets/gizlet.io/kuro/pixel-synth/awesome
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{}
HTTP 200
[Asserts]
jsonpath "$.gizlet.awesome" == true

# Runtime gizlets are rejected with 400; missing gizlets return 404
PUT {{base}}/api/v1/gizlets/github.com/gizlet/runtime-godot4/awesome
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{}
HTTP 400
[Asserts]
jsonpath "$.error.code" == "bad_request"

DELETE {{base}}/api/v1/gizlets/github.com/gizlet/runtime-godot4/awesome
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{}
HTTP 400
[Asserts]
jsonpath "$.error.code" == "bad_request"

PUT {{base}}/api/v1/gizlets/github.com/gizlet/does-not-exist/awesome
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{}
HTTP 404
[Asserts]
jsonpath "$.error.code" == "not_found"

GET {{base}}/api/v1/gizlets?awesome=1
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.gizlets" count == 2
jsonpath "$.gizlets[*].repo" contains "github.com/gizlet/overeaten"
jsonpath "$.gizlets[*].repo" contains "gizlet.io/kuro/pixel-synth"

GET {{base}}/api/v1/gizlets?awesome=0
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.gizlets" count == 4
jsonpath "$.gizlets[*].repo" contains "github.com/momo-dev/gba-companion"
jsonpath "$.gizlets[*].repo" contains "github.com/gizlet/runtime-godot4"
jsonpath "$.gizlets[*].repo" contains "github.com/gizlet/shelf-launcher"

# Shelf filtering (launcher, app), retired installer rejection, legacy portmaster readability & permissions
GET {{base}}/api/v1/gizlets?shelf=installer
Cookie: {{admin_cookie}}
HTTP 400
[Asserts]
jsonpath "$.error.code" == "bad_request"

GET {{base}}/api/v1/gizlets?shelf=launcher
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.gizlets" count == 1
jsonpath "$.gizlets[0].repo" == "github.com/gizlet/shelf-launcher"
jsonpath "$.gizlets[0].shelf" == "launcher"
jsonpath "$.gizlets[0].subcategories[0]" == "launcher"
jsonpath "$.gizlets[0].permissions" contains "assets.scan"
jsonpath "$.gizlets[0].permissions" contains "store.install"

GET {{base}}/api/v1/gizlets?shelf=app
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.gizlets" count == 1
jsonpath "$.gizlets[0].repo" == "gizlet.io/kuro/pixel-synth"

GET {{base}}/api/v1/gizlets?platform=portmaster
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.gizlets" count == 1
jsonpath "$.gizlets[0].repo" == "github.com/retro-fan/pm-classic"
jsonpath "$.gizlets[0].platform" == "portmaster"

GET {{base}}/api/v1/gizlets?shelf=invalid
Cookie: {{admin_cookie}}
HTTP 400
[Asserts]
jsonpath "$.error.code" == "bad_request"

PUT {{base}}/api/v1/gizlets/github.com/gizlet/shelf-launcher/awesome
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{}
HTTP 200
[Asserts]
jsonpath "$.gizlet.awesome" == true
jsonpath "$.gizlet.shelf" == "launcher"

GET {{base}}/api/v1/featured?shelf=launcher
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.shelf" == "launcher"
jsonpath "$.gizlets" count == 1
jsonpath "$.gizlets[0].repo" == "github.com/gizlet/shelf-launcher"
jsonpath "$.awesome" count == 1
jsonpath "$.awesome[0].repo" == "github.com/gizlet/shelf-launcher"
jsonpath "$.awesome_by_shelf.launcher" == 1
jsonpath "$.awesome_by_shelf.game" == 1
jsonpath "$.awesome_by_shelf.app" == 1
jsonpath "$.awesome_by_shelf.installer" not exists

GET {{base}}/api/v1/featured?shelf=installer
Cookie: {{admin_cookie}}
HTTP 400
[Asserts]
jsonpath "$.error.code" == "bad_request"

GET {{base}}/api/v1/featured?shelf=bogus
Cookie: {{admin_cookie}}
HTTP 400
[Asserts]
jsonpath "$.error.code" == "bad_request"

DELETE {{base}}/api/v1/gizlets/github.com/gizlet/shelf-launcher/awesome
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{}
HTTP 200
[Asserts]
jsonpath "$.gizlet.awesome" == false

# Store Featured returns listed gizlets in unified default rank order plus curated awesome list
GET {{base}}/api/v1/featured
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.mode" == "default"
jsonpath "$.gizlets" count == 3
jsonpath "$.gizlets[0].repo" == "github.com/gizlet/overeaten"
jsonpath "$.gizlets[0].awesome" == true
jsonpath "$.gizlets[0].names['zh-CN']" == "自助大胃王"
jsonpath "$.gizlets[0].rank_score" > 0
jsonpath "$.gizlets[*].repo" contains "gizlet.io/kuro/pixel-synth"
jsonpath "$.gizlets[*].repo" contains "github.com/gizlet/shelf-launcher"
jsonpath "$.awesome" count == 2
jsonpath "$.awesome[0].repo" == "github.com/gizlet/overeaten"
jsonpath "$.awesome[1].repo" == "gizlet.io/kuro/pixel-synth"

DELETE {{base}}/api/v1/gizlets/github.com/gizlet/overeaten/awesome
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{}
HTTP 200
[Asserts]
jsonpath "$.gizlet.awesome" == false
jsonpath "$.gizlet.marks" count == 1
jsonpath "$.gizlet.marks[0]" == "scanned"
jsonpath "$.gizlet.score" == 92

DELETE {{base}}/api/v1/gizlets/gizlet.io/kuro/pixel-synth/awesome
Cookie: {{admin_cookie}}
Origin: {{origin}}
HTTP 200
[Asserts]
jsonpath "$.gizlet.awesome" == false

GET {{base}}/api/v1/gizlets?awesome=1
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.gizlets" count == 0

GET {{base}}/api/v1/featured
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.awesome" count == 0
jsonpath "$.hero" count == 0
jsonpath "$.gizlets" count == 3
jsonpath "$.gizlets[0].awesome" == false
jsonpath "$.gizlets[0].hero" == false

# Hero toggle (GitHub + hosted keys), independence from awesome, runtime/not-found errors, filtering, and featured sync
PUT {{base}}/api/v1/gizlets/github.com/gizlet/overeaten/hero
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{}
HTTP 200
[Asserts]
jsonpath "$.gizlet.hero" == true
jsonpath "$.gizlet.awesome" == false
jsonpath "$.gizlet.marks" count == 1
jsonpath "$.gizlet.score" == 92
jsonpath "$.gizlet.flame" == 4820

PUT {{base}}/api/v1/gizlets/gizlet.io/kuro/pixel-synth/hero
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{}
HTTP 200
[Asserts]
jsonpath "$.gizlet.hero" == true

PUT {{base}}/api/v1/gizlets/github.com/gizlet/runtime-godot4/hero
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{}
HTTP 400
[Asserts]
jsonpath "$.error.code" == "bad_request"

DELETE {{base}}/api/v1/gizlets/github.com/gizlet/runtime-godot4/hero
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{}
HTTP 400
[Asserts]
jsonpath "$.error.code" == "bad_request"

PUT {{base}}/api/v1/gizlets/github.com/gizlet/does-not-exist/hero
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{}
HTTP 404
[Asserts]
jsonpath "$.error.code" == "not_found"

GET {{base}}/api/v1/gizlets?hero=1
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.gizlets" count == 2
jsonpath "$.gizlets[*].repo" contains "github.com/gizlet/overeaten"
jsonpath "$.gizlets[*].repo" contains "gizlet.io/kuro/pixel-synth"

GET {{base}}/api/v1/gizlets?hero=0
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.gizlets" count == 4
jsonpath "$.gizlets[*].repo" contains "github.com/momo-dev/gba-companion"
jsonpath "$.gizlets[*].repo" contains "github.com/gizlet/runtime-godot4"

GET {{base}}/api/v1/featured
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.hero" count == 2
jsonpath "$.hero[0].repo" == "github.com/gizlet/overeaten"
jsonpath "$.hero[1].repo" == "gizlet.io/kuro/pixel-synth"
jsonpath "$.awesome" count == 0

DELETE {{base}}/api/v1/gizlets/github.com/gizlet/overeaten/hero
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{}
HTTP 200
[Asserts]
jsonpath "$.gizlet.hero" == false

DELETE {{base}}/api/v1/gizlets/gizlet.io/kuro/pixel-synth/hero
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{}
HTTP 200
[Asserts]
jsonpath "$.gizlet.hero" == false

GET {{base}}/api/v1/featured
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.hero" count == 0

# 3. Releases & Malware Scan Override
GET {{base}}/api/v1/releases?stuck=1
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.releases[0].stuck" == true

# Stale revision scan report returns 409 without side effects
POST {{base}}/api/v1/gizlets/gizlet.io/kuro/pixel-synth/releases/v0.3.0/scan
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{"result":"infected","revision":1,"engine":"ClamAV","note":"Stale scan"}
HTTP 409
[Asserts]
jsonpath "$.error.code" == "revision_changed"

POST {{base}}/api/v1/gizlets/gizlet.io/kuro/pixel-synth/releases/v0.3.0/scan
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{"result":"clean","engine":"ClamAV","note":"Verified clean"}
HTTP 200
[Asserts]
jsonpath "$.scan.result" == "clean"

POST {{base}}/api/v1/gizlets/gizlet.io/kuro/pixel-synth/releases/v0.3.0/scan
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{"result":"infected","engine":"ClamAV","note":"Test EICAR quarantine"}
HTTP 200
[Asserts]
jsonpath "$.scan.result" == "infected"
jsonpath "$.quarantined_count" >= 1

# Requeueing a previously scanned release clears scan & scan_report and bumps revision
POST {{base}}/api/v1/gizlets/gizlet.io/kuro/pixel-synth/releases/v0.3.0/requeue
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{}
HTTP 200
[Asserts]
jsonpath "$.status" == "pending"
jsonpath "$.revision" == 3

GET {{base}}/api/v1/releases?scan=unscanned&q=pixel-synth
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.releases[0].tag" == "v0.3.0"
jsonpath "$.releases[0].scan" == null

# 4. Blog CMS 4-locale lifecycle (via editor bearer)
POST {{base}}/api/v1/blog/posts
Authorization: Bearer {{editor_bearer}}
Content-Type: application/json
{
  "slug": "launch-note-{{run}}",
  "title": "Launch Note",
  "summary": "Short summary",
  "body": "# Launch\n\n```html live\n<p>Interactive</p>\n```",
  "source_locale": "en",
  "category": "news",
  "format": "markdown",
  "tags": ["release"],
  "translations": {
    "zh-CN": {"title":"上线说明","summary":"简介","body":"# 上线"}
  }
}
HTTP 201
[Captures]
post_id: jsonpath "$.id"
[Asserts]
jsonpath "$.state" == "draft"
jsonpath "$.revision" == 1

# Optimistic lock update + stale revision 409 check
PUT {{base}}/api/v1/blog/posts/{{post_id}}
Authorization: Bearer {{editor_bearer}}
Content-Type: application/json
{
  "slug": "launch-note-{{run}}",
  "title": "Launch Note v2",
  "summary": "Short summary",
  "body": "# Launch v2",
  "source_locale": "en",
  "category": "news",
  "format": "markdown",
  "revision": 1
}
HTTP 200
[Asserts]
jsonpath "$.revision" == 2

PUT {{base}}/api/v1/blog/posts/{{post_id}}
Authorization: Bearer {{editor_bearer}}
Content-Type: application/json
{
  "slug": "launch-note-{{run}}",
  "title": "Stale write",
  "summary": "s",
  "body": "b",
  "source_locale": "en",
  "category": "news",
  "format": "markdown",
  "revision": 1
}
HTTP 409
[Asserts]
jsonpath "$.error.code" == "stale"

POST {{base}}/api/v1/blog/preview
Authorization: Bearer {{editor_bearer}}
Content-Type: application/json
{"body":"# Preview\n\n```html live\n<div>Hi</div>\n```","locale":"en"}
HTTP 200
[Asserts]
jsonpath "$.html" contains "/blog-frame/preview"
jsonpath "$.html" contains "data-live=\"1\""

POST {{base}}/api/v1/blog/posts/{{post_id}}/publish
Authorization: Bearer {{editor_bearer}}
Content-Type: application/json
{"revision":2}
HTTP 200
[Asserts]
jsonpath "$.state" == "published"

PUT {{base}}/api/v1/blog/featured
Authorization: Bearer {{editor_bearer}}
Content-Type: application/json
{"featured":[{{post_id}}]}
HTTP 200
[Asserts]
jsonpath "$.featured[0]" == {{post_id}}

POST {{base}}/api/v1/blog/posts/{{post_id}}/withdraw
Authorization: Bearer {{editor_bearer}}
Content-Type: application/json
{}
HTTP 200
[Asserts]
jsonpath "$.state" == "draft"

# Per-post write-once static assets: list, upload, duplicate 409, delete, tombstone 409, cookie+Origin upload, and audit trail
GET {{base}}/api/v1/blog/posts/{{post_id}}/assets
Authorization: Bearer {{editor_bearer}}
HTTP 200
[Asserts]
jsonpath "$.post_id" == {{post_id}}
jsonpath "$.used_bytes" == 0
jsonpath "$.limit_bytes" == 20971520
jsonpath "$.assets" count == 0

PUT {{base}}/api/v1/blog/posts/{{post_id}}/assets/chunk-v1.json
Authorization: Bearer {{editor_bearer}}
Content-Type: application/octet-stream
{"chunk":"v1","items":[1,2,3]}
HTTP 201
[Asserts]
header "access-control-allow-origin" not exists
jsonpath "$.asset.name" == "chunk-v1.json"
jsonpath "$.asset.path" == "/assets/blog/posts/{{post_id}}/chunk-v1.json"
jsonpath "$.asset.content_type" == "application/json; charset=utf-8"
jsonpath "$.used_bytes" > 0

PUT {{base}}/api/v1/blog/posts/{{post_id}}/assets/chunk-v1.json
Authorization: Bearer {{editor_bearer}}
Content-Type: application/octet-stream
{"chunk":"overwrite"}
HTTP 409
[Asserts]
jsonpath "$.error.code" == "asset_name_taken"
jsonpath "$.error.deleted" == false

PUT {{base}}/api/v1/blog/posts/{{post_id}}/assets/bad.html
Authorization: Bearer {{editor_bearer}}
Content-Type: text/html
```
<h1>no</h1>
```
HTTP 400
[Asserts]
jsonpath "$.error.code" == "bad_asset_name"

PUT {{base}}/api/v1/blog/posts/{{post_id}}/assets/csrf.json
Cookie: {{admin_cookie}}
Origin: null
Content-Type: application/octet-stream
{"blocked":true}
HTTP 403
[Asserts]
jsonpath "$.error.code" == "invalid_origin"

PUT {{base}}/api/v1/blog/posts/{{post_id}}/assets/cookie-v1.txt
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/octet-stream
```
hello from cms cookie
```
HTTP 201
[Asserts]
jsonpath "$.asset.content_type" == "text/plain; charset=utf-8"

DELETE {{base}}/api/v1/blog/posts/{{post_id}}/assets/chunk-v1.json
Authorization: Bearer {{editor_bearer}}
HTTP 200
[Asserts]
jsonpath "$.deleted" == "chunk-v1.json"
jsonpath "$.freed_bytes" > 0

PUT {{base}}/api/v1/blog/posts/{{post_id}}/assets/chunk-v1.json
Authorization: Bearer {{editor_bearer}}
Content-Type: application/octet-stream
{"chunk":"reuse-after-delete"}
HTTP 409
[Asserts]
jsonpath "$.error.code" == "asset_name_taken"
jsonpath "$.error.deleted" == true

DELETE {{base}}/api/v1/blog/posts/{{post_id}}
Authorization: Bearer {{editor_bearer}}
HTTP 204

# 5. DMCA Takedown + Reverse & Comments Moderation
POST {{base}}/api/v1/dmca/takedowns
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{
  "repo": "github.com/momo-dev/gba-companion",
  "kind": "dmca",
  "visibility": "blocked",
  "claimant": "Rights Holder Inc",
  "reference": "DMCA-2026-01",
  "reason": "Test takedown"
}
HTTP 201
[Captures]
takedown_id: jsonpath "$.id"
[Asserts]
jsonpath "$.repeat_infringer_count" == 1

GET {{base}}/api/v1/dmca
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.takedowns[0].id" == {{takedown_id}}
jsonpath "$.strikes[0].strike_count" == 1

POST {{base}}/api/v1/dmca/takedowns/{{takedown_id}}/reverse
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{"reason":"Counter-notice accepted","restore":true}
HTTP 200
[Asserts]
jsonpath "$.strike_count" == 0
jsonpath "$.restored_visibility" == "published"

GET {{base}}/api/v1/comments
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.comments[0].id" == 1

DELETE {{base}}/api/v1/comments/1
Cookie: {{admin_cookie}}
Origin: {{origin}}
HTTP 204

# 6. Handheld Ports & Short Links
GET {{base}}/api/v1/handhelds?q=r36h
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.handhelds[0].id" == "r36h"
jsonpath "$.handhelds[0].wants" == 2

PUT {{base}}/api/v1/handhelds/r36h/port
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{"progress":"developing","estimated_release_date":"2027-02-01"}
HTTP 200
[Asserts]
jsonpath "$.progress" == "developing"
jsonpath "$.estimated_release_date" == "2027-02-01"

PUT {{base}}/api/v1/links/ove
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{"repo":"gizlet/overeaten"}
HTTP 200
[Asserts]
jsonpath "$.id" == "ove"
jsonpath "$.repo" == "github.com/gizlet/overeaten"

GET {{base}}/api/v1/links?q=ove
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.links[0].id" == "ove"

DELETE {{base}}/api/v1/links/ove
Cookie: {{admin_cookie}}
Origin: {{origin}}
HTTP 204

# 7. Users Quota & Fame Seasons
GET {{base}}/api/v1/users?q=alice
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.users[0].email" == "alice@gizlet.test"

PUT {{base}}/api/v1/users/usr_editor/link-min-length
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{"min_length":3}
HTTP 200
[Asserts]
jsonpath "$.link_min_length" == 3

PUT {{base}}/api/v1/users/usr_editor/app-package-limit
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{"limit_mib":1024}
HTTP 200
[Asserts]
jsonpath "$.app_package_limit_mib" == 1024

GET {{base}}/api/v1/users?q=editor
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.users[0].app_package_limit_mib" == 1024

PUT {{base}}/api/v1/gizlets/github.com/gizlet/overeaten/app-package-limit
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{"limit_mib":512}
HTTP 200
[Asserts]
jsonpath "$.repo" == "github.com/gizlet/overeaten"
jsonpath "$.app_package_limit_mib" == 512

GET {{base}}/api/v1/gizlets/github.com/gizlet/overeaten
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.gizlet.app_package_limit_mib" == 512

PUT {{base}}/api/v1/gizlets/github.com/gizlet/overeaten/app-package-limit
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{"limit_mib":null}
HTTP 200
[Asserts]
jsonpath "$.app_package_limit_mib" == null

PUT {{base}}/api/v1/gizlets/github.com/gizlet/runtime-godot4/app-package-limit
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{"limit_mib":512}
HTTP 400

GET {{base}}/api/v1/fame/seasons
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.seasons[0].number" == 0

PUT {{base}}/api/v1/fame/seasons/1
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{"starts_at":"2028-01-01T00:00:00Z","tiers":[0,50,150,400,1000,2500,6000]}
HTTP 200
[Asserts]
jsonpath "$.seasons" count == 2

POST {{base}}/api/v1/fame/maintain
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{}
HTTP 200

GET {{base}}/api/v1/fame/events
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.events" count >= 1

# 8. Ops Health & Immutable Audit Log
GET {{base}}/api/v1/ops/health
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.releases.os.stable.tag" == "v0.9.0"
jsonpath "$.releases.os.dev.tag" == "v0.9.1-dev.2"
jsonpath "$.releases.macos.tag" == "v0.2.1"
jsonpath "$.releases.windows.tag" == "v0.2.1"
jsonpath "$.releases.windows.signed" == true
jsonpath "$.hosts" count == 3
jsonpath "$.hosts[0].uptime_pct" == 100
jsonpath "$.hosts[1].uptime_pct" == 100
jsonpath "$.hosts[2].uptime_pct" == 100
jsonpath "$.regions" count == 12

# Admin sees full audit trail
GET {{base}}/api/v1/audit-logs?action=gizlet.visibility
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.logs[0].action" == "gizlet.visibility"
jsonpath "$.logs[0].actor_email" == "alice@gizlet.test"

GET {{base}}/api/v1/audit-logs?action=gizlet.awesome.set&target_id=github.com/gizlet/overeaten
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.logs[0].action" == "gizlet.awesome.set"
jsonpath "$.logs[0].target_type" == "gizlet"
jsonpath "$.logs[0].actor_email" == "alice@gizlet.test"
jsonpath "$.logs[0].before.awesome" == false
jsonpath "$.logs[0].after.awesome" == true

GET {{base}}/api/v1/audit-logs?action=gizlet.awesome.clear&target_id=github.com/gizlet/overeaten
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.logs[0].action" == "gizlet.awesome.clear"
jsonpath "$.logs[0].target_type" == "gizlet"
jsonpath "$.logs[0].actor_email" == "alice@gizlet.test"
jsonpath "$.logs[0].before.awesome" == true
jsonpath "$.logs[0].after.awesome" == false

GET {{base}}/api/v1/audit-logs?action=gizlet.awesome.set&target_id=github.com/gizlet/runtime-godot4
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.logs" count == 0

GET {{base}}/api/v1/audit-logs?action=gizlet.hero.set&target_id=github.com/gizlet/overeaten
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.logs[0].action" == "gizlet.hero.set"
jsonpath "$.logs[0].target_type" == "gizlet"
jsonpath "$.logs[0].actor_email" == "alice@gizlet.test"
jsonpath "$.logs[0].before.hero" == false
jsonpath "$.logs[0].after.hero" == true

GET {{base}}/api/v1/audit-logs?action=gizlet.hero.clear&target_id=github.com/gizlet/overeaten
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.logs[0].action" == "gizlet.hero.clear"
jsonpath "$.logs[0].target_type" == "gizlet"
jsonpath "$.logs[0].actor_email" == "alice@gizlet.test"
jsonpath "$.logs[0].before.hero" == true
jsonpath "$.logs[0].after.hero" == false

GET {{base}}/api/v1/audit-logs?action=gizlet.hero.set&target_id=github.com/gizlet/runtime-godot4
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.logs" count == 0

GET {{base}}/api/v1/audit-logs?action=dmca.takedown
Cookie: {{admin_cookie}}
HTTP 200
[Asserts]
jsonpath "$.logs[0].target_type" == "takedown"
jsonpath "$.logs[0].after.repo" == "github.com/momo-dev/gba-companion"

# Editor only sees their own audit rows (cannot see admin's gizlet.visibility)
GET {{base}}/api/v1/audit-logs?action=gizlet.visibility
Authorization: Bearer {{editor_bearer}}
HTTP 200
[Asserts]
jsonpath "$.logs" count == 0

GET {{base}}/api/v1/audit-logs?action=blog.publish
Authorization: Bearer {{editor_bearer}}
HTTP 200
[Asserts]
jsonpath "$.logs[0].actor_email" == "eve@gizlet.test"

GET {{base}}/api/v1/audit-logs?action=blog.asset.upload
Authorization: Bearer {{editor_bearer}}
HTTP 200
[Asserts]
jsonpath "$.logs[0].actor_email" == "eve@gizlet.test"
jsonpath "$.logs[0].target_type" == "blog_post"

GET {{base}}/api/v1/audit-logs?action=blog.asset.delete
Authorization: Bearer {{editor_bearer}}
HTTP 200
[Asserts]
jsonpath "$.logs[0].actor_email" == "eve@gizlet.test"
jsonpath "$.logs[0].target_type" == "blog_post"
