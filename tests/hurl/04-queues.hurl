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
