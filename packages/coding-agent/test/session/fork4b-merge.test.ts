import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { LEASE_BACKENDS, openLeaseDb, STILL } from "./sql-session-lease-fixture";

const ID = "01a1f100-0000-7000-8000-0000000003c3";
const TIMESTAMP = "2026-12-25T00:00:00.000Z";
const ORIGINAL = "SYNTHETIC_BASE_NOTE_4B";
const UPDATED = "SYNTHETIC_REVOKED_NOTE_REPLACEMENT";
const KEEP_TURN = "SYNTHETIC_UNRELATED_TURN_4B";
const IMAGE = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aG2sAAAAASUVORK5CYII=";
const RECONCILE_FAULT = "EIO: parked reconcile after its first chunk";

function line(entry: object): string {
	return `${JSON.stringify({ timestamp: TIMESTAMP, ...entry })}\n`;
}

function user(id: string, parentId: string | null, content: string): string {
	return line({ type: "message", id, parentId, message: { role: "user", content, timestamp: 1 } });
}

function note(id: string, parentId: string, content: string): string {
	return line({
		type: "custom_message",
		id,
		parentId,
		customType: "fork4b_note",
		content,
		display: true,
		attribution: "agent",
	});
}

function changeNote(body: string, content: string): string {
	return body.replace(`"content":"${ORIGINAL}"`, `"content":${JSON.stringify(content)}`);
}

interface MergeCase {
	name: string;
	left: (body: string, manager: SessionManager) => string | undefined;
	local: (manager: SessionManager) => void;
	landLocalFirst?: boolean;
	check: (observation: { manager: SessionManager; stored: string; request: string; notices: string[] }) => void;
}

function setNote(manager: SessionManager, content: string): void {
	manager.updateEntryBody("n1", entry => {
		if (entry.type !== "custom_message") throw new Error("UNKNOWN: n1 is not the seeded note");
		entry.content = content;
	});
}

function expectNote(stored: string, request: string, content: string): void {
	expect(stored).toContain(`"content":${JSON.stringify(content)}`);
	expect(request).toContain(content);
	expect(request).not.toContain(ORIGINAL);
}

