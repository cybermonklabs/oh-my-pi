import { describe, expect, it } from "bun:test";
import { readdir } from "node:fs/promises";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ImageContent, Message } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { isEntryPatchRecord } from "@oh-my-pi/pi-coding-agent/session/entry-patches";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import * as sessionManager from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { toolResultPruneTargets } from "@oh-my-pi/pi-coding-agent/session/tool-result-prunes";
import { TempDir } from "@oh-my-pi/pi-utils";
import { isEntryPatchData } from "@oh-my-pi/pi-utils/entry-patches";
import { LEASE_BACKENDS, openLeaseDb, STILL } from "./sql-session-lease-fixture";

const PRIVATE = "SYNTHETIC_MAINTENANCE_DISPUTE";
const CONTROL = "SYNTHETIC_MAINTENANCE_CONTROL";
const KEPT = "SYNTHETIC_OTHER_TURN_STAYS";
const ATTEMPT = "SYNTHETIC_CALLBACK_REPLACEMENT";
const ARTIFACT_CONTROL = "SYNTHETIC_ARTIFACT_DIRECTORY_CONTROL";
const LEFT_CONTROL = "SYNTHETIC_ONE_SIDED_CARRIER_CONTROL";
const PIXELS = {
	base: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	left: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
	sibling: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aG2sAAAAASUVORK5CYII=",
};
const model = getBundledModel("anthropic", "claude-sonnet-4-5");
if (!model) throw new Error("UNKNOWN: the bundled Anthropic test model is absent");

const usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistant(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		role: "assistant",
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		timestamp: Date.now(),
		usage,
		stopReason,
		content,
	};
}

function user(content: Extract<Message, { role: "user" }>["content"]): Message {
	return { role: "user", content, timestamp: Date.now() };
}

function image(data: string): ImageContent {
	return { type: "image", mimeType: "image/png", data };
}

function appendToolResult(manager: sessionManager.SessionManager, marker: string): string {
	manager.appendMessage(user(`Inspect ${marker === PRIVATE ? "the first" : "the second"} result.`));
	const toolCallId = `call_${crypto.randomUUID().replaceAll("-", "")}`;
	manager.appendMessage(
		assistant([{ type: "toolCall", id: toolCallId, name: "grep", arguments: { pattern: "example" } }], "toolUse"),
	);
	return manager.appendMessage({
		role: "toolResult",
		toolCallId,
		toolName: "grep",
		content: [{ type: "text", text: `${marker}\n${"match line with many words\n".repeat(800)}` }],
		isError: false,
		useless: true,
		timestamp: Date.now(),
	});
}

const PASSES = ["shake", "elide", "prune", "image strip"] as const;
type Pass = (typeof PASSES)[number];

type Backend = { adapter: "file"; url: string } | (typeof LEASE_BACKENDS)[number];
const BACKENDS: readonly Backend[] = [{ adapter: "file", url: "file" }, ...LEASE_BACKENDS];

interface Fixture {
	seed: sessionManager.SessionManager;
	store: SessionStorage;
	other: SessionStorage;
	read(file: string): Promise<string>;
	open(file: string): Promise<sessionManager.SessionManager>;
}

async function fixture(backend: Backend, resources: AsyncDisposableStack): Promise<Fixture> {
	const dir = resources.adopt(TempDir.createSync("@omp-fork4b-withheld-"), value => value.remove());
	const db =
		backend.adapter === "file" ? undefined : resources.use(await openLeaseDb(backend.adapter, backend.url ?? ""));
	const store: SessionStorage = db ? await db.open({ lease: STILL }) : new FileSessionStorage();
	const other: SessionStorage = db ? await db.open({ claims: false }) : new FileSessionStorage();
	const seed = sessionManager.SessionManager.create(dir.path(), dir.join("sessions"), store, {
		suppressBreadcrumb: true,
	});
	resources.defer(() => seed.close());
	const read = async (file: string): Promise<string> => {
		await other.refresh?.({ paths: [file] });
		const body = await other.readText(file);
		if (!body) throw new Error(`UNKNOWN: no journal read at ${file}`);
		return body;
	};
	const open = async (file: string): Promise<sessionManager.SessionManager> => {
		const manager = await sessionManager.SessionManager.open(file, dir.join("sessions"), store, {
			suppressBreadcrumb: true,
		});
		resources.defer(() => manager.close());
		if (db) await manager.claimOpenedSession();
		else manager.claimForWriting();
		return manager;
	};
	return { seed, store, other, read, open };
}

