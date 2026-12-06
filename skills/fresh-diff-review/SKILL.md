---
name: fresh-diff-review
description: >-
  Run a stateless "Goldfish" fresh-eyes code review on local uncommitted Git changes
  (staged, unstaged, and untracked source files) using an isolated read-only subagent
  with zero prior chat context. Use when the user clicks "金鱼复审" in AGY Console or asks
  for a fresh-eyes / pre-commit / uncommitted diff review.
---

# Fresh Diff Review（「金鱼复审」）

Combine the **Elephant-Goldfish Model (stateless fresh-eyes reviewer)** with **local uncommitted diff review** to catch regressions, edge cases, leaked secrets, and over-engineering before committing.

## Strict Isolation Rule (WHY "Goldfish")

The main conversation ("Elephant") carries design bias and implicit assumptions from earlier turns.
You **MUST NOT** review your own diff inline as a substitute for a fresh subagent. Always delegate the actual audit to a fresh, read-only subagent with **zero conversation history**.

## Step-by-Step SOP

### 1. Gather Clean Local Diff Facts (Fast, Zero Speculation)

Collect the exact uncommitted workspace state (prefer `boost_batch_search` with read-only git queries if available, otherwise run single read-only git commands):
- `git status --short` (identify staged, unstaged, and untracked code files)
- `git diff --stat` and `git diff --cached --stat`
- If `boost_context_ledger` is available, optionally read `snapshot` to check which modified files have actually been verified by tests.

If the working tree has no uncommitted changes (and no untracked source files), tell the user directly and stop without spawning a subagent.

### 2. Spawn the Stateless "Goldfish" Reviewer Subagent

Call `invoke_subagent` with:
- `TypeName`: `"research"` (read-only sandbox, zero prior chat memory)
- `Role`: `"Goldfish Diff Reviewer"`
- `Model`: `"flash"` by default (fast and token-efficient); use `"inherit"` ONLY when the user explicitly asks for deep/pro review or the diff touches complex security/concurrency architecture.
- `Prompt`: Pass **ONLY objective facts** — workspace absolute path, list of modified/untracked files, and instructions to inspect `git diff` / `git diff --cached` plus relevant callers/tests. **NEVER pass defensive explanations or intent justifications from the main chat.**

Require the Goldfish reviewer to audit strictly against these **4 Hard Checklists**:
1. **Logic Regression & Contract Breaks**: Broken callers, mismatched argument/return shapes, missed state synchronization, unintended side effects.
2. **Edge Cases, Error Paths & Concurrency**: Null/empty inputs, Windows/POSIX path differences, timeouts, race conditions, re-entrancy, resource leaks.
3. **Security & Secret Hygiene**: Hardcoded API keys/tokens/private keys, accidental staging of `.env`/credentials, command injection, path traversal, unescaped HTML/DOM writes.
4. **YAGNI & Scope Drift**: Dead code, leftover debug logs, redundant defensive wrappers, unrelated edits outside the task scope.

### 3. Enforce Concise, Actionable Output

Instruct the Goldfish reviewer to output **only real, verifiable findings** (no filler praise, no nitpicks invented to pad the list):
- Format each finding as:
  `[高/中/低] <file>:<line> — <concrete issue> → <minimal fix>`
- If tests/checks appear missing for modified code paths, include one line under `未验证风险`.
- If no genuine issues are found, simply state: `通过（未发现实质问题）` plus the list of files/callers audited.

### 4. Report to User Before Editing

Present the Goldfish report concisely in Simplified Chinese (prioritizing High/Medium findings with clickable `file:///` links).
- **Do not silently auto-edit** unless the user already asked you to auto-fix findings; instead list the actionable items and ask whether to apply the fixes and re-run verification.
