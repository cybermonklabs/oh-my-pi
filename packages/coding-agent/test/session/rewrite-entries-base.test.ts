import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { blankToolResult } from "@oh-my-pi/pi-agent-core/compaction";
import type { UserMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TOOL_RESULT_PRUNE_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/tool-result-prunes";
import { getSessionsDir, TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { plainYml } from "../helpers/masker-sources";
import { LEASE_BACKENDS, openLeaseDb, STILL, userTurn } from "./sql-session-lease-fixture";

// What `rewriteEntries` does with an entry this session changed in place, with no registration, against what another
// writer did to the same journal: each entry's base is what this session last loaded, appended, took in or wrote of
// it. Both changed: the other writer's value stands and the edit is refused, by name. Only one changed: its value.
// Both gave the same stored value (as the store masks it), and a clone's append over its source's prune record, are
// the controls: nothing is refused.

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
const WIDGET = "SYNTHETIC_BASE_LIVE_ONLY_WIDGET";
const PATCHED_ERROR = "SYNTHETIC_BASE_STORED_PATCH_ERROR";
const SECOND_OURS = "SYNTHETIC_BASE_SECOND_THIS_SESSION_EDIT";
const SECOND_THEIRS = "SYNTHETIC_BASE_SECOND_OTHER_WRITER_VALUE";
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

/** The record of entry `id` as `journal` stores it. */
function storedRecord(journal: string, id: string): Record<string, unknown> {
	const line = journal.split("\n").find(each => each.includes(`"id":"${id}"`));
	if (!line) throw new Error(`UNKNOWN: the journal holds no record of ${id}`);
	return JSON.parse(line) as Record<string, unknown>;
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
	(entry.message as UserMessage).content = content;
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
	/** Each entry's refused edits, oldest first. */
	entries: ReadonlyMap<string, readonly SessionEntry[]>;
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
			(entry.message as UserMessage).content = `${entry.message.content}`;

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
			expect(reopened.getEntry(id)?.type).toBe("compaction");
			const result = JSON.stringify(reopened.getEntry(resultId));
			expect(result).toContain(PRUNED);
			expect(result).not.toContain(RESULT);
		});

		row("keeps a secret the store masks when it takes another writer's change of the same text", async fixture => {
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
			const reported: unknown[] = [];
			manager.onPersistenceError(error => reported.push(error));
			// Only the other writer changes the turn; its value holds the marker where this session holds the secret.
			await fixture.replace(source, [ORIGINAL, THEIRS]);

			await manager.rewriteEntries();
			expect(reported).toEqual([]);
			expect(currentFile(manager)).toBe(source);
			// The session takes the other writer's text with the secret it held, not the marker.
			const held = JSON.stringify(manager.getEntry(turnId));
			expect(held).toContain(`${THEIRS} ${SECRET}`);
			expect(held).not.toContain(SECRET_MARKER);
			expect(await nextRequest(manager, fixture.cleanup)).toContain(`${THEIRS} ${SECRET}`);
			const journal = await fixture.read(source);
			expect(journal).toContain(`${THEIRS} ${SECRET_MARKER}`);
			expect(journal).not.toContain(SECRET);
		});

		row("keeps a field the store omits when it takes another writer's change of the entry", async fixture => {
			const manager = fixture.create();
			exchange(manager, NOTE);
			const resultId = manager.appendMessage({
				role: "toolResult",
				toolCallId: "base-wait",
				toolName: "wait",
				content: [{ type: "text", text: ORIGINAL }],
				isError: false,
				timestamp: Date.now(),
				details: { jobs: [{ type: "bash", widget: { text: WIDGET } }] },
			});
			exchange(manager, KEEP);
			await manager.flush();
			const source = currentFile(manager);
			if (
				(await fixture.read(source)).includes(WIDGET) ||
				!JSON.stringify(manager.getEntry(resultId)).includes(WIDGET)
			)
				throw new Error("UNKNOWN: the store kept the wait result's widget, or the session lost it");
			await fixture.replace(source, [ORIGINAL, THEIRS]);

			await manager.rewriteEntries();
			const held = JSON.stringify(manager.getEntry(resultId));
			expect(held).toContain(THEIRS);
			expect(held).not.toContain(ORIGINAL);
			expect(held).toContain(WIDGET);
			const journal = await fixture.read(source);
			expect(journal).toContain(THEIRS);
			expect(journal).not.toContain(WIDGET);
		});

		row(
			"keeps a patch stored as a record and another writer's change to another field of its target",
			async fixture => {
				const manager = fixture.create();
				exchange(manager, NOTE);
				const replyId = manager.appendMessage(createAssistantMessage(ORIGINAL));
				await manager.flush();
				const source = currentFile(manager);
				await manager.patchEntries([{ entryId: replyId, message: { errorMessage: PATCHED_ERROR } }]);
				const patched = await fixture.read(source);
				if (!patched.includes("entry_patch") || !patched.includes(PATCHED_ERROR))
					throw new Error("UNKNOWN: the patch record did not reach the journal");
				const reported: unknown[] = [];
				manager.onPersistenceError(error => reported.push(error));
				// The other writer changes the reply's text; the file still holds the reply's line and the patch record.
				await fixture.replace(source, [ORIGINAL, THEIRS]);

				await manager.rewriteEntries();
				expect(reported).toEqual([]);
				for (const observed of [JSON.stringify(manager.getEntry(replyId)), await fixture.read(source)]) {
					expect(observed).toContain(PATCHED_ERROR);
					expect(observed).toContain(THEIRS);
					expect(observed).not.toContain(ORIGINAL);
				}
				await manager.close();
				const reopened = fixture.manage(
					await SessionManager.open(source, fixture.sessions, fixture.storage, OPTIONS),
				);
				const stored = JSON.stringify(reopened.getEntry(replyId));
				expect(stored).toContain(PATCHED_ERROR);
				expect(stored).toContain(THEIRS);
			},
		);

		row("tells an observer registered later of a patch a whole write refused", async fixture => {
			const manager = fixture.create();
			exchange(manager, NOTE);
			// A result whose line holds more than a guest can fetch: a patch of it goes as a whole write.
			const resultId = manager.appendMessage({
				role: "toolResult",
				toolCallId: "base-big",
				toolName: "bash",
				content: [
					{ type: "text", text: ORIGINAL },
					...Array.from({ length: 104 }, () => ({ type: "text" as const, text: "X".repeat(47_000) })),
				],
				isError: false,
				timestamp: Date.now(),
			});
			exchange(manager, KEEP);
			await manager.flush();
			const source = currentFile(manager);
			const line = (await fixture.read(source)).split("\n").find(each => each.includes(`"id":"${resultId}"`));
			if (!line || Buffer.byteLength(line) <= 4 * 1024 * 1024)
				throw new Error("UNKNOWN: the result's line is not past the read cap");
			await fixture.replace(source, [ORIGINAL, THEIRS]);

			// The other writer changed the result too: the patch is refused, and the call resolves.
			await manager.patchEntries([{ entryId: resultId, message: { content: [{ type: "text", text: OURS }] } }]);
			await manager.flush();
			const reported: unknown[] = [];
			manager.onPersistenceError(error => reported.push(error));
			let recovered = 0;
			manager.onPersistenceRecovered(() => recovered++);
			expect(reported).toHaveLength(1);
			expectConflict(reported[0], { [resultId]: OURS });
			const journal = await fixture.read(source);
			expect(journal).toContain(THEIRS);
			expect(journal).not.toContain(OURS);
			// The store refused no write, so the next one that lands ends no failure.
			exchange(manager, FOLLOW_UP);
			await manager.flush();
			expect(await fixture.read(source)).toContain(FOLLOW_UP);
			expect(recovered).toBe(0);
			// Heard once: a second observer is not told again.
			const again: unknown[] = [];
			manager.onPersistenceError(error => again.push(error));
			expect(again).toEqual([]);
		});

		row("lets a clone's whole write take another writer's change of an entry both left as it was", async fixture => {
			const source = fixture.create();
			const turnId = exchange(source, ORIGINAL);
			await source.flush();
			const file = currentFile(source);
			const clone = fixture.manage(source.cloneCurrentSession());
			await fixture.replace(file, [ORIGINAL, THEIRS]);

			await clone.rewriteEntries();
			expect(currentFile(clone)).toBe(file);
			expect(JSON.stringify(clone.getEntry(turnId))).toContain(THEIRS);
			const journal = await fixture.read(file);
			expect(journal).toContain(THEIRS);
			expect(journal).not.toContain(ORIGINAL);
		});

		row("takes another writer's change of a compaction whose truncated frames the load repaired", async fixture => {
			const owner = fixture.create();
			const keptId = exchange(owner, NOTE);
			const compactionId = owner.appendCompaction(ORIGINAL, undefined, keptId, 99, {
				preserveData: {
					snapcompact: { frames: [], text: "recoverable archive text", totalChars: 24, truncatedChars: 0 },
				},
			});
			await owner.flush();
			const source = currentFile(owner);
			await owner.close();
			// A frame an older persistence pass truncated in place, which a load repairs from the archive's text.
			const frame = {
				data: "historically truncated frame\n\n[Session persistence truncated large content]",
				mimeType: "image/png",
				cols: 5,
				rows: 2,
				chars: 10,
			};
			await fixture.replace(source, ['"frames":[]', `"frames":[${JSON.stringify(frame)}]`]);
			const manager = fixture.manage(await SessionManager.open(source, fixture.sessions, fixture.storage, OPTIONS));
			await manager.claimOpenedSession();
			const opened = JSON.stringify(manager.getEntry(compactionId));
			if (!opened.includes('"frames":[]') || opened.includes("historically truncated frame"))
				throw new Error("UNKNOWN: the load did not repair the truncated frame");
			const reported: unknown[] = [];
			manager.onPersistenceError(error => reported.push(error));
			await fixture.replace(source, [ORIGINAL, THEIRS]);

			// The repair is the load's, not an edit of this session's: nothing is refused.
			await manager.rewriteEntries();
			expect(reported).toEqual([]);
			expect(JSON.stringify(manager.getEntry(compactionId))).toContain(THEIRS);
			const journal = await fixture.read(source);
			expect(journal).toContain(THEIRS);
			expect(journal).not.toContain(ORIGINAL);
			expect(journal).not.toContain("historically truncated frame");
		});

		row(
			"keeps a marker another writer stored in a text the store keeps as it is, taking that writer's change",
			async fixture => {
				const agentDir = path.join(fixture.cwd, "agent");
				await Bun.write(path.join(agentDir, "secrets.yml"), plainYml(SECRET));
				const manager = fixture.create();
				manager.setStoreMasking({ enabled: () => true, agentDir });
				exchange(manager, NOTE);
				const resultId = manager.appendMessage({
					role: "toolResult",
					toolCallId: "base-call",
					toolName: "read",
					content: [{ type: "text", text: `${ORIGINAL} ${SECRET}` }],
					isError: false,
					timestamp: Date.now(),
				});
				await manager.flush();
				const source = currentFile(manager);
				const written = await fixture.read(source);
				if (!written.includes(`${ORIGINAL} ${SECRET_MARKER}`) || written.includes(SECRET))
					throw new Error("UNKNOWN: the store did not mask the result's value");
				// The other writer changes the result's text, and stores the marker's text as its call id, which the store
				// keeps as it is.
				await fixture.replace(source, ['"base-call"', JSON.stringify(SECRET_MARKER)], [ORIGINAL, THEIRS]);

				await manager.rewriteEntries();
				const held = manager.getEntry(resultId);
				if (held?.type !== "message" || held.message.role !== "toolResult")
					throw new Error(`Expected the tool result ${resultId}`);
				// The marker in the text the store masks stands for the secret; the one in the call id is the id itself.
				expect(held.message.toolCallId).toBe(SECRET_MARKER);
				expect(JSON.stringify(held.message.content)).toContain(`${THEIRS} ${SECRET}`);
				const journal = await fixture.read(source);
				expect(journal).toContain(`${THEIRS} ${SECRET_MARKER}`);
				expect(journal).toContain(`"toolCallId":${JSON.stringify(SECRET_MARKER)}`);
				expect(journal).not.toContain(SECRET);
			},
		);

		row("keeps a field named __proto__ beside the field it takes from another writer", async fixture => {
			const manager = fixture.create();
			exchange(manager, NOTE);
			const id = manager.appendCustomEntry(
				"base-data",
				JSON.parse(`{"text":"${ORIGINAL}","__proto__":{"kept":"${KEEP}"}}`),
			);
			await manager.flush();
			const source = currentFile(manager);
			const before = storedRecord(await fixture.read(source), id).data as Record<string, unknown>;
			if (!Object.hasOwn(before, "__proto__"))
				throw new Error("UNKNOWN: the store did not keep the own __proto__ field");
			await fixture.replace(source, [ORIGINAL, THEIRS]);

			await manager.rewriteEntries();
			const held = manager.getEntry(id);
			if (held?.type !== "custom") throw new Error(`Expected the custom entry ${id}`);
			const stored = storedRecord(await fixture.read(source), id).data as Record<string, unknown>;
			for (const data of [held.data as Record<string, unknown>, stored]) {
				expect(data.text).toBe(THEIRS);
				expect(Object.hasOwn(data, "__proto__")).toBe(true);
				expect(JSON.stringify(data)).toContain(KEEP);
			}
		});

		row(
			"takes another writer's change of a field this session's patch set, once its whole write emptied the patch record",
			async fixture => {
				const manager = fixture.create();
				exchange(manager, NOTE);
				const replyId = manager.appendMessage(createAssistantMessage(ORIGINAL));
				await manager.flush();
				const source = currentFile(manager);
				await manager.patchEntries([{ entryId: replyId, message: { errorMessage: OURS } }]);
				const patched = await fixture.read(source);
				if (!patched.includes("entry_patch") || !patched.includes(OURS))
					throw new Error("UNKNOWN: the patch record did not reach the journal");
				// The other writer's whole write: the reply as that writer holds it with a newer error, and the patch
				// record empty, as a whole write writes it.
				const rewritten = patched
					.split("\n")
					.map(line => {
						if (line.includes(`"id":"${replyId}"`)) {
							const record = JSON.parse(line);
							return JSON.stringify({ ...record, message: { ...record.message, errorMessage: THEIRS } });
						}
						if (!line.includes('"customType":"entry_patch"')) return line;
						return JSON.stringify({ ...JSON.parse(line), data: { patches: [] } });
					})
					.join("\n");
				await fixture.replace(source, [patched, rewritten]);
				const reported: unknown[] = [];
				manager.onPersistenceError(error => reported.push(error));

				await manager.rewriteEntries();
				expect(reported).toEqual([]);
				for (const observed of [JSON.stringify(manager.getEntry(replyId)), await fixture.read(source)]) {
					expect(observed).toContain(THEIRS);
					expect(observed).not.toContain(OURS);
				}
			},
		);

		row(
			"keeps this session's copy of an entry the journal holds nested past the compared depth, as before",
			async fixture => {
				const manager = fixture.create();
				exchange(manager, NOTE);
				const replyId = manager.appendMessage(createAssistantMessage(ORIGINAL));
				await manager.flush();
				const source = currentFile(manager);
				await manager.patchEntries([{ entryId: replyId, message: { content: [{ type: "text", text: OURS }] } }]);
				const line = (await fixture.read(source)).split("\n").find(each => each.includes(`"id":"${replyId}"`));
				if (!line) throw new Error("UNKNOWN: the journal holds no line of the reply");
				// The other writer nests the reply's content 1,010 levels deep and changes its error; this session's
				// patch replaces that content, which leaves the record shallow.
				let nested: unknown = "deep";
				for (let level = 0; level < 1_010; level++) nested = [nested];
				const record = JSON.parse(line);
				record.message.content = [{ type: "text", text: ORIGINAL, data: nested }];
				record.message.errorMessage = THEIRS;
				await fixture.replace(source, [line, JSON.stringify(record)]);

				// The limit: a record nested that deep as the journal holds it is not compared, and this session's whole
				// write keeps its copy, as it did before bases.
				await manager.rewriteEntries();
				const journal = await fixture.read(source);
				expect(journal).toContain(OURS);
				expect(journal).not.toContain(THEIRS);
			},
		);

		row(
			"keeps a field the store omits from an item another writer left as it was, taking the item it added",
			async fixture => {
				const manager = fixture.create();
				exchange(manager, NOTE);
				const resultId = manager.appendMessage({
					role: "toolResult",
					toolCallId: "base-wait",
					toolName: "wait",
					content: [{ type: "text", text: ORIGINAL }],
					isError: false,
					timestamp: Date.now(),
					details: { jobs: [{ type: "bash", jobId: "base-job", widget: { text: WIDGET } }] },
				});
				await manager.flush();
				const source = currentFile(manager);
				const storedJobs = '"jobs":[{"type":"bash","jobId":"base-job"}]';
				if (
					!(await fixture.read(source)).includes(storedJobs) ||
					!JSON.stringify(manager.getEntry(resultId)).includes(WIDGET)
				)
					throw new Error("UNKNOWN: the store kept the job's widget, or the session lost it");
				// The other writer adds a job after the one both hold alike.
				await fixture.replace(source, [
					storedJobs,
					'"jobs":[{"type":"bash","jobId":"base-job"},{"type":"bash","jobId":"other-writer-job"}]',
				]);

				await manager.rewriteEntries();
				const held = JSON.stringify(manager.getEntry(resultId));
				expect(held).toContain(WIDGET);
				expect(held).toContain("other-writer-job");
				const journal = await fixture.read(source);
				expect(journal).toContain("other-writer-job");
				expect(journal).not.toContain(WIDGET);
			},
		);

		row("keeps two secrets the store masks when the text between them also occurs in the first", async fixture => {
			const agentDir = path.join(fixture.cwd, "agent");
			const first = `${SECRET}|inside-the-first`;
			const second = "synthetic-base-second-value-391701";
			await Bun.write(path.join(agentDir, "secrets.yml"), `${plainYml(first)}\n${plainYml(second)}\n`);
			const manager = fixture.create();
			manager.setStoreMasking({ enabled: () => true, agentDir });
			const turnId = exchange(manager, `${ORIGINAL} ${first}|${second}`);
			await manager.flush();
			const source = currentFile(manager);
			const written = await fixture.read(source);
			if (
				!written.includes(`${ORIGINAL} ${SECRET_MARKER}|[REDACTED:secrets.yml:global#2]`) ||
				written.includes(first) ||
				written.includes(second)
			)
				throw new Error("UNKNOWN: the store did not write two markers with the text between them");
			await fixture.replace(source, [ORIGINAL, THEIRS]);

			await manager.rewriteEntries();
			expect(JSON.stringify(manager.getEntry(turnId))).toContain(`${THEIRS} ${first}|${second}`);
			const journal = await fixture.read(source);
			expect(journal).toContain(THEIRS);
			expect(journal).not.toContain(second);
		});

		row(
			"takes another writer's text with the stored markers when marking the secrets back needs more than 1,000 tries",
			async fixture => {
				// Each "|x" in the first secret is a false place for the text after its marker: the search tries every one,
				// then the true place, then the last marker. 998 of them need exactly 1,000 tries; 999 need 1,001.
				// The space keeps the first secret from being one token, so the store masks it only whole: the text before
				// a false place is then no cut of it that masks to its marker, and each false place costs one try.
				for (const [falsePlaces, restored] of [
					[998, true],
					[999, false],
				] as const) {
					const agentDir = path.join(fixture.cwd, `agent-${falsePlaces}`);
					const first = `${SECRET} ${"|x".repeat(falsePlaces)}`;
					const second = "synthetic-base-second-value-391701";
					const storedPair = `${SECRET_MARKER}|[REDACTED:secrets.yml:global#2]`;
					await Bun.write(path.join(agentDir, "secrets.yml"), `${plainYml(first)}\n${plainYml(second)}\n`);
					const manager = fixture.create();
					manager.setStoreMasking({ enabled: () => true, agentDir });
					const turnId = exchange(manager, `${ORIGINAL} ${first}|${second}`);
					await manager.flush();
					const source = currentFile(manager);
					const written = await fixture.read(source);
					if (
						!written.includes(`${ORIGINAL} ${storedPair}`) ||
						written.includes(first) ||
						written.includes(second)
					)
						throw new Error("UNKNOWN: the store did not write two markers with the text between them");
					await fixture.replace(source, [ORIGINAL, THEIRS]);

					await manager.rewriteEntries();
					const held = JSON.stringify(manager.getEntry(turnId));
					expect(held).toContain(restored ? `${THEIRS} ${first}|${second}` : `${THEIRS} ${storedPair}`);
					const journal = await fixture.read(source);
					expect(journal).toContain(THEIRS);
					expect(journal).not.toContain(second);
				}
			},
		);
	});
}