function needFile(manager: sessionManager.SessionManager): string {
	const file = manager.getSessionFile();
	if (!file) throw new Error("UNKNOWN: session did not publish its journal");
	return file;
}

function record(body: string, id: string): FileEntry {
	const rows = Bun.JSONL.parse(body) as FileEntry[];
	const found = rows.find(row => row.id === id);
	if (!found) throw new Error(`UNKNOWN: journal entry ${id} is absent`);
	return found;
}

async function openWithConflict(
	setup: Fixture,
	target: string,
): Promise<{ manager: sessionManager.SessionManager; file: string; before: string }> {
	await setup.seed.ensureOnDisk();
	await setup.seed.flush();
	const file = needFile(setup.seed);
	const firstBody = await setup.read(file);
	const linePosition = (Bun.JSONL.parse(firstBody) as FileEntry[]).findIndex(row => row.id === target);
	if (linePosition < 0) throw new Error(`UNKNOWN: seed did not write the withheld entry ${target}`);
	const conflictId = crypto.randomUUID();
	const id = setup.seed.appendCustomEntry("fork_conflict", {
		conflictId,
		entryId: target,
		journal: { path: file, sessionId: setup.seed.getSessionId() },
		linePosition,
	});
	await setup.seed.flush();
	await setup.seed.close();
	const before = await setup.read(file);
	expect(record(before, id)).toMatchObject({ customType: "fork_conflict", data: { conflictId, entryId: target } });
	expect(JSON.stringify(record(before, target))).toContain(PRIVATE);
	return { manager: await setup.open(file), file, before };
}

async function liveSession(manager: sessionManager.SessionManager, resources: AsyncDisposableStack, prune = false) {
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
		settings: Settings.isolated({
			"compaction.enabled": false,
			"compaction.dropUseless": prune,
			"retry.enabled": false,
			"features.unexpectedStopDetection": "none",
		}),
		modelRegistry: new ModelRegistry(auth),
	});
	resources.defer(() => session.dispose());
	return { session, mock };
}

function modifiedByRecords(body: string): string[] {
	return (Bun.JSONL.parse(body) as FileEntry[]).flatMap(row => {
		if (!isEntryPatchRecord(row)) return toolResultPruneTargets(row);
		if (!isEntryPatchData(row.data)) throw new Error(`UNKNOWN: invalid entry patch record ${row.id}`);
		return row.data.patches.map(patch => patch.entryId);
	});
}

function projected(manager: sessionManager.SessionManager, id: string): string {
	const entry = manager.getEntry(id);
	if (!entry) throw new Error(`UNKNOWN: manager returned no entry for ${id}`);
	return JSON.stringify(entry);
}

function seedPass(manager: sessionManager.SessionManager, pass: Pass, marker: string): string {
	if (pass === "shake") {
		manager.appendMessage(user("Give a short result."));
		return manager.appendMessage(
			assistant([
				{ type: "thinking", thinking: marker },
				{ type: "text", text: "Result." },
			]),
		);
	}
	if (pass === "image strip") return manager.appendMessage(user([{ type: "text", text: marker }, image(PIXELS.base)]));
	return appendToolResult(manager, marker);
}

