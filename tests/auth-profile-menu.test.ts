import { describe, expect, test } from "bun:test";
import { profileDisplayName, profileInitial } from "@/lib/auth/profile-label";

describe("profile identity labels", () => {
  test("profileInitial prefers first name, else email local-part", () => {
    expect(profileInitial({ email: "ada@example.com", firstName: "Ada", lastName: "Lovelace" })).toBe(
      "A",
    );
    expect(profileInitial({ email: "ada@example.com", firstName: null, lastName: null })).toBe("A");
    expect(profileInitial({ email: "  ", firstName: null, lastName: null })).toBe("?");
  });

  test("profileDisplayName prefers full name, else email", () => {
    expect(
      profileDisplayName({ email: "ada@example.com", firstName: "Ada", lastName: "Lovelace" }),
    ).toBe("Ada Lovelace");
    expect(profileDisplayName({ email: "ada@example.com", firstName: "Ada", lastName: null })).toBe(
      "Ada",
    );
    expect(profileDisplayName({ email: "ada@example.com", firstName: null, lastName: null })).toBe(
      "ada@example.com",
    );
  });
});

describe("profile menu shell wiring", () => {
  test("AccountControls uses ProfileMenu and no longer mounts a standalone Sign out Button", async () => {
    const source = await Bun.file("components/auth/AccountControls.tsx").text();
    expect(source).toContain("ProfileMenu");
    expect(source).toContain("Sign in");
    expect(source).not.toMatch(/from\s+"@\/components\/ui\/Button"/);
    expect(source).not.toMatch(/<Button[\s\S]*Sign out/);
  });

  test("ProfileMenu is an accessible disclosure menu with Ergon-style theme row", async () => {
    const source = await Bun.file("components/auth/ProfileMenu.tsx").text();
    expect(source).toContain("aria-expanded={open}");
    expect(source).toContain('aria-haspopup="menu"');
    expect(source).toContain('role="menu"');
    expect(source).toContain('role="menuitem"');
    expect(source).toContain("Escape");
    expect(source).toContain("Sign out");
    expect(source).toContain('href="/account"');
    expect(source).toContain("ProfileThemeControl");
    // Theme is its own section, not nested under identity.
    expect(source).toMatch(/<\/div>\s*<ProfileThemeControl/);
    expect(source).not.toMatch(/console\.(log|info|debug|warn|error)/);

    const themeSource = await Bun.file("components/auth/ProfileThemeControl.tsx").text();
    expect(themeSource).toContain('variant="profile"');
    expect(themeSource).toContain("labelledBy=");
    expect(themeSource).toContain("ThemePreferenceControl");
    expect(themeSource).toContain("themeSection");

    const control = await Bun.file("components/shell/ThemePreferenceControl.tsx").text();
    expect(control).toContain("labelledBy");
    expect(control).toContain("aria-labelledby={labelledBy}");
    // Profile variant: Left/Right only so Up/Down can reach Account.
    expect(control).toMatch(/compact[\s\S]*ArrowRight[\s\S]*ArrowLeft/);
  });

  test("guest theme control sits in the header, left of Sign in", async () => {
    const source = await Bun.file("components/shell/AppShell.tsx").text();
    const headerBlock = source.slice(source.indexOf("<header"), source.indexOf("</header>"));
    expect(headerBlock).toContain("GuestThemeControl");
    expect(headerBlock.indexOf("GuestThemeControl")).toBeLessThan(headerBlock.indexOf("AccountControlsGate"));
    expect(source).not.toContain("ShellAppearanceFooter");
    expect(source).not.toContain("<footer");

    const guest = await Bun.file("components/shell/GuestThemeControl.tsx").text();
    expect(guest).toContain("ThemeToggle");
    // Hide while AuthKit loads or when signed in (no flash for signed-in users).
    expect(guest).toMatch(/loading\s*\|\|\s*user/);
    // Never call useAuth when AuthKitProvider is skipped (CI / unset redirect URI).
    expect(guest).toMatch(/if\s*\(\s*!configured\s*\)\s*return\s+<ThemeToggle/);

    // With no footer, the main area and the phone tab bar clear the home indicator.
    const css = await Bun.file("components/shell/shell.module.css").text();
    expect(css).not.toContain("shellFooter");
    expect(css).toMatch(/\.main\s*\{[^}]*safe-area-inset-bottom/s);
  });

  test("header theme control is collapsed at every width; system uses sun-moon", async () => {
    const css = await Bun.file("components/shell/theme-control.module.css").text();
    // Collapse rules are not tucked inside a phone-only media query.
    expect(css).toMatch(/^\.toggle:not\(\.compact\):not\(\[data-expanded\]\) \.options\s*\{\s*display:\s*none/m);
    expect(css).toMatch(/^\.toggle:not\(\.compact\):not\(\[data-expanded\]\) \.trigger\s*\{\s*display:\s*inline-flex/m);
    const control = await Bun.file("components/shell/ThemePreferenceControl.tsx").text();
    expect(control).toContain("setExpanded(false)"); // a pick closes the options
    const icons = await Bun.file("components/shell/theme-icons.tsx").text();
    expect(icons).toContain('Lucide "sun-moon"');
    expect(icons).toContain("M16 12a4 4 0 0 0-4-4");
  });

  test("AccountControls delegates theme to ProfileMenu, not the footer", async () => {
    const source = await Bun.file("components/auth/AccountControls.tsx").text();
    expect(source).not.toContain("ThemeToggle");
    expect(source).toContain("Sign in");
    expect(source).toContain("ProfileMenu");
  });

  test("header actions are right-justified via shell CSS", async () => {
    const css = await Bun.file("components/shell/shell.module.css").text();
    expect(css).toMatch(/\.header\s*\{[^}]*justify-content:\s*space-between/s);
    expect(css).toMatch(/\.headerActions\s*\{[^}]*margin-inline-start:\s*auto/s);
    expect(css).toMatch(/\.headerActions\s*\{[^}]*justify-content:\s*flex-end/s);
  });

  test("profile menu styles separate theme from identity and account actions", async () => {
    const css = await Bun.file("components/auth/profile-menu.module.css").text();
    expect(css).toMatch(/\.identity\s*\{[^}]*border-bottom/s);
    expect(css).toMatch(/\.themeSection\s*\{[^}]*border-bottom/s);
    expect(css).toMatch(/\.themeRow\s*\{[^}]*min-height:\s*var\(--touch-target\)/s);
    expect(css).toMatch(/\.themeLabel\s*\{[^}]*font-size:\s*var\(--text-sm\)/s);
    expect(css).not.toMatch(/\.themeLabel\s*\{[^}]*text-transform:\s*uppercase/s);
  });
});
