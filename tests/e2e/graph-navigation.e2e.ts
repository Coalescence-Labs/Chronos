import { expect, test } from "@playwright/test";

test("search jumps to a commit hidden by Glance", async ({ page, isMobile }) => {
  await page.goto("/demo");
  const glance = page.getByRole("button", { name: "Glance" });
  await glance.click();
  await expect(glance).toHaveAttribute("aria-pressed", "true");

  const search = page.getByRole("button", { name: "Search history" });
  if (isMobile) await search.tap();
  else await page.keyboard.press("Control+k");
  const dialog = isMobile
    ? page.getByRole("dialog", { name: "Search history" })
    : page.getByRole("complementary", { name: "Search history" });
  const input = dialog.getByRole("combobox");
  await expect(input).toBeFocused();
  await input.fill("Dashed stubs for unloaded parents");
  const result = dialog.getByRole("option", { name: /Dashed stubs for unloaded parents/ });
  await expect(result).toBeVisible();
  if (isMobile) await result.tap();
  else await input.press("Enter");

  await expect(dialog).toBeHidden();
  await expect(glance).toHaveAttribute("aria-pressed", "false");
  const graph = page.getByRole("listbox", { name: /commit graph/i });
  await expect(graph).toBeFocused();
  await expect(graph.getByRole("option", { name: /Dashed stubs for unloaded parents/ })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("complementary", { name: /^Commit / })).toContainText("Dashed stubs for unloaded parents");
});

test("closing search returns focus to its opener", async ({ page, isMobile }) => {
  await page.goto("/demo");
  const search = page.getByRole("button", { name: "Search history" });
  await search.click();
  const dialog = isMobile
    ? page.getByRole("dialog", { name: "Search history" })
    : page.getByRole("complementary", { name: "Search history" });
  await dialog.getByRole("combobox").press("Escape");
  await expect(dialog).toBeHidden();
  await expect(search).toBeFocused();
});

test("Escape restores the phone theme trigger from the expanded options", async ({ page, isMobile }) => {
  test.skip(!isMobile, "The desktop theme control stays expanded.");
  await page.goto("/demo");
  const trigger = page.getByRole("button", { name: /Change theme/ });
  await trigger.press("Enter");
  const system = page.getByRole("radio", { name: "System theme" });
  await system.press("ArrowRight");
  const dark = page.getByRole("radio", { name: "Dark theme" });
  await expect(dark).toBeFocused();
  await dark.press("Escape");
  await expect(dark).toBeHidden();
  await expect(trigger).toBeFocused();
});

test("branch status traces a branch from the panel or phone sheet", async ({ page, isMobile }) => {
  let apiCalls = 0;
  await page.route("**/api/**", (route) => {
    apiCalls += 1;
    return route.abort();
  });
  await page.goto("/demo");
  const opener = page.getByRole("button", { name: "Branches", exact: true });
  await opener.click();
  const panel = page.getByRole("complementary", { name: "Branches" });
  const close = panel.getByRole("button", { name: "Close branches" });
  await expect(close).toBeFocused();
  const compare = panel.getByRole("button", { name: "Compare with main", exact: true });
  await expect(panel.getByRole("list", { name: "Lineage of main" }).getByRole("button", { name: "Trace develop" })).toBeVisible();
  await compare.click();
  const picker = page.getByRole("dialog", { name: "Comparison branch" });
  await expect(picker.getByRole("combobox")).toBeFocused();
  await picker.getByRole("combobox").press("Escape");
  await expect(picker).toBeHidden();
  await expect(compare).toBeFocused();
  await compare.click();
  await picker.getByRole("combobox").fill("perf budget");
  await picker.getByRole("combobox").press("Enter");
  await expect(panel.getByRole("button", { name: "Compare with feature/perf-budget" })).toBeFocused();
  await expect(panel.getByRole("button", { name: "Trace feature/perf-budget", exact: true })).toHaveCount(0);
  await expect(panel.getByRole("list", { name: "Lineage of feature/perf-budget" }).getByRole("button", { name: "Trace main" })).toBeVisible();
  const branch = panel.getByRole("button", { name: "Trace feature/open-edges", exact: true });
  await expect(branch).toBeVisible();
  if (isMobile) await branch.tap();
  else await branch.click();

  const graph = page.getByRole("listbox", { name: /commit graph/i });
  await expect(graph.locator('[role="option"][data-dimmed]').first()).toBeAttached();
  if (isMobile) {
    await expect(panel).toBeHidden();
    await expect(graph).toBeFocused();
  } else {
    await expect(panel).toBeVisible();
    await close.press("Escape");
    await expect(panel).toBeHidden();
    await expect(opener).toBeFocused();
  }
  expect(apiCalls).toBe(0);
});

