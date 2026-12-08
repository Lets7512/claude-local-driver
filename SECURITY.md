# Security

## Reporting

Open a private security advisory on GitHub (`Security` → `Report a vulnerability`) for anything that
can escape the worker's intended boundary, leak a credential, or make unverified code land.

## Model

- Every job runs in a detached worktree; the user's working tree is written only by landing.
- Landing uses a 3-way apply against a throwaway index and never modifies the user's index.
- The worker's ruleset denies installs, pushes, network fetches, shells, redirection and writes
  outside the repository; the hard denylist is last, so nothing earlier can loosen it.
- `.env*` reads are denied and grep output is filtered; keys are never read by this plugin.
- `root` must be absolute and a git repository; job/plan paths must stay inside it.
- Tool results and logs pass a key-shaped-string redactor.

## Not a sandbox

The worker executes commands as the developer's user. Allowed test commands can run project code.
Do not delegate a task in a repository whose test command you would not run yourself.

## Supported versions

The latest release on the `main` branch.
