import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AppShell } from "@/components/shell/AppShell";
import {
  Button,
  CopyButton,
  EmptyState,
  ErrorState,
  InspectionSurface,
  LoadingState,
  OverflowText,
  Surface,
} from "@/components/ui";

describe("ui primitives", () => {
  test("Button defaults to type=button and renders every variant", () => {
    const html = renderToStaticMarkup(<Button>Go</Button>);
    expect(html).toContain('type="button"');
    for (const variant of ["primary", "ghost", "danger"] as const) {
      expect(renderToStaticMarkup(<Button variant={variant}>x</Button>)).toContain(">x</button>");
    }
    expect(renderToStaticMarkup(<Button disabled>x</Button>)).toContain("disabled");
  });

  test("CopyButton is a labelled button showing its value and a copy hint", () => {
    const html = renderToStaticMarkup(
      <CopyButton value="abc123def456" label="Copy full SHA">
        abc123def456
      </CopyButton>,
    );
    expect(html).toContain("<button");
    expect(html).toContain('type="button"');
    expect(html).toContain('aria-label="Copy full SHA: abc123def456 Copy"');
    expect(html).toContain("abc123def456");
    expect(html).toContain("Copy"); // hint (becomes "Copied ✓" after a copy)
    expect(html).toContain('aria-live="polite"');
  });

  test("OverflowText renders the full string at rest, never a truncated copy", () => {
    const email = "alexander.joshua.longname@coalescence-labs.example.com";
    const html = renderToStaticMarkup(<OverflowText text={email} />);
    expect(html).toContain(email);
    expect(html).toContain('data-phase="rest"');
  });

  test("Surface renders children at every level", () => {
    for (const level of [1, 2, 3] as const) {
      expect(renderToStaticMarkup(<Surface level={level}>content</Surface>)).toContain("content");
    }
  });

  test("LoadingState announces via role=status with a text label", () => {
    const html = renderToStaticMarkup(<LoadingState />);
    expect(html).toContain('role="status"');
    expect(html).toContain("Reading history…");
  });

  test("EmptyState renders title, hint, and action", () => {
    const html = renderToStaticMarkup(
      <EmptyState title="No repo yet" hint="Paste a URL." action={<Button>Paste</Button>} />,
    );
    expect(html).toContain("No repo yet");
    expect(html).toContain("Paste a URL.");
    expect(html).toContain('type="button"');
  });

  test("ErrorState announces via role=alert and offers retry", () => {
    const html = renderToStaticMarkup(
      <ErrorState message="Rate limited." onRetry={() => {}} />,
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain("Something went wrong");
    expect(html).toContain("Rate limited.");
    expect(html).toContain("Try again");
  });

  test("ErrorState surfaces calm wait copy when retryAfterSeconds is set", () => {
    const html = renderToStaticMarkup(
      <ErrorState
        message="GitHub paused us for a moment."
        retryAfterSeconds={45}
        onRetry={() => {}}
      />,
    );
    expect(html).toContain("GitHub paused us for a moment.");
    expect(html).toContain("Try again in about 45 seconds.");
    expect(html).toContain("Try again");
  });

  test("ErrorState omits wait copy when retryAfterSeconds is absent", () => {
    const html = renderToStaticMarkup(
      <ErrorState message="GitHub paused us for a moment." onRetry={() => {}} />,
    );
    expect(html).toContain("GitHub paused us for a moment.");
    expect(html).not.toContain("Try again in about");
  });

  test("InspectionSurface is a labelled complementary region with a close control", () => {
    const open = renderToStaticMarkup(
      <InspectionSurface open onClose={() => {}} title="Commit details">
        body
      </InspectionSurface>,
    );
    expect(open).toContain('role="complementary"');
    expect(open).toContain('aria-label="Commit details"');
    expect(open).toContain('aria-label="Close inspector"');
    expect(open).toContain('data-open="true"');

    const closed = renderToStaticMarkup(
      <InspectionSurface open={false} onClose={() => {}} title="Commit details">
        body
      </InspectionSurface>,
    );
    expect(closed).toContain('aria-hidden="true"');
    expect(closed).toContain('tabindex="-1"');
  });

  test("InspectionSurface docks in-flow on laptops only when asked (COA-810)", async () => {
    // CSS-module classes are undefined under bun test; check the wiring in source.
    const source = await Bun.file("components/ui/InspectionSurface.tsx").text();
    expect(source).toContain("docked = false");
    expect(source).toContain("docked ? `${styles.surface} ${styles.docked}` : styles.surface");
    const explorer = await Bun.file("components/repo/GraphExplorer.tsx").text();
    expect(explorer).toMatch(/aside=\{\s*<InspectionSurface\s+docked/);

    const css = await Bun.file("components/ui/inspection.module.css").text();
    const laptop = css.slice(css.indexOf("@media (min-width: 880px)"));
    expect(laptop).toMatch(/\.surface\.docked\s*\{[^}]*position:\s*relative/);
    expect(laptop).toMatch(/\.surface\.docked\s*\{[^}]*width:\s*0/);
    // Content holds the final (container-relative) width while the column
    // animates, so fields never start squeezed and rewrap.
    expect(laptop).toMatch(/--docked-width:\s*min\(360px,\s*42cqi\)/);
    expect(laptop).toMatch(/\.surface\.docked \.body\s*\{[^}]*width:\s*var\(--docked-width\)/);
    const graphCss = await Bun.file("components/graph/graph.module.css").text();
    expect(graphCss).toMatch(/\.content\s*\{[^}]*container-type:\s*inline-size/);
    // The phone sheet block never mentions docked: phones always get the sheet.
    const band = "@media (min-width: 701px) and (max-width: 879px)";
    const phoneStart = css.indexOf("@media (max-width: 879px)");
    const phone = css.slice(phoneStart, css.indexOf("\n}\n", phoneStart));
    expect(phone).not.toContain("docked");
    // 701–879px: desktop layout, too narrow to dock — a sheet inside the
    // graph card so it never spreads across the Agent pane.
    const tablet = css.slice(css.indexOf(band), css.indexOf("@media (min-width: 880px)"));
    expect(tablet).toMatch(/\.surface\.docked\s*\{[^}]*position:\s*absolute/);
  });

  test("AppShell provides a skip link, main landmark, and header theme control", () => {
    const html = renderToStaticMarkup(<AppShell>graph</AppShell>);
    expect(html).toContain("Skip to content");
    expect(html).toContain('id="main"');
    expect(html).toContain("<main");
    expect(html).toContain("Chronos");
    // No footer: guests get the theme control in the header actions.
    expect(html).not.toContain("<footer");
    const header = html.slice(html.indexOf("<header"), html.indexOf("</header>"));
    expect(header).toContain('aria-label="Theme"');
  });
});
