// Local mock HTTP server for gizlet.io catalog and GitHub API calls during tests & dev.
import { createServer } from "node:http";

const HANDHELDS = [
  { id: "r36s", name: "R36S", maker: "Game Console", soc: "Rockchip RK3326", screen: '3.5", 640x480', supported: true, tracked: true, wiki: "R36S", space: "r36s" },
  { id: "r36max2", name: "R36MAX2", maker: "Game Console", soc: "Rockchip RK3326", screen: '4.0", 720x720', supported: true, tracked: true, wiki: "R36MAX2", space: "r36max2" },
  { id: "r36h", name: "R36H", maker: "Game Console", soc: "Rockchip RK3326", screen: '3.5", 640x480', supported: false, tracked: true, wiki: null, space: null },
  { id: "rg35xxplus", name: "RG35XX Plus", maker: "Anbernic", soc: "Allwinner H700", screen: '3.5", 640x480', supported: false, tracked: true, wiki: null, space: null },
  { id: "trimuismartpro", name: "TrimUI Smart Pro", maker: "TrimUI", soc: "Allwinner A133P", screen: '4.96", 1280x720', supported: false, tracked: false, wiki: null, space: null },
];

const REPOS = new Map([
  ["gizlet/overeaten", { id: 1001, full_name: "gizlet/overeaten", private: false }],
  ["momo-dev/gba-companion", { id: 1002, full_name: "momo-dev/gba-companion", private: false }],
  ["gizlet/runtime-godot4", { id: 1003, full_name: "gizlet/runtime-godot4", private: false }],
  ["gizlet/browser", { id: 1004, full_name: "gizlet/browser", private: false }],
]);

