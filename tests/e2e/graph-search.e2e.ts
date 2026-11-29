import { expect, test } from "@playwright/test";

test("searching by author moves the active result with the arrow keys", async ({ page, isMobile }) => {
  test.skip(isMobile, "Keyboard palette navigation runs in the laptop project.");
  await page.goto("/demo");
  await page.getByRole("button", { name: "Search history" }).click();
  const dialog = page.getByRole("dialog", { name: "Search history" });
  const input = dialog.getByRole("combobox");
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
  const dialog = page.getByRole("dialog", { name: "Search history" });
  await dialog.getByRole("combobox").fill("feature/lane-layout");
  const branch = dialog.getByRole("option", { name: /^feature\/lane-layout/ });
  if (isMobile) await branch.tap();
  else await branch.click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('[aria-live="polite"]').filter({ hasText: "Tracing feature/lane-layout" })).toHaveCount(1);
  await expect(page.getByRole("listbox", { name: /commit graph/i })).toBeFocused();
});
