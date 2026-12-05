import { expect, test } from "@playwright/test";

/** /demo runs entirely on synthetic history — no mocks, no GitHub. */

test("the demo repo renders and inspects without any network", async ({ page, isMobile }) => {
  let apiCalls = 0;
  await page.route("**/api/**", (route) => {
    apiCalls++;
    return route.abort();
  });

  await page.goto("/demo");
  const graph = page.getByRole("listbox", { name: "Commit graph, 40 commits" });
  await expect(graph).toBeVisible();
  await expect(page.getByRole("button", { name: "Trace main", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Trace develop", exact: true })).toBeVisible();

  // The message/hash side of a row opens the commit view (the graph side traces).
  const message = page.getByText("Release v0.3.0", { exact: true });
  if (isMobile) await message.tap();
  else await message.click();
  const inspector = page.getByRole("complementary", { name: /Commit/ });
  await expect(inspector).toContainText("v0.3.0");
  await expect(inspector.getByRole("link")).toHaveCount(0);

  expect(apiCalls).toBe(0);
});

test("desktop Agent narrows the graph without moving its left edge", async ({ page, isMobile }) => {
  test.skip(isMobile, "phone uses separate Graph and Agent tabs");
  await page.goto("/demo");
  const repoName = page.getByRole("heading", { level: 1 });
  const viewport = page.locator("[data-graph-viewport]");
  const before = (await viewport.boundingBox())!;
  const titleBefore = (await repoName.boundingBox())!;
  await page.getByRole("button", { name: "Open Chronos Agent" }).click();
  const agent = page.getByRole("button", { name: "Minimize Agent" }).locator("xpath=ancestor::aside");
  await expect(agent).toBeVisible();
  const panel = (await agent.boundingBox())!;
  const after = (await viewport.boundingBox())!;
  expect(after.x).toBeCloseTo(before.x, 0);
  expect((await repoName.boundingBox())!.x).toBeCloseTo(titleBefore.x, 0);
  expect(after.width).toBeLessThan(before.width);
  expect(after.x + after.width).toBeLessThan(panel.x);
  expect(panel.y).toBeLessThan(after.y);
  await page.getByText("Release v0.3.0", { exact: true }).click();
  await expect(page.getByRole("complementary", { name: /Commit/ })).toBeVisible();
});

// The screenshot regression (COA-747) was a ~1000×510 window with Agent stacked
// under a squeezed graph. Pin side-by-side layout at narrow desktop sizes, after
// a round trip through another route, and with the panel closed.
for (const viewport of [{ width: 1000, height: 510 }, { width: 720, height: 600 }]) {
  test(`desktop Agent stays beside the graph at ${viewport.width}×${viewport.height}`, async ({ page, isMobile }) => {
    test.skip(isMobile, "phone uses separate Graph and Agent tabs");
    await page.setViewportSize(viewport);
    await page.goto("/demo");
    // Client-side round trip: brand link home, then browser Back.
    await page.getByRole("link", { name: "Chronos", exact: true }).click();
    await expect(page).toHaveURL(/\/$/);
    await page.goBack();
    await expect(page).toHaveURL(/\/demo$/);
    const scrollArea = page.locator("[data-graph-viewport]");
    await expect(scrollArea).toBeVisible();
    await expect(page.locator("aside")).toHaveCount(0);

    await page.getByRole("button", { name: "Open Chronos Agent" }).click();
    const agent = page.getByRole("button", { name: "Minimize Agent" }).locator("xpath=ancestor::aside");
    await expect(agent).toBeVisible();
    // Let the flex-basis transition settle before measuring.
    await expect.poll(async () => (await agent.boundingBox())!.width).toBeGreaterThan(viewport.width * 0.3);
    const panel = (await agent.boundingBox())!;
    const g = (await scrollArea.boundingBox())!;
    expect(g.x + g.width).toBeLessThanOrEqual(panel.x);
    expect(panel.x + panel.width).toBeLessThanOrEqual(viewport.width + 1);
    expect(panel.y + panel.height).toBeGreaterThan(viewport.height - 80);
    const composer = (await agent.getByPlaceholder(/Ask about this graph/).boundingBox())!;
    expect(composer.y + composer.height).toBeGreaterThan(viewport.height - 120);
    // Only one Agent panel in the page: the mobile tab pane stays hidden.
    await expect(page.locator("#repo-panel-agent")).toBeHidden();

    await page.getByRole("button", { name: "Minimize Agent" }).click();
    await expect(page.getByRole("button", { name: "Open Chronos Agent" })).toBeVisible();
    await expect(agent).toBeHidden();
    await expect.poll(async () => (await scrollArea.boundingBox())!.width).toBeGreaterThan(viewport.width * 0.85);
  });
}

test("desktop commit inspector docks in the graph card without moving lanes (COA-810)", async ({ page, isMobile }) => {
  test.skip(isMobile, "phone keeps the bottom sheet");
  await page.goto("/demo");
  const graph = page.getByRole("listbox", { name: /commit graph/i });
  const row = page.getByRole("option").filter({ hasText: "Release v0.3.0" });
  const node = graph.locator("svg circle").first();
  const zoom = page.getByRole("button", { name: "Zoom in" });
  const nodeBefore = (await node.boundingBox())!;
  const rowBefore = (await row.boundingBox())!;
  const viewport = page.locator("[data-graph-viewport]");
  const graphBefore = (await viewport.boundingBox())!;

  await page.getByText("Release v0.3.0", { exact: true }).click();
  const inspector = page.getByRole("complementary", { name: /Commit/ });
  await expect(inspector).toContainText("v0.3.0");
  // Wait out the width transition: two consecutive reads agree.
  let lastWidth = -1;
  await expect
    .poll(async () => {
      const width = (await inspector.boundingBox())!.width;
      const settled = width > 200 && Math.abs(width - lastWidth) < 0.5;
      lastWidth = width;
      return settled;
    })
    .toBe(true);
  const panel = (await inspector.boundingBox())!;
  const graphAfter = (await viewport.boundingBox())!;

  // Lanes stay put; only the message column gives up width.
  expect((await node.boundingBox())!.x).toBeCloseTo(nodeBefore.x, 0);
  const rowAfter = (await row.boundingBox())!;
  expect(rowAfter.width).toBeLessThan(rowBefore.width - panel.width / 2);
  expect(rowAfter.x + rowAfter.width).toBeLessThanOrEqual(panel.x + 1);
  // Docked inside the card: right of the scroll area, level with it, card edge unchanged.
  expect(panel.x).toBeCloseTo(graphAfter.x + graphAfter.width, 0);
  expect(panel.y).toBeCloseTo(graphAfter.y, 0);
  expect(Math.abs(panel.x + panel.width - (graphBefore.x + graphBefore.width))).toBeLessThanOrEqual(2);
  // Zoom controls stay over the graph, not the inspector.
  expect((await zoom.boundingBox())!.x).toBeLessThan(panel.x);

  await page.getByRole("button", { name: "Close inspector" }).click();
  await expect.poll(async () => (await row.boundingBox())!.width).toBeCloseTo(rowBefore.width, 0);
});

test("active branches fit one line; the finder filters, traces and closes cleanly (COA-811)", async ({ page, isMobile }) => {
  // Phone at 360 (narrow Android) to keep the finder honest at the edge.
  await page.setViewportSize(isMobile ? { width: 360, height: 780 } : { width: 1000, height: 640 });
  await page.goto("/demo");
  if (!isMobile) await page.getByRole("button", { name: "Open Chronos Agent" }).click();

  const rail = page.getByRole("group", { name: "Active branches" });
  await expect(rail).toContainText("5 branches");
  // One line: no taller than a single chip row plus padding.
  expect((await rail.boundingBox())!.height).toBeLessThan(56);
  // At this width something must overflow, or the rest of the test is vacuous.
  const more = rail.getByRole("button", { name: /^\+\d+ more$/ });
  await expect(more).toBeVisible();

  let apiCalls = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.startsWith("/api/")) apiCalls++;
  });

  // "/" opens the finder from anywhere that isn't a text field.
  await page.locator("h1").click();
  await page.keyboard.press("/");
  const finder = page.getByRole("dialog", { name: "Find an active branch" });
  await expect(finder).toBeVisible();
  const input = finder.getByRole("combobox");
  await expect(input).toBeFocused();
  // The finder sits inside the graph card, edge to edge at most.
  const card = (await page.getByRole("listbox", { name: /commit graph/i }).boundingBox())!;
  const panel = (await finder.boundingBox())!;
  expect(panel.x).toBeGreaterThanOrEqual(card.x - 1);
  expect(panel.x + panel.width).toBeLessThanOrEqual(card.x + card.width + 1);
  await expect(finder.getByRole("option")).toHaveCount(5);

  await input.fill("open-edges");
  await expect(finder.getByRole("option")).toHaveCount(1);
  await input.press("Enter");
  await expect(finder).toBeHidden();
  // Enter = click a chip: select the tip (commit view opens) and trace it.
  await expect(page.getByRole("complementary", { name: /Commit/ })).toContainText("Complete edges on backfill");
  const selectedRow = page.getByRole("option", { selected: true });
  await expect(selectedRow).toContainText("Complete edges on backfill");

  // Escape closes only the finder: Agent stays open, selection survives.
  await more.click();
  await expect(finder).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(finder).toBeHidden();
  await expect(selectedRow).toContainText("Complete edges on backfill");
  if (!isMobile) await expect(page.getByRole("button", { name: "Minimize Agent" })).toBeVisible();

  expect(apiCalls).toBe(0);
});

