import { describe, expect, it } from "vitest";

import { PLAN_FORMAT, inlinePlanSource, parsePlan } from "../src/plan/index.js";
import { needsOf, overlap, selectGroups } from "../src/plan/index.js";
import type { Group, PlanStep } from "../src/domain.js";

const rejects = (source: string, message: RegExp): void => {
  expect(() => parsePlan(source)).toThrow(message);
};

const stepSource = (n: number, extra = ""): string =>
  `## ${n} Step ${n}\nfiles: src/${n}.ts\ndo: change ${n}\ndone-when: check ${n}\n${extra}`;

const planOf = (count: number, extras: Record<number, string> = {}) =>
  parsePlan(`# Plan\n\n${Array.from({ length: count }, (_, i) => stepSource(i + 1, extras[i + 1] ?? "")).join("\n")}`);

const ids = (groups: Group[]): string[][] => groups.map((group) => group.steps.map((step) => step.id));

describe("parsePlan", () => {
  it("reads the title, context, steps and fields", () => {
    const plan = parsePlan(
      [
        "# Add retry",
        "",
        "Context one.",
        "Context two.",
        "",
        "## s1 Write parser",
        "files: src/a.ts, src/b/",
        "do: Parse the plan.",
        "  Keep it pure.",
        "done-when: `npm test` passes",
        "difficulty: medium",
        "kind: change",
        "",
        "Prose for the worker.",
        "",
        "## step-2 Wire it",
        "files: src/c.ts",
        "done-when: types compile",
        "",
      ].join("\n"),
    );

    expect(plan.title).toBe("Add retry");
    expect(plan.context).toBe("Context one.\nContext two.");
    expect(plan.steps.map((step) => step.id)).toEqual(["1", "2"]);
    expect(plan.steps[0]?.title).toBe("Write parser");
    expect(plan.steps[0]?.fields["files"]).toBe("src/a.ts, src/b/");
    expect(plan.steps[0]?.fields["do"]).toBe("Parse the plan.\nKeep it pure.");
    expect(plan.steps[0]?.fields["done-when"]).toBe("`npm test` passes");
    expect(plan.steps[0]?.fields["difficulty"]).toBe("medium");
    expect(plan.steps[0]?.fields["kind"]).toBe("change");
    expect(plan.steps[0]?.text.startsWith("## s1 Write parser")).toBe(true);
    expect(plan.steps[0]?.text).toContain("Prose for the worker.");
    expect(plan.steps[1]?.fields["do"]).toBeUndefined();
  });

  it("normalises 1, s1 and step-1 to one id space", () => {
    const plan = parsePlan(`# T\n\n${stepSource(1)}\n## s2 B\nfiles: b\ndone-when: c\n## step-3 C\nfiles: c\ndone-when: d\n`);
    expect(plan.steps.map((step) => step.id)).toEqual(["1", "2", "3"]);
  });

  it("keeps prose out of fields and joins continuations with newlines", () => {
    const plan = parsePlan(
      `# T\n\n## 1 A\nfiles: a\ndo: first\n  second\n\n  fourth\ndone-when: ok\n`,
    );
    expect(plan.steps[0]?.fields["do"]).toBe("first\nsecond\nfourth");
    expect(plan.steps[0]?.text).toContain("second");
  });

  it("requires a title, at least one step, unique ids and valid headings", () => {
    rejects("", /^line 1: missing "# <title>" heading/);
    rejects("hello\n", /^line 1: text before the "# <title>" title/);
    rejects("## 1 A\nfiles: a\ndone-when: b\n", /^line 1: step heading before/);
    rejects("#\n", /^line 1: "# <title>" title is empty/);
    rejects("# A\n# B\n", /^line 2: duplicate "# <title>" heading/);
    rejects("# T\n\ncontext only\n", /^line 1: plan has no steps/);
    rejects("# T\n## one thing\nfiles: a\ndone-when: b\n", /^line 2: step heading must be/);
    rejects("# T\n## 1\nfiles: a\ndone-when: b\n", /^step 1 \(line 2\): title is required/);
    rejects(
      `# T\n\n## s1 A\nfiles: a\ndone-when: b\n## 1 B\nfiles: c\ndone-when: d\n`,
      /^step 1 \(line 6\): duplicate step id 1/,
    );
  });

  it("requires files and done-when", () => {
    rejects("# T\n## 1 A\ndone-when: b\n", /^step 1 \(line 2\): files: is required/);
    rejects("# T\n## 1 A\nfiles: a\n", /^step 1 \(line 2\): done-when: is required/);
    rejects("# T\n## 1 A\nfiles:\ndone-when: b\n", /^step 1 \(line 3\): files: is required/);
  });

  it("enforces the difficulty and kind enums", () => {
    rejects(
      "# T\n## 1 A\nfiles: a\ndo: x\ndone-when: b\ndifficulty: trivial\n",
      /^step 1 \(line 6\): difficulty must be one of easy, medium, hard/,
    );
    rejects(
      "# T\n## 1 A\nfiles: a\ndo: x\ndone-when: b\nkind: fixup\n",
      /^step 1 \(line 6\): kind must be one of fix, change/,
    );
  });

  it("refuses files under .claude-local-driver/", () => {
    rejects(
      "# T\n## 1 A\nfiles: src/a.ts, ./.claude-local-driver/plans/x.md\ndone-when: b\n",
      /^step 1 \(line 3\): files: may not include "\.\/\.claude-local-driver\/plans\/x\.md" under \.claude-local-driver\//,
    );
  });

  it("rejects three numbered changes in do: with the line and 3a/3b advice", () => {
    rejects(
      "# T\n## 1 A\nfiles: a\ndo: 1. one\n  2. two\n  3. three\ndone-when: b\n",
      /^step 1 \(line 4\): do: lists 3 numbered changes; split them into steps 3a\/3b/,
    );
  });

  it("counts inline markers after ., ; and :", () => {
    rejects(
      "# T\n## 1 A\nfiles: a\ndo: Do x. 2. Do y; 3. Do z: 4. Done\ndone-when: b\n",
      /step 1 \(line 4\): do: lists 3 numbered changes/,
    );
  });

  it("does not count hyphen or star bullets, and allows fewer than three", () => {
    for (const body of ["- one\n  - two\n  - three", "* one\n  * two", "1. one\n  2. two"]) {
      const plan = parsePlan(`# T\n## 1 A\nfiles: a\ndo: ${body}\ndone-when: b\n`);
      expect(plan.steps[0]?.id).toBe("1");
    }
  });
});

