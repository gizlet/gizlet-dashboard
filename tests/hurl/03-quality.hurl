# Quality dashboard worker and fixture contract
POST {{base}}/api/v1/dev/seed
Content-Type: application/json
{}
HTTP 200

POST {{base}}/api/v1/dev/user
Content-Type: application/json
{"id":"usr_quality_admin","name":"Quality Admin","email":"quality-admin@gizlet.test","roles":["admin"]}
HTTP 201
[Captures]
quality_cookie: jsonpath "$.cookie"

GET {{base}}/api/v1/quality/jobs
HTTP 401

GET {{base}}/api/v1/quality/releases/github.com/gizlet/overeaten/v1.4.2
Cookie: {{quality_cookie}}
HTTP 200
[Asserts]
jsonpath "$.release.revision" == 1
jsonpath "$.packages" count == 1
jsonpath "$.packages[0].file" == "overeaten-arm64.gzl"

POST {{base}}/api/v1/quality/releases/github.com/gizlet/overeaten/v1.4.2/score
Cookie: {{quality_cookie}}
Origin: {{origin}}
Content-Type: application/json
{"file":"overeaten-arm64.gzl","revision":1,"sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","dry_run":true}
HTTP 202
[Captures]
dry_run_id: jsonpath "$.job.id"
[Asserts]
jsonpath "$.job.dry_run" == true
jsonpath "$.job.source" == "manual"
jsonpath "$.job.judger_name" == "Firefly"
jsonpath "$.job.judger_version" == "2.0.0"
jsonpath "$.delivery" == "sent"

# The package identity is part of the idempotency key for active dry runs.
POST {{base}}/api/v1/quality/releases/github.com/gizlet/overeaten/v1.4.2/score
Cookie: {{quality_cookie}}
Origin: {{origin}}
Content-Type: application/json
{"file":"overeaten-arm64.gzl","revision":1,"sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","dry_run":true}
HTTP 202
[Asserts]
jsonpath "$.job.id" == "{{dry_run_id}}"

GET {{base}}/api/v1/quality/jobs?q=overeaten-arm64.gzl&status=queued
Cookie: {{quality_cookie}}
HTTP 200
[Asserts]
jsonpath "$.jobs" count >= 1
jsonpath "$.jobs[0].file" == "overeaten-arm64.gzl"
jsonpath "$.jobs[0].dry_run" == true

# Formal and dry-run jobs are separate records for one package.
POST {{base}}/api/v1/quality/releases/github.com/gizlet/overeaten/v1.4.2/score
Cookie: {{quality_cookie}}
Origin: {{origin}}
Content-Type: application/json
{"file":"overeaten-arm64.gzl","revision":1,"sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","dry_run":false}
HTTP 202
[Captures]
formal_id: jsonpath "$.job.id"
[Asserts]
jsonpath "$.job.dry_run" == false

# History is scoped to one package and one scoring mode.
GET {{base}}/api/v1/quality/jobs/{{dry_run_id}}
Cookie: {{quality_cookie}}
HTTP 200
[Asserts]
jsonpath "$.attempts" count == 1
jsonpath "$.attempts[0].dry_run" == true

GET {{base}}/api/v1/quality/jobs/{{formal_id}}
Cookie: {{quality_cookie}}
HTTP 200
[Asserts]
jsonpath "$.attempts" count == 1
jsonpath "$.attempts[0].dry_run" == false

GET {{base}}/api/v1/quality/stats
Cookie: {{quality_cookie}}
HTTP 200
[Asserts]
jsonpath "$.coverage.packages" >= 1
jsonpath "$.cost.jobs" == 0

GET {{base}}/api/v1/audit-logs?action=quality.score_dry_run&target_id={{dry_run_id}}
Cookie: {{quality_cookie}}
HTTP 200
[Asserts]
jsonpath "$.logs" count >= 1

