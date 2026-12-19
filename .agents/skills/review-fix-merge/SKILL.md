---
name: review-fix-merge
description: >-
  Run an automated blind-review, fix, re-verify, and squash-merge pipeline for a
  pull request. Use before merging any completed branch or PR into master, or
  whenever the user asks to review, fix comments, and merge.
---

# Blind Review → Fix → Squash-Merge Pipeline

This workflow enforces an independent, unbiased code review from a fresh subagent before any PR is merged into `master`.

## Pipeline Steps

### 1. Ensure Branch & PR Readiness
- Confirm working tree is clean (`git status --short`), branch is pushed to `origin`, and a PR exists against `master`.
- Fetch `origin/master` (`git fetch origin master`). If `origin/master` has new commits, merge `origin/master` into the PR branch, resolve conflicts carefully preserving upstream behavior, and re-run tests before review.

### 2. Dispatch a Fresh Zero-Context Blind Reviewer
Launch a **brand-new** subagent (`invoke_subagent`, `TypeName: "self"`, `Model: "inherit"`, `Role: "Blind Code Reviewer"`, `Workspace: "inherit"`) using a **plain, context-free prompt**:

- **Do NOT** include your own reasoning, excuses, or summaries of why you made changes.
- Instruct the reviewer strictly to stay **read-only** (no file edits, no git mutations).
- Point it directly to `git diff origin/master..HEAD` and `git log --stat origin/master..HEAD`.
- Ask it to return:
  - Verdict: `APPROVE` or `REQUEST_CHANGES`
  - Findings grouped by severity (`BLOCKING`, `HIGH`, `MEDIUM`, `LOW`) with exact file paths, line ranges, root cause, and suggested fix.

Do not modify files in the shared workspace while the blind reviewer is running.

### 3. Triage & Fix Review Comments
When the blind reviewer reports back:
- Evaluate every finding critically against the actual code (fix all real `BLOCKING`, `HIGH`, and valid `MEDIUM` bugs/risks; skip false positives with a brief documented rationale).
- Apply fixes cleanly and commit them to the PR branch.
- Re-run verification:
  - Frontend: `npm.cmd run build` and `npm.cmd run test:unit` (on Windows PowerShell) or `npm run build && npm run test:unit`.
  - Rust: `cargo test --manifest-path src-tauri/Cargo.toml --lib` (plus any relevant integration tests).

### 4. Fresh Blind Re-Check Loop
- If any code changes were made in Step 3, push the branch and dispatch a **new** fresh zero-context subagent (never reuse the old reviewer thread with stale context) to review the updated diff (`git diff origin/master..HEAD`) and verify the prior findings are resolved without regressions.
- Cap at 3 review rounds; if a blocking disagreement remains after 3 rounds, stop and escalate to the user.

### 5. Squash-Merge into `master`
Once the fresh blind reviewer returns `APPROVE` (zero `BLOCKING` / `HIGH` issues) and all tests pass:
- Verify `origin/master` has not advanced again (`git fetch origin master`; if it has, merge + re-test first).
- Push final commits (`git push`).
- Squash-merge the PR:
  ```powershell
  gh pr merge <PR_NUMBER> --squash --delete-branch
  ```
- Report the review summary, fixes applied, test results, and merge commit SHA to the user.
