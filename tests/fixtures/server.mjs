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
