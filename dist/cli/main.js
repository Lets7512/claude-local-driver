/** Executable entry for the bundled CLI (`dist/cli.mjs`). */
import { main } from "./index.js";
main()
    .then((code) => process.exit(code))
    .catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`claude-local-driver: ${message}\n`);
    process.exit(1);
});
//# sourceMappingURL=main.js.map