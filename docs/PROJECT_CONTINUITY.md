# Project continuity and task coordination for mod8

Status: proposed design, based on local code inspection on 2026-09-10.
This document does not implement task claims, start agents or enable automation.

## Outcome

Every new session starts with current project state, even with the same model
or operator and even when other sessions remain open. Yonatan does not have to
re-explain the project or remember to request a handoff. The session sees the
requested goal, open gaps, work in progress, verified results, blockers and the
smallest safe next action. Before working, it claims the task and checks for
overlapping work. Closing or switching sessions is only one continuity case.

Project state belongs to mod8, not to a particular model conversation.

## Current implementation and missing connection

- `src/storage/sessions.ts`: persists chat messages, title, last activity and
  per-message model/cost stats. Session schema has no canonical project/task ID,
  task ownership, heartbeat or structured handoff.
- `src/agent/projectContext.ts`: loads a bounded `.mod8/context.md` brief. Useful
  static context, but not an authoritative task state machine.
- `src/agent/writeLedger.ts`: in-memory map of writes with a 30-minute guard.
  Helps within a session; it does not coordinate independent operators.
- `src/commands/chat.tsx`: supports provider switching and session persistence.
  Extend these lifecycle boundaries rather than create another chat system.
- `src/memory/paths.ts`, `src/loop/proposal.ts`: product-scoped memory and proposals
  already exist. Reuse product identity and link proposals to durable tasks.
- `src/loop/tick.ts`: global tick lock prevents simultaneous loop ticks. Keep
  it for its current purpose; it is not a cross-operator task claim.

There are existing unrelated local edits in chat.tsx. Implementation must
reconcile with their owner before changing that file.

## Mandatory startup for every session

Run this deterministic bootstrap for every new or resumed mod8 session, direct
agent invocation, provider handoff, and registered external operator session:

1. Resolve canonical project identity from the registered workspace/repository.
   If a home directory or shared repository is ambiguous, ask only which project;
   never guess from a client name or mix unrelated project histories.
2. Load a bounded snapshot of goals, task states, decisions, recent checkpoints,
   verified evidence and outstanding approvals. Do not require a previous session
   to have closed cleanly or produced a handoff document.
3. Register this session and reconcile current ownership/heartbeats. Report
   unknown or untracked operators honestly. Starting a session never releases
   another session's ownership or marks its work finished.
4. Show a brief orientation: what is done, what is in progress and by whom, what
   is blocked, and a recommended eligible next task. Honor the user's current
   request first; do not auto-execute a recommendation without existing authority.
5. Before the first write, refresh relevant state and claim the task/resources
   atomically. If already owned, explain the conflict and offer independent work.
   Two sessions starting together must not both start the same task.

Keep the board current after startup: consume state changes cheaply and refresh
before task selection or writes. No model polling loop is needed. Startup may
read project files and state but does not trigger a whole-project audit.

This startup protocol applies to external Claude/Codex sessions only when their
launcher or integration hook registers with mod8. Until that integration exists,
show coverage as incomplete; never claim arbitrary external sessions auto-load it.

## The user experience

Opening a project shows a short board:

- Ready to work — verified gaps with prerequisites met.
- In progress — owner, operator, branch/worktree, last checkpoint.
- Waiting — exactly what is missing, and who can unblock it.
- Needs recovery/review — interrupted work or implementation awaiting checks.
- Verified — what passed and on which revision/environment.
- Deployment — separate from implementation status.

A suggested next task explains why it matters and why it is eligible. It never
starts just because another window closed. Execution follows the user's existing
authorization and autonomy policy. Proposed commands (not available yet):

    mod8 status
    mod8 tasks
    mod8 next
    mod8 task claim <id>
    mod8 handoff <operator>

## Project identity

Use a stable project ID, explicit repository roots, git common directory,
worktree identities and optional aliases. Do not infer project ownership from
client names alone. C&Sun website and AIRA's Beds24 integration are separate
projects even though both mention Beds24. Related-project links are informational;
they do not transfer permissions or merge task queues.

Start with a local registry under the existing mod8 config root. Separate clones
or machines require explicit registration/shared coordination. Never imply a
local registry can see all cloud or remote sessions.

## Durable records

Task: stable ID, project ID, source references, title, user outcome, acceptance
checks, priority, dependencies, authorized scope, status, version, evidence,
last verification revision, deployment state and next action.

Operator session: session ID, provider/tool, project ID, host/process identity,
start time, heartbeat, state and owned task IDs. An open terminal is not proof
that the operator is actively working; a quiet stream is not proof it stopped.

Claim: task ID, owner session, generation/fencing token, expiry, resource scope
and worktree. Use structured resources (paths, service/schema names, environment),
including conflicts between different tasks touching the same component.

