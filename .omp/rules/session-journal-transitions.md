---
description: Restrict calls to the journal holder's named exceptions and new-session transitions.
scope: "tool:edit(*session-manager.ts), tool:write(*session-manager.ts)"
interruptMode: never
astCondition:
   - "this.#journalHolder.nothingToOwe($$$ARGS)"
   - "this.#journalHolder.startSession($$$ARGS)"
---

Call `nothingToOwe` only in `#leaveJournal` for a replaced or unpublished journal, in `#endDroppedSessionFile` after deletion, or in `#moveTo` when moving the held journal.

Call `startSession` only in `#resetToNewSession`, in `#loadSessionFile` when loading a different session ID, in `fork`, or in `createBranchedSession`.

Use `#leaveJournal` for contested and lost-lease moves. A contested move can mint a new session ID and still owes a debt for the journal it left.
