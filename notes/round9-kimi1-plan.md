# Round 9, Kimi finding 1: a walk-only cooldown for a usage limit of a model with no other candidate

## The decision (root architect, recorded under dispatch://LINUX-2309/comment/ac7d6096-a81a-4c65-a6a4-a1b4455d8241)
The tip (ba438879) starts no walk to another model, but records a 5-minute registry cooldown of the model
(turn-recovery.ts:4312-4313 -> noteRetryFallbackCooldown :2645-2651 at ba438879), and still sends the recording session's own
next prompt to it at once; only OTHER sessions' walks read that record (ba438879 turn-recovery.ts:2960, :3259 chain walks,
:3686/:3701 return to the primary, session-advisors.ts:2070/:2085/:2275 advisor fallback, sdk.ts:3598 startup walk).
Fix so the head keeps exactly that: record the cooldown so other sessions' walks read it (a walk to a fallback passes over it,
a session serving a fallback does not return to it before its end, an advisor's fallback passes over it), but the record does
not make the router or pi-ai's guard refuse the model for the recording session's own next prompt, nor for a resume after a
reset or top-up. The 13 saved-reset tests (claude-auto-reset-integration, codex-auto-reset-integration, agent-session-out-of-credit,
agent-session-empty-stop-guard) must pass UNCHANGED. If the store cannot hold the distinction without a change outside R3,
stop and report why with the code.

## Plan (from the round-9 recovery agent's read; paths under packages/coding-agent/src/)
1. Registry record (config/model-registry.ts): `#suppressedSelectors` (:538) gets `walkOnly?: true`; `suppressSelector` (:4814)
   takes it; `#keepLaterCooldown` (:4825) keeps a full record over a walk-only one (same kind: later deadline); `selectorSuppression`
   (:4847) returns it; the owner interface (:4897) takes it.
2. Mirror protocol: full snapshot :841, applying updates :899; the `suppressSelector` RPC (thread/services/auth-protocol.ts:372,
   thread/services/auth.ts:376, thread/services/model-registry-mirror.ts:279-281) carries the kind.
3. Guard (session/model-cooldown-guard.ts:45): skips walk-only records.
4. Router (session/model-router.ts): `recordFailure` (:217) takes the kind; `cooldown()` (:243) counts a walk-only record for every
   candidate except the asking session's requested model while that session is not serving a fallback (`RouteCandidate.requested`
   marks the requested model; "not serving a fallback" from the state turn-recovery already reads).
5. Record site (session/turn-recovery.ts:3326-3331): the no-other-candidate return records a usage limit walk-only instead of skipping.
6. Transcript (session/agent-session.ts): `onRecord` (:3231) -> `#recordCooldownEntry` (:5365, :5377) writes the kind into the
   `model-cooldown` entry; restore (:5389) reads it back.
7. Rows (test/model-route-rows-round9-recovery.test.ts): remove `it.failing` from :63; :69 keeps passing; rewrite :42 to what the tip
   does (the record lasts at least 5 minutes, the next prompt still goes to Sol) and say so in its name; add a row: during the
   5 minutes a second session whose chain lists Sol after a failing requested model skips Sol; if cheap, a session serving a
   fallback does not go back to Sol before the record ends.
8. Runs: new head; the ba438879 control (make-ctl.sh again from your head, push to legion/LINUX-2309-v9-ctl-ba438879-recovery
   fast-forward is impossible: use legion/LINUX-2309-v9-ctl2-ba438879-recovery, creating it at ba438879 first); a 53d7e365 control the
   same way (legion/LINUX-2309-v9-ctl2-53d7e365-recovery); final --check: the 81 files in S/notes/recovery/files9.txt if present, else
   all 26 row files + the 4 saved-reset files + every agent-session-retry*/usage/credential/fallback test + model-registry* and
   test/thread/* mirror tests. Docs: docs/non-compaction-retry-policy.md (the usage-limit sentence). One CHANGELOG line in the report.