const mainCases: MergeCase[] = [
	{
		name: "keeps the sibling revocation when the journal left is unchanged",
		left: body => body,
		local: manager => setNote(manager, UPDATED),
		check: ({ stored, request }) => expectNote(stored, request, UPDATED),
	},
	{
		name: "merges the left revocation with the sibling's attribution change",
		left: body => changeNote(body, UPDATED),
		local: manager =>
			manager.updateEntryBody("n1", entry => {
				if (entry.type !== "custom_message") throw new Error("UNKNOWN: n1 is not the seeded note");
				entry.attribution = "user";
			}),
		check: ({ manager, stored, request }) => {
			expectNote(stored, request, UPDATED);
			expect(manager.getEntry("n1")).toMatchObject({
				type: "custom_message",
				content: UPDATED,
				attribution: "user",
			});
		},
	},
	{
		name: "takes the left revocation when the sibling edits the same field and keeps its base text",
		left: body => changeNote(body, UPDATED),
		local: manager => setNote(manager, `${ORIGINAL} SIBLING_COMMENT`),
		check: ({ stored, request, notices }) => {
			expectNote(stored, request, UPDATED);
			expect(notices.filter(id => id === "n1")).toEqual(["n1"]);
		},
	},
	{
		name: "keeps the sibling revocation when the left edits the same field and keeps its base text",
		left: body => changeNote(body, `${ORIGINAL} LEFT_COMMENT`),
		local: manager => setNote(manager, UPDATED),
		check: ({ stored, request, notices }) => {
			expectNote(stored, request, UPDATED);
			expect(notices.filter(id => id === "n1")).toEqual(["n1"]);
		},
	},
	{
		name: "withholds the note when both same-field edits keep the base text",
		left: body => changeNote(body, `${ORIGINAL} LEFT_COMMENT`),
		local: manager => setNote(manager, `${ORIGINAL} SIBLING_COMMENT`),
		check: ({ stored, request }) => {
			expect(stored).toContain('"customType":"fork_conflict"');
			expect(stored).toContain(`${ORIGINAL} SIBLING_COMMENT`);
			expect(stored).not.toContain("LEFT_COMMENT");
			expect(request).toMatch(/withheld/i);
			expect(request).not.toContain(ORIGINAL);
		},
	},
	{
		name: "withholds two independent same-field replacements",
		left: body => changeNote(body, UPDATED),
		local: manager => setNote(manager, "SYNTHETIC_SIBLING_REPLACEMENT"),
		check: ({ stored, request }) => {
			expect(stored).toContain('"customType":"fork_conflict"');
			expect(stored).toContain('"content":"SYNTHETIC_SIBLING_REPLACEMENT"');
			expect(stored).not.toContain(UPDATED);
			expect(request).toMatch(/withheld/i);
			expect(request).not.toContain(UPDATED);
			expect(request).not.toContain("SYNTHETIC_SIBLING_REPLACEMENT");
		},
	},
	{
		name: "imports a new note at its left-side effective value",
		left: body =>
			body +
			note("added", "n1", ORIGINAL) +
			line({
				type: "custom",
				customType: "entry_patch",
				id: "patch_added",
				parentId: "added",
				data: { patches: [{ entryId: "added", entry: { content: UPDATED } }] },
			}),
		local: () => {},
		check: ({ manager, stored }) => {
			expect(manager.getEntry("added")).toMatchObject({ type: "custom_message", content: UPDATED });
			const added = Bun.JSONL.parse(stored).find(entry => isRecord(entry) && entry.id === "added");
			expect(added).toMatchObject({ content: UPDATED });
		},
	},
	{
		name: "abandons the live debt when another session replaces its source",
		left: body =>
			body.replace(ID, "01a1f100-0000-7000-8000-0000000004d4") +
			note("replacement", "n1", "SYNTHETIC_REPLACEMENT_JOURNAL"),
		local: () => {},
		check: ({ manager, stored, request }) => {
			expect(stored).toContain(ORIGINAL);
			expect(request).toContain(ORIGINAL);
			expect(manager.getEntry("replacement")).toBeUndefined();
			expect(stored).not.toContain("SYNTHETIC_REPLACEMENT_JOURNAL");
			expect(request).not.toContain("SYNTHETIC_REPLACEMENT_JOURNAL");
		},
	},
	{
		name: "preserves the sibling's accepted note when the source disappears",
		left: () => undefined,
		local: () => {},
		check: ({ stored, request }) => {
			expect(stored).toContain(ORIGINAL);
			expect(request).toContain(ORIGINAL);
		},
	},
	{
		name: "withholds differing copies of the same id when neither existed at leave",
		left: (body, manager) => {
			const inserted = manager
				.getEntries()
				.find(
					entry => entry.type === "message" && entry.message.role === "user" && entry.message.content === "AwB",
				);
			if (!inserted) throw new Error("UNKNOWN: sibling did not create the overlapping entry");
			return body + user(inserted.id, inserted.parentId, "AqB");
		},
		local: manager => {
			manager.appendMessage({ role: "user", content: "AwB", timestamp: 3 });
		},
		check: ({ stored, request }) => {
			expect(stored).toContain('"customType":"fork_conflict"');
			expect(stored).toContain("AwB");
			expect(stored).not.toContain("AqB");
			expect(request).toMatch(/withheld/i);
			expect(request).not.toContain("AwB");
			expect(request).not.toContain("AqB");
		},
	},
	{
		name: "takes the text revocation after a landed sibling body strips the same note's image",
		landLocalFirst: true,
		left: body => body.replace(`"text":"${ORIGINAL}"`, `"text":"${UPDATED}"`),
		local: manager =>
			manager.updateEntryBody("n1", entry => {
				if (entry.type !== "custom_message" || !Array.isArray(entry.content) || entry.content.length !== 2) {
					throw new Error("UNKNOWN: n1 did not hold the text and image");
				}
				entry.content = entry.content.filter(block => block.type !== "image");
			}),
		check: ({ manager, stored, request }) => {
			expect(manager.getEntry("n1")).toMatchObject({ content: [{ type: "text", text: UPDATED }] });
			expect(stored).toContain(`"text":"${UPDATED}"`);
			expect(stored).not.toContain(ORIGINAL);
			expect(request).toContain(UPDATED);
			expect(request).not.toContain(ORIGINAL);
			expect(request).not.toContain(IMAGE);
		},
	},
];

