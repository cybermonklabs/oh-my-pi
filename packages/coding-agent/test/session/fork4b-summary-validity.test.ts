import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { exportSessionToHtml, type SessionData } from "@oh-my-pi/pi-coding-agent/export/html";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { CURRENT_SESSION_VERSION, type FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { LEASE_BACKENDS, openLeaseDb, STILL } from "./sql-session-lease-fixture";

const BACKENDS = [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS];
type Backend = (typeof BACKENDS)[number];
const TIMEOUT = 60_000;
const SESSION_ID = "01a1f100-0000-7000-8000-0000000004b5";
const NOTE = "covered-note";
const KEPT = "kept-turn";
const TIP = "kept-answer";
const OLD = "SYNTHETIC_NOTE_OLD";
const NEW = "SYNTHETIC_NOTE_NEW";
const PUBLIC = "SYNTHETIC_PUBLIC_REPLACEMENT";
const A = "SYNTHETIC_LEFT_BLOCK";
const P = "SYNTHETIC_PUBLIC_BLOCK";
const B = "SYNTHETIC_RIGHT_BLOCK";
const QUOTE = "Summary evidence quoting";
const SEED_SUMMARY = "Summary of the seed before the note";
const KEEP_TEXT = "A later turn kept in every request";
const LEFT_TURN = "A turn on the branch that the left writer summarized";
const NEXT_WRITE = "The owning session's next write";
const REQUEST_TURN = "Read back the accepted conversation";
const PATCH_ID = "left-note-patch";

type Note = string | Array<{ type: "text"; text: string }>;

function blocks(...texts: string[]): Note {
	return texts.map(text => ({ type: "text", text }));
}

function line(entry: object): string {
	return `${JSON.stringify({ timestamp: new Date().toISOString(), ...entry })}\n`;
}

function user(content: string) {
	return { role: "user" as const, content, timestamp: Date.now() };
}

function model() {
	const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!bundled) throw new Error("UNKNOWN: the bundled Anthropic model is missing");
	return bundled;
}

