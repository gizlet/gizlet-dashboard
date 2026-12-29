import { Hono } from "hono";
import type { Env } from "../env.ts";
import { apiError, withStaff } from "../auth.ts";
import {
  AnalyticsQueryError,
  parseCategoryFilter,
  parseCountryFilter,
  parseIpFilter,
  parseRange,
  parseRouteGroupFilter,
  parseSiteFilter,
  queryAnalyticsAgents,
  queryAnalyticsGeo,
  queryAnalyticsRoutes,
  queryAnalyticsSummary,
} from "../lib/analytics.ts";
import { queryAnalyticsFunnels } from "../lib/analytics-funnels.ts";

export const analyticsRoutes = new Hono<{ Bindings: Env }>();

function commonParams(c: { req: { query(name: string): string | undefined } }) {
  return {
    range: parseRange(c.req.query("range")),
    site: parseSiteFilter(c.req.query("site")),
    includeProbes: c.req.query("include_probes") === "1",
  };
}

function handleAnalyticsError(c: Parameters<typeof apiError>[0], err: unknown) {
  console.error("Analytics route error", err);
  if (err instanceof AnalyticsQueryError) {
    const status = err.status === 400 ? 400 : 502;
    const msg = status === 400 ? "Invalid analytics query parameters" : "Failed to query Cloudflare Analytics Engine";
    return apiError(c, status, "analytics_query_failed", msg);
  }
  return apiError(c, 502, "analytics_query_failed", "Failed to query Cloudflare Analytics Engine");
}

analyticsRoutes.get("/api/v1/analytics/funnels", (c) =>
  withStaff(c, { role: "admin" }, async (_actor, pool) => {
    try {
      const range = parseRange(c.req.query("range"));
      const site = parseSiteFilter(c.req.query("site"));
      const excludeStaff = c.req.query("exclude_staff") !== "0";
      const data = await queryAnalyticsFunnels(c.env, pool, { range, site, excludeStaff });
      return c.json(data, 200, { "cache-control": "no-store" });
    } catch (err) {
      return handleAnalyticsError(c, err);
    }
  }),
);

analyticsRoutes.get("/api/v1/analytics/summary", (c) =>
  withStaff(c, { role: "admin" }, async () => {
    try {
      const data = await queryAnalyticsSummary(c.env, commonParams(c));
      return c.json(data, 200, { "cache-control": "no-store" });
    } catch (err) {
      return handleAnalyticsError(c, err);
    }
  }),
);

analyticsRoutes.get("/api/v1/analytics/agents", (c) =>
  withStaff(c, { role: "admin" }, async () => {
    try {
      const data = await queryAnalyticsAgents(c.env, commonParams(c));
      return c.json(data, 200, { "cache-control": "no-store" });
    } catch (err) {
      return handleAnalyticsError(c, err);
    }
  }),
);

analyticsRoutes.get("/api/v1/analytics/geo", (c) =>
  withStaff(c, { role: "admin" }, async () => {
    try {
      const ipRaw = c.req.query("ip");
      const ip = parseIpFilter(ipRaw);
      if (ipRaw && ipRaw.trim() !== "" && !ip) {
        return apiError(c, 400, "bad_request", "invalid IP address filter");
      }
      const countryRaw = c.req.query("country");
      const country = parseCountryFilter(countryRaw);
      if (countryRaw && countryRaw.trim() !== "" && !country) {
        return apiError(c, 400, "bad_request", "country must be a 2-letter ISO code");
      }
      const data = await queryAnalyticsGeo(c.env, { ...commonParams(c), country, ip });
      return c.json(data, 200, { "cache-control": "no-store" });
    } catch (err) {
      return handleAnalyticsError(c, err);
    }
  }),
);

analyticsRoutes.get("/api/v1/analytics/routes", (c) =>
  withStaff(c, { role: "admin" }, async () => {
    try {
      const category = parseCategoryFilter(c.req.query("category"));
      const routeGroup = parseRouteGroupFilter(c.req.query("route_group"));
      const data = await queryAnalyticsRoutes(c.env, { ...commonParams(c), category, routeGroup });
      return c.json(data, 200, { "cache-control": "no-store" });
    } catch (err) {
      return handleAnalyticsError(c, err);
    }
  }),
);
