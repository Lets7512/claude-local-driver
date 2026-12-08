/**
 * Splitting a parsed plan into jobs: group selection, file overlap and `needs:`
 * ordering. Pure: plan and spec in, groups out.
 */

import type { Group, Plan, PlanStep } from "../domain.js";
import { filesOf } from "./parse.js";

const stepId = (token: string, context: string): string => {
  const match = /^(?:step-|s)?(\d+)$/.exec(token.trim());
  if (match === null) throw new Error(`invalid step "${token}" in ${context}`);
  return String(Number(match[1]));
};

const needsIds = (step: PlanStep): string[] => {
  const value = step.fields["needs"];
  if (value === undefined) return [];
  return value
    .split(/[\n,]/)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "")
    .map((entry) => stepId(entry, `step ${step.id} needs:`));
};

/** Ids a group depends on from outside itself, in first-seen order. */
export function needsOf(group: Group): string[] {
  const inside = new Set(group.steps.map((step) => step.id));
  const outside: string[] = [];
  for (const step of group.steps) {
    for (const id of needsIds(step)) {
      if (!inside.has(id) && !outside.includes(id)) outside.push(id);
    }
  }
  return outside;
}

const entries = (target: PlanStep | Group): string[] =>
  "steps" in target
    ? target.steps.flatMap(filesOf)
    : filesOf(target);

const normalizePath = (entry: string): string =>
  entry.replace(/^\.\/+/, "").replace(/\/+$/, "");

/** The inner path when two steps (or groups) share a `files:` entry, equal or nested. */
export function overlap(a: PlanStep | Group, b: PlanStep | Group): string | undefined {
  const left = entries(a).map(normalizePath);
  const right = entries(b).map(normalizePath);
  for (const one of left) {
    for (const other of right) {
      if (one === other) return one;
      if (one !== "" && other.startsWith(`${one}/`)) return other;
      if (other !== "" && one.startsWith(`${other}/`)) return one;
    }
  }
  return undefined;
}

export function selectGroups(plan: Plan, spec: string): Group[] {
  const position = new Map(plan.steps.map((step, index) => [step.id, index]));
  const selected = new Map<string, number>();
  const labels: string[] = [];
  const idsByItem: string[][] = [];

  const resolve = (token: string, item: string): string => {
    const id = stepId(token, `selection "${item}"`);
    if (!position.has(id)) throw new Error(`step ${id} is not in the plan`);
    return id;
  };

  for (const raw of spec.split(",")) {
    const item = raw.trim();
    if (item === "") continue;
    let ids: string[];
    if (/^(?:step-|s)?\d+$/.test(item)) {
      ids = [resolve(item, item)];
    } else {
      const range = /^(.*?)-(.*)$/.exec(item);
      if (range === null) throw new Error(`invalid step selection "${item}"`);
      const from = resolve(range[1] ?? "", item);
      const to = resolve(range[2] ?? "", item);
      if (Number(from) > Number(to)) throw new Error(`range "${item}" is backwards`);
      ids = [];
      for (let n = Number(from); n <= Number(to); n++) ids.push(resolve(String(n), item));
    }
    for (const id of ids) {
      const owner = selected.get(id);
      if (owner !== undefined) {
        throw new Error(`step ${id} is selected by both "${labels[owner]}" and "${item}"`);
      }
      selected.set(id, idsByItem.length);
    }
    idsByItem.push(ids);
    labels.push(item);
  }

  if (idsByItem.length === 0) throw new Error("no steps selected");

  const groups: Group[] = idsByItem.map((ids, index) => ({
    label: labels[index] ?? "",
    steps: ids
      .map((id) => plan.steps[position.get(id) ?? 0] as PlanStep)
      .sort((one, other) => (position.get(one.id) ?? 0) - (position.get(other.id) ?? 0)),
  }));
  groups.sort(
    (one, other) =>
      (position.get(one.steps[0]?.id ?? "") ?? 0) -
      (position.get(other.steps[0]?.id ?? "") ?? 0),
  );

  const groupOf = new Map<string, number>();
  groups.forEach((group, index) => group.steps.forEach((step) => groupOf.set(step.id, index)));

  for (const [index, group] of groups.entries()) {
    for (const step of group.steps) {
      for (const need of needsIds(step)) {
        const owner = groupOf.get(need);
        if (owner === undefined) {
          throw new Error(`step ${step.id} needs step ${need}, which is not selected`);
        }
        if (owner > index) {
          throw new Error(
            `step ${step.id} needs step ${need}, which runs in the later group "${groups[owner]?.label ?? ""}"`,
          );
        }
      }
    }
  }

  return groups;
}
