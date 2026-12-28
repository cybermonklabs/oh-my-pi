import * as path from "node:path";
import { afterAll, describe, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import * as compactionSummaryEntry from "@oh-my-pi/pi-coding-agent/session/compaction-summary-entry";
import { isEntryPatchRecord } from "@oh-my-pi/pi-coding-agent/session/entry-patches";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { CompactionEntry, RawFileEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { isEntryPatchData } from "@oh-my-pi/pi-utils/entry-patches";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { LEASE_BACKENDS, openLeaseDb, STILL } from "./sql-session-lease-fixture";

const BACKENDS = [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS];
const SUMMARY = "The extension's own summary stays available.";
const KEPT = "SYNTHETIC_DERIVED_KEPT_TURN";
const OLD_REPLY = "SYNTHETIC_ARCHIVED_OLD_REPLY";
const NEW_REPLY = "SYNTHETIC_ARCHIVED_REPLACEMENT_REPLY";
const OLD_THOUGHT = "SYNTHETIC_ARCHIVED_OLD_REASONING";
const NEW_THOUGHT = "SYNTHETIC_ARCHIVED_REPLACEMENT_REASONING";
const OLD_READ = "src/old-read.ts";
const NEW_READ = "src/replacement-reader.ts";
const OLD_WRITE = "src/old-modified.ts";
const NEW_WRITE = "src/replacement-modified.ts";
const OLD_RENDER = "SYNTHETIC_PREVIOUS_VIEW_SUMMARY_FORMAT";
const STALE_TOKENS = 123_456;
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

type Backend = (typeof BACKENDS)[number];
type ObservedWrite = { type: SessionEntry["type"]; path: string };
type ObserveInPlaceWrites = (observer: (entryType: ObservedWrite["type"], fieldPath: string) => void) => () => void;

const fieldPaths: Partial<Record<SessionEntry["type"], readonly string[]>> = {
	compaction: ["warning", "tokensAfter", "preserveData.snapcompact.withoutThinking"],
	custom_message: ["content"],
	message: [
		"message.content",
		"message.contextSnapshot",
		"message.continued",
		"message.elidedOutputTokens",
		"message.prunedAt",
		"message.retryRecovery",
	],
};

function unclassified(writes: readonly ObservedWrite[]): ObservedWrite[] {
	return writes.filter(
		({ type, path }) => !fieldPaths[type]?.some(field => path === field || path.startsWith(`${field}.`)),
	);
}

function observe(writes: ObservedWrite[]): () => void {
	const hook: unknown = Reflect.get(compactionSummaryEntry, "observeInPlaceWrites");
	if (typeof hook !== "function") throw new Error("UNKNOWN: no in-place writer census hook was installed");
	return (hook as ObserveInPlaceWrites)((type, path) => writes.push({ type, path }));
}

function getCompaction(manager: SessionManager, id: string): CompactionEntry {
	const entry = manager.getEntry(id);
	if (entry?.type !== "compaction") throw new Error(`UNKNOWN: manager did not read compaction ${id}`);
	return entry;
}

function archiveText(reply: string, thought: string): snapcompact.Archive {
	const text = ["¶user: Earlier question.", `¶think: ${thought}`, `¶ai: ${reply}`].join(snapcompact.NEWLINE_GLYPH);
	return { frames: [], totalChars: text.length, truncatedChars: 0, text, textHead: text };
}

function seedCompaction(manager: SessionManager): string {
	const id = manager.appendMessage({ role: "user", content: KEPT, timestamp: Date.now() });
	return manager.appendCompaction(SUMMARY, undefined, id, 1_000, {
		method: "snapcompact",
		details: { readFiles: [OLD_READ], modifiedFiles: [OLD_WRITE] },
		tokensAfter: STALE_TOKENS,
		preserveData: { [snapcompact.PRESERVE_KEY]: archiveText(OLD_REPLY, OLD_THOUGHT) },
	});
}

async function openFixture(backend: Backend, resources: AsyncDisposableStack) {
	const dir = resources.adopt(TempDir.createSync("@omp-fork4b-derived-"), value => value.remove());
	const db =
		backend.adapter === "file" ? undefined : resources.use(await openLeaseDb(backend.adapter, backend.url ?? ""));
	const store: SessionStorage = db ? await db.open({ lease: STILL }) : new FileSessionStorage();
	const other: SessionStorage = db ? await db.open({ claims: false }) : new FileSessionStorage();
	const manager = SessionManager.create(dir.path(), dir.join("sessions"), store, { suppressBreadcrumb: true });
	resources.defer(() => manager.close());
	const file = (): string => {
		const journal = manager.getSessionFile();
		if (!journal) throw new Error("UNKNOWN: the session did not publish a journal");
		return journal;
	};
	const read = async () => {
		const journal = file();
		await other.refresh?.({ paths: [journal] });
		const text = await other.readText(journal);
		if (!text) throw new Error(`UNKNOWN: no journal read at ${journal}`);
		return text;
	};
	const writeRewrite = async (before: string, after: string) => {
		expect(Buffer.byteLength(after)).not.toBe(Buffer.byteLength(before));
		await other.writeText(file(), after);
		await other.drain();
		expect(await read()).toBe(after);
	};
	const takeAppend = async (record: object) => {
		const writer = other.openWriter(file());
		try {
			await writer.append(`${JSON.stringify(record)}\n`);
		} finally {
			await writer.close();
		}
		await other.drain();
		expect(await manager.takeInForeignWrites()).toBe(true);
	};
	const takeRewrite = async (before: string, after: string) => {
		await writeRewrite(before, after);
		expect(await manager.takeInForeignWrites()).toBe(true);
	};
	const reopen = async () => {
		await store.refresh?.({ paths: [file()] });
		const reopened = await SessionManager.open(file(), dir.join("sessions"), store, { suppressBreadcrumb: true });
		resources.defer(() => reopened.close());
		if (db) await reopened.claimOpenedSession();
		return reopened;
	};
	return { manager, read, takeAppend, takeRewrite, writeRewrite, reopen };
}

async function startReader(manager: SessionManager, resources: AsyncDisposableStack) {
	const model = getBundledModel("anthropic", "claude-opus-5-5");
	if (!model) throw new Error("UNKNOWN: the bundled no-reasoning reader model is absent");
	const auth = await AuthStorage.create(":memory:");
	resources.defer(() => auth.close());
	auth.keys.setRuntime("anthropic", "test-key");
	const mock = createMockModel({ handler: { content: ["ok"] } });
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test"], tools: [], messages: manager.buildSessionContext().messages },
		convertToLlm,
		streamFn: mock.stream,
	});
	const session = new AgentSession({
		agent,
		sessionManager: manager,
		settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
		modelRegistry: new ModelRegistry(auth),
	});
	resources.defer(() => session.dispose());
	return {
		session,
		async prompt(text: string): Promise<string> {
			const calls = mock.calls.length;
			await session.prompt(text);
			await manager.flush();
			if (mock.calls.length <= calls) throw new Error("UNKNOWN: the reader did not make a model request");
			const last = mock.calls.at(-1);
			if (!last) throw new Error("UNKNOWN: the recorded model request did not have a last call");
			const request = JSON.stringify(last.context.messages);
			expect(request).toContain(text);
			expect(request).toContain(KEPT);
			return request;
		},
	};
}