# Pagination preserves the package filter while advancing the page offset.
GET {{base}}/api/v1/quality/jobs?q=overeaten-arm64.gzl&limit=1&offset=0
Cookie: {{quality_cookie}}
HTTP 200
[Asserts]
jsonpath "$.limit" == 1
jsonpath "$.offset" == 0
jsonpath "$.more" == true
jsonpath "$.jobs[0].file" == "overeaten-arm64.gzl"

GET {{base}}/api/v1/quality/jobs?q=overeaten-arm64.gzl&limit=1&offset=1
Cookie: {{quality_cookie}}
HTTP 200
[Asserts]
jsonpath "$.limit" == 1
jsonpath "$.offset" == 1
jsonpath "$.jobs[0].file" == "overeaten-arm64.gzl"

# Wrong revision is rejected before queue insertion.
POST {{base}}/api/v1/quality/releases/github.com/gizlet/overeaten/v1.4.2/score
Cookie: {{quality_cookie}}
Origin: {{origin}}
Content-Type: application/json
{"file":"overeaten-arm64.gzl","revision":2,"sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","dry_run":false}
HTTP 409
[Asserts]
jsonpath "$.error.code" == "revision_changed"

# Cookie-authenticated retries must satisfy the same JSON and Origin policy as scoring.
POST {{base}}/api/v1/quality/jobs/{{formal_id}}/retry
Cookie: {{quality_cookie}}
Origin: {{origin}}
HTTP 400
[Asserts]
jsonpath "$.error.code" == "bad_request"

POST {{base}}/api/v1/quality/jobs/{{formal_id}}/retry
Cookie: {{quality_cookie}}
Origin: {{origin}}
Content-Type: application/json
{}
HTTP 409
[Asserts]
jsonpath "$.error.code" == "quality_not_retryable"

# Missing or string-valued decisions never reject an appeal implicitly.
POST {{base}}/api/v1/quality/appeals/invalid-decision/resolve
Cookie: {{quality_cookie}}
Origin: {{origin}}
Content-Type: application/json
{"resolution":"incomplete decision"}
HTTP 400
[Asserts]
jsonpath "$.error.code" == "bad_request"

POST {{base}}/api/v1/quality/appeals/invalid-decision/resolve
Cookie: {{quality_cookie}}
Origin: {{origin}}
Content-Type: application/json
{"accepted":"false","resolution":"invalid decision"}
HTTP 400
[Asserts]
jsonpath "$.error.code" == "bad_request"

# Formula endpoint requires auth and supports API-driven updates with audit trail.
GET {{base}}/api/v1/quality/formula
HTTP 401

GET {{base}}/api/v1/quality/formula
Cookie: {{quality_cookie}}
HTTP 200
[Asserts]
jsonpath "$.version" == 1
jsonpath "$.mode" == "weighted_mean_fill_missing"
jsonpath "$.tracks" count == 3
jsonpath "$.tracks[0].weight" == 0.2
jsonpath "$.tracks[0].missing_score" == 50
jsonpath "$.tracks[1].weight" == 0.4
jsonpath "$.tracks[1].missing_score" == 50
jsonpath "$.tracks[2].weight" == 0.4
jsonpath "$.tracks[2].missing_score" == 50

PUT {{base}}/api/v1/quality/formula
Cookie: {{quality_cookie}}
Origin: {{origin}}
Content-Type: application/json
{"tracks":[{"track":"firefly","weight":0,"enabled":true},{"track":"deep_ai","weight":0,"enabled":true},{"track":"device_perf","weight":0,"enabled":true}]}
HTTP 400
[Asserts]
jsonpath "$.error.code" == "bad_request"

PUT {{base}}/api/v1/quality/formula
Cookie: {{quality_cookie}}
Origin: {{origin}}
Content-Type: application/json
{"tracks":[{"track":"deep_ai","missing_score":101}]}
HTTP 400
[Asserts]
jsonpath "$.error.code" == "bad_request"

