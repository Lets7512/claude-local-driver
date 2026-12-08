const KEY_PATTERN = /\bsk-[A-Za-z0-9_-]{16,}|\bci_live_[A-Za-z0-9_-]{16,}/g;

/** Replace API-key-shaped runs with `[redacted]`; leave everything else alone. */
export function redact(text: string): string {
  return text.replace(KEY_PATTERN, "[redacted]");
}

/** Collapse all whitespace runs to single spaces and trim. */
export function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/** Truncate to `max` characters with a trailing ellipsis when over. */
export function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  if (max <= 0) return "";
  return `${s.slice(0, max - 1)}…`;
}

/** Expand tabs, then elide the middle of an over-long line, keeping both ends. */
export function fitLine(line: string, max = 200): string {
  const expanded = line.replace(/\t/g, "  ");
  if (expanded.length <= max) return expanded;
  const keep = max - 1;
  if (keep < 2) return clip(expanded, max);
  const head = Math.ceil(keep / 2);
  const tail = keep - head;
  return `${expanded.slice(0, head)}…${expanded.slice(-tail)}`;
}

/** Greedy wrap on spaces; a single word longer than `max` is left intact. */
export function wrapLine(line: string, max = 200): string[] {
  if (line.length <= max) return [line];
  const words = line.split(/\s+/).filter((word) => word.length > 0);
  if (words.length === 0) return [line];
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    if (current.length === 0) {
      current = word;
    } else if (current.length + 1 + word.length <= max) {
      current = `${current} ${word}`;
    } else {
      lines.push(current);
      current = word;
    }
  }
  lines.push(current);
  return lines;
}

/** Escape a literal for use inside a `RegExp`. */
export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