function rewriteCompaction(
	journal: string,
	id: string,
	change: (row: CompactionEntry) => void,
	foldVariant = false,
): string {
	let targets = 0;
	let folded = 0;
	const body = journal
		.split("\n")
		.map(raw => {
			if (!raw.trim()) return raw;
			const row = JSON.parse(raw) as RawFileEntry;
			if (row.type === "compaction" && row.id === id) {
				targets++;
				change(row);
				return JSON.stringify(row);
			}
			if (!foldVariant || !isEntryPatchRecord(row) || !isEntryPatchData(row.data)) return raw;
			const patches = row.data.patches.flatMap(patch => {
				if (patch.entryId !== id || patch.entry?.preserveData === undefined) return [patch];
				const { preserveData: _folded, ...entry } = patch.entry;
				folded++;
				return Object.keys(entry).length > 0 ? [{ ...patch, entry }] : [];
			});
			return JSON.stringify({ ...row, data: { patches } });
		})
		.join("\n");
	if (targets !== 1) throw new Error(`UNKNOWN: expected one stored compaction ${id}, found ${targets}`);
	if (foldVariant && folded === 0)
		throw new Error("UNKNOWN: there was no appended variant to fold into the compaction");
	return body;
}

const VARIANT_CHANGES = [
	"viewSummary format",
	"legacy variant without renderedSummary",
	"archive and reasoning",
	"readFiles",
	"modifiedFiles",
] as const;
type VariantChange = (typeof VARIANT_CHANGES)[number];

