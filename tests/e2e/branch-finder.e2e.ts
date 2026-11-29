import { expect, test } from "@playwright/test";

/**
 * COA-811 at scale: a repo with 1,500 active branches. The rail renders a
 * bounded number of chips, the finder pages 100 rows at a time on scroll,
 * filtering is debounced and ranked, and Enter still traces the top match.
 * The BFF is mocked; nothing leaves the machine.
 */

const N = 1500;
const date = (minutesAgo: number) =>
  new Date(Date.parse("2026-11-01T00:00:00Z") - minutesAgo * 60_000).toISOString();
const commits = [
  { sha: "base", parents: [], author: "A", date: date(99_999), message: "base" },
  { sha: "m", parents: ["base"], author: "A", date: date(0), message: "main tip" },
  ...Array.from({ length: N }, (_, i) => ({
    sha: `t${i}`,
    parents: ["base"],
    author: "A",
    date: date(i + 1),
    message: `work ${i}`,
  })),
];
const refs = [
  { name: "main", type: "branch", sha: "m" },
  ...Array.from({ length: N }, (_, i) => ({
    name: `${["feat", "fix", "pr"][i % 3]}/topic-${i}`,
    type: "branch",
    sha: `t${i}`,
  })),
];

test("the branch finder stays bounded with 1,500 active branches", async ({ page, isMobile }) => {
  test.skip(isMobile, "scale behaviour is viewport-independent; laptop covers it");
  await page.route("**/api/repo**", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/repo") {
      return route.fulfill({
        json: { repo: { owner: "acme", repo: "monorepo", defaultBranch: "main" }, history: { commits, refs }, nextPage: null },
      });
    }
    return route.fulfill({ json: { commits: [], nextPage: null } });
  });
  // A unique name keeps a warm dev server from answering with cached history.
  await page.goto(`/repo/acme/monorepo-${Date.now()}`);

  const rail = page.getByRole("group", { name: "Active branches" });
  await expect(rail).toContainText(`${(N + 1).toLocaleString()} branches`, { timeout: 30_000 });
  // main (pinned) + at most RAIL_RENDER_LIMIT (48) ranked chips — never 1,500.
  expect(await rail.locator("li").count()).toBeLessThanOrEqual(49);

  await rail.getByRole("button", { name: /^\+[\d,]+ more$/ }).click();
  const list = page.getByRole("listbox", { name: "Matching branches" });
  await expect(list.getByRole("option")).toHaveCount(100);

  // Infinite scroll: reaching the end pages in the next 100.
  await list.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await expect(list.getByRole("option")).toHaveCount(200);
  await expect(list).toContainText("Showing 200 of 1,501");

  // Debounced, ranked filtering; a new query resets paging and scroll.
  // "topic-14" matches 111 names (14, 140–149, 1400–1499).
  await page.getByRole("combobox").pressSequentially("topic-14", { delay: 20 });
  await expect(list).toContainText("Showing 100 of 111");
  await expect(list.getByRole("option")).toHaveCount(100);
  expect(await list.evaluate((el) => el.scrollTop)).toBe(0);
  await expect(list.getByRole("option").first()).toContainText("pr/topic-14");

  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "Find an active branch" })).toBeHidden();
  await expect(page.getByRole("option", { selected: true })).toContainText("work 14");
});

test("the comparison picker searches all loaded refs and pages descendants", async ({ page, isMobile }) => {
  test.skip(isMobile, "scale behaviour is viewport-independent; laptop covers it");
  await page.route("**/api/repo**", (route) => {
    if (new URL(route.request().url()).pathname !== "/api/repo") return route.fulfill({ json: { commits: [], nextPage: null } });
    return route.fulfill({ json: {
      repo: { owner: "acme", repo: "comparison", defaultBranch: "main" },
      history: { commits, refs: [...refs, { name: "release/base", type: "branch", sha: "base" }] },
      nextPage: null,
    } });
  });
  await page.goto("/repo/acme/comparison");
  await page.getByRole("button", { name: "Branches", exact: true }).click();
  const panel = page.getByRole("complementary", { name: "Branches" });
  await panel.getByRole("button", { name: "Compare with main", exact: true }).click();
  const picker = page.getByRole("dialog", { name: "Comparison branch" });
  const input = picker.getByRole("combobox");
  await expect(picker.getByRole("option")).toHaveCount(100);
  await input.fill("topic-1499");
  await expect(picker.getByRole("option")).toHaveCount(1);
  await expect(picker.getByRole("option").first()).toHaveText("pr/topic-1499");
  await input.fill("release/base");
  await input.press("Enter");
  const rows = panel.getByRole("list", { name: "Descendants of release/base" });
  await expect(rows.getByRole("listitem")).toHaveCount(100);
  await panel.getByRole("button", { name: "Next", exact: true }).click();
  await expect(rows.getByRole("listitem")).toHaveCount(100);
  await expect(panel.getByRole("status")).toContainText("101–200");
});
