export default {
  description: "Report the step as done. Call exactly once, as your last action.",
  args: {
    summary: { type: "string", maxLength: 160, description: "What you did, at most 160 characters" },
    risks: { type: "array", items: { type: "string" }, description: "Assumptions, unverified conditions, edits outside files:" },
    review: { type: "array", items: { type: "string" }, maxItems: 5, description: "Ranges worth a human look, as path:start-end" },
    missing: { type: "array", items: { type: "string" }, description: "Anything the step asked for that you did not do" },
    repro: { type: "string", description: "The exact command that runs your reproduction test (fails on the original code, passes now); 'none: <why>' if you could not reproduce the problem; 'n/a' if the step is not a fix" },
    disagree: { type: "string", description: "Where the step's spec and the Source you were given disagree (direction, order, value, approach), or 'none'" },
  },
  async execute() {
    return "Reported. Stop now.";
  },
};
