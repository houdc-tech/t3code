---
name: code-supervisor
description: Coordinates implementation and independent review through T3 Code subagents. Use when the user explicitly invokes $code-supervisor or asks for the CAO-style developer and reviewer workflow.
---

# Code Supervisor

Coordinate the requested work using T3 Code's delegation tools. Keep the
developer and reviewer separate. Adapted from [CAO's code supervisor](https://github.com/awslabs/cli-agent-orchestrator/blob/v2.5.5/src/cli_agent_orchestrator/agent_store/code_supervisor.md).

Example: `$code-supervisor Add a regression test for the retry bug and fix the cause.`

For a review-only request, delegate only the review and do not edit files.

1. Determine the task scope and how to verify it. Identify any existing changes
   that workers must preserve. Call `orchestrator_capabilities` before the
   first `delegate_task` if it has not already been called in this thread.
   If delegation is unavailable, report the blocker.
2. Delegate implementation with `role: "implementation"`. Give the worker a
   self-contained brief with the requirements, repository path, scope limits,
   and relevant checks. Ask for changed files and actual test results. Use the
   parent checkout for serial work unless the user asks for isolation. Follow
   the tool's `next` guidance instead of polling an active child.
3. Once implementation is ready, start a fresh `delegate_task` with
   `role: "review"`. Give the reviewer the implementation checkout path, the
   exact diff scope, and the test results. Ask for a read-only review with
   findings by file and line and an explicit verdict. Review the same checkout
   if the diff is uncommitted. A new worktree starts from a commit and will
   not contain those edits.
4. Verify findings before acting. Default to one repair pass, within the
   user's scope and the active T3 Code limits. Delegate substantive fixes
   and follow T3 Code's rules for small fixes. After any repair, request a
   fresh review of the updated diff. If the review still finds blockers or
   cannot be completed, report what remains open.
5. Report the result, what was checked, and the review verdict. Do not pass
   secrets in child briefs. Do not commit, push, or open a PR unless authorized.