test("the branch finder centres over a docked commit inspector (COA-811)", async ({ page, isMobile }) => {
  test.skip(isMobile, "phone inspector is a bottom sheet");
  await page.goto("/demo");
  await page.getByText("Release v0.3.0", { exact: true }).click();
  const inspector = page.getByRole("complementary", { name: /Commit/ });
  // Let the dock finish opening before the finder measures it.
  let lastWidth = -1;
  await expect
    .poll(async () => {
      const width = (await inspector.boundingBox())!.width;
      const settled = width > 200 && Math.abs(width - lastWidth) < 0.5;
      lastWidth = width;
      return settled;
    })
    .toBe(true);
  await page.locator("h1").click();
  await page.keyboard.press("/");
  const finder = page.getByRole("dialog", { name: "Find an active branch" });
  await expect(finder).toBeVisible();
  const dock = (await inspector.boundingBox())!;
  const panel = (await finder.boundingBox())!;
  const leftInset = panel.x - dock.x;
  const rightInset = dock.x + dock.width - (panel.x + panel.width);
  expect(Math.abs(leftInset - rightInset)).toBeLessThanOrEqual(1);
  expect(leftInset).toBeGreaterThan(0);
});

test("clearing a traced branch chip never opens the commit view (COA-811)", async ({ page }) => {
  await page.goto("/demo");
  const rail = page.getByRole("group", { name: "Active branches" });
  const chip = rail.getByRole("button", { name: "develop", exact: true });
  // Attribute locator: role queries skip the closed (aria-hidden) inspector.
  const inspector = page.locator('[role="complementary"][aria-label^="Commit"]');

  // First click: trace + reveal the tip (commit view opens).
  await chip.click();
  await expect(chip).toHaveAttribute("aria-pressed", "true");
  await expect(inspector).toHaveAttribute("aria-hidden", "false");

  // Close the commit view, then clear the trace: it must stay closed.
  await page.getByRole("button", { name: "Close inspector" }).click();
  await expect(inspector).toHaveAttribute("aria-hidden", "true");
  await chip.click();
  await expect(chip).toHaveAttribute("aria-pressed", "false");
  await expect(inspector).toHaveAttribute("aria-hidden", "true");

  // Trace again (opens on the tip), then clear: both trace and view close.
  await chip.click();
  await expect(inspector).toHaveAttribute("aria-hidden", "false");
  await chip.click();
  await expect(chip).toHaveAttribute("aria-pressed", "false");
  await expect(inspector).toHaveAttribute("aria-hidden", "true");

  // The finder always reveals: picking the traced branch keeps it traced.
  await chip.click();
  await page.locator("h1").click();
  await page.keyboard.press("/");
  await page.getByRole("combobox").fill("develop");
  await page.keyboard.press("Enter");
  await expect(chip).toHaveAttribute("aria-pressed", "true");
  await expect(inspector).toHaveAttribute("aria-hidden", "false");
});