describe("whole writes against their base on file storage", () => {
	const row = (name: string, run: (fixture: Fixture) => Promise<void>) =>
		it(name, () => withFixture(BACKENDS[0]!, run), 60_000);

	row("keeps another writer's change of an entry first written to a move's destination", async fixture => {
		const manager = fixture.create();
		exchange(manager, NOTE);
		await manager.flush();
		const source = currentFile(manager);
		const storage = fixture.storage as FileSessionStorage;
		const rename = storage.rename.bind(storage);
		let windowSeen = false;
		// Right after the store renames the journal, before the move points the session at it: a new turn is written
		// there, and another writer changes that turn and an older one.
		storage.rename = async (...args: Parameters<FileSessionStorage["rename"]>) => {
			await rename(...args);
			const [from, to] = args;
			if (from !== source) return;
			exchange(manager, ORIGINAL);
			windowSeen = currentFile(manager) === source && (await fixture.read(to)).includes(ORIGINAL);
			if (!windowSeen) throw new Error("UNKNOWN: the new turn was not written in the move's window");
			await fixture.replace(to, [NOTE, NOTE_THEIRS], [ORIGINAL, THEIRS]);
		};
		const newCwd = path.join(fixture.cwd, "new-cwd");
		await Bun.write(path.join(newCwd, "placeholder"), "fixture");
		try {
			await manager.moveTo(newCwd, path.join(fixture.sessions, "move-destination"));
		} finally {
			storage.rename = rename;
		}
		expect(windowSeen).toBe(true);
		const moved = currentFile(manager);
		expect(moved).not.toBe(source);
		const journal = await fixture.read(moved);
		expect(journal).toContain(NOTE_THEIRS);
		expect(journal).toContain(THEIRS);
		expect(journal).not.toContain(ORIGINAL);
	});

	row("keeps each edit of an entry a whole write refused twice", async fixture => {
		const manager = fixture.create();
		const turnId = exchange(manager, ORIGINAL);
		await manager.flush();
		const source = currentFile(manager);
		await fixture.replace(source, [ORIGINAL, THEIRS]);
		editInPlace(manager, turnId, OURS);
		const storage = fixture.storage as FileSessionStorage;
		const write = storage.writeLinesAtomic.bind(storage);
		let writes = 0;
		// Before the write after the first refusal lands, this session edits the turn again and so does the other writer.
		storage.writeLinesAtomic = async (...args: Parameters<FileSessionStorage["writeLinesAtomic"]>) => {
			if (++writes === 2) {
				editInPlace(manager, turnId, SECOND_OURS);
				await fixture.replace(source, [THEIRS, SECOND_THEIRS]);
			}
			return write(...args);
		};
		const outcome = await manager.rewriteEntries().then(
			() => "rewriteEntries resolved",
			(error: unknown) => error,
		);
		storage.writeLinesAtomic = write;
		expect(writes).toBe(3);
		expectConflict(outcome, { [turnId]: OURS });
		const edits = (outcome as EditConflict).entries.get(turnId) ?? [];
		expect(edits).toHaveLength(2);
		expect(JSON.stringify(edits[0])).toContain(OURS);
		expect(JSON.stringify(edits[1])).toContain(SECOND_OURS);
		const journal = await fixture.read(source);
		expect(journal).toContain(SECOND_THEIRS);
		expect(journal).not.toContain(SECOND_OURS);
	});
});
