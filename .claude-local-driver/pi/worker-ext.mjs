export default function (pi) {
  let rules = [];
  try {
    rules = JSON.parse(process.env.CLD_PI_RULES || "[]");
  } catch {
    rules = [];
  }

  function globToRegex(pattern) {
    const escaped = pattern.replace(/[.+^$()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
    return new RegExp("^" + escaped + "$");
  }

  function matchRule(permission, target) {
    let action = "allow";
    for (const r of rules) {
      if (r.permission === permission && (r.pattern === "*" || globToRegex(r.pattern).test(target))) {
        action = r.action;
      }
    }
    return action;
  }

  pi.registerTool({
    name: "finish",
    label: "Finish",
    description: "Report the completed task with summary, risks, review ranges, and optional repro command.",
    parameters: {
      type: "object",
      properties: {
        summary: { type: "string" },
        risks: { type: "array", items: { type: "string" } },
        review: { type: "array", items: { type: "string" } },
        missing: { type: "array", items: { type: "string" } },
        repro: { type: "string" },
        disagree: { type: "string" },
      },
      required: ["summary"],
    },
    async execute(_id, params) {
      return { content: [{ type: "text", text: "recorded" }], details: params };
    },
  });

  pi.on("tool_call", async (event, ctx) => {
    const name = String(event.toolName || "").toLowerCase();
    const input = event.input || {};
    if (name === "bash") {
      const cmd = String(input.command || "");
      const action = matchRule("bash", cmd);
      if (action === "deny") return { block: true, reason: "The user has specified a rule which prevents this command." };
      if (action === "ask") {
        const choice = await ctx.ui.select("Allow command: " + cmd.slice(0, 120), ["Allow once", "Always allow", "Refuse"]);
        if (choice === "Allow once" || choice === "Always allow") return undefined;
        return { block: true, reason: "the user refused this command; don't retry it or a variant" };
      }
      return undefined;
    }
    const path = String(input.path || input.filePath || input.file_path || "");
    if (!path) return undefined;
    const perm = name === "read" ? "read" : name === "edit" || name === "write" ? "edit" : name;
    const action = matchRule(perm, path);
    if (action === "deny") return { block: true, reason: "The user has specified a rule which prevents accessing " + path };
    return undefined;
  });
}