test("Agent input stays put when context pills appear (COA-811)", async ({ page, isMobile }) => {
  test.skip(isMobile, "desktop Agent pane");
  await page.setViewportSize({ width: 1200, height: 720 });
  await page.goto("/demo");
  await page.getByRole("button", { name: "Open Chronos Agent" }).click();
  const input = page.locator("aside").getByPlaceholder(/Ask about this graph/);
  await expect(input).toBeVisible();
  // Wait for the pane to finish opening: two consecutive reads agree.
  const settledY = async () => {
    let last = Number.NaN;
    let settled = Number.NaN;
    await expect
      .poll(async () => {
        const y = (await input.boundingBox())!.y;
        const done = Math.abs(y - last) < 0.5;
        last = y;
        if (done) settled = y;
        return done;
      })
      .toBe(true);
    return settled;
  };
  const before = await settledY();

  await page.getByText("Release v0.3.0", { exact: true }).click();
  const facts = page.locator("aside").getByRole("list", { name: "Current graph focus" });
  await expect(facts).toContainText("inspect");
  // Pills sit above the input, and the input hasn't moved.
  const after = await settledY();
  expect((await facts.boundingBox())!.y).toBeLessThan(after);
  expect(after).toBeCloseTo(before, 0);

  // Select-all takes content, not chrome.
  await page.locator("h1").click();
  await page.keyboard.press("ControlOrMeta+a");
  const selected = await page.evaluate(() => getSelection()!.toString());
  expect(selected).toContain("chronos");
  for (const chrome of ["Skip to content", "5 branches", "Glance", "100%"]) {
    expect(selected).not.toContain(chrome);
  }
});