const port = Number(process.argv[2] ?? 0);

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (req.method === "POST" && /^\/client\/v4\/accounts\/[^/]+\/analytics_engine\/sql$/.test(url.pathname)) {
    let sql = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => { sql += chunk; });
    req.on("end", () => {
      let data = [];
      if (sql.includes("AS latency_weighted") && sql.includes("AS mirror_requests")) {
        data = [{ requests: 120, unique_ips: 25, ai_requests: 10, error_requests: 2, mirror_requests: 70, latency_weighted: 4800 }];
      } else if (sql.includes("AS store_requests") && sql.includes("AS install_requests")) {
        data = [
          // Signed-in / linked handheld active across 2 days & 2 IPs (CN)
          { day: "2026-12-15 00:00:00", device_id: "dev_linked_00000001", client_ip: "113.87.1.10", country: "CN", device_model: "R36MAX2 1024x768", requests: 20, store_requests: 12, install_requests: 2, authed_requests: 10 },
          { day: "2026-12-16 00:00:00", device_id: "dev_linked_00000001", client_ip: "113.87.1.11", country: "CN", device_model: "R36MAX2 1024x768", requests: 18, store_requests: 10, install_requests: 1, authed_requests: 9 },
          // Unregistered handheld #1 active across 2 days (CN) + same-day household pair with #2 on 12-16
          { day: "2026-12-15 00:00:00", device_id: "dev_anon_000000001", client_ip: "120.24.2.5", country: "CN", device_model: "R36S", requests: 15, store_requests: 8, install_requests: 1, authed_requests: 0 },
          { day: "2026-12-16 00:00:00", device_id: "dev_anon_000000001", client_ip: "120.24.2.6", country: "CN", device_model: "R36S", requests: 12, store_requests: 6, install_requests: 0, authed_requests: 0 },
          { day: "2026-12-16 00:00:00", device_id: "dev_anon_000000002", client_ip: "120.24.2.6", country: "CN", device_model: "R36S", requests: 6, store_requests: 4, install_requests: 0, authed_requests: 0 },
          // Unregistered overseas handheld on IPv6 (same /56 across 2 privacy suffixes)
          { day: "2026-12-15 00:00:00", device_id: "dev_anon_000000003", client_ip: "2606:4700:1234:5601::a1", country: "US", device_model: "R36MAX2 1024x768", requests: 10, store_requests: 5, install_requests: 1, authed_requests: 0 },
          { day: "2026-12-16 00:00:00", device_id: "dev_anon_000000003", client_ip: "2606:4700:1234:56ff::b2", country: "US", device_model: "R36MAX2 1024x768", requests: 9, store_requests: 4, install_requests: 0, authed_requests: 0 },
        ];
      } else if (sql.includes("AS app_requests") && sql.includes("blob7 AS arch")) {
        data = [
          // Desktop sharing residential IP with dev_anon_000000001 on 12-16 (cross-platform overlap)
          { day: "2026-12-16 00:00:00", category: "gizlet_windows", client_ip: "120.24.2.6", country: "CN", arch: "x86_64-pc-windows-msvc", client_version: "0.11.2", requests: 10, app_requests: 8, authed_requests: 0 },
          // Standalone macOS desktop (non-overlapping)
          { day: "2026-12-16 00:00:00", category: "gizlet_macos", client_ip: "198.51.100.22", country: "US", arch: "aarch64-apple-darwin", client_version: "0.5.0", requests: 8, app_requests: 6, authed_requests: 0 },
        ];
      } else if (sql.includes("AS total_ips")) {
        data = [{ total_ips: 34 }];
      } else if (sql.includes("AS real_ips")) {
        data = [{ real_ips: 25 }];
      } else if (sql.includes("AS non_real_ips")) {
        data = [{ non_real_ips: 11 }];
      } else if (sql.includes("AS direct_download_ips")) {
        data = [{ direct_download_ips: 8 }];
      } else if (sql.includes("AS os_intent_ips")) {
        data = [{ os_intent_ips: 16 }];
      } else if (sql.includes("AS desktop_intent_ips")) {
        data = [{ desktop_intent_ips: 5 }];
      } else if (sql.includes("blob2 = 'web.install'") && sql.includes("GROUP BY route_group")) {
        data = [
          { route_group: "web.install", unique_ips: 14, requests: 22 },
          { route_group: "web.explore", unique_ips: 19, requests: 40 },
          { route_group: "web.play", unique_ips: 6, requests: 10 },
          { route_group: "dl.os", unique_ips: 5, requests: 6 },
          { route_group: "dl.windows", unique_ips: 3, requests: 3 },
          { route_group: "dl.macos", unique_ips: 2, requests: 2 },
        ];
      } else if (sql.includes("AS active_handhelds") && sql.includes("GROUP BY bucket")) {
        data = [{ bucket: "2026-12-16 00:00:00", active_handhelds: 12 }];
      } else if (sql.includes("AS active_handhelds")) {
        data = [{ active_handhelds: 12 }];
      } else if (sql.includes("blob4 AS category") && sql.includes("gizlet_windows") && !sql.includes("blob6 AS client_version")) {
        data = [
          { category: "gizlet_windows", unique_ips: 6 },
          { category: "gizlet_macos", unique_ips: 4 },
        ];
      } else if (sql.includes("blob9 =")) {
        data = [{ site: "gizlet.cc", route_group: "api.os_latest", method: "GET", agent_category: "gizlet_os", user_agent: "GizletOS/0.12.9 (R36S; aarch64)", country: "CN", region: "Guangdong", city: "Shenzhen", target_key: "stable", status_code: 200, requests: 14 }];
      } else if (sql.includes("blob1 AS site") && sql.includes("GROUP BY site") && !sql.includes("route_group")) {
        data = [
          { site: "gizlet.cc", requests: 70, unique_ips: 15 },
          { site: "gizlet.io", requests: 50, unique_ips: 10 },
        ];
      } else if (sql.includes("GROUP BY bucket")) {
        data = [{ bucket: "2026-12-16 00:00:00", requests: 120, unique_ips: 25, errors: 2 }];
      } else if (sql.includes("blob7 AS device_model")) {
        data = [{ device_model: "R36MAX2 1024x768", client_version: "0.12.9", devices: 12, requests: 80 }];
      } else if (sql.includes("blob6 AS client_version") && sql.includes("blob7 AS arch")) {
        data = [{ category: "gizlet_windows", client_version: "0.11.2", arch: "x86_64-pc-windows-msvc", unique_ips: 6, requests: 20 }];
      } else if (sql.includes("blob8 AS user_agent") && sql.includes("GROUP BY category, name, user_agent")) {
        data = [{ category: "gizlet_os", name: "GizletOS", user_agent: "GizletOS/0.12.9 (R36MAX2 1024x768; aarch64)", requests: 80, unique_ips: 12 }];
      } else if (sql.includes("GROUP BY category, name")) {
        data = [{ category: "gizlet_os", name: "GizletOS", requests: 80, unique_ips: 12 }];
      } else if (sql.includes("GROUP BY category")) {
        data = [
          { category: "gizlet_os", requests: 80, unique_ips: 12 },
          { category: "browser", requests: 22, unique_ips: 15 },
          { category: "gizlet_windows", requests: 10, unique_ips: 6 },
          { category: "gizlet_macos", requests: 8, unique_ips: 4 },
          { category: "ai_agent", requests: 10, unique_ips: 4 },
          { category: "search_bot", requests: 6, unique_ips: 5 },
          { category: "probe", requests: 4, unique_ips: 2 },
        ];
      } else if (sql.includes("blob9 AS client_ip")) {
        data = [{ client_ip: "113.87.1.1", country: "CN", region: "Guangdong", city: "Shenzhen", site: "gizlet.cc", agent_category: "gizlet_os", agent_name: "GizletOS", requests: 14, errors: 0 }];
      } else if (sql.includes("GROUP BY country, region, city")) {
        data = [{ country: "CN", region: "Guangdong", city: "Shenzhen", requests: 70, unique_ips: 15 }];
      } else if (sql.includes("GROUP BY country")) {
        data = [{ country: "CN", requests: 70, unique_ips: 15 }];
      } else if (sql.includes("GROUP BY route_group, target_key")) {
        data = [{ route_group: "api.gizlet_detail", target_key: "github.com/gizlet/overeaten", requests: 30, unique_ips: 11 }];
      } else if (sql.includes("GROUP BY status_code")) {
        data = [{ status_code: 200, requests: 118 }, { status_code: 404, requests: 2 }];
      } else if (sql.includes("GROUP BY route_group")) {
        data = [{ route_group: "api.os_latest", requests: 50, unique_ips: 18, errors: 0, latency_weighted: 1500 }];
      } else if (sql.includes("AS requests") && sql.includes("AS unique_ips")) {
        data = [{ requests: 120, unique_ips: 25 }];
      }
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ meta: [], data, rows: data.length }));
    });
    return;
  }
  if (url.pathname === "/api/v1/handhelds/catalog") {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ handhelds: HANDHELDS }));
    return;
  }
  const repoMatch = /^\/repos\/([^/]+)\/([^/]+)$/.exec(url.pathname);
  if (repoMatch) {
    const key = `${repoMatch[1]}/${repoMatch[2]}`.toLowerCase();
    const repo = REPOS.get(key);
    if (!repo) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "Not Found" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(repo));
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "not_found", path: url.pathname }));
});

server.listen(port, "127.0.0.1", () => {
  const addr = server.address();
  console.log(`http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : port}`);
});

const stop = () => server.close(() => process.exit(0));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
