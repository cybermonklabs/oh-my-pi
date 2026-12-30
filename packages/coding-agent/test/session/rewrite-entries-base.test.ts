import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { blankToolResult } from "@oh-my-pi/pi-agent-core/compaction";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	SessionLeaseLostError,
	type SessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TOOL_RESULT_PRUNE_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/tool-result-prunes";
import { getSessionsDir, TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { plainYml } from "../helpers/masker-sources";
import { LEASE_BACKENDS, openLeaseDb, STILL, userTurn } from "./sql-session-lease-fixture";

// What `rewriteEntries` does with an entry this session changed in place, with no registration, against what another
// writer did to the same journal: each entry's base is what this session last loaded, appended, took in or wrote of
// it. Both changed: the other writer's value stands and the edit is refused, by name. Only one changed: its value.

const ORIGINAL = "SYNTHETIC_BASE_ORIGINAL_TURN";
const THEIRS = "SYNTHETIC_BASE_OTHER_WRITER_VALUE";
const OURS = "SYNTHETIC_BASE_THIS_SESSION_EDIT";
const LOADED = "SYNTHETIC_BASE_LOADED_TURN";
const LOADED_THEIRS = "SYNTHETIC_BASE_LOADED_OTHER_WRITER_VALUE";
const LOADED_OURS = "SYNTHETIC_BASE_LOADED_THIS_SESSION_EDIT";
const NOTE = "SYNTHETIC_BASE_NOTE";
const NOTE_THEIRS = "SYNTHETIC_BASE_NOTE_OTHER_WRITER_VALUE";
const RESULT = "SYNTHETIC_BASE_TOOL_RESULT";
const PRUNED = "[SYNTHETIC_BASE_PRUNED_RESULT]";
const KEEP = "acknowledged the base-test turn";
const FOLLOW_UP = "check the rewritten journal";
const OPTIONS = { suppressBreadcrumb: true };
// A value the global secrets.yml holds, and the marker the store writes in its place.
const SECRET = "synthetic-base-mask-value-582913";
const SECRET_MARKER = "[REDACTED:secrets.yml:global#1]";
const BACKENDS = [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS];

interface Fixture {
	storage: SessionStorage;
	cwd: string;
	sessions: string;
	cleanup: AsyncDisposableStack;
	manage(manager: SessionManager): SessionManager;
	create(): SessionManager;
	read(file: string): Promise<string>;
	/** Replace each `from` with its `to` in the stored journal, as another writer that claims nothing. */
	replace(file: string, ...pairs: Array<[from: string, to: string]>): Promise<void>;
}

async function withFixture({ adapter, url }: (typeof BACKENDS)[number], run: (fixture: Fixture) => Promise<void>) {
	using dir = TempDir.createSync("@omp-rewrite-entries-base-");
	await using db = adapter === "file" ? undefined : await openLeaseDb(adapter, url ?? "");
	await using cleanup = new AsyncDisposableStack();
	const storage: SessionStorage = db ? await db.open({ lease: STILL }) : new FileSessionStorage();
	const other: SessionStorage = db ? await db.open({ claims: false }) : new FileSessionStorage();
	const cwd = dir.path();
	const sessions = path.join(getSessionsDir(cwd), "--base-tests--");
	const manage = (manager: SessionManager) => {
		cleanup.defer(() => manager.close());
		return manager;
	};
	const read = async (file: string) => {
		const text = db ? (await db.row(file))?.content : await other.readText(file);
		if (!text) throw new Error(`UNKNOWN: no transcript was read at ${file}`);
		return text;
	};
	await run({
		storage,
		cwd,
		sessions,
		cleanup,
		manage,
		create: () => manage(SessionManager.create(cwd, sessions, storage, OPTIONS)),
		read,
		async replace(file, ...pairs) {
			let text = await read(file);
			for (const [from, to] of pairs) {
				expect(text).toContain(from);
				text = text.replace(from, to);
			}
			await other.writeText(file, text);
			await other.drain(file);
			expect(await read(file)).toBe(text);
		},
	});
}

function currentFile(manager: SessionManager): string {
	const file = manager.getSessionFile();
	if (!file) throw new Error("UNKNOWN: the session has no bound journal");
	return file;
}

/** A user turn and the reply after it; the turn's id. */
function exchange(manager: SessionManager, text: string): string {
	const id = manager.appendMessage(userTurn(text));
	manager.appendMessage(createAssistantMessage(KEEP));
	return id;
}

/** Change the user turn `id` in place, as `rewriteEntries` documents: the entry itself, with no registration. */
function editInPlace(manager: SessionManager, id: string, content: string): void {
	const entry = manager.getEntries().find(candidate => candidate.id === id);
	if (entry?.type !== "message" || entry.message.role !== "user") throw new Error(`Expected the user turn ${id}`);
	entry.message.content = content;
}

/** The text of what the session sends the model next, after one more prompt. */
async function nextRequest(manager: SessionManager, cleanup: AsyncDisposableStack): Promise<string> {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected the bundled Anthropic model");
	const auth = createInMemoryAuthStorage();
	cleanup.defer(() => auth.close());
	auth.keys.setRuntime("anthropic", "test-key");
	const mock = createMockModel({ handler: () => ({ content: ["checked"], stopReason: "stop" }) });
	const session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: manager.buildSessionContext().messages },
			streamFn: mock.stream,
			convertToLlm,
		}),
		sessionManager: manager,
		settings: Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": false,
			"features.unexpectedStopDetection": "none",
			"todo.enabled": false,
		}),
		modelRegistry: new ModelRegistry(auth),
	});
	cleanup.defer(() => session.dispose());
	await session.prompt(FOLLOW_UP);
	await manager.flush();
	const call = mock.calls.at(-1);
	if (!call) throw new Error("UNKNOWN: the model stream received no request");
	const request = JSON.stringify(call.context.messages);
	expect(request).toContain(FOLLOW_UP);
	return request;
}