Checkpoint: completed steps, remaining steps, changed files, base revision plus
dirty-diff identity, tests and their actual outcomes, outstanding tool processes,
blocker, artifact locations and next command/action. Store secret references only;
never copy credentials or guest records into briefs or logs.

Event history: append-only transitions with actor, timestamp and evidence;
projections can be rebuilt. Retain completed and rejected tasks to prevent rediscovery.
Model text proposes updates; validated application code commits state transitions.

## Safe claims and recovery

Use an atomic transaction for claim plus resource-conflict checks. A local
SQLite registry is a candidate; choose its driver after checking runtime support.
Do not use unlocked read-check-write JSON for ownership. The source of truth is
structured state; Markdown is an export for humans and external tools.

Default heartbeat proposal: every 30 seconds, independent of model output;
lease expires after 2 minutes. Expiry moves work to NEEDS_RECOVERY, never directly
back to available. Check process/remote-run status, uncommitted work and pending
tools before reassignment. Unknown owner health blocks conflicting writes.

Use compare-and-swap task versions and claim generations. A stale owner cannot
renew, complete or issue new controlled writes after reassignment. Claims must
also be checked at the tool-write boundary. Already-running tools require drain
or termination before transfer; leases alone cannot prevent shell writes.

For external operators not routed through mod8, registration/heartbeat hooks and
cooperative claims are needed. Read-only log adapters may identify possible
conflicts, but cannot guarantee exclusion. Display UNTRACKED/UNKNOWN coverage
and use isolated worktrees where appropriate. Do not advertise universal locks.

## Handoffs that survive crashes and quota exhaustion

Checkpoint after each meaningful completed step and before long operations,
provider switches, known quota exhaustion or normal shutdown. Never depend only
on a final goodbye message: a crash, killed terminal or exhausted quota prevents it.
Persist deterministic progress even when no model can generate a summary.

On switch: checkpoint, pause/drain the old operator, identify dirty state and
pending tools, transfer ownership atomically, and give the new operator a short
brief. Preserve the same task ID and accumulated review/cost counters. A fresh
session does not reset limits or permission requirements.

Inject project goal + selected task + current claims + checkpoint + relevant
constraints, with a default brief target around 1,500 tokens. Retrieve more only
when evidence requires it. No full-history replay or recurring model calls for
heartbeats, unchanged status, or empty queues.

## Learning gaps and choosing work

Import findings incrementally from explicit user tasks, verified test failures,
review artifacts and session checkpoints. Record provenance and distinguish
reported candidates from code-verified gaps. Similar titles do not prove duplicate
root causes. Keep ambiguous merges separate until checked.

Before picking a task: reconcile its evidence with current code; check dependencies,
ownership, overlapping resources, environment access, authorization and budget.
Prioritize explicit user priorities, critical defects and dependency unblocking.
Give one recommendation rather than ask a model to re-audit every project.
Claim atomically after selection because ownership can change during ranking.

A task is verified only when acceptance evidence matches the current relevant
revision/environment. A model saying "done" or a session closing is insufficient.
A merged change is not automatically deployed. Optional polish stays in backlog.

## Sea & Sun example — based on this session

Verified: static branded demo exists; new read-only Beds24 credential accesses
all 19 demo property IDs; sampled pricing, financial and message reads succeeded.
Demo: https://seasun-demo.web.app/book/

Open: secure website backend; live search/quotes; room mapping for multi-room or
virtual records; booking creation; embedded payments; authenticated management
financial/messages views; test-property verification; production deployment.

Dependencies: payment provider and policy confirmation; future booking-write
credential; website hosting access. Existing read-only API checks do not establish
production checkout readiness. No owner is registered by this design document;
these example gaps must be reconciled with active operators before execution.

## Delivery order and acceptance tests

1. Durable project/task records plus mandatory startup, board and checkpoints.
   Test brand-new sessions with the same operator, different operators, resumed
   sessions, a new session while another remains active, simultaneous startup,
   ambiguous workspaces, startup after an unclean exit, project isolation,
   provenance and revision-specific completion. None may depend on a manual handoff.
2. Atomic claims plus tool-boundary checks. Test simultaneous claims, overlapping
   tasks, lease expiry with a living old worker, stale generation writes and clock
   changes. No duplicate owner or automatic unsafe takeover may occur.
3. Session/provider handoff. Test forced process kill, quota failure without an
   LLM summary, pending tool operations and preservation of uncommitted edits.
4. Explicit Claude/Codex adapters and incremental gap import. Test untracked
   operators, independent clones, conflicting evidence and duplicate imports.
5. Next-task selection integrated with existing proposals/approvals. Test that
   claimed, blocked, unauthorized and stale-evidence tasks are not auto-started.

Start with continuity and ownership before expanding autonomous improvement.
Measure handoff preparation time, repeated discovery, duplicate work, stale-owner
incidents and tokens spent reconstructing context. Collect a baseline; do not
promise a savings percentage before measuring it.
