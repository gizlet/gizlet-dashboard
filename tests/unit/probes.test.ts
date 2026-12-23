import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  evaluateBucketServerHealth,
  normalizeProbeRegion,
  summarizeHostProbes,
  summarizeRegionalProbes,
  type RawProbeRow,
} from "../../worker/lib/probes.ts";

const BASE_HOUR = 1797926400; // aligned UTC hour

function row(partial: Partial<RawProbeRow> & Pick<RawProbeRow, "host" | "country">): RawProbeRow {
  return {
    bucket: BASE_HOUR,
    region: "",
    city: "",
    http_status: 200,
    latency_ms: 250,
    ...partial,
  };
}

describe("probe server-liveness vs regional-reachability aggregation", () => {
  it("normalizes explicit regions and legacy city/country rows without duplicates", () => {
    assert.equal(normalizeProbeRegion({ region: "cn-fz", country: "CN", city: "Fuzhou" }), "cn-fz");
    assert.equal(normalizeProbeRegion({ region: "", country: "JP", city: "Tokyo" }), "jp");
    assert.equal(normalizeProbeRegion({ region: "", country: "US", city: "Buffalo" }), "us");
    assert.equal(normalizeProbeRegion({ region: "", country: "CN", city: "Shanghai" }), "cn-sh");
    assert.equal(normalizeProbeRegion({ region: "", country: "CN", city: "Shenzhen" }), "cn");
  });

  it("keeps server status green when CN regions are blocked or timing out while server responds 200", () => {
    const bucketRows: RawProbeRow[] = [
      row({ host: "gizlet.cc", country: "JP", region: "jp", city: "Tokyo", http_status: 200, latency_ms: 400 }),
      row({ host: "gizlet.cc", country: "US", region: "us", city: "Buffalo", http_status: 200, latency_ms: 800 }),
      row({ host: "gizlet.cc", country: "CN", region: "cn-bj", city: "Beijing", http_status: 200, latency_ms: 450 }),
      row({ host: "gizlet.cc", country: "CN", region: "cn-fz", city: "Fuzhou", http_status: null, latency_ms: 250 }),
      row({ host: "gizlet.cc", country: "CN", region: "cn-sh", city: "Shanghai", http_status: null, latency_ms: 15000 }),
    ];

    assert.equal(evaluateBucketServerHealth(bucketRows), "ok");

    const [cc] = summarizeHostProbes(bucketRows, BASE_HOUR, ["gizlet.cc"]);
    assert.equal(cc?.uptime_pct, 100);
    assert.equal(cc?.hours[0]?.status, "ok");
    // Only 200 OK latencies (400, 800, 450) contribute — the 15000ms timeout is excluded
    assert.equal(cc?.avg_latency_ms, 550);
    assert.deepEqual(cc?.hours[0]?.blocked_regions, ["cn-sh", "cn-fz"]);
    assert.deepEqual(cc?.hours[0]?.degraded_regions, []);

    const fz = cc?.regions.find((r) => r.region === "cn-fz");
    assert.equal(fz?.status, "blocked");
    assert.equal(fz?.reachability_pct, 0);
    const bj = cc?.regions.find((r) => r.region === "cn-bj");
    assert.equal(bj?.status, "ok");
    assert.equal(bj?.reachability_pct, 100);
  });

  it("marks server down on authenticated non-200 HTTP errors (503 / 301) and excludes outage buckets from regional blocks", () => {
    const rows: RawProbeRow[] = [
      // Hour 0: server returns 301 across all probes (e.g. IP HTTPS not yet active)
      row({ bucket: BASE_HOUR, host: "gizlet.cc#ip", country: "JP", region: "jp", http_status: 301, latency_ms: 160 }),
      row({ bucket: BASE_HOUR, host: "gizlet.cc#ip", country: "US", region: "us", http_status: 301, latency_ms: 600 }),
      row({ bucket: BASE_HOUR, host: "gizlet.cc#ip", country: "CN", region: "cn-fz", http_status: 301, latency_ms: 95 }),
      // Hour 1: server healthy everywhere including Fuzhou
      row({ bucket: BASE_HOUR + 3600, host: "gizlet.cc#ip", country: "JP", region: "jp", http_status: 200, latency_ms: 350 }),
      row({ bucket: BASE_HOUR + 3600, host: "gizlet.cc#ip", country: "US", region: "us", http_status: 200, latency_ms: 820 }),
      row({ bucket: BASE_HOUR + 3600, host: "gizlet.cc#ip", country: "CN", region: "cn-fz", http_status: 200, latency_ms: 280 }),
    ];

    const [ip] = summarizeHostProbes(rows, BASE_HOUR, ["gizlet.cc#ip"]);
    assert.equal(ip?.hours[0]?.status, "down");
    assert.equal(ip?.hours[1]?.status, "ok");
    assert.equal(ip?.uptime_pct, 50);
    // Outage bucket is excluded from regional reachability so Fuzhou reads 100% reachable
    const fz = ip?.regions.find((r) => r.region === "cn-fz");
    assert.equal(fz?.status, "ok");
    assert.equal(fz?.reachability_pct, 100);
    assert.equal(fz?.ok, 1);
    assert.equal(fz?.total, 1);
  });

  it("marks server down when overseas baseline probes also fail to connect (all NULL)", () => {
    const bucketRows: RawProbeRow[] = [
      row({ host: "gizlet.io", country: "JP", region: "jp", http_status: null, latency_ms: 15000 }),
      row({ host: "gizlet.io", country: "US", region: "us", http_status: null, latency_ms: 15000 }),
      row({ host: "gizlet.io", country: "CN", region: "cn-bj", http_status: null, latency_ms: 15000 }),
    ];
    assert.equal(evaluateBucketServerHealth(bucketRows), "down");
  });

  it("marks server partial when some probes receive 503 alongside 200s in the same bucket or hour", () => {
    const mixedBucket: RawProbeRow[] = [
      row({ host: "gizlet.io", country: "JP", region: "jp", http_status: 503, latency_ms: 50 }),
      row({ host: "gizlet.io", country: "US", region: "us", http_status: 200, latency_ms: 300 }),
    ];
    assert.equal(evaluateBucketServerHealth(mixedBucket), "partial");

    // Two buckets in the same hour: one 503 down, one 200 ok => hour is partial
    const mixedHour: RawProbeRow[] = [
      row({ bucket: BASE_HOUR, host: "gizlet.io", country: "JP", region: "jp", http_status: 503, latency_ms: 50 }),
      row({ bucket: BASE_HOUR, host: "gizlet.io", country: "US", region: "us", http_status: 503, latency_ms: 60 }),
      row({ bucket: BASE_HOUR + 600, host: "gizlet.io", country: "JP", region: "jp", http_status: 200, latency_ms: 250 }),
      row({ bucket: BASE_HOUR + 600, host: "gizlet.io", country: "US", region: "us", http_status: 200, latency_ms: 400 }),
    ];
    const [io] = summarizeHostProbes(mixedHour, BASE_HOUR, ["gizlet.io"]);
    assert.equal(io?.hours[0]?.status, "partial");
    assert.equal(io?.uptime_pct, 50);
  });

  it("treats an isolated CN-only NULL bucket as inconclusive for server health without turning the hour yellow", () => {
    const rows: RawProbeRow[] = [
      // Bucket 1: only cn-fz recorded (overseas skipped due to Globalping rate limit) and it timed out
      row({ bucket: BASE_HOUR, host: "gizlet.cc", country: "CN", region: "cn-fz", http_status: null, latency_ms: 260 }),
      // Bucket 2: normal full probe where overseas + Beijing succeed and Fuzhou is blocked
      row({ bucket: BASE_HOUR + 600, host: "gizlet.cc", country: "JP", region: "jp", http_status: 200, latency_ms: 420 }),
      row({ bucket: BASE_HOUR + 600, host: "gizlet.cc", country: "CN", region: "cn-bj", http_status: 200, latency_ms: 480 }),
      row({ bucket: BASE_HOUR + 600, host: "gizlet.cc", country: "CN", region: "cn-fz", http_status: null, latency_ms: 240 }),
    ];

    assert.equal(evaluateBucketServerHealth([rows[0]!]), null);
    const [cc] = summarizeHostProbes(rows, BASE_HOUR, ["gizlet.cc"]);
    assert.equal(cc?.hours[0]?.status, "ok");
    assert.equal(cc?.uptime_pct, 100);
    // Both Fuzhou failures still count in Fuzhou regional reachability
    const fz = cc?.regions.find((r) => r.region === "cn-fz");
    assert.equal(fz?.ok, 0);
    assert.equal(fz?.total, 2);
    assert.equal(fz?.status, "blocked");
  });

  it("builds per-(host, region) series cleanly in canonical region order", () => {
    const rows: RawProbeRow[] = [
      row({ host: "gizlet.cc", country: "US", region: "us", http_status: 200, latency_ms: 800 }),
      row({ host: "gizlet.cc", country: "CN", region: "cn-fz", http_status: null, latency_ms: 250 }),
      row({ host: "gizlet.cc", country: "CN", region: "cn-bj", http_status: 200, latency_ms: 450 }),
      row({ host: "gizlet.cc#ip", country: "CN", region: "cn-fz", http_status: 200, latency_ms: 280 }),
    ];

    const series = summarizeRegionalProbes(rows, BASE_HOUR);
    assert.deepEqual(
      series.map((s) => `${s.host}:${s.region}`),
      ["gizlet.cc:cn-bj", "gizlet.cc:cn-fz", "gizlet.cc:us", "gizlet.cc#ip:cn-fz"],
    );
    assert.equal(series[1]?.uptime_pct, 0);
    assert.equal(series[1]?.hours[0]?.status, "down");
    assert.equal(series[3]?.uptime_pct, 100);
    assert.equal(series[3]?.hours[0]?.status, "ok");
  });
});
