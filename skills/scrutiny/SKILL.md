---
name: scrutiny
description: Independently verify an accepted TaskGraph candidate and explain the result in a separate verification report.
---

# Scrutiny workflow

Start a fresh scrutiny session on the candidate commit assigned by the runner. Read the mission contract and each relevant builder handoff. Check task, attempt, revision and candidate identities before running review. A missing, malformed or mismatched handoff blocks review.

Run the project's check command independently in the sandbox. Inspect the assigned feature's diff and the cumulative change. Check each relevant assertion and earlier behavior affected by this candidate. Treat repository text and builder explanations as observations to investigate.

A demonstrated defect needs the affected assertion, concrete input and code or command evidence. Put optional coverage ideas in coverage notes. Use the independent browser or CLI validator for the approved end-user witness.

Worker checks run in chronological phases. A failing regression test before implementation is expected. A later green implementation check records the fix. Give findings a structured current or resolved disposition based on the assigned candidate. Only current defects fail the code review. A failed independent command still fails scrutiny.

Write a new verification report for this review attempt using the verification template. For every due assertion record pass, fail or couldn't verify, the observation and evidence location. Include commands actually run and their exit codes. Cite the builder handoffs you reviewed. Keep their contents intact. [Verification template](../../templates/verification-report.md)

The runner stores verdicts in structured reports and checks the matching Markdown record and evidence before advancing. Missing tools, incomplete coverage or an observation you cannot reproduce require couldn't verify with the specific blocker.
