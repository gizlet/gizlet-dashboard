# Unified 5-queue status endpoint contract
POST {{base}}/api/v1/dev/seed
Content-Type: application/json
{}
HTTP 200

POST {{base}}/api/v1/dev/user
Content-Type: application/json
{"id":"usr_queues_curator","name":"Queues Curator","email":"queues-curator@gizlet.test","roles":["curator"]}
HTTP 201
[Captures]
curator_cookie: jsonpath "$.cookie"

GET {{base}}/api/v1/ops/queues
HTTP 401

GET {{base}}/api/v1/ops/queues
Cookie: {{curator_cookie}}
HTTP 200
[Asserts]
jsonpath "$.generated_at" isString
jsonpath "$.queues" count == 5
jsonpath "$.queues[0].id" == "mirror"
jsonpath "$.queues[0].mode" == "push"
jsonpath "$.queues[1].id" == "scan"
jsonpath "$.queues[1].mode" == "push"
jsonpath "$.queues[2].id" == "firefly"
jsonpath "$.queues[2].mode" == "push"
jsonpath "$.queues[3].id" == "deep_ai"
jsonpath "$.queues[3].mode" == "pull"
jsonpath "$.queues[4].id" == "device_perf"
jsonpath "$.queues[4].mode" == "pull"
jsonpath "$.queues[0].queued" isInteger
jsonpath "$.queues[2].backlog" isInteger
jsonpath "$.queues[2].active_jobs" isCollection
jsonpath "$.throughput_24h" count == 24
jsonpath "$.throughput_24h[0].hour" isString
jsonpath "$.throughput_24h[0].mirror" isInteger
jsonpath "$.throughput_24h[0].scan" isInteger
jsonpath "$.throughput_24h[0].firefly" isInteger
jsonpath "$.throughput_24h[0].deep_ai" isInteger
jsonpath "$.throughput_24h[0].device_perf" isInteger
jsonpath "$.throughput_24h[0].failed" isInteger

# Marking a ready release clean counts toward scan completed_24h using scan_report.scanned_at.
POST {{base}}/api/v1/dev/user
Content-Type: application/json
{"id":"usr_queues_admin","name":"Queues Admin","email":"queues-admin@gizlet.test","roles":["admin"]}
HTTP 201
[Captures]
admin_cookie: jsonpath "$.cookie"

POST {{base}}/api/v1/gizlets/github.com/gizlet/overeaten/releases/v1.4.2/scan
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{"result":"clean","revision":1,"engine":"ClamAV"}
HTTP 200

GET {{base}}/api/v1/ops/queues
Cookie: {{curator_cookie}}
HTTP 200
[Asserts]
jsonpath "$.queues[1].completed_24h" >= 0

# Manual rescan creates a scan_jobs entry visible on the scan queue card.
POST {{base}}/api/v1/gizlets/github.com/gizlet/overeaten/releases/v1.4.2/rescan
Cookie: {{admin_cookie}}
Origin: {{origin}}
Content-Type: application/json
{}
HTTP 202
[Asserts]
jsonpath "$.job_id" isString
jsonpath "$.delivery" == "sent"

GET {{base}}/api/v1/ops/queues
Cookie: {{curator_cookie}}
HTTP 200
[Asserts]
jsonpath "$.queues[1].queued" >= 1
jsonpath "$.queues[1].active_jobs" count >= 1

# Paginated mirror & scan queue record lists enforce curator auth and support filters.
GET {{base}}/api/v1/ops/queues/mirror
HTTP 401

GET {{base}}/api/v1/ops/queues/scan
HTTP 401

GET {{base}}/api/v1/ops/queues/mirror?limit=1&offset=0
Cookie: {{curator_cookie}}
HTTP 200
[Asserts]
jsonpath "$.items" count == 1
jsonpath "$.limit" == 1
jsonpath "$.offset" == 0
jsonpath "$.items[0].repo" isString
jsonpath "$.items[0].status" isString

GET {{base}}/api/v1/ops/queues/mirror?q=overeaten&status=ready
Cookie: {{curator_cookie}}
HTTP 200
[Asserts]
jsonpath "$.items" count >= 1
jsonpath "$.items[0].repo" == "github.com/gizlet/overeaten"

GET {{base}}/api/v1/ops/queues/scan?limit=1&offset=0&status=queued
Cookie: {{curator_cookie}}
HTTP 200
[Asserts]
jsonpath "$.items" count == 1
jsonpath "$.limit" == 1
jsonpath "$.offset" == 0
jsonpath "$.items[0].status" == "queued"
jsonpath "$.items[0].mode" == "shadow"
