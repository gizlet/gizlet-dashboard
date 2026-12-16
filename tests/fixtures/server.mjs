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
        data = [{ category: "gizlet_os", requests: 80, unique_ips: 12 }];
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