for (const backend of BACKENDS) {
	describe.skipIf(!backend.url)(`withheld entry writes on ${backend.adapter}`, () => {
		for (const pass of PASSES) {
			it(`${pass} changes the eligible control and leaves the withheld body and recovery artifacts untouched`, async () => {
				await using resources = new AsyncDisposableStack();
				const setup = await fixture(backend, resources);
				const target = seedPass(setup.seed, pass, PRIVATE);
				const control = seedPass(setup.seed, pass, CONTROL);
				setup.seed.appendMessage(user(pass === "elide" ? `${KEPT}\n${"tail ".repeat(4_000)}` : KEPT));
				const { manager, file, before } = await openWithConflict(setup, target);
				expect(JSON.stringify(record(before, control))).toContain(CONTROL);
				const { session, mock } = await liveSession(manager, resources, pass === "prune");
				const witness = await manager.saveArtifact(ARTIFACT_CONTROL, "witness");
				const artifactsDir = manager.getArtifactsDir();
				if (!witness || !artifactsDir) throw new Error("UNKNOWN: the session did not store the control artifact");
				const witnessPath = await manager.getArtifactPath(witness);
				if (!witnessPath) throw new Error("UNKNOWN: could not resolve the saved control artifact");
				let artifactId: string | undefined;
				let changes: number | undefined;
				switch (pass) {
					case "shake":
						changes = (await session.shake("thinking")).thinkingBlocksDropped;
						break;
					case "elide": {
						const result = await session.shake("elide");
						changes = result.toolResultsDropped;
						artifactId = result.artifactId;
						break;
					}
					case "prune": {
						await session.prompt("Run the per-turn prune pass.");
						const request = mock.calls.at(-1);
						if (!request) throw new Error("UNKNOWN: no prompt ran the per-turn prune pass");
						expect(JSON.stringify(request.context.messages)).toContain("Run the per-turn prune pass.");
						break;
					}
					case "image strip":
						changes = (await session.dropImages()).removed;
				}
				await manager.flush();
				const after = await setup.read(file);
				expect(after).not.toBe(before);
				const artifacts = new Map<string, string>();
				for (const entry of await readdir(artifactsDir, { withFileTypes: true, recursive: true })) {
					if (!entry.isFile()) continue;
					const full = path.join(entry.parentPath, entry.name);
					artifacts.set(full, await Bun.file(full).text());
				}
				expect(artifacts.get(witnessPath)).toBe(ARTIFACT_CONTROL);
				if (pass === "elide") {
					if (!artifactId) throw new Error("UNKNOWN: elide produced no recovery artifact");
					const recoveryPath = await manager.getArtifactPath(artifactId);
					if (!recoveryPath) throw new Error("UNKNOWN: elide's recovery artifact did not resolve");
					expect(artifacts.get(recoveryPath)).toContain(CONTROL);
				}
				for (const content of artifacts.values()) {
					expect(content).not.toContain(PRIVATE);
					expect(content).not.toMatch(/withheld/i);
				}
				if (pass !== "prune") expect(changes).toBe(1);
				const controlAfter = JSON.stringify(record(after, control));
				if (pass === "shake") expect(controlAfter).not.toContain(CONTROL);
				if (pass === "image strip")
					expect(record(after, control)).toMatchObject({
						message: { content: [{ type: "text", text: CONTROL }] },
					});
				if (pass === "prune" || pass === "elide") {
					expect(modifiedByRecords(after)).toContain(control);
					expect(projected(manager, control)).not.toContain(CONTROL);
				}
				expect(record(after, target)).toEqual(record(before, target));
				expect(modifiedByRecords(after)).not.toContain(target);
				expect(projected(manager, target)).toMatch(/withheld/i);
				expect(projected(manager, target)).not.toContain(PRIVATE);
			}, 60_000);
		}

		for (const method of ["updateEntryBody", "patchEntriesWith"] as const) {
			it(`${method} exposes the projected entry to the callback and refuses its write`, async () => {
				await using resources = new AsyncDisposableStack();
				const setup = await fixture(backend, resources);
				setup.seed.appendMessage(user(KEPT));
				const target = setup.seed.appendCustomMessageEntry("probe", PRIVATE, true, undefined);
				const control = setup.seed.appendCustomMessageEntry("probe", CONTROL, true, undefined);
				const { manager, file, before } = await openWithConflict(setup, target);
				const observed: string[] = [];
				const write = async (id: string): Promise<void> => {
					if (method === "updateEntryBody") {
						manager.updateEntryBody(id, entry => {
							observed.push(JSON.stringify(entry));
							Object.assign(entry, { content: ATTEMPT });
						});
						await manager.rewriteEntries();
					} else {
						await manager.patchEntriesWith(() => {
							observed.push(projected(manager, id));
							return [{ entryId: id, entry: { content: ATTEMPT } }];
						});
					}
				};
				await write(control);
				expect(observed[0]).toContain(CONTROL);
				expect(projected(manager, control)).toContain(ATTEMPT);
				const afterControl = await setup.read(file);
				expect(afterControl).not.toBe(before);
				expect(afterControl).toContain(ATTEMPT);
				const refusal: unknown = await write(target).then(
					() => undefined,
					(error: unknown) => error,
				);
				await manager.flush();
				if (observed.length !== 2) throw new Error(`UNKNOWN: ${method} did not run both callbacks`);
				expect(observed[1]).toMatch(/withheld/i);
				expect(observed[1]).not.toContain(PRIVATE);
				// Resolve the error after exercising the callbacks so the probe still loads on the base revision.
				const writeError: unknown = Reflect.get(sessionManager, "WithheldEntryWriteError");
				if (typeof writeError !== "function") throw new Error("UNKNOWN: the typed withheld write error was absent");
				expect(refusal instanceof Error ? refusal.constructor : undefined).toBe(writeError);
				expect(refusal).toBeInstanceOf(Error);
				expect(await setup.read(file)).toBe(afterControl);
				expect(projected(manager, target)).toMatch(/withheld/i);
				expect(projected(manager, target)).not.toContain(ATTEMPT);
			}, 60_000);
		}
	});
}

