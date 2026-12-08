/**
 * The research brief: the last `claude-local-driver-research` fenced block in
 * the worker's final text, parsed leniently (aliases, prose continuation), with
 * refs validated and the answer capped to the requested word count.
 *
 * No block at all is still an answer, but an unsure one: the whole final text
 * survives as UNSURE with low confidence.
 */

import type { ResearchStatus, ReviewRange } from "../domain.js";
import { collectRefs } from "./refs.js";

export type Confidence = "high" | "medium" | "low";

export type Answer = {
  status: ResearchStatus;
  answer: string;
  refs: ReviewRange[];
  confidence: Confidence;
  repro?: string;
  deadEnds?: string;
  partial: boolean;
};

const OPEN = /```claude-local-driver-research[^\n]*\n/g;
const KEY_RE = /^([A-Za-z][A-Za-z0-9 _-]*?)\s*:\s*(.*)$/;
const BACKTICK = /`([^`]*)`/g;
const NOT_ATTEMPTED = /^(?:not attempted|n\/a|none)\b/i;

type Field = "answer" | "repro" | "deadEnds" | "refs";

function confidenceOf(value: string): Confidence | undefined {
  const found = /\b(high|medium|low)\b/i.exec(value);
  const word = found?.[1]?.toLowerCase();
  return word === "high" || word === "medium" || word === "low" ? word : undefined;
}

function statusOf(value: string): { status: ResearchStatus; partial: boolean } {
  const word = /^[a-z]+/i.exec(value.trim())?.[0]?.toLowerCase();
  switch (word) {
    case "unsure":
      return { status: "UNSURE", partial: false };
    case "partial":
      return { status: "ANSWER", partial: true };
    case "fail":
    case "failed":
      return { status: "FAIL", partial: false };
    case "budget":
      return { status: "BUDGET", partial: false };
    default:
      return { status: "ANSWER", partial: false };
  }
}

type Fields = {
  status?: string;
  confidence?: string;
  repro?: string;
  deadEnds?: string;
  refs: string[];
  answer: string[];
};

/** Read the key/value lines of one block, letting prose continue its field. */
function readBlock(body: string): Fields {
  const fields: Fields = { refs: [], answer: [] };
  let current: Field = "answer";
  const append = (value: string): void => {
    if (current === "answer") {
      fields.answer.push(value);
      return;
    }
    if (current === "refs") {
      fields.refs.push(value);
      return;
    }
    const key = current === "repro" ? "repro" : "deadEnds";
    const existing = fields[key];
    fields[key] = existing === undefined || existing.length === 0 ? value : `${existing} ${value}`;
  };

  for (const line of body.replace(/\r\n?/g, "\n").split("\n")) {
    const match = KEY_RE.exec(line);
    const key =
      match === null ? "" : (match[1] ?? "").toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
    const value = match?.[2]?.trim() ?? "";
    switch (key) {
      case "status":
        fields.status = value;
        current = "answer";
        break;
      case "confidence":
        fields.confidence = value;
        current = "answer";
        break;
      case "refs":
      case "files":
      case "file":
        if (value.length > 0) fields.refs.push(value);
        current = "refs";
        break;
      case "repro":
      case "reproduction":
        fields.repro = value;
        current = "repro";
        break;
      case "dead end":
      case "dead ends":
      case "deadends":
        fields.deadEnds = value;
        current = "deadEnds";
        break;
      case "answer":
      case "notes":
      case "note":
        if (value.length > 0) fields.answer.push(value);
        current = "answer";
        break;
      default:
        append(line.trimEnd());
        break;
    }
  }
  return fields;
}

/** The body of the last research fence, or undefined when the text has none. */
function lastBlock(text: string): string | undefined {
  let open: RegExpExecArray | undefined;
  for (const match of text.matchAll(OPEN)) open = match;
  if (open === undefined) return undefined;
  const rest = text.slice(open.index + open[0].length);
  const close = rest.indexOf("```");
  return close === -1 ? rest : rest.slice(0, close);
}

/** Trim to at most `max` whitespace-separated words. */
export function capWords(text: string, max: number): string {
  const trimmed = text.trim();
  if (trimmed.length === 0) return "";
  const limit = Math.max(0, Math.floor(max));
  if (limit === 0) return "";
  const words = trimmed.split(/\s+/);
  return words.length <= limit ? trimmed : words.slice(0, limit).join(" ");
}

function build(
  fields: Fields,
  text: string,
  root: string,
  scope: readonly string[],
  maxWords: number,
  hasBlock: boolean,
): Answer | undefined {
  const answer = fields.answer.join("\n").trim();
  if (!hasBlock) {
    if (answer.length === 0) return undefined;
    return {
      status: "UNSURE",
      answer: capWords(answer, maxWords),
      confidence: "low",
      refs: collectRefs(text, root, scope),
      partial: false,
    };
  }
  const parsed = statusOf(fields.status ?? "answer");
  const confidence = confidenceOf(fields.confidence ?? "") ?? (parsed.status === "UNSURE" ? "low" : "medium");
  const repro = fields.repro?.trim();
  const deadEnds = fields.deadEnds?.trim();
  const refs = collectRefs([...fields.refs, answer, deadEnds ?? "", repro ?? ""].join("\n"), root, scope);
  return {
    status: parsed.status,
    answer: capWords(answer, maxWords),
    confidence,
    refs,
    ...(repro === undefined || repro.length === 0 ? {} : { repro }),
    ...(deadEnds === undefined || deadEnds.length === 0 ? {} : { deadEnds }),
    partial: parsed.partial,
  };
}

/**
 * Parse the worker's final text. A lone empty string has no answer; prose with
 * no fenced block becomes an UNSURE answer with low confidence.
 */
export function parseAnswer(
  text: string,
  root: string,
  scope: readonly string[],
  maxWords: number,
): Answer | undefined {
  const trimmed = text.trim();
  if (trimmed.length === 0) return undefined;
  const body = lastBlock(text);
  if (body === undefined) {
    return build({ refs: [], answer: [trimmed] }, trimmed, root, scope, maxWords, false);
  }
  return build(readBlock(body), text, root, scope, maxWords, true);
}

/**
 * A claimed `repro` survives only when its backticked command appears in the
 * commands the worker actually ran (either direction, whitespace-normalised);
 * otherwise it is marked unverified and confidence drops to low. `not
 * attempted`/`none`/`n/a` pass through unchanged.
 */
export function verifyRepro(answer: Answer, ran: readonly string[]): Answer {
  const repro = answer.repro?.trim();
  if (repro === undefined || repro.length === 0 || NOT_ATTEMPTED.test(repro)) return answer;
  const normalize = (command: string): string => command.replace(/\s+/g, " ").trim();
  const commands = ran.map(normalize).filter((command) => command.length > 0);
  const claims: string[] = [];
  for (const match of repro.matchAll(BACKTICK)) {
    const claim = normalize(match[1] ?? "");
    if (claim.length > 0) claims.push(claim);
  }
  const verified =
    claims.length > 0 &&
    claims.every((claim) =>
      commands.some((command) => command === claim || command.includes(claim) || claim.includes(command)),
    );
  if (verified) return answer;
  return { ...answer, repro: `unverified (not run): ${repro}`, confidence: "low" };
}
