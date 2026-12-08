## 0.1.2 (2026-12-08)

- **Slimmer first run:** the plugin no longer installs the OpenCode binary package (~300 MB). The engine fetches the pinned server through `npx` on the first job, or uses a local install when one is present. First-run dependencies are now ~80 MB.
