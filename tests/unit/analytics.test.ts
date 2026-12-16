import assert from "node:assert/strict";
import { test } from "node:test";
import {
  analyticsDataset,
  buildBaseWhere,
  escapeSqlString,
  parseCategoryFilter,
  parseCountryFilter,
  parseIpFilter,
  parseRange,
  parseRouteGroupFilter,
  parseSiteFilter,
} from "../../worker/lib/analytics.ts";

test("analytics filter parsers strictly allowlist values and reject SQL injection attempts", () => {
  assert.equal(parseRange("24h"), "24h");
  assert.equal(parseRange("90d"), "90d");
  assert.equal(parseRange("365d; DROP TABLE"), "7d");

  assert.equal(parseSiteFilter("gizlet.cc"), "gizlet.cc");
  assert.equal(parseSiteFilter("ALL"), "all");
  assert.equal(parseSiteFilter("gizlet.cc' OR '1'='1"), "all");

  assert.equal(parseCountryFilter("cn"), "CN");
  assert.equal(parseCountryFilter("USA"), null);
  assert.equal(parseCountryFilter("C'"), null);

  assert.equal(parseIpFilter("113.87.12.34"), "113.87.12.34");
  assert.equal(parseIpFilter("2409:8a55::1"), "2409:8a55::1");
  assert.equal(parseIpFilter("1.1.1.1' OR 1=1"), null);

  assert.equal(parseCategoryFilter("gizlet_os"), "gizlet_os");
  assert.equal(parseCategoryFilter("ai_agent"), "ai_agent");
  assert.equal(parseCategoryFilter("invalid"), null);

  assert.equal(parseRouteGroupFilter("api.os_latest"), "api.os_latest");
  assert.equal(parseRouteGroupFilter("api.os_latest; --"), null);

  assert.equal(escapeSqlString("a'b\\c"), "a''b\\\\c");
  assert.equal(analyticsDataset({ ANALYTICS_DATASET: "gizlet_http_v1" }), "gizlet_http_v1");
  assert.throws(() => analyticsDataset({ ANALYTICS_DATASET: "bad-name; drop" }));
});

test("buildBaseWhere composes interval, probe exclusion, and site filters cleanly", () => {
  assert.equal(
    buildBaseWhere({ range: "24h", site: "all", includeProbes: false }),
    "timestamp >= NOW() - INTERVAL '24' HOUR AND blob4 != 'probe'",
  );
  assert.equal(
    buildBaseWhere({ range: "30d", site: "gizlet.cc", includeProbes: true }),
    "timestamp >= NOW() - INTERVAL '30' DAY AND blob1 = 'gizlet.cc'",
  );
});