const BASE_ARGUMENT = JSON.stringify({ token: "Q7Z-ABC" });
const toolCases: MergeCase[] = [
	{
		name: "takes removal over an unrelated replacement of the same argument",
		left: body => body.replace(BASE_ARGUMENT, '{"token":"REPLACEMENT_VALUE"}'),
		local: removeArgument,
		check: ({ manager, stored, request, notices }) => {
			checkArguments(manager, stored, request, {});
			expect(notices.filter(id => id === "a1")).toEqual(["a1"]);
		},
	},
	{
		name: "keeps a partial base literal copied to another argument (section 5.6 boundary)",
		left: body => body.replace(BASE_ARGUMENT, '{"hint":"Q7Z"}'),
		local: removeArgument,
		check: ({ manager, stored, request }) => {
			checkArguments(manager, stored, request, { hint: "Q7Z" });
		},
	},
];

function checkArguments(
	manager: SessionManager,
	stored: string,
	request: string,
	expected: Record<string, string>,
): void {
	const held = manager.getEntry("a1");
	const persisted = Bun.JSONL.parse(stored).find(record => isRecord(record) && record.id === "a1");
	const messages: unknown[] = JSON.parse(request);
	const bodies: unknown[] = [
		held?.type === "message" ? held.message : undefined,
		isRecord(persisted) ? persisted.message : undefined,
		messages.find(
			message =>
				isRecord(message) &&
				message.role === "assistant" &&
				Array.isArray(message.content) &&
				message.content.some((block: unknown) => isRecord(block) && block.id === "tool_call_1"),
		),
	];
	for (const body of bodies) {
		if (!isRecord(body) || !Array.isArray(body.content))
			throw new Error("UNKNOWN: the assistant's content was absent");
		const call = body.content.find(
			(block: unknown) => isRecord(block) && block.type === "toolCall" && block.id === "tool_call_1",
		);
		if (!isRecord(call)) throw new Error("UNKNOWN: the assistant's tool call was absent");
		expect(call.arguments).toEqual(expected);
	}
}

function removeArgument(manager: SessionManager): void {
	manager.updateEntryBody("a1", entry => {
		if (entry.type !== "message" || entry.message.role !== "assistant")
			throw new Error("UNKNOWN: a1 is not the assistant reply");
		const call = entry.message.content[0];
		if (call?.type !== "toolCall") throw new Error("UNKNOWN: a1 has no tool call");
		call.arguments = {};
	});
}

function transcript(tool: boolean, image: boolean): string {
	const header = line({ type: "session", version: 3, id: ID, cwd: "/project" });
	const start = header + user("u1", null, KEEP_TURN);
	if (image)
		return (
			start +
			line({
				type: "custom_message",
				id: "n1",
				parentId: "u1",
				customType: "fork4b_note",
				display: true,
				attribution: "agent",
				content: [
					{ type: "text", text: ORIGINAL },
					{ type: "image", mimeType: "image/png", data: IMAGE },
				],
			})
		);
	if (!tool) return start + note("n1", "u1", ORIGINAL);
	return (
		start +
		line({
			type: "message",
			id: "a1",
			parentId: "u1",
			message: {
				role: "assistant",
				timestamp: 2,
				stopReason: "toolUse",
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				content: [{ type: "toolCall", id: "tool_call_1", name: "probe", arguments: { token: "Q7Z-ABC" } }],
			},
		}) +
		line({
			type: "message",
			id: "r1",
			parentId: "a1",
			message: {
				role: "toolResult",
				toolCallId: "tool_call_1",
				toolName: "probe",
				content: [{ type: "text", text: "observed" }],
				isError: false,
				timestamp: 3,
			},
		})
	);
}

function liveSession(manager: SessionManager) {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected the bundled Anthropic model");
	const auth = createInMemoryAuthStorage();
	auth.keys.setRuntime("anthropic", "test-key");
	const mock = createMockModel({ handler: () => ({ content: ["ok"], stopReason: "stop" }) });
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
	return { session, requests: mock.calls };
}