describe("selectGroups", () => {
  it("selects a single step, a range and a list", () => {
    expect(ids(selectGroups(planOf(5), "3"))).toEqual([["3"]]);
    expect(ids(selectGroups(planOf(5), "3-5"))).toEqual([["3", "4", "5"]]);
    expect(ids(selectGroups(planOf(5), "1-2,3,4"))).toEqual([["1", "2"], ["3"], ["4"]]);
  });

  it("normalises s1/step-1 forms", () => {
    expect(ids(selectGroups(planOf(3), "s1, step-2"))).toEqual([["1"], ["2"]]);
    expect(ids(selectGroups(planOf(3), "s1-step-2"))).toEqual([["1", "2"]]);
  });

  it("orders groups by plan order regardless of the spec order", () => {
    const groups = selectGroups(planOf(5), "3,1-2");
    expect(ids(groups)).toEqual([["1", "2"], ["3"]]);
    expect(groups.map((group) => group.label)).toEqual(["1-2", "3"]);
  });

  it("rejects unknown steps, backwards ranges, duplicates and empty specs", () => {
    expect(() => selectGroups(planOf(3), "9")).toThrow(/step 9 is not in the plan/);
    expect(() => selectGroups(planOf(3), "3-1")).toThrow(/range "3-1" is backwards/);
    expect(() => selectGroups(planOf(3), "1,1")).toThrow(/step 1 is selected by both "1" and "1"/);
    expect(() => selectGroups(planOf(3), "1-2,2-3")).toThrow(/step 2 is selected by both/);
    expect(() => selectGroups(planOf(3), " , ")).toThrow(/no steps selected/);
  });

  it("rejects a needs: that points at a later group", () => {
    const plan = planOf(4, { 1: "needs: 3" });
    expect(() => selectGroups(plan, "1,2-3")).toThrow(
      /step 1 needs step 3, which runs in the later group "2-3"/,
    );
  });

  it("accepts needs: inside the group or in an earlier one, and rejects unselected ids", () => {
    const plan = planOf(4, { 2: "needs: 1", 3: "needs: 1, 2" });
    const groups = selectGroups(plan, "1-2,3");
    expect(needsOf(groups[1] as Group)).toEqual(["1", "2"]);
    expect(() => selectGroups(planOf(4, { 2: "needs: 4" }), "1-2")).toThrow(
      /step 2 needs step 4, which is not selected/,
    );
  });
});