function assistant(content: string) {
	const { api, provider, id } = model();
	return {
		role: "assistant" as const,
		content: [{ type: "text" as const, text: content }],
		api,
		provider,
		model: id,
		stopReason: "stop" as const,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
}

function transcript(cwd: string, content: Note): string {
	return (
		line({ type: "session", id: SESSION_ID, version: CURRENT_SESSION_VERSION, cwd }) +
		line({ type: "message", id: "seed", parentId: null, message: assistant("seed") }) +
		line({
			type: "custom_message",
			id: NOTE,
			parentId: "seed",
			customType: "summary-validity-note",
			content,
			display: true,
			attribution: "agent",
		}) +
		line({ type: "message", id: "note-answer", parentId: NOTE, message: assistant("acknowledged") }) +
		line({ type: "message", id: KEPT, parentId: "note-answer", message: user(KEEP_TEXT) }) +
		line({ type: "message", id: TIP, parentId: KEPT, message: assistant("kept answer") })
	);
}

function currentFile(manager: SessionManager): string {
	const file = manager.getSessionFile();
	if (!file) throw new Error("UNKNOWN: the manager has no journal");
	return file;
}

function journalEntries(body: string): FileEntry[] {
	const rows = Bun.JSONL.parse(body);
	const hasTitleSlot = isRecord(rows[0]) && rows[0].type === "title";
	const entries = rows.slice(hasTitleSlot ? 1 : 0) as FileEntry[];
	if (entries[0]?.type !== "session") throw new Error("UNKNOWN: read no session header from the journal");
	return entries;
}

function storedEntry(body: string, id: string): FileEntry {
	const entry = journalEntries(body).find(candidate => candidate.id === id);
	if (!entry) throw new Error(`UNKNOWN: journal read did not contain entry ${id}`);
	return entry;
}

function invalidated(body: string): Set<string> {
	const ids = new Set<string>();
	for (const entry of journalEntries(body)) {
		if (entry.type !== "custom" || entry.customType !== "compaction_invalidated") continue;
		if (!isRecord(entry.data) || !Array.isArray(entry.data.compactionIds)) {
			throw new Error("UNKNOWN: could not read the compaction ids from an invalidation record");
		}
		expect(Object.keys(entry.data)).toEqual(["compactionIds"]);
		for (const id of entry.data.compactionIds) {
			if (typeof id !== "string") throw new Error("UNKNOWN: invalidation record has a non-string compaction id");
			ids.add(id);
		}
	}
	return ids;
}

interface Fixture {
	adapter: Backend["adapter"];
	dir: TempDir;
	left: string;
	manager: SessionManager;
	storage: SessionStorage;
	other: SessionStorage;
	read(file?: string): Promise<string>;
	write(file: string, body: string): Promise<void>;
	append(file: string, record: string): Promise<void>;
	open(file: string): Promise<SessionManager>;
	onCleanup(dispose: () => Promise<void>): void;
}

async function withJournal(backend: Backend, run: (fixture: Fixture) => Promise<void>, content: Note = OLD) {
	using dir = TempDir.createSync("@omp-fork4b-summary-validity-");
	await using db = backend.adapter === "file" ? undefined : await openLeaseDb(backend.adapter, backend.url ?? "");
	const storage = db ? await db.open({ lease: STILL }) : new FileSessionStorage();
	const other = db ? await db.open({ claims: false }) : new FileSessionStorage();
	const left = dir.join("sessions", `2026-12-25T00-00-00-000Z_${SESSION_ID}.jsonl`);
	const body = transcript(dir.path(), content);
	await storage.writeText(left, body);
	await storage.drain();
	await using managers = new AsyncDisposableStack();
	const read = async (file = left) => {
		const text = db ? (await db.row(file))?.content : await fs.readFile(file, "utf8");
		if (!text) throw new Error(`UNKNOWN: no durable journal bytes at ${file}`);
		return text;
	};
	const open = async (file: string, store: SessionStorage = other) => {
		await store.refresh?.({ paths: [file] });
		const manager = await SessionManager.open(file, path.dirname(file), store, {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		managers.defer(() => manager.close());
		return manager;
	};
	const manager = await open(left, storage);
	if (db) await manager.claimOpenedSession();
	else manager.claimForWriting();
	expect(currentFile(manager)).toBe(left);
	expect(storedEntry(await read(), NOTE)).toMatchObject({ content });
	expect(manager.getEntry(NOTE)).toMatchObject({ content });
	await run({
		adapter: backend.adapter,
		dir,
		left,
		manager,
		storage,
		other,
		read,
		open,
		onCleanup: dispose => managers.defer(dispose),
		async write(file, text) {
			await other.writeText(file, text);
			await other.drain();
			expect(await read(file)).toBe(text);
		},
		async append(file, record) {
			const writer = other.openWriter(file);
			try {
				await writer.append(record);
			} finally {
				await writer.close();
			}
			await other.drain();
			expect(await read(file)).toEndWith(record);
		},
	});
}

function agentFor(manager: SessionManager) {
	const provider = createMockModel({ handler: () => ({ content: ["ack"], stopReason: "stop" }) });
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: {
			model: model(),
			systemPrompt: ["Test"],
			tools: [],
			messages: manager.buildSessionContext().messages,
		},
		streamFn: provider.stream,
		convertToLlm,
	});
	return { agent, calls: provider.calls };
}

async function request(manager: SessionManager): Promise<string> {
	// This agent has no persistence subscriber, so reading the rebuilt request leaves the next-write boundary intact.
	const { agent, calls } = agentFor(manager);
	await agent.prompt(REQUEST_TURN);
	expect(calls).toHaveLength(1);
	const messages = calls[0]?.context.messages;
	if (!messages?.length) throw new Error("UNKNOWN: the provider received no request messages");
	const sent = JSON.stringify(messages);
	expect(sent).toContain(REQUEST_TURN);
	expect(sent).toContain(KEEP_TEXT);
	return sent;
}

function checkRequest(sent: string, accepted: string, ...revoked: string[]): void {
	expect(sent).toContain(accepted);
	for (const text of revoked) expect(sent).not.toContain(text);
}

async function summarize(manager: SessionManager, text = `${QUOTE} ${OLD}`, firstKept = KEPT): Promise<string> {
	const id = manager.appendCompaction(text, undefined, firstKept, 1000);
	await manager.flush();
	expect(await request(manager)).toContain(text);
	return id;
}

function setNote(manager: SessionManager, content: Note): void {
	manager.updateEntryBody(NOTE, entry => {
		if (entry.type !== "custom_message") throw new Error("UNKNOWN: the covered note is missing");
		entry.content = content;
	});
	expect(manager.getEntry(NOTE)).toMatchObject({ content });
}

function notePatch(content: Note) {
	return { entryId: NOTE, entry: { content } };
}

async function appendPatch(fixture: Fixture, parentId: string, content: Note): Promise<string> {
	await fixture.append(
		fixture.left,
		line({
			type: "custom",
			customType: "entry_patch",
			id: PATCH_ID,
			parentId,
			data: { patches: [notePatch(content)] },
		}),
	);
	const persisted = await fixture.read();
	expect(storedEntry(persisted, PATCH_ID)).toMatchObject({ data: { patches: [notePatch(content)] } });
	return persisted;
}

async function rewriteNote(fixture: Fixture, content: Note, mode: "inline" | "same-size" | "fold" = "inline") {
	const before = await fixture.read();
	const rows = before.trimEnd().split("\n");
	const index = rows.findIndex(row => JSON.parse(row).id === NOTE);
	const oldLine = rows[index];
	if (!oldLine) throw new Error("UNKNOWN: could not locate the note line to rewrite");
	const entry = JSON.parse(oldLine);
	rows[index] = JSON.stringify({ ...entry, content });
	if (mode === "fold") {
		const patch = rows.findIndex(row => JSON.parse(row).id === PATCH_ID);
		if (patch === -1) throw new Error("UNKNOWN: there was no patch record to fold");
		rows[patch] = JSON.stringify({ ...JSON.parse(rows[patch]), data: { patches: [] } });
	}
	const after = `${rows.join("\n")}\n`;
	expect(after).not.toBe(before);
	if (mode === "same-size") {
		expect(Buffer.byteLength(rows[index])).toBe(Buffer.byteLength(oldLine));
		expect(Buffer.byteLength(after)).toBe(Buffer.byteLength(before));
	}
	if (fixture.adapter === "file" && mode !== "fold") {
		const prior = await fs.stat(fixture.left);
		await fs.writeFile(fixture.left, after);
		const current = await fs.stat(fixture.left);
		expect(current.ino).toBe(prior.ino);
		if (mode === "same-size") expect(current.size).toBe(prior.size);
	} else {
		await fixture.write(fixture.left, after);
	}
	const persisted = await fixture.read();
	expect(persisted).toBe(after);
	expect(storedEntry(persisted, NOTE)).toMatchObject({ content });
	return persisted;
}

async function reconcile(fixture: Fixture, editAfterLeave: () => Promise<void>): Promise<string> {
	const { adapter, left, storage, manager } = fixture;
	const readChunks = storage.readChunks;
	if (!readChunks) throw new Error("UNKNOWN: the store cannot stream a journal for reconcile");
	let races = 0;
	let edit: Promise<void> | undefined;
	let readAfterEdit = false;
	const race = () =>
		fixture.append(
			left,
			line({
				type: "message",
				id: `racing-${races++}`,
				parentId: null,
				message: user("The other writer advanced its journal during recovery"),
			}),
		);
	// Change the journal after each recovery read so the writer moves to a sibling before the edit lands.
	storage.readChunks = async function* (file: string, ...options: unknown[]) {
		const leftAfterMove = file === left && currentFile(manager) !== left;
		if (leftAfterMove) await (edit ??= editAfterLeave());
		for await (const chunk of Reflect.apply(readChunks, storage, [file, ...options])) {
			if (leftAfterMove && chunk instanceof Uint8Array && chunk.byteLength > 0) readAfterEdit = true;
			yield chunk;
		}
		if (file === left && currentFile(manager) === left) await race();
	};
	try {
		await race();
		if (adapter === "file") {
			await manager.rewriteEntries();
		} else {
			const auth = createInMemoryAuthStorage();
			auth.keys.setRuntime("anthropic", "test-key");
			const { agent } = agentFor(manager);
			const session = new AgentSession({
				agent,
				sessionManager: manager,
				settings: Settings.isolated({
					"compaction.enabled": false,
					"retry.enabled": false,
					"features.unexpectedStopDetection": "none",
					"todo.enabled": false,
				}),
				modelRegistry: new ModelRegistry(auth),
			});
			fixture.onCleanup(() => session.dispose());
			await session.prompt("Continue in a sibling after the contention");
		}
		await manager.rewriteEntries();
		await manager.flush();
		await edit;
		const sibling = currentFile(manager);
		if (sibling === left || !edit || !readAfterEdit || races < 2) {
			throw new Error("UNKNOWN: did not observe contention, a move, and a nonempty reconcile read after the edit");
		}
		return sibling;
	} finally {
		storage.readChunks = readChunks;
	}
}

async function checkAfterReconcile(
	fixture: Fixture,
	sibling: string,
	summaryId: string,
	content: Note,
	accepted: string,
	...revoked: string[]
) {
	const stored = await fixture.read(sibling);
	expect(storedEntry(stored, NOTE)).toMatchObject({ content });
	expect(storedEntry(stored, summaryId)).toMatchObject({ type: "compaction" });
	const reopened = await fixture.open(sibling);
	await reopened.loadHistory();
	expect(reopened.getEntry(NOTE)).toMatchObject({ content });
	checkRequest(await request(fixture.manager), accepted, ...revoked);
	checkRequest(await request(reopened), accepted, ...revoked);
	expect(invalidated(stored)).toEqual(new Set([summaryId]));
}

async function historyFromDisk(fixture: Fixture, body: string, name: string): Promise<string> {
	const directory = fixture.dir.join("history");
	const file = path.join(directory, `${name}.jsonl`);
	await fixture.write(file, body);
	const result = await InternalUrlRouter.instance().resolve(`history://${name}`, {
		storage: fixture.other,
		seanceSourceArtifactsDir: directory,
	});
	expect(result.sourcePath).toBe(file);
	if (typeof result.content !== "string") throw new Error("UNKNOWN: history did not yield a transcript");
	return result.content;
}

for (const backend of BACKENDS) {
	describe.skipIf(!backend.url)(`summary validity on ${backend.adapter}`, () => {
		it(
			"(a) rejects a common compaction after a left note-only patch",
			async () => {
				await withJournal(backend, async fixture => {
					const summaryId = await summarize(fixture.manager);
					const sibling = await reconcile(fixture, async () => {
						const journal = await appendPatch(fixture, summaryId, PUBLIC);
						expect(storedEntry(journal, NOTE)).toMatchObject({ content: OLD });
					});
					await checkAfterReconcile(fixture, sibling, summaryId, PUBLIC, PUBLIC, OLD, QUOTE);
				});
			},
			TIMEOUT,
		);

		it(
			"(b) rejects a common compaction after opposing block deletions",
			async () => {
				await withJournal(
					backend,
					async fixture => {
						const summaryId = await summarize(fixture.manager, `${QUOTE} ${A}`);
						const sibling = await reconcile(fixture, async () => {
							setNote(fixture.manager, blocks(A, P));
							await rewriteNote(fixture, blocks(P, B));
						});
						await checkAfterReconcile(fixture, sibling, summaryId, blocks(P), P, A, B, QUOTE);
					},
					blocks(A, P, B),
				);
			},
			TIMEOUT,
		);

		it(
			"(c) suppresses an imported compaction in the selected branch, request, export and history",
			async () => {
				await withJournal(backend, async fixture => {
					const { manager, left } = fixture;
					let importedId: string | undefined;
					const sibling = await reconcile(fixture, async () => {
						setNote(manager, PUBLIC);
						const writer = await fixture.open(left);
						expect(currentFile(writer)).toBe(left);
						writer.branch(TIP);
						expect(writer.getEntry(NOTE)).toMatchObject({ content: OLD });
						writer.appendMessage(user(LEFT_TURN));
						importedId = await summarize(writer);
						const source = await fixture.read(left);
						expect(storedEntry(source, importedId)).toMatchObject({ summary: `${QUOTE} ${OLD}` });
						const history = await historyFromDisk(fixture, source, "LeftSummary");
						expect(history).toContain(LEFT_TURN);
						expect(history).toContain(QUOTE);
					});
					if (!importedId) throw new Error("UNKNOWN: the left writer did not produce a summary");
					const stored = await fixture.read(sibling);
					expect(storedEntry(stored, importedId)).toMatchObject({ type: "compaction" });
					expect(storedEntry(stored, NOTE)).toMatchObject({ content: PUBLIC });
					manager.branch(importedId);
					expect(manager.getLeafId()).toBe(importedId);
					const liveHistory = await InternalUrlRouter.instance().resolve("history://current/full", {
						experimentalContextManagement: true,
						getSessionBranch: () => manager.getBranch(),
					});
					const sent = await request(manager);
					const destination = fixture.dir.join("selected-branch.html");
					await exportSessionToHtml(manager, undefined, { outputPath: destination, includeSubSessions: false });
					const html = await fs.readFile(destination, "utf8");
					const encoded = html.match(/<script id="session-data" type="application\/json">([^<]+)<\/script>/)?.[1];
					if (!encoded) throw new Error("UNKNOWN: the HTML export did not embed a transcript");
					const exported = JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as SessionData;
					expect(exported.leafId).toBe(importedId);
					// A read-only history consumer selects the durable branch independently of the live manager.
					manager.appendMessage(user(NEXT_WRITE));
					await manager.flush();
					const persisted = await fixture.read(sibling);
					expect(persisted).toContain(NEXT_WRITE);
					const history = await historyFromDisk(fixture, persisted, "AcceptedSummary");
					expect(history).toContain(NEXT_WRITE);
					expect(storedEntry(persisted, importedId)).toMatchObject({ type: "compaction" });
					for (const surface of [sent, liveHistory.content, JSON.stringify(exported), history]) {
						if (typeof surface !== "string") throw new Error("UNKNOWN: history did not render as text");
						expect(surface).toContain(LEFT_TURN);
						checkRequest(surface, PUBLIC, OLD, QUOTE);
					}
					expect(invalidated(persisted)).toEqual(new Set([importedId]));
				});
			},
			TIMEOUT,
		);

		it(
			"(d) rejects a compaction when a folded left patch matches the sibling's revocation",
			async () => {
				await withJournal(backend, async fixture => {
					const summaryId = await summarize(fixture.manager);
					let folded = "";
					const sibling = await reconcile(fixture, async () => {
						setNote(fixture.manager, PUBLIC);
						const writer = await fixture.open(fixture.left);
						expect(currentFile(writer)).toBe(fixture.left);
						await writer.loadHistory();
						writer.branch(summaryId);
						await writer.patchEntries([notePatch(PUBLIC)]);
						const patched = journalEntries(await fixture.read()).find(
							entry =>
								entry.type === "custom" &&
								entry.customType === "entry_patch" &&
								isRecord(entry.data) &&
								Array.isArray(entry.data.patches) &&
								entry.data.patches.some(patch => isRecord(patch) && patch.entryId === NOTE),
						);
						if (!patched) throw new Error("UNKNOWN: the left writer did not land the patch before folding it");
						expect(patched).toMatchObject({ data: { patches: [notePatch(PUBLIC)] } });
						await writer.rewriteEntries();
						await writer.flush();
						folded = await fixture.read();
						expect(storedEntry(folded, NOTE)).toMatchObject({ content: PUBLIC });
						expect(storedEntry(folded, patched.id)).toMatchObject({ data: { patches: [] } });
					});
					await checkAfterReconcile(fixture, sibling, summaryId, PUBLIC, PUBLIC, OLD, QUOTE);
					expect(invalidated(folded)).toEqual(new Set([summaryId]));
				});
			},
			TIMEOUT,
		);

		it(
			"(e) withdraws an older compaction with no provenance after a debt crossing",
			async () => {
				await withJournal(backend, async fixture => {
					const summaryId = "legacy-compaction";
					await fixture.append(
						fixture.left,
						line({
							type: "compaction",
							id: summaryId,
							parentId: TIP,
							firstKeptEntryId: KEPT,
							tokensBefore: 1000,
							summary: `${QUOTE} ${OLD}`,
						}),
					);
					const legacy = storedEntry(await fixture.read(), summaryId);
					expect(legacy).not.toHaveProperty("provenance");
					expect(await fixture.manager.takeInForeignWrites()).toBe(true);
					fixture.manager.branch(summaryId);
					expect(await request(fixture.manager)).toContain(`${QUOTE} ${OLD}`);
					const sibling = await reconcile(fixture, async () => {
						expect(storedEntry(await fixture.read(), NOTE)).toMatchObject({ content: OLD });
					});
					await checkAfterReconcile(fixture, sibling, summaryId, OLD, OLD, QUOTE);
					await summarize(fixture.manager, "Regenerated summary of the unchanged note");
				});
			},
			TIMEOUT,
		);

		it(
			"(f) withdraws a compaction across a same-size, same-position left edit",
			async () => {
				await withJournal(backend, async fixture => {
					const summaryId = await summarize(fixture.manager);
					const sibling = await reconcile(fixture, async () => {
						const edited = await rewriteNote(fixture, NEW, "same-size");
						expect(storedEntry(edited, summaryId)).toMatchObject({ summary: `${QUOTE} ${OLD}` });
						expect(invalidated(edited).size).toBe(0);
					});
					await checkAfterReconcile(fixture, sibling, summaryId, NEW, NEW, OLD, QUOTE);
					await summarize(fixture.manager, `Regenerated summary of ${NEW}`);
				});
			},
			TIMEOUT,
		);

		it(
			"invalidates a compaction written only by the sibling while the left read was owed",
			async () => {
				await withJournal(backend, async fixture => {
					let summaryId: string | undefined;
					const sibling = await reconcile(fixture, async () => {
						fixture.manager.branch(TIP);
						// The read being served owns the write queue, so this append must not wait for its flush here.
						summaryId = fixture.manager.appendCompaction(`${QUOTE} ${OLD}`, undefined, KEPT, 1000);
						expect(await request(fixture.manager)).toContain(`${QUOTE} ${OLD}`);
						const source = await rewriteNote(fixture, PUBLIC);
						expect(journalEntries(source).some(entry => entry.id === summaryId)).toBe(false);
					});
					if (!summaryId)
						throw new Error("UNKNOWN: the sibling did not produce a summary before reading the left journal");
					await checkAfterReconcile(fixture, sibling, summaryId, PUBLIC, PUBLIC, OLD, QUOTE);
				});
			},
			TIMEOUT,
		);

		for (const covered of [true, false]) {
			it(
				`no-debt inline take-in ${covered ? "withdraws the covering summary on its next write" : "keeps the non-covering summary"}`,
				async () => {
					await withJournal(backend, async fixture => {
						const { manager, left } = fixture;
						const summary = covered ? `${QUOTE} ${OLD}` : SEED_SUMMARY;
						const summaryId = await summarize(manager, summary, covered ? KEPT : NOTE);
						const edited = await rewriteNote(fixture, PUBLIC);
						expect(storedEntry(edited, summaryId)).toMatchObject({ summary });
						expect(await manager.takeInForeignWrites()).toBe(true);
						expect(currentFile(manager)).toBe(left);
						expect(manager.getEntry(NOTE)).toMatchObject({ content: PUBLIC });
						const beforeWrite = await request(manager);
						expect(await fixture.read()).toBe(edited);
						manager.appendMessage(user(NEXT_WRITE));
						await manager.flush();
						expect(currentFile(manager)).toBe(left);
						const persisted = await fixture.read();
						expect(persisted).toContain(NEXT_WRITE);
						expect(storedEntry(persisted, NOTE)).toMatchObject({ content: PUBLIC });
						const reopened = await fixture.open(left);
						const afterWrite = await request(reopened);
						expect(afterWrite).toContain(NEXT_WRITE);
						for (const sent of [beforeWrite, afterWrite]) {
							checkRequest(sent, PUBLIC, OLD);
							if (covered) expect(sent).not.toContain(QUOTE);
							else expect(sent).toContain(SEED_SUMMARY);
						}
						expect(invalidated(persisted)).toEqual(new Set(covered ? [summaryId] : []));
					});
				},
				TIMEOUT,
			);
		}

		it(
			"re-derives from a later patch before the next write and from a durable invalidation after the fold",
			async () => {
				await withJournal(backend, async fixture => {
					const { manager, left } = fixture;
					const summaryId = await summarize(manager);
					const edited = await appendPatch(fixture, summaryId, PUBLIC);
					expect(await manager.takeInForeignWrites()).toBe(true);
					expect(currentFile(manager)).toBe(left);
					expect(manager.getEntry(NOTE)).toMatchObject({ content: PUBLIC });
					const sent = await request(manager);
					// A new manager reads only the durable journal while the original has yet to write or close.
					expect(await fixture.read()).toBe(edited);
					expect(invalidated(edited).size).toBe(0);
					const reopened = await fixture.open(left);
					const reopenedRequest = await request(reopened);
					await reopened.loadHistory();
					expect(reopened.getEntry(NOTE)).toMatchObject({ content: PUBLIC });
					expect(await fixture.read()).toBe(edited);
					checkRequest(sent, PUBLIC, OLD, QUOTE);
					checkRequest(reopenedRequest, PUBLIC, OLD, QUOTE);

					manager.appendMessage(user(NEXT_WRITE));
					await manager.flush();
					expect(currentFile(manager)).toBe(left);
					expect(invalidated(await fixture.read())).toEqual(new Set([summaryId]));
					await manager.rewriteEntries();
					await manager.flush();
					const folded = await fixture.read();
					expect(storedEntry(folded, NOTE)).toMatchObject({ content: PUBLIC });
					expect(storedEntry(folded, PATCH_ID)).toMatchObject({ data: { patches: [] } });
					expect(invalidated(folded)).toEqual(new Set([summaryId]));
					const afterFold = await request(await fixture.open(left));
					expect(afterFold).toContain(NEXT_WRITE);
					checkRequest(afterFold, PUBLIC, OLD, QUOTE);
				});
			},
			TIMEOUT,
		);

		for (const legacy of ["inline", "fold"] as const) {
			it(
				`keeps the summary on reopen at the older-build ${legacy} limit with no debt or durable trigger`,
				async () => {
					await withJournal(backend, async fixture => {
						const { manager, left } = fixture;
						const summaryId = await summarize(manager);
						const before = await fixture.read();
						if (legacy === "fold") await appendPatch(fixture, summaryId, PUBLIC);
						const stored = await rewriteNote(fixture, PUBLIC, legacy);
						expect(journalEntries(stored)[0]).toEqual(journalEntries(before)[0]);
						expect(storedEntry(stored, NOTE)).toMatchObject({ content: PUBLIC });
						expect(storedEntry(stored, summaryId)).toEqual(storedEntry(before, summaryId));
						expect(invalidated(stored).size).toBe(0);
						if (legacy === "fold") expect(storedEntry(stored, PATCH_ID)).toMatchObject({ data: { patches: [] } });
						const reopened = await fixture.open(left);
						const sent = await request(reopened);
						await reopened.loadHistory();
						expect(reopened.getEntry(NOTE)).toMatchObject({ content: PUBLIC });
						expect(sent).toContain(`${QUOTE} ${OLD}`);
						expect(sent).not.toContain(PUBLIC);
					});
				},
				TIMEOUT,
			);
		}

		it(
			"withdraws 1, 0 and 1 summaries after a covered patch, own rewrite and debt crossing",
			async () => {
				await withJournal(backend, async fixture => {
					const { manager, left } = fixture;
					const original = await summarize(manager);
					await manager.patchEntries([notePatch(PUBLIC)]);
					await manager.flush();
					expect(currentFile(manager)).toBe(left);
					expect(manager.getEntry(NOTE)).toMatchObject({ content: PUBLIC });
					const patched = await fixture.read();
					expect(journalEntries(patched)).toContainEqual(
						expect.objectContaining({
							type: "custom",
							customType: "entry_patch",
							data: { patches: [notePatch(PUBLIC)] },
						}),
					);
					checkRequest(await request(manager), PUBLIC, OLD, QUOTE);
					const afterPatch = invalidated(patched);
					expect(afterPatch).toEqual(new Set([original]));

					const replacement = `Regenerated summary of ${PUBLIC}`;
					const replacementId = await summarize(manager, replacement);
					await manager.setTaskPromptCacheKey("rewrite-without-a-covered-edit");
					await manager.flush();
					const rewritten = await fixture.read();
					expect(journalEntries(rewritten)[0]).toMatchObject({
						taskPromptCacheKey: "rewrite-without-a-covered-edit",
					});
					expect(storedEntry(rewritten, NOTE)).toMatchObject({ content: PUBLIC });
					expect(await request(manager)).toContain(replacement);
					const afterRewrite = invalidated(rewritten);
					expect(afterRewrite).toEqual(afterPatch);

					const sibling = await reconcile(fixture, async () => {
						expect(storedEntry(await fixture.read(), NOTE)).toMatchObject({ content: PUBLIC });
					});
					const crossed = await fixture.read(sibling);
					expect(storedEntry(crossed, replacementId)).toMatchObject({ type: "compaction" });
					checkRequest(await request(manager), PUBLIC, replacement, QUOTE, OLD);
					const afterCrossing = invalidated(crossed);
					expect(afterCrossing).toEqual(new Set([original, replacementId]));
					expect([
						afterPatch.size,
						afterRewrite.size - afterPatch.size,
						afterCrossing.size - afterRewrite.size,
					]).toEqual([1, 0, 1]);
				});
			},
			TIMEOUT,
		);
	});
}