const CARRIERS = ["image", "Anthropic opaque tool change", "OpenAI remote replay", "encrypted thinking"] as const;
type Carrier = (typeof CARRIERS)[number];
type Side = keyof typeof PIXELS;
type Body = { message: Message } | { preserveData: Record<string, unknown> };

function bodyFor(carrier: Carrier, side: Side, timestamp: number): { fields: Body; marker: string } {
	const marker = `SYNTHETIC_${side.toUpperCase()}_CARRIER`;
	if (carrier === "image") {
		return { fields: { message: { role: "user", content: [image(PIXELS[side])], timestamp } }, marker: PIXELS[side] };
	}
	if (carrier === "encrypted thinking") {
		return {
			fields: {
				message: {
					...assistant([
						{ type: "redactedThinking", data: marker },
						{ type: "text", text: "Visible reply." },
					]),
					timestamp,
				},
			},
			marker,
		};
	}
	if (carrier === "Anthropic opaque tool change") {
		return {
			fields: {
				preserveData: {
					anthropicCompaction: {
						provider: "anthropic",
						content: "Native compaction summary.",
						signature: "synthetic-signature",
						toolChanges: [
							{
								type: "tool_addition",
								tool: { type: "tool_reference", name: "search" },
								opaque: {
									before: side === "left" ? marker : "carrier-state-before",
									after: side === "sibling" ? marker : "carrier-state-after",
								},
							},
						],
					},
				},
			},
			marker: side === "base" ? "carrier-state-before" : marker,
		};
	}
	const state = { type: "compaction", encrypted_content: side === "sibling" ? marker : "base-state" };
	return {
		fields: {
			preserveData: {
				openaiRemoteCompaction: {
					provider: "openai",
					replacementHistory: [
						{
							type: "message",
							role: "user",
							content: [{ type: "input_text", text: side === "left" ? marker : "base replay request" }],
						},
						state,
					],
					compactionItem: state,
				},
			},
		},
		marker: side === "base" ? "base replay request" : marker,
	};
}

function replaceInJournal(body: string, id: string, fields: Body | { content: string }): string {
	let rewrites = 0;
	const rewritten = body
		.split("\n")
		.map(raw => {
			if (!raw.trim()) return raw;
			const entry = JSON.parse(raw) as FileEntry;
			if (entry.id !== id) return raw;
			rewrites++;
			return JSON.stringify({ ...entry, ...fields });
		})
		.join("\n");
	if (rewrites !== 1) throw new Error(`UNKNOWN: expected one stored carrier ${id}, found ${rewrites}`);
	return rewritten;
}

