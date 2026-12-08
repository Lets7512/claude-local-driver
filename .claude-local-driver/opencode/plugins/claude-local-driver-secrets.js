const SECRET = /(^|[\\/])\.env(?!\.(example|sample)$)[^\\/]*$/;

export const CheapagSecrets = async () => ({
  "shell.env": async (input, output) => {
    if (process.env.CLD_USER_CONFIG_HOME) output.env.XDG_CONFIG_HOME = process.env.CLD_USER_CONFIG_HOME;
  },
  "tool.execute.after": async (input, output) => {
    if (input.tool !== "grep" || typeof output.output !== "string") return;
    let file = "";
    let hidden = 0;
    const kept = [];
    for (const line of output.output.split("\\n")) {
      const header = line.match(/^(\\S.*):$/);
      if (header) file = header[1];
      else if (line === "") file = "";
      if (SECRET.test(file)) {
        if (header) hidden++;
        continue;
      }
      kept.push(line);
    }
    if (hidden) output.output = kept.join("\\n") + "\\n(" + hidden + " .env file(s) hidden by claude-local-driver)";
  },
});