PUT {{base}}/api/v1/quality/formula
Cookie: {{quality_cookie}}
Origin: {{origin}}
Content-Type: application/json
{"mode":"weighted_mean_renorm","rank_factor_base":0.6,"rank_factor_span":0.4,"tracks":[{"track":"firefly","weight":0.2,"missing_score":50},{"track":"deep_ai","weight":0.4,"missing_score":0},{"track":"device_perf","weight":0.4,"missing_score":50}]}
HTTP 200
[Asserts]
jsonpath "$.version" == 2
jsonpath "$.mode" == "weighted_mean_renorm"
jsonpath "$.expression" contains "completed enabled tracks"
jsonpath "$.rank_factor_base" == 0.6
jsonpath "$.rank_factor_span" == 0.4
jsonpath "$.tracks[1].missing_score" == 0

PUT {{base}}/api/v1/quality/formula
Cookie: {{quality_cookie}}
Origin: {{origin}}
Content-Type: application/json
{"mode":"weighted_mean_fill_missing","tracks":[{"track":"deep_ai","missing_score":50}]}
HTTP 200
[Asserts]
jsonpath "$.version" == 3
jsonpath "$.mode" == "weighted_mean_fill_missing"
jsonpath "$.expression" contains "missing_score"
jsonpath "$.tracks[1].missing_score" == 50

GET {{base}}/api/v1/audit-logs?action=quality.formula.update&target_id=default
Cookie: {{quality_cookie}}
HTTP 200
[Asserts]
jsonpath "$.logs" count >= 1

# Enqueueing a pull track stays queued without pushing to the Firefly queue.
POST {{base}}/api/v1/quality/releases/github.com/gizlet/overeaten/v1.4.2/score
Cookie: {{quality_cookie}}
Origin: {{origin}}
Content-Type: application/json
{"file":"overeaten-arm64.gzl","revision":1,"sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","dry_run":false,"track":"deep_ai"}
HTTP 202
[Captures]
deep_ai_id: jsonpath "$.job.id"
[Asserts]
jsonpath "$.job.track" == "deep_ai"
jsonpath "$.job.judger_name" == "DeepAI"
jsonpath "$.delivery" == "pull"

GET {{base}}/api/v1/quality/jobs?track=deep_ai
Cookie: {{quality_cookie}}
HTTP 200
[Asserts]
jsonpath "$.jobs" count == 1
jsonpath "$.jobs[0].id" == "{{deep_ai_id}}"
jsonpath "$.jobs[0].track" == "deep_ai"

# Firefly configurable rules and zero-AI recompute API contract
GET {{base}}/api/v1/quality/firefly-rules
HTTP 401

GET {{base}}/api/v1/quality/firefly-rules
Cookie: {{quality_cookie}}
HTTP 200
[Asserts]
jsonpath "$.version" == 1
jsonpath "$.rules" count == 20
jsonpath "$.facts_coverage.total" isInteger
jsonpath "$.facts_coverage.with_facts" isInteger

PUT {{base}}/api/v1/quality/firefly-rules
Cookie: {{quality_cookie}}
Origin: {{origin}}
Content-Type: application/json
{"rules":[{"rule":"Q401","deduction":15},{"rule":"Q405","enabled":false}],"recompute":false}
HTTP 200
[Asserts]
jsonpath "$.version" == 2

POST {{base}}/api/v1/quality/firefly-recompute
Cookie: {{quality_cookie}}
Origin: {{origin}}
Content-Type: application/json
{"dry_run":"true"}
HTTP 400
[Asserts]
jsonpath "$.error.code" == "bad_request"

POST {{base}}/api/v1/quality/firefly-recompute
Cookie: {{quality_cookie}}
Origin: {{origin}}
Content-Type: application/json
{"dry_run":true}
HTTP 200
[Asserts]
jsonpath "$.dry_run" == true
jsonpath "$.rules_version" == 2
jsonpath "$.total" isInteger
jsonpath "$.before_distribution" exists
jsonpath "$.after_distribution" exists

POST {{base}}/api/v1/quality/firefly-backfill-facts
Cookie: {{quality_cookie}}
Origin: {{origin}}
Content-Type: application/json
{"limit":5}
HTTP 200
[Asserts]
jsonpath "$.scanned" isInteger
jsonpath "$.backfilled" isInteger