for (const backend of BACKENDS) {
	describe.skipIf(!backend.url)(`atomic replay carriers on ${backend.adapter}`, () => {
		for (const carrier of CARRIERS) {
			it(`withholds conflicting ${carrier} changes at a contested leave`, async () => {
				await using resources = new AsyncDisposableStack();
				const setup = await fixture(backend, resources);
				const timestamp = Date.now();
				const initial = bodyFor(carrier, "base", timestamp);
				const left = bodyFor(carrier, "left", timestamp);
				const sibling = bodyFor(carrier, "sibling", timestamp);
				const kept = setup.seed.appendMessage(user(KEPT));
				const target =
					"message" in initial.fields
						? setup.seed.appendMessage(initial.fields.message)
						: setup.seed.appendCompaction("Native compaction summary.", undefined, kept, 1_000, initial.fields);
				setup.seed.appendMessage(assistant([{ type: "text", text: "After the carrier." }]));
				const control = setup.seed.appendCustomMessageEntry("probe", CONTROL, true);
				await setup.seed.flush();
				const source = needFile(setup.seed);
				await setup.seed.close();
				const readSource = await setup.read(source);
				expect(JSON.stringify(record(readSource, target))).toContain(initial.marker);
				expect(record(readSource, control)).toMatchObject({ content: CONTROL });
				const manager = await setup.open(source);
				const { session, mock } = await liveSession(manager, resources);
				const readChunks = setup.store.readChunks?.bind(setup.store);
				if (!readChunks) throw new Error("UNKNOWN: storage has no chunked journal reader");
				let races = 0;
				let edited = false;
				const appendRace = async () => {
					const writer = setup.other.openWriter(source);
					await writer.append(
						`${JSON.stringify({
							type: "message",
							id: `race_${races++}`,
							parentId: null,
							timestamp: new Date().toISOString(),
							message: user("Another writer appended."),
						})}\n`,
					);
					await writer.close();
					await setup.other.drain();
				};
				const originalRead = setup.store.readChunks;
				resources.defer(() => {
					setup.store.readChunks = originalRead;
				});
				setup.store.readChunks = async function* (file: string, ...options: unknown[]) {
					if (file === source && manager.getSessionFile() !== source && !edited) {
						edited = true;
						manager.updateEntryBody(target, entry => Object.assign(entry, sibling.fields));
						expect(projected(manager, target)).toContain(sibling.marker);
						const competing = replaceInJournal(await setup.read(source), target, left.fields);
						const rewritten = replaceInJournal(competing, control, { content: LEFT_CONTROL });
						await setup.other.writeText(source, rewritten);
						await setup.other.drain();
						expect(await setup.read(source)).toBe(rewritten);
					}
					yield* Reflect.apply(readChunks, setup.store, [file, ...options]);
					if (file === source && manager.getSessionFile() === source) await appendRace();
				};
				await appendRace();
				if (backend.adapter === "file") await manager.rewriteEntries();
				else await session.prompt("Move after the competing writer appended.");
				await manager.rewriteEntries();
				await manager.flush();
				const adopted = needFile(manager);
				if (!edited || adopted === source)
					throw new Error("UNKNOWN: the two edits did not reach a contested leave");
				expect(JSON.stringify(record(await setup.read(source), target))).toContain(left.marker);
				const after = await setup.read(adopted);
				expect(JSON.stringify(record(after, target))).toContain(sibling.marker);
				expect(record(after, control)).toMatchObject({ content: LEFT_CONTROL });
				const conflicts = (Bun.JSONL.parse(after) as FileEntry[]).filter(
					row => row.type === "custom" && row.customType === "fork_conflict",
				);
				const entry = projected(manager, target);
				session.agent.replaceMessages(manager.buildSessionContext().messages);
				await session.prompt("Read the reconciled branch.");
				const last = mock.calls.at(-1);
				if (!last) throw new Error("UNKNOWN: no request read the reconciled branch");
				const request = JSON.stringify(last.context.messages);
				expect(request).toContain("Read the reconciled branch.");
				expect(request).toContain(KEPT);
				expect(request).toContain(LEFT_CONTROL);
				expect(conflicts).toContainEqual(
					expect.objectContaining({ data: expect.objectContaining({ entryId: target }) }),
				);
				expect(entry).toMatch(/withheld/i);
				for (const marker of [left.marker, sibling.marker]) {
					expect(entry).not.toContain(marker);
					expect(request).not.toContain(marker);
				}
			}, 60_000);
		}
	});
}