test("phone Agent tab is a flush pane on the page gutter, like desktop", async ({ page, isMobile }) => {
  test.skip(!isMobile, "phone Graph | Agent tabs");
  await page.goto("/demo");
  await page.getByRole("tab", { name: "Agent" }).click();
  const pane = page.locator("#repo-panel-agent");
  await expect(pane).toBeVisible();
  const box = (await pane.boundingBox())!;
  const viewport = page.viewportSize()!;
  // Edge to edge, no inset card.
  expect(box.x).toBeCloseTo(0, 0);
  expect(box.x + box.width).toBeCloseTo(viewport.width, 0);
  // Content shares the brand's gutter.
  const brand = (await page.getByRole("link", { name: "Chronos", exact: true }).boundingBox())!;
  const input = (await pane.getByPlaceholder(/Ask about this graph/).boundingBox())!;
  expect(input.x).toBeCloseTo(brand.x, 0);
});

test("phone graph runs edge to edge with content on the page gutter", async ({ page, isMobile }) => {
  test.skip(!isMobile, "phone layout");
  await page.goto("/demo");
  const rail = page.getByRole("group", { name: "Active branches" });
  await expect(rail).toBeVisible();
  // Actually painted at the screen edge (a clipping ancestor would hide it,
  // which bounding boxes alone don't reveal).
  const railBox = (await rail.boundingBox())!;
  const edgeHit = await page.evaluate(
    ({ y }) => Boolean(document.elementFromPoint(1, y)?.closest('[aria-label="Active branches"]')),
    { y: railBox.y + railBox.height / 2 },
  );
  expect(edgeHit).toBe(true);
  // Title, rail chips and first lane share the brand's gutter.
  const brand = (await page.getByRole("link", { name: "Chronos", exact: true }).boundingBox())!;
  expect((await page.locator("h1").boundingBox())!.x).toBeCloseTo(brand.x, 0);
  expect((await rail.getByRole("button", { name: "main", exact: true }).boundingBox())!.x).toBeCloseTo(brand.x, 0);
  // The count yields on phones; "+N more" still carries it.
  await expect(rail.getByText(/^\d+ branches$/)).toBeHidden();
});

test("commit rows honor saved metadata preferences after reload", async ({ page }) => {
  await page.goto("/demo");
  const row = page.getByRole("option").filter({ hasText: "Release v0.3.0" });
  const metadata = row.getByTitle("Drag into Agent for context");
  await expect(metadata).toHaveCount(1);

  await page.evaluate(() => localStorage.setItem("chronos-commit-columns", "date"));
  await page.reload();
  await expect(metadata).toHaveCount(2);
  await expect(metadata.last()).toHaveText(/^\d{4}-\d{2}-\d{2}$/);
});

