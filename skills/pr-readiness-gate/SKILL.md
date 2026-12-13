---
name: pr-readiness-gate
description: Verify a passing independent model review for the current PR candidate and record mode-specific publication evidence.
engines: [AGNOSTIC]
---

## When to use

Before pushing or opening a PR within the authorized delivery scope, verify the candidate and produce its readiness report. Gauntlet work-unit progress PRs open before their critic round to provide the review surface.

## Procedure

1. Record the intended target branch on `origin`, its current tip, the exact candidate commit, acceptance criteria, tests and material limitations. For a checkpointed task run `commands/validate-task-checkpoint.sh <task> --phase complete`.
2. Dispatch a fresh independent adversarial review model. If unavailable, use a fresh reviewer at a supported reasoning effort strictly higher than the highest effort used by the workers. Give the reviewer the exact candidate and verification evidence.
3. Send a failing verdict and actionable findings back to the workers. Revise, verify the changed head and dispatch a fresh review until the current head passes.
4. Supply its recorded receipt to the applicable readiness command. Readiness checks the current criteria file and its contents, `base` against the current target tip, and `subject` against the head. Review the new range if either moves. For a Gauntlet progress PR use its publication checkpoint and record the subsequent critic round and PR QA.
5. Publish only under the task's external action scope and repository permissions. Run post-PR QA immediately, send failures back for revision and review the resulting head.

## Commands

```bash
./commands/pr-readiness-check.sh --target BRANCH --review-receipt FILE --criteria CRITERIA_FILE TASK SUMMARY
./commands/pr-readiness-check.sh --goal --target BRANCH --review-receipt FILE --criteria CRITERIA_FILE TASK SUMMARY
./commands/pr-readiness-check.sh --gauntlet-progress GAUNTLET ITEM SUMMARY
./commands/pr-readiness-check.sh --gauntlet --review-receipt FILE --criteria CRITERIA_FILE GAUNTLET SUMMARY
```
