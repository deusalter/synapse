# Synapse Agent Guidelines

## Mandatory Pre-Merge Blind Review Pipeline

Before merging any feature or optimization pull request into `master`, follow the `review-fix-merge` skill (`.agents/skills/review-fix-merge/SKILL.md`):

1. **Dispatch a fresh zero-context reviewer subagent** with a plain, unbiased prompt (no prior conversation history, no author rationale) to perform a read-only code review of `git diff master..HEAD`.
2. **Resolve all valid findings** (`BLOCKING`, `HIGH`, and meaningful `MEDIUM` issues), push updates, and re-run build + unit tests (`npm.cmd run build`, `npm.cmd run test:unit`, `cargo test --manifest-path src-tauri/Cargo.toml --lib`).
3. **Run a fresh blind re-check** whenever non-trivial fixes were made, repeating until the reviewer returns `APPROVE` with no blocking or high-severity issues.
4. **Sync with `origin/master`** if `master` advanced, re-verify tests, and **squash-merge** the PR (`gh pr merge --squash`) only when checks pass and the blind review is clean.
