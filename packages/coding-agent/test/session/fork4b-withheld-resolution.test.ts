import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { CustomEntry, FileEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { parseSessionContent } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { type LeftPreview, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { tuiSlashCommandHost } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { Composer } from "@oh-my-pi/pi-tui/prompt/composer";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { TempDir } from "@oh-my-pi/pi-utils";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { LEASE_BACKENDS, openLeaseDb, rejection, STILL } from "./sql-session-lease-fixture";

const SESSION_ID = "01a1f100-0000-7000-8000-0000000004b4";
const TIMESTAMP = "2026-12-25T00:00:00.000Z";
const NOTE = "n1";
const ROOT = "u1";
const BASE = "Q7Z";
const LEFT = "red";
const SIBLING = "blue";
const SAFE = "violet";
const CURRENT_LEFT = "scarlet";
const CONTROL = "UNRELATED_TURN_4B_RESOLUTION";
const BACKENDS = [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS];

type Backend = (typeof BACKENDS)[number];

function line(entry: object): string {
	return `${JSON.stringify({ timestamp: TIMESTAMP, ...entry })}\n`;
}

function user(id: string, parentId: string | null, content: string): string {
	return line({ type: "message", id, parentId, message: { role: "user", content, timestamp: 1 } });
}

function journal(cwd: string): string {
	return (
		line({ type: "session", version: 3, id: SESSION_ID, cwd }) +
		user(ROOT, null, CONTROL) +
		line({
			type: "custom_message",
			id: NOTE,
			parentId: ROOT,
			customType: "review_note",
			content: BASE,
			display: true,
			attribution: "agent",
		})
	);
}

function patch(id: string, content: string): string {
	return line({
		type: "custom",
		customType: "entry_patch",
		id,
		parentId: NOTE,
		data: { patches: [{ entryId: NOTE, entry: { content } }] },
	});
}

function parseJournal(text: string, file: string): FileEntry[] {
	const parsed = parseSessionContent(text);
	if (parsed.invalidHeader || parsed.malformedRecords || parsed.entries[0]?.type !== "session") {
		throw new Error(`UNKNOWN: cannot read a complete journal at ${file}`);
	}
	return parsed.entries;
}

function noteLine(entries: readonly FileEntry[]): SessionEntry {
	const entry = entries.find(entry => entry.id === NOTE);
	if (!entry || entry.type === "session") throw new Error("UNKNOWN: the journal did not contain the seeded note");
	return entry;
}

function records(entries: readonly FileEntry[], customType: string): CustomEntry[] {
	return entries.filter((entry): entry is CustomEntry => entry.type === "custom" && entry.customType === customType);
}

function request(manager: SessionManager): string {
	const text = JSON.stringify(convertToLlm(manager.buildSessionContext().messages));
	if (!text.includes(CONTROL)) throw new Error("UNKNOWN: the request did not carry the control turn");
	return text;
}

function expectHeld(manager: SessionManager, content = [BASE, LEFT, SIBLING]) {
	const text = request(manager);
	expect(text).toMatch(/withheld/i);
	expect(text).toContain(NOTE);
	for (const value of content) expect(text).not.toMatch(new RegExp(`\\b${value}\\b`));
	const entries = manager.listWithheldEntries();
	expect(entries.map(entry => entry.entryId)).toEqual([NOTE]);
	const conflict = entries[0];
	if (!conflict) throw new Error("UNKNOWN: the manager did not list the conflict");
	return { conflictId: conflict.conflictId, entryId: conflict.entryId, journal: conflict.journal };
}

function expectVisible(manager: SessionManager, content: string): void {
	expect(manager.listWithheldEntries()).toEqual([]);
	expect(manager.getEntry(NOTE)).toMatchObject({ type: "custom_message", parentId: ROOT, content });
	const text = request(manager);
	expect(text).toContain(content);
	expect(text).not.toMatch(/withheld:/i);
}

async function withWriters(backend: Backend, run: (fixture: JournalFixture) => Promise<void>): Promise<void> {
	using dir = TempDir.createSync("@omp-fork4b-resolution-");
	await using db = backend.adapter === "file" ? undefined : await openLeaseDb(backend.adapter, backend.url ?? "");
	await using cleanup = new AsyncDisposableStack();
	const left = dir.join(`2026-12-25T00-00-00-000Z_${SESSION_ID}.jsonl`);
	const storage: SessionStorage = db ? await db.open({ lease: STILL }) : new FileSessionStorage();
	const other: SessionStorage = db ? await db.open({ claims: false }) : new FileSessionStorage();
	const read = async (file: string) => {
		const content = db ? (await db.row(file))?.content : await Bun.file(file).text();
		if (!content) throw new Error(`UNKNOWN: no journal at ${file}`);
		return content;
	};
	const entries = async (file: string) => parseJournal(await read(file), file);
	const write = async (file: string, content: string) => {
		await other.writeText(file, content);
		await other.drain(file);
		expect(await read(file)).toBe(content);
	};
	const append = async (file: string, entry: string) => {
		await other.refresh?.({ paths: [file] });
		const writer = other.openWriter(file);
		try {
			await writer.append(entry);
		} finally {
			await writer.close();
		}
		await other.drain(file);
		expect(await read(file)).toContain(entry.trimEnd());
	};
	const open = async (file: string, store: SessionStorage) => {
		const manager = await SessionManager.open(file, path.dirname(file), store, { suppressBreadcrumb: true });
		cleanup.defer(() => manager.close());
		if (db) await manager.claimOpenedSession();
		else manager.claimForWriting();
		return manager;
	};
	await write(left, journal(dir.path()));
	await storage.refresh?.({ paths: [left] });
	const manager = await open(left, storage);
	await run({
		left,
		storage,
		other,
		manager,
		read,
		entries,
		write,
		append,
		cleanup,
		reopen: async file => open(file, db ? await db.open({ lease: STILL }) : new FileSessionStorage()),
	});
}

interface JournalFixture {
	left: string;
	storage: SessionStorage;
	other: SessionStorage;
	manager: SessionManager;
	cleanup: AsyncDisposableStack;
	read(file: string): Promise<string>;
	entries(file: string): Promise<FileEntry[]>;
	write(file: string, content: string): Promise<void>;
	append(file: string, entry: string): Promise<void>;
	reopen(file: string): Promise<SessionManager>;
}

function changeContent(body: string, from: string, to: string): string {
	const changed = body.replace(`"content":${JSON.stringify(from)}`, `"content":${JSON.stringify(to)}`);
	if (changed === body) throw new Error(`UNKNOWN: cannot find the note body ${from} to change`);
	return changed;
}

async function forkWithConflict(
	fixture: JournalFixture,
	options: { left?: string; sibling?: string; beforeConflictPublish?: (file: string) => Promise<void> } = {},
): Promise<string> {
	const { manager, storage } = fixture;
	const left = manager.getSessionFile();
	if (!left) throw new Error("UNKNOWN: the manager has no journal to leave");
	const base = manager.getEntry(NOTE);
	if (base?.type !== "custom_message" || typeof base.content !== "string") {
		throw new Error("UNKNOWN: the manager did not open the seeded note");
	}
	const baseValue = base.content;
	const rightValue = options.sibling ?? SIBLING;
	const leftValue = options.left ?? LEFT;
	const moves: { from: string; to: string; reason: string }[] = [];
	const stopListening = manager.onPersistenceNotice(notice => moves.push(notice));
	// The subscription first replays earlier departures of this manager.
	moves.length = 0;
	const writeLines = storage.writeLinesAtomic;
	let injectedAt: string | undefined;
	let siblingRead = false;
	const readChunks = storage.readChunks;
	const edit = options.beforeConflictPublish;
	if (edit) {
		if (!writeLines || !readChunks)
			throw new Error("UNKNOWN: the store cannot stream checked journal reads and writes");
		// A checked write after the reconcile must see the rival edit while the debt is still open.
		storage.writeLinesAtomic = async (file, lines, writeOptions) => {
			if (file !== left && !injectedAt && manager.listWithheldEntries?.().some(entry => entry.entryId === NOTE)) {
				const before = await fixture.entries(file);
				expect(noteLine(before)).toMatchObject({ content: rightValue });
				expect(records(before, "fork_conflict")).toEqual([]);
				await edit(file);
				injectedAt = file;
			}
			await writeLines.call(storage, file, lines, writeOptions);
		};
		storage.readChunks = async function* (file: string, ...args: unknown[]) {
			for await (const chunk of Reflect.apply(readChunks, storage, [file, ...args])) {
				if (file === injectedAt && chunk instanceof Uint8Array && chunk.byteLength > 0) siblingRead = true;
				yield chunk;
			}
		};
	}
	try {
		manager.updateEntryBody(NOTE, entry => {
			if (entry.type !== "custom_message") throw new Error("UNKNOWN: the seeded note cannot be edited");
			entry.content = rightValue;
		});
		// The other writer changes the same entry before S lands its in-place edit. The added turn also changes the size.
		const addedId = `foreign-${rightValue}`;
		await fixture.write(
			left,
			changeContent(await fixture.read(left), baseValue, leftValue) + user(addedId, NOTE, "Foreign control"),
		);
		expect(noteLine(await fixture.entries(left))).toMatchObject({ content: leftValue });
		await manager.rewriteEntries();
		await manager.flush();
		const sibling = manager.getSessionFile();
		if (!sibling || sibling === left) throw new Error("UNKNOWN: the two writers did not leave a sibling journal");
		expect(moves.filter(move => move.from === left)).toEqual([expect.objectContaining({ reason: "contested" })]);
		let previous = left;
		for (const move of moves) {
			expect(move).toMatchObject({ from: previous, reason: "contested" });
			expect(move.to).not.toBe(previous);
			previous = move.to;
		}
		expect(previous).toBe(sibling);
		const stored = await fixture.entries(sibling);
		expect(stored.some(entry => entry.id === addedId)).toBe(true);
		if (edit) {
			expect(records(stored, "fork_conflict")).toHaveLength(1);
			if (injectedAt !== sibling || !siblingRead) {
				throw new Error("UNKNOWN: the writer did not land and read the second edit before publishing the conflict");
			}
		}
		return sibling;
	} finally {
		stopListening();
		if (writeLines) storage.writeLinesAtomic = writeLines;
		if (readChunks) storage.readChunks = readChunks;
	}
}

async function preview(manager: SessionManager, conflictId: string, content: string): Promise<LeftPreview> {
	const outcome = await manager.previewWithheldLeft(conflictId);
	expect(outcome).toMatchObject({ ok: true, preview: { fields: { content } } });
	if (!outcome.ok) throw new Error(`UNKNOWN: take-left did not produce a preview: ${outcome.reason}`);
	return outcome.preview;
}

function expectDecision(entries: readonly FileEntry[], conflictId: string, choice: string, fields?: object): void {
	const decisions = records(entries, "fork_conflict_resolved");
	expect(decisions).toHaveLength(1);
	if (fields) expect(decisions[0]?.data).toMatchObject({ conflictId, entryId: NOTE, choice, fields });
	else expect(decisions[0]?.data).toEqual({ conflictId, entryId: NOTE, choice });
}

for (const backend of BACKENDS) {
	describe.skipIf(!backend.url)(`withheld resolution on ${backend.adapter}`, () => {
		it("projects a withheld body through the single-entry getter and keeps its visible neighbor", async () => {
			await withWriters(backend, async fixture => {
				const { manager } = fixture;
				const sibling = await forkWithConflict(fixture);
				expect(noteLine(await fixture.entries(sibling))).toMatchObject({ content: SIBLING });
				expect(manager.getEntry(ROOT)).toMatchObject({ type: "message", message: { content: CONTROL } });
				const held = manager.getEntry(NOTE);
				expect(held).toBeDefined();
				expect(JSON.stringify(held)).not.toContain(SIBLING);
				expect(held).toMatchObject({
					id: NOTE,
					parentId: ROOT,
					type: "custom_message",
					customType: "withheld_entry",
				});
			});
		}, 60_000);

		it("lists the conflict, issues one notice and clears the status count after resolution", async () => {
			await withWriters(backend, async fixture => {
				const { manager } = fixture;
				await initTheme();
				resetSettingsForTest();
				fixture.cleanup.defer(resetSettingsForTest);
				await Settings.init({ inMemory: true, cwd: manager.getCwd() });
				const auth = createInMemoryAuthStorage();
				fixture.cleanup.defer(() => auth.close());
				const settings = Settings.isolated({ "statusLine.showHookStatus": true });
				const model = getBundledModel("anthropic", "claude-sonnet-4-5");
				if (!model) throw new Error("UNKNOWN: the bundled model for the terminal fixture is unavailable");
				const session = new AgentSession({
					agent: new Agent({
						initialState: { model, messages: manager.buildSessionContext().messages },
						convertToLlm,
					}),
					sessionManager: manager,
					settings,
					modelRegistry: new ModelRegistry(auth),
				});
				fixture.cleanup.defer(() => session.dispose());
				const notices: string[] = [];
				fixture.cleanup.defer(
					session.subscribe(event => {
						if (event.type === "notice" && event.source === "withheld") notices.push(event.message);
					}),
				);
				const composer = new Composer({ terminal: new VirtualTerminal(120, 32) });
				const mode = new InteractiveMode(session, "test", () => {}, undefined, undefined, undefined, composer);
				fixture.cleanup.defer(() => mode.stop());
				await mode.init({ suppressWelcomeIntro: true });
				mode.statusLine.setHookStatus("resolution-test", "status control");
				const status = () => Bun.stripANSI(mode.statusLine.render(120).join("\n"));
				expect(status()).toContain("status control");
				expect(status()).not.toContain("/withheld");

				await forkWithConflict(fixture);
				const { conflictId } = expectHeld(manager);
				expect(notices).toEqual([expect.stringContaining("/withheld")]);
				expect(notices[0]).toContain(NOTE);
				expect(status()).toMatch(/\b1 withheld\b/);
				expect(status()).toContain("/withheld");
				const output: string[] = [];
				expect(
					await executeAcpBuiltinSlashCommand("/withheld", {
						session,
						sessionManager: manager,
						settings,
						cwd: manager.getCwd(),
						...tuiSlashCommandHost(mode),
						output: text => {
							output.push(text);
						},
					}),
				).toEqual({ consumed: true });
				expect(output).toHaveLength(1);
				expect(output[0]).toMatch(/n1.*keep.*retire.*replace/);

				expect(await manager.resolveWithheldEntry(conflictId, { kind: "keep" })).toEqual({ ok: true });
				expect(status()).toContain("status control");
				expect(status()).not.toContain("/withheld");
				expect(notices).toHaveLength(1);
			});
		}, 60_000);

		it.each(["keep", "retire", "replace"] as const)(
			"persists %s after restart with the source journal gone",
			async kind => {
				await withWriters(backend, async fixture => {
					const { manager, left, other } = fixture;
					const sibling = await forkWithConflict(fixture);
					const conflict = expectHeld(manager);
					const before = await fixture.entries(sibling);
					expect(noteLine(before)).toMatchObject({ content: SIBLING });
					const source = await fixture.read(left);
					const linePosition = source.split("\n").findIndex(record => record.includes(`"id":"${NOTE}"`));
					if (linePosition < 0) throw new Error("UNKNOWN: the source journal did not hold the disputed note");
					expect(records(before, "fork_conflict").map(entry => entry.data)).toEqual([
						{
							conflictId: conflict.conflictId,
							entryId: NOTE,
							journal: { path: left, sessionId: SESSION_ID },
							linePosition,
						},
					]);
					await manager.close();
					const resumed = await fixture.reopen(sibling);
					expect(expectHeld(resumed)).toEqual(conflict);
					const shown = await preview(resumed, conflict.conflictId, LEFT);
					await other.unlink(left);
					await other.drain(left);
					await other.refresh?.({ paths: [left] });
					expect(await other.exists(left)).toBe(false);
					const unavailable = { ok: false, reason: "source-unavailable" } as const;
					expect(await resumed.previewWithheldLeft(conflict.conflictId)).toEqual(unavailable);
					expect(
						await resumed.resolveWithheldEntry(conflict.conflictId, { kind: "take-left", preview: shown }),
					).toEqual(unavailable);
					expect(expectHeld(resumed)).toEqual(conflict);
					expect(records(await fixture.entries(sibling), "fork_conflict_resolved")).toEqual([]);

					const choice = kind === "replace" ? ({ kind, text: SAFE } as const) : { kind };
					expect(await resumed.resolveWithheldEntry(conflict.conflictId, choice)).toEqual({ ok: true });
					const fields =
						kind === "replace"
							? { type: "custom_message", content: SAFE }
							: kind === "retire"
								? { type: "custom" }
								: undefined;
					expectDecision(await fixture.entries(sibling), conflict.conflictId, kind, fields);
					await resumed.close();
					const restarted = await fixture.reopen(sibling);
					if (kind === "retire") {
						expect(restarted.listWithheldEntries()).toEqual([]);
						expect(restarted.getEntry(NOTE)).toMatchObject({ type: "custom", parentId: ROOT });
						const text = request(restarted);
						expect(text).not.toMatch(/\b(?:blue|red|Q7Z)\b/);
						expect(text).not.toMatch(/withheld:/i);
					} else {
						expectVisible(restarted, kind === "keep" ? SIBLING : SAFE);
					}
				});
			},
			60_000,
		);

		it("takes the current effective left value after re-confirming an appended patch", async () => {
			await withWriters(backend, async fixture => {
				const { manager, left } = fixture;
				const sibling = await forkWithConflict(fixture);
				const { conflictId } = expectHeld(manager);
				const shown = await preview(manager, conflictId, LEFT);
				const original = await fixture.read(left);
				const appended = patch("preview-change", CURRENT_LEFT);
				await fixture.append(left, appended);
				expect(await fixture.read(left)).toBe(original + appended);
				expect(noteLine(await fixture.entries(left))).toMatchObject({ content: LEFT });

				const outcome = await manager.resolveWithheldEntry(conflictId, { kind: "take-left", preview: shown });
				expect(outcome).toMatchObject({
					ok: false,
					reason: "preview-changed",
					preview: { fields: { content: CURRENT_LEFT } },
				});
				if (outcome.ok || outcome.reason !== "preview-changed") {
					throw new Error("UNKNOWN: the manager did not return the new preview");
				}
				expect(expectHeld(manager).conflictId).toBe(conflictId);
				expect(records(await fixture.entries(sibling), "fork_conflict_resolved")).toEqual([]);
				expect(
					await manager.resolveWithheldEntry(conflictId, { kind: "take-left", preview: outcome.preview }),
				).toEqual({ ok: true });
				expectDecision(await fixture.entries(sibling), conflictId, "take-left", {
					type: "custom_message",
					content: CURRENT_LEFT,
				});
				await manager.close();
				expectVisible(await fixture.reopen(sibling), CURRENT_LEFT);
			});
		}, 60_000);

		it("rejects take-left when the same entry id has moved to another position", async () => {
			await withWriters(backend, async fixture => {
				const { manager, left } = fixture;
				const sibling = await forkWithConflict(fixture);
				const { conflictId } = expectHeld(manager);
				const shown = await preview(manager, conflictId, LEFT);
				const before = await fixture.read(left);
				const noteOffset = before.indexOf(`"id":"${NOTE}"`);
				if (noteOffset < 0) throw new Error("UNKNOWN: cannot locate the left note to move it");
				const start = before.lastIndexOf("\n", noteOffset) + 1;
				await fixture.write(
					left,
					before.slice(0, start) + user("interloper", ROOT, "Different entry") + before.slice(start),
				);
				const entries = await fixture.entries(left);
				expect(entries.map(entry => entry.id)).toEqual([SESSION_ID, ROOT, "interloper", NOTE, "foreign-blue"]);
				expect(noteLine(entries)).toMatchObject({ content: LEFT });
				const unavailable = { ok: false, reason: "source-unavailable" } as const;
				expect(await manager.previewWithheldLeft(conflictId)).toEqual(unavailable);
				expect(await manager.resolveWithheldEntry(conflictId, { kind: "take-left", preview: shown })).toEqual(
					unavailable,
				);
				expect(expectHeld(manager).conflictId).toBe(conflictId);
				expect(records(await fixture.entries(sibling), "fork_conflict_resolved")).toEqual([]);
			});
		}, 60_000);

		it("refuses a stale conflict id when the same entry is withheld again", async () => {
			await withWriters(backend, async fixture => {
				const { manager } = fixture;
				await forkWithConflict(fixture);
				const old = expectHeld(manager);
				expect(await manager.resolveWithheldEntry(old.conflictId, { kind: "keep" })).toEqual({ ok: true });
				expectVisible(manager, SIBLING);
				const sibling = await forkWithConflict(fixture, { left: "ochre", sibling: "teal" });
				const current = expectHeld(manager, [SIBLING, "ochre", "teal"]);
				expect(current.conflictId).not.toBe(old.conflictId);
				const before = await fixture.read(sibling);
				expectDecision(parseJournal(before, sibling), old.conflictId, "keep");
				expect(await manager.resolveWithheldEntry(old.conflictId, { kind: "replace", text: "stale edit" })).toEqual(
					{ ok: false, reason: "stale-conflict" },
				);
				expect(expectHeld(manager, [SIBLING, "ochre", "teal"])).toEqual(current);
				expect(await fixture.read(sibling)).toBe(before);
				expect(await manager.resolveWithheldEntry(current.conflictId, { kind: "replace", text: SAFE })).toEqual({
					ok: true,
				});
				expectVisible(manager, SAFE);
			});
		}, 60_000);

		it.each(["attribution", "restore base", "safe content"] as const)(
			"evaluates %s before settling the fork debt",
			async edit => {
				await withWriters(backend, async fixture => {
					const { manager } = fixture;
					const content = edit === "restore base" ? BASE : SAFE;
					const sibling = await forkWithConflict(fixture, {
						beforeConflictPublish: async file => {
							if (edit !== "attribution") {
								await fixture.append(file, patch("later-content", content));
								return;
							}
							const before = await fixture.read(file);
							const changed = before.replace('"attribution":"agent"', '"attribution":"user"');
							if (changed === before) throw new Error("UNKNOWN: the note had no attribution to edit");
							await fixture.write(file, changed);
						},
					});
					const stored = await fixture.entries(sibling);
					expect(noteLine(stored)).toMatchObject(
						edit === "attribution" ? { content: SIBLING, attribution: "user" } : { content },
					);
					const conflicts = records(stored, "fork_conflict");
					expect(conflicts).toHaveLength(1);
					const data = conflicts[0]?.data;
					if (
						typeof data !== "object" ||
						!data ||
						!("conflictId" in data) ||
						typeof data.conflictId !== "string"
					) {
						throw new Error("UNKNOWN: the reconciled journal did not record the conflict id");
					}
					if (edit === "safe content") {
						expectDecision(stored, data.conflictId, "release");
						expectVisible(manager, SAFE);
					} else {
						expect(expectHeld(manager).conflictId).toBe(data.conflictId);
						expect(records(stored, "fork_conflict_resolved")).toEqual([]);
					}
				});
			},
			60_000,
		);

		it.each(["settled", "restarted"] as const)(
			"keeps generic edits withheld with the debt %s",
			async state => {
				await withWriters(backend, async fixture => {
					const sibling = await forkWithConflict(fixture);
					const original = expectHeld(fixture.manager);
					let manager = fixture.manager;
					if (state === "restarted") {
						await manager.close();
						manager = await fixture.reopen(sibling);
						expect(expectHeld(manager)).toEqual(original);
					}
					let callbackContent: unknown;
					expect(() =>
						manager.updateEntryBody(NOTE, entry => {
							if (entry.type === "custom_message") {
								callbackContent = entry.content;
								entry.content = SAFE;
							}
						}),
					).toThrow(/withheld/i);
					expect(callbackContent).toEqual(expect.stringContaining("/withheld"));
					const refused = await rejection(
						manager.patchEntriesWith(() => [{ entryId: NOTE, entry: { content: SAFE } }]),
					);
					expect(refused).toMatchObject({ name: "WithheldEntryWriteError", entryId: NOTE });
					const before = await fixture.entries(sibling);
					expect(noteLine(before)).toMatchObject({ content: SIBLING });
					await fixture.append(sibling, patch("generic-foreign-edit", SAFE));
					expect(await manager.takeInForeignWrites()).toBe(true);
					await manager.rewriteEntries();
					await manager.flush();
					const after = await fixture.entries(sibling);
					expect(noteLine(after)).toMatchObject({ content: SAFE });
					expect(expectHeld(manager, [BASE, LEFT, SIBLING, SAFE])).toEqual(original);
					expect(records(after, "fork_conflict_resolved")).toEqual([]);
				});
			},
			60_000,
		);
	});
}
