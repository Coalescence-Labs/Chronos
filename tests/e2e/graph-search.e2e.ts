import { expect, test, type Page } from "@playwright/test";

/** Laptops dock search beside the graph; phones open it as a modal. */
function searchSurface(page: Page, isMobile: boolean) {
  return isMobile
    ? page.getByRole("dialog", { name: "Search history" })
    : page.getByRole("complementary", { name: "Search history" });
}

test("searching by author moves the active result with the arrow keys", async ({ page, isMobile }) => {
  test.skip(isMobile, "Keyboard palette navigation runs in the laptop project.");
  await page.goto("/demo");
  await page.getByRole("button", { name: "Search history" }).click();
  const dialog = searchSurface(page, isMobile);
  const input = dialog.getByRole("combobox");
  await expect(input).toBeFocused();
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  await input.fill("Barbara");
  const results = dialog.getByRole("listbox", { name: "Search results" });
  const first = results.getByRole("option", { name: /Polish empty and error states/ });
  const second = results.getByRole("option", { name: /Arrows, Home\/End, Escape to clear/ });
  await expect(first).toHaveAttribute("aria-selected", "true");
  await input.press("ArrowDown");
  await expect(second).toHaveAttribute("aria-selected", "true");
  await expect(input).toHaveAttribute("aria-activedescendant", (await second.getAttribute("id"))!);
  await input.press("Enter");
  await expect(page.getByRole("complementary", { name: /^Commit / })).toContainText("Arrows, Home/End, Escape to clear");
});

test("search traces a recovered branch by name", async ({ page, isMobile }) => {
  await page.goto("/demo");
  await page.getByRole("button", { name: "Search history" }).click();
  const dialog = searchSurface(page, isMobile);
  await dialog.getByRole("combobox").fill("feature/lane-layout");
  const branch = dialog.getByRole("option", { name: /^feature\/lane-layout/ });
  if (isMobile) await branch.tap();
  else await branch.click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('[aria-live="polite"]').filter({ hasText: "Tracing feature/lane-layout" })).toHaveCount(1);
  await expect(page.getByRole("listbox", { name: /commit graph/i })).toBeFocused();
});

test("search shares the docked panel with Branches on laptops", async ({ page, isMobile }) => {
  test.skip(isMobile, "Phones keep the search modal.");
  await page.goto("/demo");
  const search = page.getByRole("button", { name: "Search history" });
  await search.click();
  const panel = searchSurface(page, false);
  await expect(search).toHaveAttribute("aria-expanded", "true");
  await page.getByRole("button", { name: "Branches", exact: true }).click();
  await expect(panel).toBeHidden();
  await expect(page.getByRole("complementary", { name: "Branches" })).toBeVisible();
  await expect(search).toHaveAttribute("aria-expanded", "false");
  await page.keyboard.press("Control+k");
  await expect(panel.getByRole("combobox")).toBeFocused();
  await search.click();
  await expect(panel).toBeHidden();
  // Collapsing keeps the panel's own title rather than flipping to "Commit".
  const collapsed = page.locator('[role="complementary"][data-open="false"] h2');
  await expect(collapsed).toHaveText("Search history");
  await page.getByRole("button", { name: "Branches", exact: true }).click();
  await page.getByRole("button", { name: "Close branches" }).click();
  await expect(collapsed).toHaveText("Branches");
});
