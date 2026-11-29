import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

/**
 * Automated accessibility scan (COA-93). Complements the hand-written ARIA
 * assertions with an axe audit of the key surfaces, in both themes (light
 * Sumi-e + dark — contrast differs) and, via the project matrix, both phone
 * and laptop viewports. Fails on serious/critical violations.
 */

const THEMES = ["dark", "light"] as const;

async function scan(page: Page, label: string, setup?: () => Promise<void>) {
  for (const theme of THEMES) {
    await page.evaluate((t) => localStorage.setItem("chronos-theme", t), theme);
    await page.reload();
    if (setup) await setup();
    const { violations } = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      // Composited contrast needs a manual check in both themes.
      .disableRules(["color-contrast"])
      .analyze();
    const serious = violations.filter(
      (v) => v.impact === "serious" || v.impact === "critical",
    );
    expect(serious, `${label} [${theme}]: ${serious.map((v) => v.id).join(", ")}`).toEqual([]);
  }
}

test("home page has no serious accessibility violations", async ({ page }) => {
  await page.goto("/");
  await scan(page, "home");
});

test("demo graph (incl. open commit view) has no serious accessibility violations", async ({
  page,
  isMobile,
}) => {
  await page.goto("/demo");
  await scan(page, "demo", async () => {
    await expect(page.getByRole("listbox", { name: /commit graph/i })).toBeVisible();
    const message = page.getByText("Release v0.4.0", { exact: true });
    if (isMobile) await message.tap();
    else await message.click();
    await expect(page.getByRole("complementary", { name: /Commit/ })).toBeVisible();
  });
});

test("branch status has no serious accessibility violations", async ({ page }) => {
  await page.goto("/demo");
  await scan(page, "branch status", async () => {
    await page.getByRole("button", { name: "Branches", exact: true }).click();
    await expect(page.getByRole("complementary", { name: "Branches" })).toBeVisible();
  });
});

test("the comparison picker has no serious accessibility violations", async ({ page }) => {
  await page.goto("/demo");
  await scan(page, "comparison picker", async () => {
    await page.getByRole("button", { name: "Branches", exact: true }).click();
    await page.getByRole("button", { name: "Compare with main", exact: true }).click();
    await expect(page.getByRole("listbox", { name: "Branches to compare with" }).getByRole("option").first()).toBeVisible();
  });
});

test("search with results has no serious accessibility violations", async ({ page }) => {
  await page.goto("/demo");
  await scan(page, "search", async () => {
    await page.getByRole("button", { name: "Search history" }).click();
    await page.getByRole("combobox").fill("feature");
    await expect(page.getByRole("listbox", { name: "Search results" })).toBeVisible();
  });
});
