import { describe, expect, test } from "bun:test";
import { indexGraphSearch, searchGraph } from "@/lib/graph/search";
import { commit, linear, withHead } from "./fixtures/history";

describe("graph search", () => {
  const feature = { ...commit("9cab640123456", ["root"], 1, "Ada Lovelace"), message: "Make initial fetch cancellable" };
  const merge = { ...commit("b2f7450", ["root", feature.sha], 0), message: "Merge pull request #1 from org/feature/fetch" };
  const history = withHead([merge, feature, commit("root", [], 2)]);
  history.refs.push(
    { name: "v1.0", sha: merge.sha, type: "tag" },
    { name: "feature/future", sha: "pending", type: "branch" },
    { name: "fetch", sha: feature.sha, type: "branch" },
  );
  const index = indexGraphSearch(history);

  test("matches subjects, authors, and short and full SHAs case-insensitively", () => {
    for (const query of [" CANCELLABLE ", "lovelace", "9CAB640", "9cab640123456"]) {
      expect(searchGraph(index, query)[0]).toMatchObject({ kind: "commit", sha: feature.sha });
    }
  });

  test("ranks exact ref names and exposes live, tagged, and recovered targets", () => {
    expect(searchGraph(index, "fetch").map(({ kind, label }) => [kind, label])).toEqual([
      ["branch", "fetch"],
      ["branch", "feature/fetch"],
      ["commit", merge.message],
      ["commit", feature.message],
    ]);
    expect(searchGraph(index, "v1.0")[0]).toMatchObject({ kind: "tag", sha: merge.sha, loaded: true });
    expect(searchGraph(index, "feature/fetch")[0]).toMatchObject({ kind: "branch", sha: feature.sha, loaded: true });
  });

  test("marks known refs with unavailable tips and skips missing historical tips", () => {
    expect(searchGraph(index, "feature/future")[0]).toMatchObject({ loaded: false });
    const partialIndex = indexGraphSearch({ refs: [], commits: [merge] });
    expect(searchGraph(partialIndex, "feature/fetch").map(({ kind }) => kind)).toEqual(["commit"]);
    expect(searchGraph(index, "   ")).toEqual([]);
  });

  test("bounds results on 20,000 loaded rows and still finds specific older hits", () => {
    const large = indexGraphSearch(linear(20_000));
    const broad = searchGraph(large, "change");
    expect(broad).toHaveLength(30);
    expect(broad[0]?.sha).toBe("c0");
    expect(broad[29]?.sha).toBe("c29");
    expect(searchGraph(large, "change c19999")[0]?.sha).toBe("c19999");
  });
});