function raceBeforeLeave(
	storage: SessionStorage,
	other: SessionStorage,
	left: string,
	manager: SessionManager,
	testCase: MergeCase,
) {
	const readChunks = storage.readChunks?.bind(storage);
	if (!readChunks) throw new Error("UNKNOWN: journal has no chunked read interface");
	let edited = false;
	let racing = 0;
	let parked = testCase.landLocalFirst ?? false;
	let blockedReads = 0;
	const appendRace = async () => {
		const writer = other.openWriter(left);
		await writer.append(user(`race${racing++}`, null, "other writer"));
		await writer.close();
		await other.drain();
	};
	storage.readChunks = async function* (file: string, ...args: unknown[]) {
		if (file === left && manager.getSessionFile() !== left && !edited) {
			edited = true;
			testCase.local(manager);
			const before = await other.readText(left);
			const after = testCase.left(before, manager);
			if (after === undefined) {
				await other.unlink(left);
				await other.drain();
				expect(await other.exists(left)).toBe(false);
			} else if (after !== before) {
				await other.writeText(left, after);
				await other.drain();
				expect(await other.readText(left)).toBe(after);
			}
		}
		for await (const chunk of Reflect.apply(readChunks, storage, [file, ...args])) {
			yield chunk;
			if (file === left && manager.getSessionFile() !== left && parked && chunk instanceof Uint8Array) {
				blockedReads++;
				throw Object.assign(new Error(RECONCILE_FAULT), { code: "EIO" });
			}
		}
		if (file === left && manager.getSessionFile() === left) await appendRace();
	};
	return {
		appendRace,
		edited: () => edited,
		release: () => {
			parked = false;
		},
		blockedReads: () => blockedReads,
	};
}

for (const { adapter, url } of [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS]) {
	describe.skipIf(!url)(`reconcile whole values on ${adapter}`, () => {
		for (const testCase of [...mainCases, ...toolCases]) {
			it(
				testCase.name,
				async () => {
					using dir = TempDir.createSync("@omp-fork4b-merge-");
					await using db = adapter === "file" ? undefined : await openLeaseDb(adapter, url ?? "");
					const storage = db ? await db.open({ lease: STILL }) : new FileSessionStorage();
					const other: SessionStorage = db ? await db.open({ claims: false }) : new FileSessionStorage();
					const left = db
						? path.join(db.dir.path(), "sessions", "-project-", `2026-12-25T00-00-00-000Z_${ID}.jsonl`)
						: dir.join("session.jsonl");
					await storage.writeText(
						left,
						transcript(toolCases.includes(testCase), testCase.landLocalFirst ?? false),
					);
					await storage.drain();
					const manager = await SessionManager.open(left, path.dirname(left), storage, {
						suppressBreadcrumb: true,
					});
					const { session, requests } = liveSession(manager);
					const race = raceBeforeLeave(storage, other, left, manager, testCase);
					const writeBeforeRelease = async (write: () => Promise<unknown>) => {
						try {
							await write();
						} catch (error) {
							if (!testCase.landLocalFirst || !(error instanceof Error) || error.message !== RECONCILE_FAULT) {
								throw error;
							}
						}
					};
					try {
						if (db) await manager.claimOpenedSession();
						else manager.claimForWriting();
						const notices: string[] = [];
						manager.onForeignEntryPatches(ids => notices.push(...ids));
						await race.appendRace();
						await writeBeforeRelease(() => (db ? session.prompt("Move to a sibling") : manager.rewriteEntries()));
						await writeBeforeRelease(() => manager.rewriteEntries());
						await writeBeforeRelease(() => manager.flush());
						expect(race.edited()).toBe(true);
						const sibling = manager.getSessionFile();
						if (!sibling || sibling === left) throw new Error("UNKNOWN: the manager did not move to a sibling");
						if (testCase.landLocalFirst) {
							expect(race.blockedReads()).toBeGreaterThan(0);
							await other.refresh?.({ paths: [sibling] });
							const intermediate = await other.readText(sibling);
							const storedNote = Bun.JSONL.parse(intermediate).find(
								entry => isRecord(entry) && entry.id === "n1",
							);
							expect(storedNote).toMatchObject({ content: [{ type: "text", text: ORIGINAL }] });
							race.release();
							await manager.rewriteEntries();
						}
						session.agent.replaceMessages(manager.buildSessionContext().messages);
						await session.prompt("Verify the reconcile");
						await manager.flush();
						const request = JSON.stringify(requests.at(-1)?.context.messages);
						expect(request).toContain("Verify the reconcile");
						await other.refresh?.({ paths: [sibling] });
						const stored = await other.readText(sibling);
						expect(stored).toContain(KEEP_TURN);
						testCase.check({ manager, stored, request, notices });
					} finally {
						race.release();
						await session.dispose();
						await manager.close();
						await other.drain();
					}
				},
				60_000,
			);
		}
	});
}