test("scrolling past a tip pins its badge; clicking it jumps back", async ({ page }) => {
  await page.goto("/demo");
  const graph = page.getByRole("listbox", { name: /commit graph/i });
  await expect(graph).toBeVisible();
  await expect(page.locator('[data-pinned="develop"]')).toHaveCount(0); // tip in view

  const viewport = page.locator("[data-graph-viewport]");
  await viewport.evaluate((el) => el.scrollTo({ top: 800 }));
  const pinnedDevelop = page.locator('[data-pinned="develop"]');
  await expect(pinnedDevelop).toBeVisible();
  await expect(page.locator('[data-pinned="main"]')).toBeVisible();

  await pinnedDevelop.click();
  await expect(pinnedDevelop).toHaveCount(0); // back at the tip → unpinned
  await expect(viewport).toHaveJSProperty("scrollTop", 0);
});

test("Glance mode hides landed branches and folds staged ones (COA-75)", async ({
  page,
  isMobile,
}) => {
  await page.goto("/demo");
  // Full history first (DOM is virtualized, so assert totals via the label).
  await expect(page.getByRole("listbox", { name: /Commit graph, 40 commits/ })).toBeVisible();
  await expect(page.getByText(/^2 commits$/)).toHaveCount(0);

  const glance = page.getByRole("button", { name: "Glance" });
  await expect(glance).toBeEnabled();
  if (isMobile) await glance.tap();
  else await glance.click();
  await expect(glance).toHaveAttribute("aria-pressed", "true");

  // Landed features drop out; a develop-staged feature folds to a capsule —
  // including when its live tip ref still exists (COA-209).
  await expect(page.getByRole("listbox", { name: /Commit graph, 23 commits/ })).toBeVisible();
  await expect(page.getByText(/^2 commits$/)).toBeVisible();
  await expect(page.getByRole("button", { name: /Trace feature\/open-edges/ })).toBeVisible();
  // Per-commit messages on the staged branch are gone (folded into the capsule).
  await expect(page.getByText("Dashed stubs for unloaded parents")).toHaveCount(0);
  // develop's own trunk stays expanded.
  await expect(page.getByText("Merge feature/open-edges into develop")).toBeVisible();

  if (isMobile) await glance.tap();
  else await glance.click();
  await expect(page.getByRole("listbox", { name: /Commit graph, 40 commits/ })).toBeVisible();
});

test("clicking a branch badge traces its line; clicking again clears (COA-84)", async ({
  page,
  isMobile,
}) => {
  await page.goto("/demo");
  const graph = page.getByRole("listbox", { name: /commit graph/i });
  await expect(graph).toBeVisible();

  const develop = page.getByRole("button", { name: /Trace develop/ });
  if (isMobile) await develop.tap();
  else await develop.click();

  // Pressed state flips and some rows dim (off-line commits recede).
  await expect(page.getByRole("button", { name: /Clear trace/ })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  expect(await page.locator('[role="option"][data-dimmed]').count()).toBeGreaterThan(0);

  const toggled = page.getByRole("button", { name: /Clear trace/ });
  if (isMobile) await toggled.tap();
  else await toggled.click();
  await expect(page.locator('[role="option"][data-dimmed]')).toHaveCount(0);
});

test("switching branches then untoggling clears — no stale highlight resurfaces", async ({
  page,
}) => {
  await page.goto("/demo");
  await expect(page.getByRole("listbox", { name: /commit graph/i })).toBeVisible();

  await page.getByRole("button", { name: /Trace main/ }).click();
  await page.getByRole("button", { name: /Trace develop/ }).click(); // switch
  await expect(page.getByRole("button", { name: /Clear trace of develop/ })).toBeVisible();
  // Untoggle the active branch → back to default, NOT back to main.
  await page.getByRole("button", { name: /Clear trace of develop/ }).click();
  await expect(page.locator('[role="option"][data-dimmed]')).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Clear trace/ })).toHaveCount(0);
});

test("Escape clears an active trace from anywhere", async ({ page }) => {
  await page.goto("/demo");
  await expect(page.getByRole("listbox", { name: /commit graph/i })).toBeVisible();

  await page.getByRole("button", { name: /Trace develop/ }).click();
  await expect(page.locator('[role="option"][data-dimmed]').first()).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator('[role="option"][data-dimmed]')).toHaveCount(0);
});