test("named jumps keep the identity and tip of a ref on another branch line", async ({ page, isMobile }) => {
  await page.route("**/api/repo?**", (route) => route.fulfill({ json: {
    repo: { owner: "acme", repo: "alias", defaultBranch: "main" },
    history: {
      commits: [
        { sha: "latest", parents: ["parked"], message: "New main commit", author: "Ada", date: "2026-05-02T12:00:00Z" },
        { sha: "parked", parents: ["root"], message: "Original release", author: "Ada", date: "2026-05-01T12:00:00Z" },
        { sha: "root", parents: [], message: "First commit", author: "Ada", date: "2026-04-01T12:00:00Z" },
      ],
      refs: [
        { sha: "latest", name: "main", type: "branch" },
        { sha: "parked", name: "feature/parked", type: "branch" },
        { sha: "parked", name: "release/alias", type: "branch" },
        { sha: "root", name: "release/root", type: "branch" },
        { sha: "parked", name: "v1.0.0", type: "tag" },
      ],
    },
    nextPage: null,
  } }));
  await page.goto("/repo/acme/alias");
  await page.getByRole("button", { name: "Search history" }).click();
  const dialog = isMobile
    ? page.getByRole("dialog", { name: "Search history" })
    : page.getByRole("complementary", { name: "Search history" });
  await dialog.getByRole("combobox").fill("feature/parked");
  await dialog.getByRole("option", { name: /^feature\/parked/ }).click();
  const trace = page.locator('[aria-live="polite"]').filter({ hasText: "Tracing" });
  const graph = page.getByRole("listbox", { name: /commit graph/i });
  const latest = graph.getByRole("option", { name: /New main commit/ });
  const parked = graph.getByRole("option", { name: /Original release/ });
  await expect(trace).toHaveText("Tracing feature/parked");
  await expect(latest).toHaveAttribute("data-dimmed", "true");
  await expect(parked).not.toHaveAttribute("data-dimmed", "true");
  await expect(page.getByRole("button", { name: "Clear trace of feature/parked" })).toBeVisible();

  await page.getByRole("button", { name: "Branches", exact: true }).click();
  const panel = page.getByRole("complementary", { name: "Branches" });
  await panel.getByRole("button", { name: "Compare with main", exact: true }).click();
  await page.getByRole("dialog", { name: "Comparison branch" }).getByRole("option", { name: "release/root", exact: true }).click();
  await panel.getByRole("button", { name: "Trace release/alias", exact: true }).click();
  await expect(trace).toHaveText("Tracing release/alias");
  await expect(latest).toHaveAttribute("data-dimmed", "true");
  await expect(page.locator('[data-ref-type="branch"][data-traced]')).toHaveText("release/alias");

  await page.getByRole("button", { name: "Search history" }).click();
  await dialog.getByRole("combobox").fill("v1.0.0");
  await dialog.getByRole("option", { name: /^v1\.0\.0/ }).click();
  await expect(trace).toHaveText("Tracing from tag v1.0.0");
  await expect(latest).toHaveAttribute("data-dimmed", "true");
  await expect(parked).toHaveAttribute("aria-selected", "true");
  await expect(page.locator('[data-ref-type="branch"][data-traced]')).toHaveCount(0);
});
