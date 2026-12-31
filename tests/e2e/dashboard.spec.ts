import { expect, test } from "@playwright/test";

test.describe("Gizlet Dashboard E2E", () => {
  test.beforeAll(async ({ request }) => {
    const seed = await request.post("/api/v1/dev/seed");
    expect(seed.ok()).toBeTruthy();
  });

  test("unauthenticated visitor sees sign-in guard pointing to gizlet.io/login", async ({ page }) => {
    await page.goto("/overview");
    await expect(page.getByRole("heading", { name: "Sign in to Gizlet Console" })).toBeVisible();
    const link = page.getByRole("link", { name: /Continue to gizlet\.io Sign In/i });
    const href = await link.getAttribute("href");
    expect(href).toContain("https://gizlet.io/login?next=");
  });

  test("non-staff user sees access restricted guard", async ({ page, request }) => {
    const res = await request.post("/api/v1/dev/user", {
      data: { id: "e2e_member", name: "Regular Member", email: "member@e2e.test", roles: [] },
    });
    expect(res.ok()).toBeTruthy();
    const body = (await res.json()) as { cookie: string };
    const [name, value] = body.cookie.split("=", 2);
    const origin = process.env.DASHBOARD_E2E_URL ?? "http://127.0.0.1:8789";
    await page.context().addCookies([{ name: name!, value: value!, url: origin }]);

    await page.goto("/overview");
    await expect(page.getByRole("heading", { name: "Access Restricted" })).toBeVisible();
    await expect(page.getByText("member@e2e.test")).toBeVisible();
  });

  test("editor only sees Blog CMS + Overview + Audit Log and cannot open Users", async ({ page, request }) => {
    const res = await request.post("/api/v1/dev/user", {
      data: { id: "e2e_editor", name: "Eve Editor", email: "eve@e2e.test", roles: ["editor"] },
    });
    const body = (await res.json()) as { cookie: string };
    const [name, value] = body.cookie.split("=", 2);
    const origin = process.env.DASHBOARD_E2E_URL ?? "http://127.0.0.1:8789";
    await page.context().addCookies([{ name: name!, value: value!, url: origin }]);

    await page.goto("/overview");
    await expect(page.getByRole("button", { name: "Blog CMS", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Users, Staff & Fame", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Gizlets & Featured", exact: true })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: /User Registrations/i })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: /App Publishes/i })).toHaveCount(0);

    // Direct navigation to admin route redirects to /overview
    await page.goto("/users");
    await expect(page).toHaveURL(/\/overview$/);
  });

  test("admin navigates via ⌘K, inspects Gizlet sheet, previews sandboxed HTML without XSS cookie/session theft, and verifies Audit Log", async ({
    page,
    request,
  }) => {
    const res = await request.post("/api/v1/dev/user", {
      data: { id: "e2e_admin", name: "Alice Admin", email: "alice@e2e.test", handle: "alice", roles: ["admin"] },
    });
    const body = (await res.json()) as { cookie: string };
    const [name, value] = body.cookie.split("=", 2);
    const origin = process.env.DASHBOARD_E2E_URL ?? "http://127.0.0.1:8789";
    await page.context().addCookies([{ name: name!, value: value!, url: origin }]);

    await page.goto("/overview");
    await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Users, Staff & Fame" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "User Registrations (30d)" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "App Publishes (30d)" })).toBeVisible();
    await page.getByRole("button", { name: "7d", exact: true }).click();
    await expect(page.getByRole("heading", { name: "User Registrations (7d)" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "App Publishes (7d)" })).toBeVisible();

    // Open command palette with Ctrl+K / Meta+K and jump to Gizlets
    await page.keyboard.press(process.platform === "darwin" ? "Meta+k" : "Control+k");
    await expect(page.getByPlaceholder(/Jump to workspace/i)).toBeVisible();
    await page.getByRole("button", { name: /Go to Gizlets & Featured/i }).click();
    await expect(page).toHaveURL(/\/gizlets/);

    // Open Overeaten detail sheet
    await page.getByText("Overeaten").first().click();
    await expect(page.getByRole("heading", { name: "github.com/gizlet/overeaten" })).toBeVisible();

    // Navigate to Blog CMS and verify sandboxed preview isolates malicious script
    await page.goto("/blog");
    await page.getByRole("button", { name: /New Post/i }).click();
    await page.getByPlaceholder("my-post-slug").fill("e2e-sandbox-test");
    await page.locator("select").nth(1).selectOption("html");
    await page.getByPlaceholder("Title (en)").fill("Sandbox Isolation Proof");

    // Inject HTML payload attempting to read parent cookies, localStorage, and fetch /api/v1/session
    const xssPayload = [
      "<div id='probe'>pending</div>",
      "<script>",
      "(async () => {",
      "  const results = { origin: window.origin, cookieErr: false, fetchOk: false };",
      "  try { void document.cookie; } catch (e) { results.cookieErr = true; }",
      "  try {",
      "    const r = await fetch('/api/v1/session', { credentials: 'include' });",
      "    results.fetchOk = r.ok;",
      "  } catch (e) { results.fetchOk = false; }",
      "  document.getElementById('probe').textContent = JSON.stringify(results);",
      "})();",
      "</script>",
    ].join("\n");

    const cmEditor = page.locator(".cm-content");
    await cmEditor.click();
    await page.keyboard.insertText(xssPayload);

    await page.getByRole("button", { name: "Sandboxed Preview" }).click();
    const iframe = page.locator('iframe[src="/blog-frame/preview"]');
    await expect(iframe).toBeVisible();

    const frame = page.frameLocator('iframe[src="/blog-frame/preview"]');
    const probe = frame.locator("#probe");
    await expect(probe).toContainText('"origin":"null"', { timeout: 10_000 });
    const parsed = JSON.parse((await probe.textContent()) ?? "{}") as {
      origin: string;
      cookieErr: boolean;
      fetchOk: boolean;
    };
    expect(parsed.origin).toBe("null");
    expect(parsed.cookieErr).toBe(true);
    expect(parsed.fetchOk).toBe(false);

    // Save draft, then verify mid-save edits are preserved across a delayed PUT response
    await page.getByRole("button", { name: "Save Draft" }).click();
    await expect(page.getByText(/Saved draft rev 1/i)).toBeVisible();

    let releaseDelayedSave!: () => void;
    const delayedGate = new Promise<void>((resolve) => {
      releaseDelayedSave = resolve;
    });
    await page.route("**/api/v1/blog/posts/*", async (route) => {
      if (route.request().method() === "PUT") {
        await delayedGate;
      }
      await route.continue();
    });

    await page.getByPlaceholder("Title (en)").fill("First In-Flight Title");
    await page.getByRole("button", { name: "Save Draft" }).click();
    // Edit again while the PUT is still in flight
    await page.getByPlaceholder("Title (en)").fill("Typed While Saving");
    releaseDelayedSave();
    await expect(page.getByText(/Saved draft rev 2/i)).toBeVisible();
    await expect(page.getByPlaceholder("Title (en)")).toHaveValue("Typed While Saving");
    await page.unroute("**/api/v1/blog/posts/*");

    // Clicking Save & Publish preserves the unsaved edit and publishes it cleanly
    await expect(page.getByRole("button", { name: "Save & Publish" })).toBeVisible();
    await page.getByRole("button", { name: "Save & Publish" }).click();
    await expect(page.getByText(/Published \/blog\/e2e-sandbox-test/i)).toBeVisible();
    await expect(page.getByPlaceholder("Title (en)")).toHaveValue("Typed While Saving");

    // Switching to another post while a save is in flight must not overwrite the newly active post's editor state
    let releaseSwitchSave!: () => void;
    const switchGate = new Promise<void>((resolve) => {
      releaseSwitchSave = resolve;
    });
    await page.route("**/api/v1/blog/posts/*", async (route) => {
      if (route.request().method() === "PUT") {
        await switchGate;
      }
      await route.continue();
    });
    await page.getByPlaceholder("Title (en)").fill("Pending Switch Title");
    await page.getByRole("button", { name: "Save Draft" }).click();
    // Switch to the seeded post while PUT is still pending
    await page.getByRole("button", { name: /Welcome to Gizlet Dashboard/i }).click();
    await expect(page.getByPlaceholder("Title (en)")).toHaveValue("Welcome to Gizlet Dashboard");
    releaseSwitchSave();
    await expect(page.getByText(/Saved draft rev 4/i)).toBeVisible();
    // Active editor must STILL hold Post B (slug hello-dashboard, title Welcome to Gizlet Dashboard)
    await expect(page.getByPlaceholder("my-post-slug")).toHaveValue("hello-dashboard");
    await expect(page.getByPlaceholder("Title (en)")).toHaveValue("Welcome to Gizlet Dashboard");
    await page.unroute("**/api/v1/blog/posts/*");

    // Verify Fame Seasons tab renders API fields properly (no [object Object] or missing state/date)
    await page.goto("/users");
    await page.getByRole("tab", { name: /Fame Seasons/i }).click();
    await expect(page.getByText("GRAPHITE / BRONZE")).toBeVisible();
    await expect(page.getByText("S0")).toBeVisible();
    await expect(page.getByText("active")).toBeVisible();

    await page.goto("/ops");
    await page.getByRole("tab", { name: /Audit Log/i }).click();
    await expect(page.getByText("blog.publish")).toBeVisible();
  });

  test("admin opens the quality queue, switches language, and scores one release package", async ({ page, request }) => {
    const res = await request.post("/api/v1/dev/user", {
      data: { id: "e2e_quality_admin", name: "Quality Admin", email: "quality@e2e.test", roles: ["admin"] },
    });
    expect(res.ok()).toBeTruthy();
    const body = (await res.json()) as { cookie: string };
    const [name, value] = body.cookie.split("=", 2);
    const origin = process.env.DASHBOARD_E2E_URL ?? "http://127.0.0.1:8789";
    await page.context().addCookies([{ name: name!, value: value!, url: origin }]);

    await page.goto("/quality");
    await expect(page).toHaveURL(/\/queues\?tab=quality$/);
    await expect(page.getByRole("heading", { name: "Pipeline Queues" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Composite formula & track weights" })).toBeVisible();
    await page.getByRole("tab", { name: /^Firefly/ }).click();
    await expect(page).toHaveURL(/\/queues\?tab=firefly$/);
    await expect(page.getByRole("heading", { name: "Firefly Judge" })).toBeVisible();
    await expect(page.getByPlaceholder("Search repo, tag, package, ID")).toBeVisible();
    await page.getByRole("button", { name: "中文", exact: true }).click();
    await expect(page.getByRole("heading", { name: "五路队列监控" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Firefly 初筛" })).toBeVisible();

    await page.getByRole("button", { name: "发布与安全扫描", exact: true }).click();
    await expect(page.getByRole("heading", { name: "发布版本、镜像队列与安全扫描" })).toBeVisible();
    await expect(page.getByText("github.com/gizlet/overeaten", { exact: true })).toBeVisible();
    await page.locator("tr", { hasText: "github.com/gizlet/overeaten" }).getByRole("button", { name: "质量评分", exact: true }).click();
    await expect(page.getByText("包质量评分")).toBeVisible();
    await expect(page.getByRole("button", { name: "正式评分", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "试运行", exact: true })).toBeVisible();
  });

  test("language switcher toggles Chinese and English across auth guard and dashboard pages and persists across reload", async ({
    page,
    request,
    browser,
  }) => {
    // 1. Signed-out guard switches immediately to Chinese and appends lang=zh-CN to login URL
    await page.goto("/overview");
    await expect(page.getByRole("heading", { name: "Sign in to Gizlet Console" })).toBeVisible();
    await page.getByRole("button", { name: "中文", exact: true }).click();
    await expect(page.getByRole("heading", { name: "登录 Gizlet 控制台" })).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
    const zhLoginHref = await page.getByRole("link", { name: /前往 gizlet\.io 登录/ }).getAttribute("href");
    expect(zhLoginHref).toContain("https://gizlet.io/login?next=");
    expect(zhLoginHref).toContain("&lang=zh-CN");

    // Persistence across reload
    await page.reload();
    await expect(page.getByRole("heading", { name: "登录 Gizlet 控制台" })).toBeVisible();

    // 2. Authenticated dashboard renders Chinese across every workspace
    const res = await request.post("/api/v1/dev/user", {
      data: { id: "e2e_zh_admin", name: "Lin Admin", email: "lin@e2e.test", handle: "lin", roles: ["admin"] },
    });
    const body = (await res.json()) as { cookie: string };
    const [name, value] = body.cookie.split("=", 2);
    const origin = process.env.DASHBOARD_E2E_URL ?? "http://127.0.0.1:8789";
    await page.context().addCookies([{ name: name!, value: value!, url: origin }]);

    await page.goto("/overview");
    await expect(page.getByRole("heading", { name: "总览" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "每日用户注册（近 30 天）" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "每日应用发布（近 30 天）" })).toBeVisible();
    await expect(page.getByText("口袋像素合成器")).toBeVisible();
    await expect(page.getByRole("button", { name: "应用与商店精选", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "博客管理", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "用户、角色与声望", exact: true })).toBeVisible();

    await page.getByRole("button", { name: "应用与商店精选", exact: true }).click();
    await expect(page.getByRole("heading", { name: "应用与商店精选" })).toBeVisible();
    await expect(page.getByText("自助大胃王")).toBeVisible();
    await expect(page.getByText("GBA 伴侣")).toBeVisible();
    await expect(page.getByText("Godot 4 Runtime")).toBeVisible();

    // Inspector header uses localized name in Chinese
    await page.getByText("自助大胃王").first().click();
    await expect(page.getByRole("heading", { name: "自助大胃王" })).toBeVisible();
    await page.getByRole("button", { name: "关闭" }).click();

    // Searching by Chinese localized name filters the gizlet list
    const searchInput = page.getByPlaceholder("搜索仓库、名称、作者、app_id…");
    await searchInput.fill("大胃王");
    await expect(page.getByText("自助大胃王")).toBeVisible();
    await expect(page.getByText("GBA 伴侣")).toHaveCount(0);
    await searchInput.fill("");

    // Store Featured tab also displays localized Chinese app names
    await expect(page.getByRole("tab", { name: "商店精选" })).toBeVisible();
    await page.getByRole("tab", { name: "商店精选" }).click();
    await expect(page.getByText("自助大胃王")).toBeVisible();

    // Command palette (⌘K) displays localized Chinese app names
    await page.keyboard.press(process.platform === "darwin" ? "Meta+k" : "Control+k");
    await page.getByPlaceholder("跳转到页面或搜索 Gizlet 应用…").fill("大胃王");
    await expect(page.getByRole("button", { name: /自助大胃王/ })).toBeVisible();
    await page.keyboard.press("Escape");

    // Switching back to EN updates app names back to English live
    await page.getByRole("button", { name: "EN", exact: true }).click();
    await expect(page.getByText("Overeaten", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "中文", exact: true }).click();
    await expect(page.getByText("自助大胃王", { exact: true })).toBeVisible();

    await page.getByRole("button", { name: "博客管理", exact: true }).click();
    await expect(page.getByRole("heading", { name: "博客内容管理" })).toBeVisible();
    await expect(page.getByRole("button", { name: "新建文章" })).toBeVisible();

    await page.getByRole("button", { name: "系统健康与审计日志", exact: true }).click();
    await expect(page.getByRole("heading", { name: "系统健康与审计日志" })).toBeVisible();

    // Switch back to EN live
    await page.getByRole("button", { name: "EN", exact: true }).click();
    await expect(page.getByRole("heading", { name: "System Health & Audit Log" })).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("lang", "en");

    // 3. Fresh browser with zh-CN locale automatically opens in Chinese without clicking
    const zhCtx = await browser.newContext({ locale: "zh-CN", baseURL: origin });
    const zhPage = await zhCtx.newPage();
    await zhPage.goto("/overview");
    await expect(zhPage.getByRole("heading", { name: "登录 Gizlet 控制台" })).toBeVisible();
    await zhCtx.close();

    // 4. Switching away from a URL containing ?lang=zh-CN removes lang (preserving other query params) and persists across reload
    await page.goto("/gizlets?lang=zh-CN&tab=featured");
    await expect(page.getByRole("heading", { name: "应用与商店精选" })).toBeVisible();
    await page.getByRole("button", { name: "EN", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Gizlets & Store Featured" })).toBeVisible();
    const afterSwitchUrl = new URL(page.url());
    expect(afterSwitchUrl.searchParams.has("lang")).toBe(false);
    expect(afterSwitchUrl.searchParams.get("tab")).toBe("featured");
    await page.reload();
    await expect(page.getByRole("heading", { name: "Gizlets & Store Featured" })).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
  });

  test("responsive layout, sticky sidebar, dark mode variants, and embedded tables have zero overflow or border bugs", async ({
    page,
    request,
  }) => {
    const res = await request.post("/api/v1/dev/user", {
      data: { id: "e2e_layout_admin", name: "Layout Admin", email: "layout@e2e.test", handle: "layout", roles: ["admin"] },
    });
    const body = (await res.json()) as { cookie: string };
    const [name, value] = body.cookie.split("=", 2);
    const origin = process.env.DASHBOARD_E2E_URL ?? "http://127.0.0.1:8789";
    await page.context().addCookies([{ name: name!, value: value!, url: origin }]);

    // Desktop (1360x900): sticky sidebar, colored borders preserved, no double table border or last-row border
    await page.setViewportSize({ width: 1360, height: 900 });
    await page.goto("/overview?lang=zh-CN");
    await expect(page.getByRole("heading", { name: "总览" })).toBeVisible();
    await expect(page.locator("div.rounded-lg.border table").first()).toBeVisible();

    const desktopMetrics = await page.evaluate(() => {
      const aside = document.querySelector("aside");
      const badge = document.querySelector('[class*="border-emerald-200"]');
      const cardTable = document.querySelector("div.rounded-lg.border table");
      const lastTd = cardTable?.querySelector("tbody tr:last-child td");
      return {
        horizOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        asidePosition: aside ? getComputedStyle(aside).position : null,
        badgeBorder: badge ? getComputedStyle(badge).borderTopColor : null,
        rootBorder: getComputedStyle(document.documentElement).getPropertyValue("--border").trim(),
        cardTableWrapperBorder: cardTable?.parentElement ? getComputedStyle(cardTable.parentElement).borderTopWidth : null,
        lastTdBorderBottom: lastTd ? getComputedStyle(lastTd).borderBottomWidth : null,
      };
    });
    expect(desktopMetrics.horizOverflow).toBe(false);
    expect(desktopMetrics.asidePosition).toBe("sticky");
    expect(desktopMetrics.badgeBorder).not.toBe("rgb(228, 228, 231)");
    expect(desktopMetrics.cardTableWrapperBorder).toBe("0px");
    expect(desktopMetrics.lastTdBorderBottom).toBe("0px");

    // Dark mode toggle activates Tailwind dark:* utilities (not stuck on light bg-emerald-50)
    const lightBadgeBg = await page.locator('[class*="bg-emerald-50"]').first().evaluate((el) => getComputedStyle(el).backgroundColor);
    await page.getByRole("button", { name: /切换深浅主题|Toggle theme/i }).click();
    const darkBadgeBg = await page.locator('[class*="bg-emerald-50"]').first().evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(darkBadgeBg).not.toBe(lightBadgeBg);

    // Tablet (768px) & Mobile (390px): zero horizontal overflow, language switcher stays single-line, drawer opens
    for (const width of [768, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await page.waitForTimeout(150);
      const narrow = await page.evaluate(() => {
        const zhBtn = Array.from(document.querySelectorAll("header button")).find((b) => b.textContent?.trim() === "中文");
        return {
          horizOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          zhBtnHeight: zhBtn ? Math.round(zhBtn.getBoundingClientRect().height) : 0,
        };
      });
      expect(narrow.horizOverflow).toBe(false);
      expect(narrow.zhBtnHeight).toBeLessThanOrEqual(30);
    }

    // Mobile drawer opens and navigates to Gizlets
    await page.getByRole("button", { name: /折叠|Toggle sidebar/i }).click();
    await expect(page.getByRole("button", { name: "应用与商店精选", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "应用与商店精选", exact: true }).click();
    await expect(page).toHaveURL(/\/gizlets/);
  });

  test("bootstrap admin manages DB admins with confirmation modal while DB admin sees locked admin switches", async ({
    page,
    request,
    browser,
  }) => {
    const origin = process.env.DASHBOARD_E2E_URL ?? "http://127.0.0.1:8789";

    // Provision a Bootstrap Admin (NO DB staffRole rows), a DB Admin, and a regular user
    const bootRes = await request.post("/api/v1/dev/user", {
      data: { id: "e2e_boot_admin", name: "Boot Super", email: "boot@e2e.test", handle: "boot", roles: [] },
    });
    expect(bootRes.ok()).toBeTruthy();
    const bootBody = (await bootRes.json()) as { cookie: string };

    const dbAdminRes = await request.post("/api/v1/dev/user", {
      data: { id: "e2e_db_admin", name: "DB Admin", email: "dbadmin@e2e.test", roles: ["admin"] },
    });
    expect(dbAdminRes.ok()).toBeTruthy();
    const dbAdminBody = (await dbAdminRes.json()) as { cookie: string };

    const targetRes = await request.post("/api/v1/dev/user", {
      data: { id: "e2e_target_user", name: "Target Dave", email: "dave@e2e.test", roles: [] },
    });
    expect(targetRes.ok()).toBeTruthy();

    // 1. DB Admin logs in: sees Database Admin Mode banner and disabled Admin switch
    const dbCtx = await browser.newContext({ baseURL: origin });
    const [dbCookieName, dbCookieVal] = dbAdminBody.cookie.split("=", 2);
    await dbCtx.addCookies([{ name: dbCookieName!, value: dbCookieVal!, url: origin }]);
    const dbPage = await dbCtx.newPage();
    await dbPage.goto("/users");
    await expect(dbPage.getByText("Database Admin Mode (staffRole)")).toBeVisible();
    await expect(dbPage.getByText("Config Locked")).toBeVisible();
    await expect(dbPage.getByRole("switch", { name: "Toggle admin role for dave@e2e.test" })).toBeDisabled();
    await dbCtx.close();

    // 2. Bootstrap Admin logs in with empty staffRole: sees Bootstrap Super-Admin Mode banner
    const [bootCookieName, bootCookieVal] = bootBody.cookie.split("=", 2);
    await page.context().addCookies([{ name: bootCookieName!, value: bootCookieVal!, url: origin }]);
    await page.goto("/users");
    await expect(page.getByText("Bootstrap Super-Admin Mode (Config)")).toBeVisible();
    await expect(page.getByText("Config Locked")).toBeVisible();

    const adminSwitch = page.getByRole("switch", { name: "Toggle admin role for dave@e2e.test" });
    await expect(adminSwitch).toBeEnabled();
    await expect(adminSwitch).toHaveAttribute("aria-checked", "false");

    // Click Admin switch -> confirmation dialog opens; Cancel leaves role unchanged
    await adminSwitch.click();
    await expect(page.getByRole("heading", { name: "Grant admin role to Target Dave?" })).toBeVisible();
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(adminSwitch).toHaveAttribute("aria-checked", "false");

    // Click Admin switch again and confirm -> user promoted to DB Admin
    await adminSwitch.click();
    await page.getByRole("button", { name: "Confirm Grant Admin" }).click();
    await expect(page.getByText("Granted admin")).toBeVisible();
    await expect(adminSwitch).toHaveAttribute("aria-checked", "true");

    // Revoke Admin via confirmation dialog -> returns to member
    await adminSwitch.click();
    await expect(page.getByRole("heading", { name: "Revoke admin role from Target Dave?" })).toBeVisible();
    await page.getByRole("button", { name: "Confirm Revoke Admin" }).click();
    await expect(page.getByText("Revoked admin")).toBeVisible();
    await expect(adminSwitch).toHaveAttribute("aria-checked", "false");
  });

  test("curator filters installer shelf, toggles awesome, sees readable portmaster badge without filter chip, and inspects new permissions", async ({
    page,
    request,
  }) => {
    const res = await request.post("/api/v1/dev/user", {
      data: { id: "e2e_curator", name: "Cora Curator", email: "curator@e2e.test", roles: ["curator"] },
    });
    expect(res.ok()).toBeTruthy();
    const body = (await res.json()) as { cookie: string };
    const [name, value] = body.cookie.split("=", 2);
    const origin = process.env.DASHBOARD_E2E_URL ?? "http://127.0.0.1:8789";
    await page.context().addCookies([{ name: name!, value: value!, url: origin }]);

    await page.goto("/gizlets");
    await expect(page.getByText("Shelf Launcher")).toBeVisible();
    await expect(page.getByText("PM Classic")).toBeVisible();
    // Legacy portmaster package still shows readable portmaster badge
    await expect(page.locator("tbody").getByText("portmaster", { exact: true })).toBeVisible();

    // Platform filter bar intentionally omits PortMaster while keeping ROM/native/port platforms
    const platformSelect = page.getByLabel("Filter platform");
    const platformValues = await platformSelect.locator("option").evaluateAll((opts) =>
      opts.map((opt) => (opt as HTMLOptionElement).value),
    );
    expect(platformValues).not.toContain("portmaster");
    expect(platformValues).toContain("gba");
    expect(platformValues).toContain("nes");

    // Shelf filter omits retired installer shelf while keeping launcher shelf
    const shelfValues = await page.getByLabel("Filter shelf").locator("option").evaluateAll((opts) =>
      opts.map((opt) => (opt as HTMLOptionElement).value),
    );
    expect(shelfValues).not.toContain("installer");
    expect(shelfValues).toContain("launcher");

    // Filter to Launcher shelf and toggle Awesome ON
    await page.getByLabel("Filter shelf").selectOption("launcher");
    await expect(page.getByText("Shelf Launcher")).toBeVisible();
    await expect(page.getByText("Overeaten")).toHaveCount(0);

    const awesomeSwitch = page.getByRole("switch", { name: "Toggle Awesome for Shelf Launcher" });
    await awesomeSwitch.click();
    await expect(awesomeSwitch).toHaveAttribute("aria-checked", "true");

    // Inspect Shelf Launcher: verifies launcher badge, subcategories, and assets.scan / store.install permissions in EN & ZH-CN
    await page.getByText("Shelf Launcher").first().click();
    await expect(page.getByText("Permissions (4)")).toBeVisible();
    await expect(page.getByText("Scan asset index")).toBeVisible();
    await expect(page.getByText("assets.scan", { exact: true })).toBeVisible();
    await expect(page.getByText("Queue store installs")).toBeVisible();
    await expect(page.getByText("store.install", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Close" }).click();

    await page.getByRole("button", { name: "中文", exact: true }).click();
    await expect(page.getByText("书架启动器").first()).toBeVisible();
    await page.getByText("书架启动器").first().click();
    await expect(page.getByText("系统权限 (4)")).toBeVisible();
    await expect(page.getByText("扫描资源索引")).toBeVisible();
    await expect(page.getByText("发起商店安装")).toBeVisible();
    await page.getByRole("button", { name: "关闭" }).click();
    await page.getByRole("button", { name: "EN", exact: true }).click();

    // Store Featured tab: shelf filter bar includes Launchers and has no Installers or PortMaster chip
    await page.getByRole("tab", { name: "Store Featured" }).click();
    const shelfGroup = page.getByRole("group", { name: "Filter Store Featured by shelf" });
    await expect(shelfGroup.getByRole("button", { name: /Installers/i })).toHaveCount(0);
    await expect(shelfGroup.getByRole("button", { name: /Launchers/i })).toBeVisible();
    await expect(shelfGroup.getByRole("button", { name: /PortMaster/i })).toHaveCount(0);

    await shelfGroup.getByRole("button", { name: /Launchers/i }).click();
    await expect(page.getByText("Shelf Launcher").first()).toBeVisible();

    // Clean up Awesome state back to false
    await page.getByRole("switch", { name: "Toggle Awesome for Shelf Launcher" }).first().click();
    await expect(page.getByText("No gizlets are currently marked Awesome.")).toBeVisible();
  });

  test("admin inspects Install Estimation Funnel, Real/Unregistered User Funnel, and Model Parameters in EN & ZH-CN", async ({
    page,
    request,
  }) => {
    const res = await request.post("/api/v1/dev/user", {
      data: { id: "e2e_analytics_admin", name: "Ana Analytics", email: "ana@e2e.test", roles: ["admin"] },
    });
    expect(res.ok()).toBeTruthy();
    const body = (await res.json()) as { cookie: string };
    const [name, value] = body.cookie.split("=", 2);
    const origin = process.env.DASHBOARD_E2E_URL ?? "http://127.0.0.1:8789";
    await page.context().addCookies([{ name: name!, value: value!, url: origin }]);

    await page.goto("/analytics");
    await expect(page.getByRole("tab", { name: "Installs & User Funnels" })).toHaveAttribute("data-state", "active");
    await expect(page.getByText("Zero client telemetry · Server-side estimate")).toBeVisible();
    await expect(page.getByText("Handheld Installs", { exact: true }).first()).toBeVisible();
    await expect(page.getByText("Desktop Installs", { exact: true }).first()).toBeVisible();
    await expect(page.getByText("Real Unique Users", { exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Handheld Install Funnel (Devices)" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Desktop Install Funnel (Devices)" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Real User Funnel (People)" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Calibration Parameters" })).toBeVisible();
    await expect(page.getByText("IP Drift Factor")).toBeVisible();
    await expect(page.getByText("Unregistered Share")).toBeVisible();
    await expect(page.getByText("Same-Wi-Fi Merge Rate")).toBeVisible();
    await expect(page.getByText("Non-Real Traffic Share")).toBeVisible();

    // Expand and collapse the optional trend & purity details drawer
    const drawerBtn = page.getByRole("button", { name: /Daily trend & traffic purity breakdown/i });
    await expect(drawerBtn).toHaveAttribute("aria-expanded", "false");
    await drawerBtn.click();
    await expect(drawerBtn).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByText("Traffic Purity Breakdown", { exact: true })).toBeVisible();
    await drawerBtn.click();
    await expect(drawerBtn).toHaveAttribute("aria-expanded", "false");

    // Toggle exclude staff switch cleanly
    const staffSwitch = page.getByRole("switch", { name: "Exclude staff/test" });
    await expect(staffSwitch).toHaveAttribute("aria-checked", "true");
    await staffSwitch.click();
    await expect(staffSwitch).toHaveAttribute("aria-checked", "false");
    await staffSwitch.click();
    await expect(staffSwitch).toHaveAttribute("aria-checked", "true");

    // Switch to Chinese and verify localized funnel headings & parameters
    await page.getByRole("button", { name: "中文", exact: true }).click();
    await expect(page.getByRole("tab", { name: "装机与用户漏斗" })).toHaveAttribute("data-state", "active");
    await expect(page.getByRole("heading", { name: "掌机装机量漏斗（质子 OS · 台）" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "桌面版装机量漏斗（Win + Mac · 台）" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "真实用户漏斗（按去重用户 · 人）" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "估算参数" })).toBeVisible();
    await expect(page.getByText("零客户端遥测 · 服务端估算")).toBeVisible();

    // Hovering across every funnel stage MUST cause 0px layout shift (no page jumping/jitter)
    const measureLayout = () =>
      page.evaluate(() => ({
        scrollH: document.documentElement.scrollHeight,
        svgRects: Array.from(document.querySelectorAll('svg[role="img"]')).map((el) => {
          const r = el.getBoundingClientRect();
          return { top: Math.round(r.top + window.scrollY), height: Math.round(r.height) };
        }),
      }));
    const baseline = await measureLayout();
    expect(baseline.svgRects.length).toBe(3);
    const stageButtons = page.locator('svg[role="img"] g[role="button"]');
    const stageCount = await stageButtons.count();
    expect(stageCount).toBeGreaterThanOrEqual(10);
    for (let i = 0; i < stageCount; i++) {
      await stageButtons.nth(i).hover();
      expect(await measureLayout()).toEqual(baseline);
    }

    // Verify URL sync when switching tabs
    await page.getByRole("tab", { name: "活跃度与来源" }).click();
    await expect(page).toHaveURL(/\/analytics\?tab=activity$/);
    await page.getByRole("tab", { name: "装机与用户漏斗" }).click();
    await expect(page).toHaveURL(/\/analytics$/);

    // Zero horizontal overflow on desktop & mobile
    for (const width of [1360, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await page.waitForTimeout(100);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
      expect(overflow).toBe(false);
    }
  });
});