test("the graph side of a row traces; the message side opens the commit", async ({
  page,
  isMobile,
}) => {
  await page.goto("/demo");
  const release = page.getByRole("option", { name: /Release v0\.4\.0/ });
  const box = (await release.boundingBox())!;

  // Tap the far-left graph/lane gutter → highlights the branch (no commit view).
  if (isMobile) await release.tap({ position: { x: 4, y: box.height / 2 } });
  else await release.click({ position: { x: 4, y: box.height / 2 } });
  await expect(page.locator('[role="option"][data-dimmed]').first()).toBeVisible();
  await expect(page.getByRole("complementary", { name: /Commit/ })).toBeHidden();

  // Tap the message text → opens the commit view.
  const message = page.getByText("Release v0.4.0", { exact: true });
  if (isMobile) await message.tap();
  else await message.click();
  await expect(page.getByRole("complementary", { name: /Commit/ })).toBeVisible();
});

test("long-press a commit peeks it (no commit view); Escape collapses", async ({ page }) => {
  await page.goto("/demo");
  const row = page.getByRole("option", { name: /Spike: summarize a branch with ZDR-only AI/ });
  await expect(row).toBeVisible();
  await expect(row).not.toHaveAttribute("data-expanded", "true");

  // Long-press: pointer down, hold past the 450ms threshold, release.
  await row.dispatchEvent("pointerdown", { clientX: 300, clientY: 0 });
  await expect(row).toHaveAttribute("data-expanded", "true"); // peeked inline…
  await row.dispatchEvent("pointerup", {});
  await expect(page.getByRole("complementary", { name: /Commit/ })).toBeHidden(); // …no overlay

  await page.keyboard.press("Escape");
  await expect(row).not.toHaveAttribute("data-expanded", "true"); // collapsed
});

test("tapping the SHA in the commit view copies it", async ({ page, context, browserName }) => {
  test.skip(browserName !== "chromium", "clipboard permission API is chromium-only here");
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/demo");

  await page.getByText("Release v0.4.0", { exact: true }).click(); // open the commit view
  const copy = page.getByRole("button", { name: /Copy full SHA/ });
  await expect(copy).toBeVisible();
  await copy.click();

  await expect(copy).toContainText("Copied"); // feedback
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  expect(clip).toMatch(/^[0-9a-f]{40}$/); // the full sha landed on the clipboard
});

test("the commit hash is hidden in the row meta on phones", async ({ page, isMobile }) => {
  test.skip(!isMobile, "the hash column only collapses at the phone breakpoint");
  await page.goto("/demo");
  const row = page.getByRole("option", { name: /Release v0\.4\.0/ });
  await expect(row).toBeVisible();
  // The 7-char short sha shown in the row meta is not rendered on phones.
  await expect(row.locator("text=/^[0-9a-f]{7}$/")).toHaveCount(0);
});

test("theme toggle collapses to an icon on phones and expands on tap", async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile, "the collapse behavior is phone-only");
  await page.goto("/demo");

  const trigger = page.getByRole("button", { name: /Change theme/ });
  await expect(trigger).toBeVisible();
  await expect(page.getByRole("radio", { name: "Light theme" })).toBeHidden();

  await trigger.tap();
  const light = page.getByRole("radio", { name: "Light theme" });
  await expect(light).toBeVisible();
  await light.tap();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

  // Stays open after selecting; tapping elsewhere collapses it.
  await page.getByRole("heading", { level: 1 }).tap();
  await expect(page.getByRole("radio", { name: "Light theme" })).toBeHidden();
  await expect(trigger).toBeVisible();
});

test("theme toggle is collapsed on wide screens too", async ({ page, isMobile }) => {
  test.skip(isMobile, "phone collapse is covered by the guest theme control test");
  await page.goto("/demo");
  const trigger = page.getByRole("button", { name: /Change theme/ });
  await expect(trigger).toBeVisible();
  for (const name of ["System theme", "Dark theme", "Light theme"]) {
    await expect(page.getByRole("radio", { name })).toBeHidden();
  }
  await trigger.click();
  for (const name of ["System theme", "Dark theme", "Light theme"]) {
    await expect(page.getByRole("radio", { name })).toBeVisible();
  }
});