function reviseVariantSource(row: CompactionEntry, previous: CompactionEntry, change: VariantChange): void {
	const archived = snapcompact.getPreservedArchive(previous.preserveData);
	const variant = archived?.withoutThinking;
	if (!archived || !variant) throw new Error("UNKNOWN: the reader did not persist a no-reasoning variant");
	if (!variant.summary.startsWith(`${SUMMARY}\n\n`)) {
		throw new Error("UNKNOWN: the stored variant lacks its own summary prefix");
	}
	const savedVariant = {
		...variant,
		renderedSummary: Reflect.get(variant, "renderedSummary") ?? variant.summary.slice(SUMMARY.length + 2),
	};
	const legacy = change === "legacy variant without renderedSummary";
	if (change === "viewSummary format" || legacy) savedVariant.summary = `${OLD_RENDER}\n${variant.summary}`;
	const { renderedSummary: _discarded, ...withoutSource } = savedVariant;
	const archive = change === "archive and reasoning" ? archiveText(NEW_REPLY, NEW_THOUGHT) : archived;
	row.preserveData = {
		...previous.preserveData,
		[snapcompact.PRESERVE_KEY]: { ...archive, withoutThinking: legacy ? withoutSource : savedVariant },
	};
	if (change === "readFiles" || change === "modifiedFiles") {
		row.details = {
			readFiles: [change === "readFiles" ? NEW_READ : OLD_READ],
			modifiedFiles: [change === "modifiedFiles" ? NEW_WRITE : OLD_WRITE],
		};
	}
}

const expectedMarkers: Record<VariantChange, { kept: string[]; removed: string }> = {
	"viewSummary format": { kept: [OLD_REPLY, OLD_READ, OLD_WRITE], removed: OLD_RENDER },
	"legacy variant without renderedSummary": { kept: [OLD_REPLY, OLD_READ, OLD_WRITE], removed: OLD_RENDER },
	"archive and reasoning": { kept: [NEW_REPLY, OLD_READ, OLD_WRITE], removed: OLD_REPLY },
	readFiles: { kept: [OLD_REPLY, NEW_READ, OLD_WRITE], removed: OLD_READ },
	modifiedFiles: { kept: [OLD_REPLY, OLD_READ, NEW_WRITE], removed: OLD_WRITE },
};

