import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { RepoAgentChrome } from "@/components/agent/RepoAgentChrome";
import { linear } from "@/tests/fixtures/history";

const SAMPLE_HISTORY = linear(3);

describe("RepoAgentChrome mobile Graph | Agent tabs", () => {
  test("renders an accessible segmented tablist with Graph and Agent", () => {
    const html = renderToStaticMarkup(
      <RepoAgentChrome
        owner="octocat"
        repo="Hello-World"
        history={SAMPLE_HISTORY}
        desktopOpen={true}
        onDesktopOpenChange={() => {}}
      >
        <div>graph</div>
      </RepoAgentChrome>,
    );

    expect(html).toContain('role="tablist"');
    expect(html).toContain('aria-label="Graph or Agent"');
    expect(html).toContain('role="tab"');
    expect(html).toContain('aria-selected="true"');
    expect(html).toContain('role="tabpanel"');
    expect(html).toContain(">Graph<");
    expect(html).toContain(">Agent<");
    expect(html).toContain("graph");
  });

  test("chrome CSS uses a single glass pill segment, not two bordered pills", async () => {
    const css = await Bun.file("components/agent/agent.module.css").text();
    expect(css).toContain(".chrome");
    expect(css).toContain(".tabSegment");
    expect(css).toMatch(/\.tabSegment\s*\{[^}]*border-radius:\s*var\(--radius-full\)/s);
    expect(css).toMatch(/\.tabSegment\s*\{[^}]*background-image:\s*var\(--glass-bg\)/s);
    expect(css).toMatch(/\.tabSegment\s*\{[^}]*backdrop-filter:\s*blur\(/s);
    expect(css).toMatch(/\.tabButton\s*\{[^}]*min-height:\s*var\(--touch-target\)/s);
    expect(css).toMatch(/\.tabButton\s*\{[^}]*border:\s*none/s);
    // No shell footer: the tab bar is last on the page and clears the home indicator.
    expect(css).toMatch(/\.tabBar\s*\{[^}]*safe-area-inset-bottom/s);
  });

  test("tabs wire aria-controls to real tabpanels and support arrow keys", async () => {
    const source = await Bun.file("components/agent/RepoAgentChrome.tsx").text();
    expect(source).toContain('id="repo-panel-graph"');
    expect(source).toContain('id="repo-panel-agent"');
    expect(source).toContain('aria-controls="repo-panel-graph"');
    expect(source).toContain('aria-controls="repo-panel-agent"');
    expect(source).toContain('role="tabpanel"');
    expect(source).toContain("ArrowLeft");
    expect(source).toContain("ArrowRight");
  });

  test("desktop Agent opens beside the graph", () => {
    const open = renderToStaticMarkup(
      <RepoAgentChrome
        owner="octocat"
        repo="Hello-World"
        history={SAMPLE_HISTORY}
        desktopOpen={true}
        onDesktopOpenChange={() => {}}
      >
        <div>graph</div>
      </RepoAgentChrome>,
    );
    expect(open).toContain('data-agent-open="true"');
    expect(open).toContain("Minimize Agent");
    expect(open).not.toContain("desktopDock");

    const closed = renderToStaticMarkup(
      <RepoAgentChrome
        owner="octocat"
        repo="Hello-World"
        history={SAMPLE_HISTORY}
        desktopOpen={false}
        onDesktopOpenChange={() => {}}
      >
        <div>graph</div>
      </RepoAgentChrome>,
    );
    expect(closed).not.toContain('data-agent-open="true"');
    expect(closed).not.toContain("Minimize Agent");
    expect(closed).not.toContain("desktopFab");
    // Without its stylesheet, the inactive mobile pane must still stay hidden.
    expect(closed).toMatch(/id="repo-panel-agent"[^>]*hidden=""/);
  });

  test("inactive Agent panes carry the hidden attribute as a no-CSS fallback", async () => {
    const source = await Bun.file("components/agent/RepoAgentChrome.tsx").text();
    expect(source).toContain("hidden={!agentOpen || undefined}");
    expect(source).toContain('hidden={mobileTab !== "agent" || undefined}');
  });

  test("desktop Agent takes width in the flex row without translating the graph", async () => {
    const css = await Bun.file("components/agent/agent.module.css").text();
    expect(css).toMatch(/\.desktopStage\s*\{[^}]*flex-direction:\s*row/);
    expect(css).toMatch(/\.agentPane\[data-open="true"\]\s*\{[^}]*flex-basis:\s*var\(--agent-pane-width\)/);
    expect(css).not.toMatch(/\.graphSurface\s*\{[^}]*transform:/);
    // The open Agent keeps a shadow edge against the graph.
    expect(css).toMatch(/\.chrome\[data-agent-open="true"\] \.graphSurface\s*\{[^}]*box-shadow:\s*var\(--shadow-2\)/);
    expect(css).toMatch(/\.graphSurface\s*\{[^}]*position:\s*relative/);
    // Symmetric gutters: no extra end padding on the repo screen; with Agent
    // open, the graph surface restores the shell gutter at the seam.
    const repoCss = await Bun.file("components/repo/repo.module.css").text();
    expect(repoCss).not.toMatch(/\.screen\s*\{[^}]*padding-inline-end\s*:/);
    expect(css).toMatch(/\.chrome\[data-agent-open="true"\] \.graphSurface\s*\{[^}]*padding-inline-end:\s*var\(--space-5\)/);
    // No stacking context: the phone commit sheet must stay above the tab bar.
    expect(css).not.toMatch(/\.graphSurface\s*\{[^}]*z-index\s*:/);
  });

  test("repo stage runs flush to the viewport bottom", async () => {
    const html = renderToStaticMarkup(
      <RepoAgentChrome
        owner="octocat"
        repo="Hello-World"
        history={SAMPLE_HISTORY}
        desktopOpen={false}
        onDesktopOpenChange={() => {}}
      >
        <div>graph</div>
      </RepoAgentChrome>,
    );
    expect(html).toContain("data-flush-bottom");
    const shell = await Bun.file("components/shell/shell.module.css").text();
    // Every width: no shell footer, and the phone tab bar clears the home indicator.
    expect(shell).toMatch(/^\.main:has\(\[data-flush-bottom\]\)\s*\{\s*padding-bottom:\s*0/m);
    const css = await Bun.file("components/agent/agent.module.css").text();
    expect(css).toMatch(/\.desktopPanel\s*\{[^}]*border:\s*none/);
    expect(css).toMatch(/\.footer\s*\{[^}]*safe-area-inset-bottom/);
  });

  test("private repos disable the mobile Agent tab with calm copy", () => {
    const html = renderToStaticMarkup(
      <RepoAgentChrome
        owner="acme"
        repo="secret"
        history={SAMPLE_HISTORY}
        repoPrivate
        desktopOpen={false}
        onDesktopOpenChange={() => {}}
      >
        <div>graph</div>
      </RepoAgentChrome>,
    );
    expect(html).toContain('id="repo-tab-agent"');
    expect(html).toContain('aria-label="Chronos Agent unavailable for private repositories"');
    expect(html).toContain('title="Public repos only for now."');
    expect(html).toContain('aria-disabled="true"');
    expect(html).toContain("Public repos only for now. Private repositories stay off Agent");
    expect(html).not.toContain('data-agent-open="true"');
  });
});