interface EditConflict {
	name: string;
	message: string;
	entryIds: string[];
	entries: ReadonlyMap<string, SessionEntry>;
}

function expectConflict(error: unknown, edits: Record<string, string>): void {
	expect(error).toBeInstanceOf(Error);
	expect(error).toMatchObject({ name: "SessionEntryEditConflictError" });
	const conflict = error as EditConflict;
	expect([...conflict.entryIds].sort()).toEqual(Object.keys(edits).sort());
	for (const [id, edit] of Object.entries(edits)) {
		expect(conflict.message).toContain(id);
		// The refused edit is not lost: the error holds it.
		expect(JSON.stringify(conflict.entries.get(id))).toContain(edit);
	}
}

for (const backend of BACKENDS) {
	describe.skipIf(!backend.url)(`direct in-place edits against their base on ${backend.adapter}`, () => {
		const row = (name: string, run: (fixture: Fixture) => Promise<void>) =>
			it(name, () => withFixture(backend, run), 60_000);

		row("refuses an edit of an entry another writer changed too, loaded or appended", async fixture => {
			const owner = fixture.create();
			const loadedId = exchange(owner, LOADED);
			await owner.flush();
			const source = currentFile(owner);
			await owner.close();
			const manager = fixture.manage(await SessionManager.open(source, fixture.sessions, fixture.storage, OPTIONS));
			await manager.claimOpenedSession();
			const appendedId = exchange(manager, ORIGINAL);
			await manager.flush();
			expect(currentFile(manager)).toBe(source);
			await fixture.replace(source, [LOADED, LOADED_THEIRS], [ORIGINAL, THEIRS]);
			editInPlace(manager, loadedId, LOADED_OURS);
			editInPlace(manager, appendedId, OURS);

			const outcome = await manager.rewriteEntries().then(
				() => "rewriteEntries resolved",
				(error: unknown) => error,
			);
			// The journal and the session hold the other writer's values, then and after the next turn.
			expect(currentFile(manager)).toBe(source);
			expect(JSON.stringify(manager.getEntry(loadedId))).toContain(LOADED_THEIRS);
			expect(JSON.stringify(manager.getEntry(appendedId))).toContain(THEIRS);
			const sent = await nextRequest(manager, fixture.cleanup);
			for (const observed of [sent, await fixture.read(source)]) {
				expect(observed).toContain(LOADED_THEIRS);
				expect(observed).toContain(THEIRS);
				expect(observed).not.toContain(LOADED_OURS);
				expect(observed).not.toContain(OURS);
				expect(observed).toContain(FOLLOW_UP);
			}
			// Neither edit was saved, so the caller is told, by entry, with each edit.
			expectConflict(outcome, { [loadedId]: LOADED_OURS, [appendedId]: OURS });
		});

		row("takes another writer's change of an entry this session left as it was", async fixture => {
			const manager = fixture.create();
			const noteId = exchange(manager, NOTE);
			const turnId = exchange(manager, ORIGINAL);
			await manager.flush();
			const source = currentFile(manager);
			await fixture.replace(source, [NOTE, NOTE_THEIRS]);
			// Written over with what it already held: its content is its base.
			const entry = manager.getEntries().find(candidate => candidate.id === noteId);
			if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Expected the note");
			entry.message.content = `${entry.message.content}`;

			await manager.rewriteEntries();
			expect(currentFile(manager)).toBe(source);
			expect(JSON.stringify(manager.getEntry(noteId))).toContain(NOTE_THEIRS);
			expect(JSON.stringify(manager.getEntry(turnId))).toContain(ORIGINAL);
			const sent = await nextRequest(manager, fixture.cleanup);
			for (const observed of [sent, await fixture.read(source)]) {
				expect(observed).toContain(NOTE_THEIRS);
				expect(observed).not.toContain(`"${NOTE}"`);
				expect(observed).toContain(ORIGINAL);
			}
		});

		row("writes an edit of an entry the other writer left as it was", async fixture => {
			const manager = fixture.create();
			exchange(manager, NOTE);
			const turnId = exchange(manager, ORIGINAL);
			await manager.flush();
			const source = currentFile(manager);
			// The other writer changes another entry, so the write reads its journal again before it lands.
			await fixture.replace(source, [NOTE, NOTE_THEIRS]);
			editInPlace(manager, turnId, OURS);

			await manager.rewriteEntries();
			expect(currentFile(manager)).toBe(source);
			const sent = await nextRequest(manager, fixture.cleanup);
			for (const observed of [sent, await fixture.read(source)]) {
				expect(observed).toContain(OURS);
				expect(observed).not.toContain(ORIGINAL);
				expect(observed).toContain(NOTE_THEIRS);
			}
			const reopened = fixture.manage(await SessionManager.open(source, fixture.sessions, fixture.storage, OPTIONS));
			expect(JSON.stringify(reopened.getEntry(turnId))).toContain(OURS);
		});

		row("takes an edit that gave the other writer's value, compared as the store masks both", async fixture => {
			const agentDir = path.join(fixture.cwd, "agent");
			await Bun.write(path.join(agentDir, "secrets.yml"), plainYml(SECRET));
			const manager = fixture.create();
			manager.setStoreMasking({ enabled: () => true, agentDir });
			const turnId = exchange(manager, `${ORIGINAL} ${SECRET}`);
			await manager.flush();
			const source = currentFile(manager);
			const written = await fixture.read(source);
			if (!written.includes(`${ORIGINAL} ${SECRET_MARKER}`) || written.includes(SECRET))
				throw new Error("UNKNOWN: the store did not mask the turn's value");
			// The other writer's value holds the marker; this session's edit holds the value the marker stands for.
			await fixture.replace(source, [ORIGINAL, THEIRS]);
			editInPlace(manager, turnId, `${THEIRS} ${SECRET}`);
			const reported: unknown[] = [];
			manager.onPersistenceError(error => reported.push(error));

			const outcome = await manager.rewriteEntries().then(
				() => "rewriteEntries resolved",
				(error: unknown) => error,
			);
			// Both writers gave the turn the same stored value: no edit was lost, so none is refused.
			expect(outcome).toBe("rewriteEntries resolved");
			expect(currentFile(manager)).toBe(source);
			const held = JSON.stringify(manager.getEntry(turnId));
			expect(held).toContain(THEIRS);
			expect(held).not.toContain(ORIGINAL);
			const sent = await nextRequest(manager, fixture.cleanup);
			const journal = await fixture.read(source);
			for (const observed of [sent, journal]) {
				expect(observed).toContain(THEIRS);
				expect(observed).not.toContain(ORIGINAL);
				expect(observed).toContain(FOLLOW_UP);
			}
			expect(journal).toContain(`${THEIRS} ${SECRET_MARKER}`);
			expect(journal).not.toContain(SECRET);
			expect(reported).toEqual([]);
		});

		row("refuses an edit the journal it left changed too when the whole write loses its lease", async fixture => {
			const manager = fixture.create();
			const turnId = exchange(manager, ORIGINAL);
			await manager.flush();
			const source = currentFile(manager);
			const id = manager.getSessionId();
			const write = fixture.storage.writeLinesAtomic?.bind(fixture.storage);
			if (!write) throw new Error("UNKNOWN: the store has no atomic transcript writer");
			const claimLost = fixture.storage.sessionClaimLost?.bind(fixture.storage);
			let lost = false;
			fixture.storage.sessionClaimLost = leaseId => (lost && leaseId === id) || (claimLost?.(leaseId) ?? false);
			let refused = false;
			fixture.storage.writeLinesAtomic = async (file, lines, options) => {
				if (file === source && !refused) {
					refused = true;
					await fixture.replace(source, [ORIGINAL, THEIRS]);
					lost = true;
					throw new SessionLeaseLostError(source, id);
				}
				return write(file, lines, options);
			};
			const reported: unknown[] = [];
			manager.onPersistenceError(error => reported.push(error));
			editInPlace(manager, turnId, OURS);

			const outcome = await manager.rewriteEntries().then(
				() => undefined,
				(error: unknown) => error,
			);
			await manager.flush();
			if (!refused || !lost) throw new Error("UNKNOWN: the whole write did not meet the staged lease loss");
			expect(currentFile(manager)).not.toBe(source);
			expect(await fixture.read(source)).toContain(THEIRS);
			const sent = await nextRequest(manager, fixture.cleanup);
			for (const observed of [sent, await fixture.read(currentFile(manager))]) {
				expect(observed).toContain(THEIRS);
				expect(observed).not.toContain(OURS);
				expect(observed).not.toContain(ORIGINAL);
			}
			// The edit was not saved, so the caller is told: by the rejection, or through the persistence error observers
			// when a later write read the journal it left.
			const conflicts = [outcome, ...reported].filter(
				error => (error as { name?: string } | undefined)?.name === "SessionEntryEditConflictError",
			);
			expect(conflicts).toHaveLength(1);
			expectConflict(conflicts[0], { [turnId]: OURS });
		});

		row("keeps a clone's compaction over a result its source pruned in place, with a record", async fixture => {
			const source = fixture.create();
			exchange(source, NOTE);
			const resultId = source.appendMessage({
				role: "toolResult",
				toolCallId: "base-read",
				toolName: "read",
				content: [{ type: "text", text: RESULT }],
				isError: false,
				timestamp: Date.now(),
			});
			const keptId = exchange(source, ORIGINAL);
			await source.flush();
			const file = currentFile(source);
			// The clone shares the source's entries: the source's prune is in the clone's result too.
			const clone = fixture.manage(source.cloneCurrentSession());
			// A prune as SessionMaintenance commits one: the result blanked in place, then one record that names it.
			const prunedAt = Date.now();
			source.updateEntryBody(resultId, entry => {
				if (entry.type !== "message" || entry.message.role !== "toolResult") throw new Error("Expected the result");
				blankToolResult(entry.message, PRUNED, prunedAt);
			});
			source.appendCustomEntry(TOOL_RESULT_PRUNE_CUSTOM_TYPE, {
				results: [{ entryId: resultId, notice: PRUNED, prunedAt }],
			});
			await source.flush();
			if (!(await fixture.read(file)).includes(TOOL_RESULT_PRUNE_CUSTOM_TYPE))
				throw new Error("UNKNOWN: the source's prune record did not reach the journal the clone writes");
			const reported: unknown[] = [];
			clone.onPersistenceError(error => reported.push(error));

			// The clone's append reads the source's record: the prune is the source's change, not an edit of the clone's.
			const id = clone.appendCompaction("clone summary over the pruned result", undefined, keptId, 100);
			expect(clone.getEntry(id)?.type).toBe("compaction");
			await clone.flush();
			expect(reported).toEqual([]);
			expect(currentFile(clone)).toBe(file);
			await clone.close();
			await source.close();
			const reopened = fixture.manage(await SessionManager.open(file, fixture.sessions, fixture.storage, OPTIONS));
			await reopened.loadHistory();
			expect(reopened.getEntry(id)?.type).toBe("compaction");
			const result = JSON.stringify(reopened.getEntry(resultId));
			expect(result).toContain(PRUNED);
			expect(result).not.toContain(RESULT);
		});
	});
}