test("the theme-color meta tracks the active theme (mobile status bar)", async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, "desktop header control; phone uses the same trigger");
  await page.goto("/demo");
  const meta = page.locator('meta[name="theme-color"]');
  await expect(meta).toHaveCount(1); // exactly one, JS-managed

  const trigger = page.getByRole("button", { name: /Change theme/ });
  await trigger.click();
  await page.getByRole("radio", { name: "Dark theme" }).click();
  await expect(meta).toHaveAttribute("content", "#0a0c10"); // --bg dark
  await trigger.click();
  await page.getByRole("radio", { name: "Light theme" }).click();
  await expect(meta).toHaveAttribute("content", "#f7f4ed"); // --bg light (Sumi-e paper)
});

test("graph animations are neutralized under prefers-reduced-motion (COA-95)", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/demo");
  const graph = page.getByRole("listbox", { name: /commit graph/i });
  await expect(graph).toBeVisible();

  // The global override (app/globals.css) zeroes transition durations.
  const rowDuration = await page
    .getByRole("option")
    .first()
    .evaluate((el) => Number.parseFloat(getComputedStyle(el).transitionDuration));
  expect(rowDuration).toBeLessThanOrEqual(0.001); // effectively instant

  // Behavior still works with motion off: trace dims, Glance reflows.
  await page.getByRole("button", { name: /Trace develop/ }).click();
  await expect(page.locator('[role="option"][data-dimmed]').first()).toBeVisible();
  await page.getByRole("button", { name: "Glance" }).click();
  await expect(page.getByRole("listbox", { name: /Commit graph, 23 commits/ })).toBeVisible();
});

test("long-press reveals a long branch name in full (COA-99)", async ({ page }) => {
  await page.goto("/demo");
  const longName = "feature/ai-branch-summaries-zdr-spike";
  const badge = page.getByRole("button", { name: `Trace ${longName}` });
  await expect(badge).toBeVisible();

  const isClipped = (el: Element) => el.scrollWidth - el.clientWidth > 1;
  expect(await badge.evaluate(isClipped)).toBe(true); // collapsed: ellipsized

  const row = page.getByRole("option", { name: /Sketch consent surface for AI calls/ });
  await row.dispatchEvent("pointerdown", { clientX: 300, clientY: 0 });
  await expect(row).toHaveAttribute("data-expanded", "true");
  await row.dispatchEvent("pointerup", {});

  // Expanded: the badge shows the whole name (wraps, not clipped).
  await expect.poll(() => badge.evaluate(isClipped)).toBe(false);
});

test("the home page links to the demo", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("link", { name: /explore the demo repo/ }).click();
  await expect(page).toHaveURL(/\/demo$/);
  await expect(page.getByRole("listbox", { name: /commit graph/i })).toBeVisible();
});

test("guest theme control is one trigger left of Sign in; a pick closes it", async ({ page }) => {
  await page.goto("/demo");
  const header = page.locator("header");
  const trigger = header.getByRole("button", { name: /^Theme: .*Change theme$/ });
  await expect(trigger).toBeVisible();
  await expect(header.getByRole("radio").first()).toBeHidden();
  const signIn = header.getByRole("link", { name: "Sign in" });
  if (await signIn.count()) {
    expect((await trigger.boundingBox())!.x).toBeLessThan((await signIn.boundingBox())!.x);
  }
  await trigger.click();
  const light = header.getByRole("radio", { name: "Light theme" });
  await expect(light).toBeVisible();
  await light.click();
  await expect(header.getByRole("radio").first()).toBeHidden();
  await expect(trigger).toBeFocused();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
});

test("Escape clears the graph first, then closes Agent", async ({ page, isMobile }) => {
  test.skip(isMobile, "desktop Agent pane");
  await page.goto("/demo");
  await page.getByRole("button", { name: "Open Chronos Agent" }).click();
  const minimize = page.getByRole("button", { name: "Minimize Agent" });
  await expect(minimize).toBeVisible();
  const chip = page.getByRole("group", { name: "Active branches" }).getByRole("button", { name: "develop", exact: true });
  await chip.click();
  await expect(chip).toHaveAttribute("aria-pressed", "true");

  await page.locator("h1").click();
  await page.keyboard.press("Escape");
  await expect(chip).toHaveAttribute("aria-pressed", "false");
  await expect(minimize).toBeVisible(); // Agent stays open

  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Open Chronos Agent" })).toBeVisible();
});