describe("needsOf", () => {
  it("returns outside ids only, de-duplicated in first-seen order", () => {
    const plan = planOf(5, { 2: "needs: 1, 4", 3: "needs: 4, 5" });
    const group: Group = { label: "1-3", steps: plan.steps.slice(0, 3) };
    expect(needsOf(group)).toEqual(["4", "5"]);
  });
});

describe("overlap", () => {
  const parsed = parsePlan(
    [
      "# T",
      "## 1 A",
      "files: src/a.ts, src/dir/",
      "done-when: c",
      "## 2 B",
      "files: src/a.ts",
      "done-when: c",
      "## 3 C",
      "files: src/dir/deep/file.ts",
      "done-when: c",
      "## 4 D",
      "files: src/other.ts",
      "done-when: c",
    ].join("\n"),
  );
  const [a, b, c, d] = parsed.steps as [PlanStep, PlanStep, PlanStep, PlanStep];

  it("returns the path for equal or nested entries", () => {
    expect(overlap(a, b)).toBe("src/a.ts");
    expect(overlap(a, c)).toBe("src/dir/deep/file.ts");
    expect(overlap(c, a)).toBe("src/dir/deep/file.ts");
    expect(overlap(b, b)).toBe("src/a.ts");
  });

  it("returns undefined for siblings and path-boundary near misses", () => {
    expect(overlap(a, d)).toBeUndefined();
    expect(overlap(b, d)).toBeUndefined();
    const near = parsePlan("# T\n## 1 A\nfiles: src/a\ndone-when: c\n## 2 B\nfiles: src/ab/x\ndone-when: c\n");
    expect(overlap(near.steps[0] as PlanStep, near.steps[1] as PlanStep)).toBeUndefined();
  });

  it("works across groups", () => {
    const one: Group = { label: "1", steps: [a] };
    const two: Group = { label: "3", steps: [c] };
    expect(overlap(one, two)).toBe("src/dir/deep/file.ts");
  });
});

describe("inlinePlanSource", () => {
  it("builds a one-step plan with the task title and indented body", () => {
    expect(inlinePlanSource("Fix it\nwhen broken", "src/a.ts", "npm test")).toBe(
      [
        "# Fix it",
        "",
        "## 1 task",
        "files: src/a.ts",
        "do: Fix it",
        "  when broken",
        "done-when: npm test",
      ].join("\n"),
    );
  });

  it("defaults files and done-when so the result parses", () => {
    const source = inlinePlanSource("Do x");
    expect(source).toContain("files: (unspecified)");
    expect(source).toContain("done-when: the task is done");
    expect(parsePlan(source).steps[0]?.fields).toMatchObject({
      files: "(unspecified)",
      do: "Do x",
      "done-when": "the task is done",
    });
  });

  it("truncates the heading to 70 characters of the first line", () => {
    const source = inlinePlanSource(`${"x".repeat(100)}\nbody`);
    expect(source.split("\n")[0]).toBe(`# ${"x".repeat(70)}`);
    expect(parsePlan(source).title).toBe("x".repeat(70));
    expect(parsePlan(source).steps[0]?.fields["do"]).toBe(`${"x".repeat(100)}\nbody`);
  });

  it("round-trips multi-line values", () => {
    const plan = parsePlan(inlinePlanSource("line one\nline two\n\nline four"));
    expect(plan.steps[0]?.fields["do"]).toBe("line one\nline two\n\nline four");
  });
});

it("exposes a single-line grammar", () => {
  expect(PLAN_FORMAT).not.toContain("\n");
  expect(PLAN_FORMAT).toContain("files:");
  expect(PLAN_FORMAT).toContain("done-when:");
  expect(PLAN_FORMAT).toContain("kind: fix|change");
});
