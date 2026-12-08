import { randomBytes } from "node:crypto";
import {
  BATCH_ID_RE,
  DriverError,
  JOB_ID_RE,
  RESEARCH_ID_RE,
  type IdPrefix,
  type IdSource,
} from "../domain.js";

const ID_SPACE = 36 ** 4;

function suffixFrom(bytes: Uint8Array): string {
  const a = bytes[0] ?? 0;
  const b = bytes[1] ?? 0;
  const c = bytes[2] ?? 0;
  const d = bytes[3] ?? 0;
  const value = (((a << 24) | (b << 16) | (c << 8) | d) >>> 0) % ID_SPACE;
  return value.toString(36).padStart(4, "0");
}

/** Ids this process has already handed out; four base36 characters is only ~1.7M ids. */
const issued = new Set<string>();

/** `<prefix>` + four base36 characters. */
export function newId(prefix: IdPrefix): string {
  for (;;) {
    const id = prefix + suffixFrom(randomBytes(4));
    if (!issued.has(id)) {
      issued.add(id);
      return id;
    }
  }
}

/** Injectable id source: `random(n)` returns `n` random bytes. */
export class IdGenerator implements IdSource {
  private readonly randomBytes: (n: number) => Uint8Array;
  private readonly issued = new Set<string>();

  constructor(random?: (n: number) => Uint8Array) {
    this.randomBytes = random ?? ((n) => randomBytes(n));
  }

  next(prefix: IdPrefix): string {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const id = prefix + suffixFrom(this.randomBytes(4));
      if (!this.issued.has(id)) {
        this.issued.add(id);
        return id;
      }
    }
    // A deterministic source that keeps repeating itself: honour it instead of spinning.
    return prefix + suffixFrom(this.randomBytes(4));
  }

  token(bytes = 8): string {
    const random = this.randomBytes(bytes);
    return Buffer.from(random.buffer, random.byteOffset, random.byteLength).toString("hex");
  }
}

function assertShape(id: string, re: RegExp, kind: string, example: string): string {
  if (!re.test(id)) {
    throw new DriverError(
      "JOB_NOT_FOUND",
      `Invalid ${kind} "${id}": expected ${example}. Ids are used as path components, so only lowercase base36 ids are accepted.`,
      { kind, value: id },
    );
  }
  return id;
}

export function assertJobId(id: string): string {
  return assertShape(id, JOB_ID_RE, "job id", "j followed by four characters in [0-9a-z], e.g. j7f3a");
}

export function assertBatchId(id: string): string {
  return assertShape(id, BATCH_ID_RE, "batch id", "b followed by four characters in [0-9a-z], e.g. b7f3a");
}

export function assertResearchId(id: string): string {
  return assertShape(id, RESEARCH_ID_RE, "research id", "r followed by four characters in [0-9a-z], e.g. r7f3a");
}
