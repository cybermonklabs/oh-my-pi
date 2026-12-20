import { spyOn } from "bun:test";
import type { HindsightAppendEntryData } from "../../../src/hindsight/append-entry";
import type { HindsightSessionState } from "../../../src/hindsight/state";
import type { CustomEntry, FileEntry, SessionEntryBase } from "../../../src/session/session-entries";
import type { SessionManager } from "../../../src/session/session-manager";

const fields = new WeakMap<SessionManager, SessionEntryBase>();
const rawText = new Map<string, () => string>();

export function setReplayBuildFields(manager: SessionManager, entry: SessionEntryBase): void {
	if (fields.has(manager)) throw new Error("A replay writer identity was not consumed");
	fields.set(manager, entry);
}

export function replayBuildFields(
	manager: SessionManager,
): Pick<SessionEntryBase, "id" | "parentId" | "timestamp" | "runtime"> | undefined {
	const entry = fields.get(manager);
	if (!entry) return undefined;
	fields.delete(manager);
	const record = { ...entry } as Record<string, unknown>;
	delete record.resume;
	delete record.resumeLeftOut;
	if (entry.type !== "compaction") {
		delete record.type;
		delete record.customType;
		delete record.data;
	}
	return record as Pick<SessionEntryBase, "id" | "parentId" | "timestamp" | "runtime">;
}

export function keepReplayBuildText(id: string, read: () => string): void {
	rawText.set(id, read);
}

export function replayBuildRawText(entry: FileEntry): string | undefined {
	if (entry.type === "session") return undefined;
	const read = rawText.get(entry.id);
	rawText.delete(entry.id);
	return read?.();
}

export async function rewriteReplayMarker(
	state: HindsightSessionState,
	manager: SessionManager,
	recorded: CustomEntry,
): Promise<void> {
	const invoke: unknown = Reflect.get(state, Symbol.for("replay.build.marker"));
	if (typeof invoke !== "function") throw new Error("Replay build requires build-preload.ts");
	const original = manager.appendCustomEntry.bind(manager);
	let writes = 0;
	const capture = spyOn(manager, "appendCustomEntry").mockImplementation((customType, computed: unknown) => {
		if (customType !== "hindsight_append" || typeof computed !== "object" || computed === null)
			throw new Error("Replay marker writer appended an unexpected entry");
		writes++;
		const data = { ...(recorded.data as HindsightAppendEntryData) };
		delete data.entities;
		delete data.entityClaims;
		if (Object.hasOwn(computed, "entities")) {
			data.entities = Reflect.get(computed, "entities");
			data.entityClaims = Reflect.get(computed, "entityClaims");
		}
		setReplayBuildFields(manager, recorded);
		return original(customType, data);
	});
	try {
		await invoke.call(state, manager, recorded.data);
		await manager.flush();
		if (writes !== 1) throw new Error("Replay marker writer did not persist exactly one marker");
	} finally {
		capture.mockRestore();
	}
}

export function invalidateReplayBuildMutations(manager: SessionManager): void {
	const invalidate: unknown = Reflect.get(manager, Symbol.for("replay.build.mutations"));
	if (typeof invalidate !== "function") throw new Error("Replay mutation ingestion requires build-preload.ts");
	invalidate.call(manager);
}
