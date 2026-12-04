import { expect, test } from "@playwright/test";

const sha = (n: number) => n.toString(16).padStart(40, "c");
const commit = (n: number, parents: number[], message: string, day: number) => ({
  sha: sha(n), parents: parents.map(sha), author: "Ada", date: `2026-11-${String(day).padStart(2, "0")}T12:00:00Z`, message,
});

test("activity-first loading draws a recently active branch and fetches its exact counts", async ({ page, isMobile }) => {
  const compareBodies: unknown[] = [];
  await page.route("**/api/repo?**", (route) => route.fulfill({ json: {
    repo: { owner: "acme", repo: "busy", defaultBranch: "main" },
    history: {
      // A merge whose second parent isn't loaded keeps local counts partial.
      commits: [commit(3, [2, 99], "Merge release work", 27), commit(2, [1], "Trunk work", 26), commit(1, [], "First commit", 25)],
      refs: [
        { name: "HEAD", type: "head", sha: sha(3) },
        { name: "aaa-ancient", type: "branch", sha: sha(1) },
        { name: "main", type: "branch", sha: sha(3) },
      ],
    },
    nextPage: null,
    referencesTruncated: true,
    discovery: {
      candidates: [{ name: "feature/fresh", sha: sha(10), at: "2026-11-28T09:00:00Z", source: "activity" }],
      deleted: [], activity: "ok", pulls: "skipped", batch: false,
    },
  } }));
  await page.route("**/api/repo/refs", (route) => route.fulfill({ json: { refs: [] } }));
  await page.route("**/api/repo/commits?**", (route) => {
    const url = new URL(route.request().url());
    expect(url.searchParams.get("sha")).toBe(sha(10));
    expect(url.searchParams.get("per_page")).toBe("30");
    return route.fulfill({ json: { commits: [commit(10, [2], "Fresh feature work", 28)], nextPage: null } });
  });
  await page.route("**/api/repo/compare", async (route) => {
    compareBodies.push(route.request().postDataJSON());
    return route.fulfill({ json: { results: [{ head: sha(10), base: sha(3), ahead: 1, behind: 9 }] } });
  });

  await page.goto("/repo/acme/busy");
  await expect(page.getByText(/showing recently active branches/)).toBeVisible();
  const graph = page.getByRole("listbox", { name: /commit graph/i });
  await expect(graph.getByRole("option", { name: /Fresh feature work/ })).toBeVisible();

  const branches = page.getByRole("button", { name: "Branches", exact: true });
  if (isMobile) await branches.tap();
  else await branches.click();
  const panel = page.getByRole("complementary", { name: "Branches" });
  const row = panel.getByRole("listitem").filter({ hasText: "feature/fresh" });
  await expect(row).toContainText("1 ahead");
  await expect(row).toContainText("9 behind");
  expect(compareBodies[0]).toMatchObject({ repo: "acme/busy", base: { sha: sha(3), name: "main" } });
});
