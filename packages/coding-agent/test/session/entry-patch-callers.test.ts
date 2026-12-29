/**
 * The census of in-place writes to session entries. A write to an entry a live `SessionManager` holds must announce
 * the entry it changes, or the session's caches and entry indexes keep serving the old values.
 *
 * - The calls that apply entry patches or prune records (`applyEntryPatches`, `applyToolResultPrunes`,
 *   `setPatchedFields`) in `packages/<name>/src`, the CLI's scripts and its example extensions: the manager announces
 *   what they change, and every other caller applies them to entries it parsed itself.
 * - The manager's own writes to a field of an entry it names `entry` or `target`, by field.
 * - Every delete of, and every redefinition by name of, a field a cold entry's marks read, by file: under test a cold
 *   entry refuses an assignment to those fields (`cold-entries.ts`), which neither a delete nor a redefinition meets.
 * - Every file that names `WritableEntry`, the view that lifts the readonly the session entry types put on those
 *   fields: the type check refuses a write of one through any other type of the entry.
 *
 * A new caller or write fails this test until it is added to its table with how it announces. A text census cannot
 * see a write through another name; the type check cannot see one through another, mutable type or a cast. Those stay
 * the callers' contract (`session-entry-indexes.ts`).
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

const REPO = path.resolve(import.meta.dir, "../../../..");

const CALL =
	/(?<![\w`.$]|function )(?:applyEntryPatches|applyStoredEntryPatches|applyToolResultPrunes|setPatchedFields)(?:<[^>()]*>)?\(/g;

/** Each file (relative to the repository) whose text matches `pattern`, with its match count. */
function sites(pattern: RegExp): Record<string, number> {
	const found: Record<string, number> = {};
	for (const glob of [
		"packages/*/src/**/*.{ts,tsx}",
		"packages/coding-agent/scripts/**/*.ts",
		"packages/coding-agent/examples/**/*.{ts,tsx}",
	]) {
		for (const file of new Bun.Glob(glob).scanSync({ cwd: REPO })) {
			const count = fs.readFileSync(path.join(REPO, file), "utf8").match(pattern)?.length ?? 0;
			if (count > 0) found[file] = count;
		}
	}
	return found;
}

/** The fields a cold entry's marks read (`cold-entries.ts`, `ENTRY_MARK_FIELDS` and `MESSAGE_MARK_FIELDS`). */
const MARK_FIELDS = "type|customType|content|display|details|attribution|excludeFromContext|mode|data|message|role";
/** A delete whose last member is a mark field's name. */
const MARK_FIELD_DELETE = new RegExp(`\\bdelete\\s+[\\w$.\\[\\]"']*\\.(?:${MARK_FIELDS})\\s*[;)]`, "g");
/** A redefinition of a property named for a mark field. */
const MARK_FIELD_DEFINE = new RegExp(
	`(?:Object|Reflect)\\.defineProperty\\([^,()]+,\\s*["'](?:${MARK_FIELDS})["']`,
	"g",
);

const FIELD_WRITE =
	/(?:^|[;{)]\s*|\belse\s+)(?:delete\s+(?:entry|target)\.(\w+)|(?:entry|target)\.(\w+)(?:\.\w+)*\s*(?:=(?!=)|\?\?=))/gm;

/** The session manager's writes to a field of an entry named `entry` or `target`, by field. */
function managerFieldWrites(): Record<string, number> {
	const text = fs.readFileSync(path.join(REPO, "packages/coding-agent/src/session/session-manager.ts"), "utf8");
	const found: Record<string, number> = {};
	for (const match of text.matchAll(FIELD_WRITE)) {
		const field = match[1] ?? match[2]!;
		found[field] = (found[field] ?? 0) + 1;
	}
	return found;
}

describe("census: in-place writes to session entries", () => {
	it("applies patches to a live session's entries only inside the session manager", () => {
		expect(sites(CALL)).toEqual({
			// The manager: loads, reloads, history joins, splices, ranged reads over copies, its own patches and the
			// patch records a collab guest replicates (`applyReplicatedPatches`), each announcing what it changed.
			"packages/coding-agent/src/session/session-manager.ts": 14,
			// The shared definition's own field writes.
			"packages/utils/src/entry-patches.ts": 1,
			// Entries each parses from a session file or a window of one.
			"packages/coding-agent/scripts/check-session-orphans.ts": 2,
			"packages/coding-agent/src/cli/anonymize-cli.ts": 2,
			"packages/coding-agent/src/cli/gc-strip.ts": 1,
			"packages/coding-agent/src/memories/index.ts": 1,
			"packages/coding-agent/src/modes/agent-hub-runtime.ts": 1,
			"packages/coding-agent/src/modes/rpc/rpc-client.ts": 1,
			"packages/coding-agent/src/modes/rpc/rpc-subagents.ts": 1,
			"packages/coding-agent/src/session/session-listing.ts": 4,
			"packages/coding-agent/src/session/session-loader.ts": 2,
			"packages/coding-agent/src/session/sub-sessions.ts": 2,
			"packages/stats/src/parser.ts": 2,
		});
	});

	it("writes an entry's fields directly only at the session manager's listed sites", () => {
		expect(managerFieldWrites()).toEqual({
			// A write's publication sets or drops a compaction's resume record, in the whole-body and the tail path;
			// announced (`#notePublished`). A fork that resets the inherited cost drops it in the load's pass, before
			// the pass notes the entry.
			resume: 5,
			// A rolled-back batch re-parents the entries it keeps; the entries are indexed again after.
			parentId: 1,
			activeLeafId: 1,
			// A title change entry being built, before it is recorded and noted.
			previousTitle: 1,
			trigger: 1,
			// A sanitize of replay metadata; its callers announce the entries it changed (`#noteChanged`).
			message: 1,
		});
	});

	// The frozen mode refuses an assignment; a delete or a redefinition would pass it, so none may touch a mark field.
	it("deletes and redefines a mark field only where the field belongs to no session entry", () => {
		expect(sites(MARK_FIELD_DELETE)).toEqual({
			// A JSON schema's `type`.
			"packages/ai/src/utils/schema/normalize.ts": 2,
			// A settings section's `mode`.
			"packages/coding-agent/src/config/settings.ts": 1,
			// A reducer state's `message`.
			"packages/coding-agent/src/session/exit-diagnostics.ts": 1,
		});
		// The cold-entry module's own accessor for a cold message entry's `message`.
		expect(sites(MARK_FIELD_DEFINE)).toEqual({ "packages/coding-agent/src/session/cold-entries.ts": 2 });
	});

	// A mark-input field is readonly through every session entry type, so the type check refuses a write of one; the
	// view that lifts that may appear only on the paths that announce the change and in a mirror's own copies.
	it("names the writable entry view only on the announcing paths and in a mirror's own copies", () => {
		expect(sites(/\bWritableEntry\b/g)).toEqual({
			// Its definition, and the readonly guard's doc.
			"packages/coding-agent/src/session/session-entries.ts": 2,
			// updateEntryBody's callbacks: the image strip, the thinking strip and the interrupted-thinking note.
			"packages/coding-agent/src/session/session-maintenance.ts": 5,
			// updateEntryBody's callback type, a publication's emptied patch record (`#notePublished`) and a load's
			// sanitize (`#noteChanged`).
			"packages/coding-agent/src/session/session-manager.ts": 4,
			// The entries of a delta: structured clones the mirror owns, with no cold mark.
			"packages/coding-agent/src/thread/session-mirror.ts": 3,
		});
	});
});