function registerRows(): void {
	for (const backend of BACKENDS) {
		describe.skipIf(!backend.url)(`compaction derived fields on ${backend.adapter}`, () => {
			for (const change of VARIANT_CHANGES) {
				it(`regenerates the stored no-reasoning variant (${change})`, async () => {
					await using resources = new AsyncDisposableStack();
					const fixture = await openFixture(backend, resources);
					const id = seedCompaction(fixture.manager);
					await fixture.manager.ensureOnDisk();
					await fixture.manager.flush();
					const reader = await startReader(fixture.manager, resources);
					const first = await reader.prompt("Read the original archive.");
					for (const marker of [SUMMARY, OLD_REPLY, path.basename(OLD_READ), path.basename(OLD_WRITE)])
						expect(first).toContain(marker);
					expect(first).not.toContain(OLD_THOUGHT);
					const previous = getCompaction(fixture.manager, id);
					const before = await fixture.read();
					expect(before).toContain(OLD_THOUGHT);
					const after = rewriteCompaction(before, id, row => reviseVariantSource(row, previous, change), true);
					const { kept, removed } = expectedMarkers[change];
					for (const marker of kept) expect(after).toContain(marker);
					expect(after).toContain(path.basename(removed));
					let active = fixture.manager;
					let resumedReader = reader;
					if (change === "viewSummary format" || change === "legacy variant without renderedSummary") {
						await reader.session.dispose();
						await fixture.manager.close();
						await fixture.writeRewrite(before, after);
						active = await fixture.reopen();
						resumedReader = await startReader(active, resources);
					} else {
						await fixture.takeRewrite(before, after);
					}
					const second = await resumedReader.prompt("Read the archive after the rewrite.");
					for (const marker of [SUMMARY, ...kept]) expect(second).toContain(path.basename(marker));
					for (const marker of [removed, OLD_THOUGHT, NEW_THOUGHT])
						expect(second).not.toContain(path.basename(marker));
					const regenerated = snapcompact.getPreservedArchive(
						getCompaction(active, id).preserveData,
					)?.withoutThinking;
					if (!regenerated)
						throw new Error("UNKNOWN: the reader did not regenerate a stored no-reasoning variant");
					expect(JSON.stringify(regenerated)).not.toContain(path.basename(removed));
				}, 60_000);
			}

			for (const field of ["summary", "archive"] as const) {
				it(`recomputes tokensAfter when a foreign rewrite changes the ${field}`, async () => {
					await using resources = new AsyncDisposableStack();
					const fixture = await openFixture(backend, resources);
					const id = seedCompaction(fixture.manager);
					await fixture.manager.ensureOnDisk();
					await fixture.manager.flush();
					expect(getCompaction(fixture.manager, id).tokensAfter).toBe(STALE_TOKENS);
					const revise = async (text: string): Promise<number> => {
						const before = await fixture.read();
						const after = rewriteCompaction(before, id, row => {
							if (field === "summary") row.summary = text;
							else row.preserveData = { [snapcompact.PRESERVE_KEY]: archiveText(text, OLD_THOUGHT) };
						});
						await fixture.takeRewrite(before, after);
						const adopted = getCompaction(fixture.manager, id);
						const source =
							field === "summary"
								? adopted.summary
								: snapcompact.getPreservedArchive(adopted.preserveData)?.text;
						expect(source).toContain(text);
						if (adopted.tokensAfter === undefined)
							throw new Error("UNKNOWN: the adopted compaction has no token count");
						return adopted.tokensAfter;
					};
					const large = await revise("A longer adopted source counts distinct words and sentences. ".repeat(650));
					const small = await revise("One short source.");
					expect(small).toBeGreaterThan(0);
					expect(large).toBeLessThan(STALE_TOKENS);
					expect(large).toBeGreaterThan(small + 500);
					await fixture.manager.rewriteEntries();
					const durable = (Bun.JSONL.parse(await fixture.read()) as RawFileEntry[]).find(
						row => row.type === "compaction" && row.id === id,
					);
					expect(durable).toMatchObject({ tokensAfter: small });
				}, 60_000);
			}

			it("recomputes context tokens after successive foreign archive patches", async () => {
				await using resources = new AsyncDisposableStack();
				const fixture = await openFixture(backend, resources);
				const { manager } = fixture;
				const id = seedCompaction(manager);
				await manager.ensureOnDisk();
				await manager.flush();
				const tokens = (): number => {
					const summary = manager
						.buildSessionContext({ measureOnly: true })
						.messages.find(message => message.role === "compactionSummary");
					if (summary?.role !== "compactionSummary" || summary.tokensAfter === undefined)
						throw new Error("UNKNOWN: the context did not expose a compaction token estimate");
					return summary.tokensAfter;
				};
				expect(tokens()).toBe(STALE_TOKENS);
				const revise = async (idSuffix: string, text: string): Promise<number> => {
					const preserveData = { [snapcompact.PRESERVE_KEY]: archiveText(text, OLD_THOUGHT) };
					await fixture.takeAppend({
						type: "custom",
						id: `archive-patch-${idSuffix}`,
						parentId: manager.getLeafId(),
						timestamp: new Date().toISOString(),
						customType: "entry_patch",
						data: { patches: [{ entryId: id, entry: { preserveData } }] },
					});
					expect(snapcompact.getPreservedArchive(getCompaction(manager, id).preserveData)?.text).toContain(text);
					return tokens();
				};
				const large = await revise(
					"long",
					"A longer adopted source counts distinct words and sentences. ".repeat(650),
				);
				const small = await revise("short", "One short archive.");
				expect(large).toBeLessThan(STALE_TOKENS);
				expect(small).toBeGreaterThan(0);
				expect(large).toBeGreaterThan(small + 500);
			}, 60_000);

			it("censuses the archive variant, token stamp and image removal through the real in-place writers", async () => {
				await using resources = new AsyncDisposableStack();
				const fixture = await openFixture(backend, resources);
				const id = seedCompaction(fixture.manager);
				fixture.manager.appendMessage({
					role: "user",
					content: [
						{ type: "text", text: "Keep this caption." },
						{ type: "image", mimeType: "image/png", data: PIXEL },
					],
					timestamp: Date.now(),
				});
				await fixture.manager.ensureOnDisk();
				await fixture.manager.flush();
				const writes: ObservedWrite[] = [];
				const stop = observe(writes);
				resources.defer(stop);
				const control = getCompaction(fixture.manager, id);
				expect(() =>
					compactionSummaryEntry.noteInPlaceWrite(control, {
						...control,
						shortSummary: "Unclassified census control.",
					}),
				).toThrow(/Unclassified in-place write to compaction\.shortSummary/);
				expect(writes).toEqual([]);
				const reader = await startReader(fixture.manager, resources);
				expect(await reader.prompt("Produce a persisted archive variant.")).toContain(OLD_REPLY);
				await fixture.manager.patchEntries([{ entryId: id, entry: { tokensAfter: 57 } }]);
				expect((await reader.session.dropImages()).removed).toBe(1);
				expect(getCompaction(fixture.manager, id).tokensAfter).toBe(57);
				expect(
					writes.some(
						write =>
							write.type === "compaction" && write.path.startsWith("preserveData.snapcompact.withoutThinking"),
					),
				).toBe(true);
				expect(writes).toContainEqual({ type: "compaction", path: "tokensAfter" });
				expect(writes.some(write => write.type === "message" && write.path.startsWith("message.content"))).toBe(
					true,
				);
				expect(unclassified(writes)).toEqual([]);
			}, 60_000);
		});
	}
}

if (process.env.OMP_FORK4B_WRITER_CENSUS === "1") {
	// The same observer can be preloaded ahead of the regression list without registering these cases again.
	const writes: ObservedWrite[] = [];
	const stop = observe(writes);
	afterAll(() => {
		stop();
		if (writes.length === 0)
			throw new Error("UNKNOWN: no in-place writes were observed in the preloaded regression run");
		expect(unclassified(writes)).toEqual([]);
	});
} else {
	registerRows();
}
