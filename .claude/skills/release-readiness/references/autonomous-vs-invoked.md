# Autonomous vs human-invoked

Both modes read the same two CI check-runs, `hermetic-gate` and `environment-suite`, on the exact candidate SHA. They reach the same SHIP/DEFER/BLOCK recommendation on the same evidence.

Only [an explicit maintainer request](https://github.com/Jinn-Network/mono/issues/5502#issuecomment-8261100056) before an operator release authorizes an `environment-suite.yml` dispatch or retry. Each run uses the Claude subscription and two testnet operators. If evidence is missing and a run has not been requested, report that gap in the handoff and defer.

## human-invoked

- Use this mode when a human is driving the audit. It is required immediately before publishing so the human owns the final recommendation.
- Audit and drive fixes onto `release/<version>`. A request to audit alone does not authorize an environment suite run.
- Phase 7: emits "handoff ready at `<path>`; recommendation: `<X>`" in-session.

## autonomous

- The audit and closure work can run unattended. A schedule or an autonomous audit alone never authorizes a testnet run.
- Phase 7: `gh issue create --label release-ready --title "release-readiness completed for <v>" --body "review at <path>"`. The issue sits in the queue for the human to action.
