/**
 * Where the cut leaves an entry: a patch record goes to the store wherever it
 * lies, the new model's context after a switch to another provider reads no
 * cold message, a fit check that only measures another model's context moves
 * no cut, and the request an `experimental-context-rollover` compaction's
 * context recovers from before its kept entries stays whole.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model, UserMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { isSuccessfulCheckpointEntry } from "@oh-my-pi/pi-coding-agent/session/checkpoint-entries";
import * as coldEntries from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import { convertToColdEntry, isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import {
	belongsCold,
	coldBoundary,
	coldCutPathIndex,
	readCompactions,
} from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import * as coldEntryPolicy from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { ColdEntryStore } from "@oh-my-pi/pi-coding-agent/session/cold-entry-store";
import { isColdMessage } from "@oh-my-pi/pi-coding-agent/session/cold-message";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import {
	CURRENT_SESSION_VERSION,
	type CustomMessageEntry,
	type SessionEntry,
	type SessionHeader,
	TODO_HUD_STATE_CUSTOM_TYPE,
	type WritableEntry,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionMaintenance, type SessionMaintenanceHost } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";

/** Larger than any value an entry before the cut keeps in memory. */
const BODY = "x".repeat(4096);
const TIMESTAMP = "2026-01-01T00:00:00.000Z";
/** The custom type of a patch record. */
const ENTRY_PATCH_TYPE = "entry_patch";

function bundled(provider: "openai" | "anthropic", modelId: string): Model {
	const model = getBundledModel(provider, modelId);
	if (!model) throw new Error(`Expected bundled ${provider}/${modelId}`);
	return model;
}

const gpt = bundled("openai", "gpt-5.4");
const claude = bundled("anthropic", "claude-sonnet-4-5");

function assistant(text: string, model: Model = claude): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 2,
	};
}

function user(text: string) {
	return { role: "user" as const, content: text, timestamp: 1 };
}

function message(id: string, parentId: string | null, body: object): object {
	return { type: "message", id, parentId, timestamp: TIMESTAMP, message: body };
}

function compaction(id: string, parentId: string, firstKeptEntryId: string, extra?: object): object {
	return {
		type: "compaction",
		id,
		parentId,
		timestamp: TIMESTAMP,
		summary: `${id} ${BODY}`,
		firstKeptEntryId,
		tokensBefore: 1000,
		...extra,
	};
}

function todoCall(id: string, parentId: string, callId: string): object {
	return message(id, parentId, {
		...assistant(""),
		content: [{ type: "toolCall", id: callId, name: "todo", arguments: { op: "replace" } }],
	});
}

function todoResultMessage(callId: string, task: string) {
	return {
		role: "toolResult" as const,
		toolCallId: callId,
		toolName: "todo",
		content: [{ type: "text" as const, text: `${task} ${BODY}` }],
		details: { op: "replace", phases: [{ name: "Work", tasks: [{ content: task, status: "pending" }] }] },
		isError: false,
		timestamp: 3,
	};
}

function todoResult(id: string, parentId: string, callId: string, task: string): object {
	return message(id, parentId, todoResultMessage(callId, task));
}

/** Two to-do snapshots before a local compaction's cut, the newer kept whole, and a turn after the compaction. */
function todoSession(): object[] {
	return [
		message("u0", null, user(`u0 ${BODY}`)),
		todoCall("a0", "u0", "call-0"),
		todoResult("t0", "a0", "call-0", "first list"),
		todoCall("a1", "t0", "call-1"),
		todoResult("t1", "a1", "call-1", "second list"),
		message("k0", "t1", assistant(`k0 ${BODY}`)),
		compaction("c1", "k0", "k0"),
		message("a2", "c1", assistant(`a2 ${BODY}`)),
	];
}

/** The entries `manager` holds whole that the full cold boundary for its leaf puts in the store. */
function wholeButCold(manager: SessionManager): string[] {
	const entries = manager.getEntries();
	const boundary = coldBoundary(entries, manager.getBranchView(), undefined);
	return entries.filter((entry, index) => belongsCold(boundary, index) && !isColdEntry(entry)).map(entry => entry.id);
}

/** The entries `manager` holds cold that the full cold boundary for its leaf keeps whole. */
function coldButWhole(manager: SessionManager): string[] {
	const entries = manager.getEntries();
	const boundary = coldBoundary(entries, manager.getBranchView(), undefined);
	return entries.filter((entry, index) => !belongsCold(boundary, index) && isColdEntry(entry)).map(entry => entry.id);
}

/**
 * GPT turns behind a local compaction `c1` (keeping `u1`), then an OpenAI
 * remote compaction `c2` (keeping `a2`) that only GPT replays: GPT's cut is
 * `a2`, and another provider's context starts at `c1`'s kept `u1`.
 */
function remoteCompactedSession(): object[] {
	return [
		message("u0", null, user(`u0 ${BODY}`)),
		message("a0", "u0", assistant(`a0 ${BODY}`, gpt)),
		message("u1", "a0", user(`u1 ${BODY}`)),
		compaction("c1", "u1", "u1"),
		message("a1", "c1", assistant(`a1 ${BODY}`, gpt)),
		message("u2", "a1", user(`u2 ${BODY}`)),
		message("a2", "u2", assistant(`a2 ${BODY}`, gpt)),
		compaction("c2", "a2", "a2", {
			method: "remote",
			preserveData: {
				openaiRemoteCompaction: {
					provider: gpt.provider,
					replacementHistory: [
						{ type: "message", role: "user", content: [{ type: "input_text", text: "retained request" }] },
					],
				},
			},
		}),
		message("u3", "c2", user("after the remote compaction")),
		message("a3", "u3", assistant("reply", gpt)),
	];
}

/** Write `entries` after a header; the session id is the directory's name. */
async function writeSession(dir: string, entries: object[]): Promise<string> {
	const file = path.join(dir, "session.jsonl");
	const header: SessionHeader = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: path.basename(dir),
		timestamp: TIMESTAMP,
		cwd: dir,
	};
	await Bun.write(file, [header, ...entries].map(entry => `${JSON.stringify(entry)}\n`).join(""));
	return file;
}

function open(file: string): Promise<SessionManager> {
	return SessionManager.open(file, undefined, new FileSessionStorage(), { suppressBreadcrumb: true });
}

function entryOf(manager: SessionManager, id: string) {
	const found = manager.getEntry(id);
	if (!found) throw new Error(`missing entry ${id}`);
	return found;
}

/** The cold messages a built context holds, each as its position and role. */
function coldMessages(messages: readonly { role: string }[]): string[] {
	return messages.flatMap((found, index) => (isColdMessage(found) ? [`${index}:${found.role}`] : []));
}

/** A custom message `x0` before the cut at `k0` whose fields are all small, so its record has nothing to store. */
function smallNoteSession(): object[] {
	return [
		message("u0", null, user(`u0 ${BODY}`)),
		{
			type: "custom_message",
			id: "x0",
			parentId: "u0",
			timestamp: TIMESTAMP,
			customType: "test.note",
			content: "x0 small",
			display: false,
		},
		message("k0", "x0", assistant(`k0 ${BODY}`)),
		compaction("c1", "k0", "k0"),
		message("a1", "c1", assistant(`a1 ${BODY}`)),
	];
}

/** A text block whose JSON cannot be written (its `toJSON` throws), too large to be kept in memory beside a record. */
function unwritable(text: string) {
	return {
		type: "text" as const,
		text,
		toJSON: () => {
			throw new Error("no JSON for this value");
		},
	};
}

describe("what the cut leaves whole", () => {
	const cleanups: Array<() => Promise<void>> = [];

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});

	// An elide pass followed by a compaction must not keep every patched body in memory through the record.
	it("sends a patch record that lies after the cut to the store, live and after a resume", async () => {
		using dir = TempDir.createSync("@omp-cold-boundary-");
		const rest = "r".repeat(16_000);
		const lines: object[] = [message("u0", null, user("start"))];
		const patches: object[] = [];
		let parentId = "u0";
		for (let index = 0; index < 12; index++) {
			lines.push(message(`a${index}`, parentId, assistant(`a${index} ${rest} ${rest}`)));
			patches.push({
				entryId: `a${index}`,
				message: { content: [{ type: "text", text: `a${index} [elided] ${rest}` }], elidedOutputTokens: 5 },
			});
			parentId = `a${index}`;
		}
		const data = { patches };
		lines.push({
			type: "custom",
			id: "p1",
			parentId,
			timestamp: TIMESTAMP,
			customType: ENTRY_PATCH_TYPE,
			data,
		});
		const file = await writeSession(dir.path(), lines);

		const manager = await open(file);
		// The compaction keeps the entry just before the record, so the record lies after the cut.
		manager.appendCompaction(`summary ${BODY}`, undefined, "a11", 1000);
		manager.appendMessage(assistant(`after ${BODY}`));
		manager.buildSessionContext();
		expect(isColdEntry(entryOf(manager, "p1"))).toBe(true);
		expect(isColdEntry(entryOf(manager, "a11"))).toBe(false);
		await manager.flush();
		await manager.close();

		const resumed = await open(file);
		cleanups.push(() => resumed.close());
		const record = entryOf(resumed, "p1");
		expect(isColdEntry(record)).toBe(true);
		expect(record.type === "custom" ? JSON.parse(JSON.stringify(record.data)) : undefined).toEqual(data);
	});

	// After /model to another provider, every request would read and parse those records again.
	it("leaves no cold message in the context of a model switched to after an OpenAI remote compaction", async () => {
		using dir = TempDir.createSync("@omp-cold-boundary-");
		const file = await writeSession(dir.path(), remoteCompactedSession());
		const manager = await open(file);
		cleanups.push(() => manager.close());
		expect(coldMessages(manager.buildSessionContext({ model: gpt }).messages)).toEqual([]);

		// The switch rebuilds the context for the new model before it records the model change.
		const switched = manager.buildSessionContext({ model: claude }).messages;
		expect(switched.map(found => found.role)).toEqual([
			"compactionSummary",
			"user",
			"assistant",
			"user",
			"assistant",
			"user",
			"assistant",
		]);
		expect(coldMessages(switched)).toEqual([]);

		manager.appendModelChange(`${claude.provider}/${claude.id}`);
		manager.buildSessionContext({ transcript: true });
		expect(coldMessages(manager.buildSessionContext({ model: claude }).messages)).toEqual([]);
	});

	// A fallback fit check on a session that stays on its model must not bring the history behind the remote compaction back into memory.
	it("keeps the entries before the active model's cut cold after a fit check measures a model that reads an earlier compaction", async () => {
		using dir = TempDir.createSync("@omp-cold-boundary-");
		const manager = await open(await writeSession(dir.path(), remoteCompactedSession()));
		cleanups.push(() => manager.close());
		manager.buildSessionContext({ model: gpt });
		const behindRemote = ["u1", "c1", "a1", "u2"];
		expect(behindRemote.filter(id => !isColdEntry(entryOf(manager, id)))).toEqual([]);

		const authStorage = await AuthStorage.create(":memory:");
		cleanups.push(async () => authStorage.close());
		const agent = new Agent({
			initialState: {
				model: gpt,
				systemPrompt: ["Test"],
				tools: [],
				messages: manager.buildSessionContext({ model: gpt }).messages,
			},
			convertToLlm,
		});
		const settings = Settings.isolated({ "compaction.enabled": false, "retry.enabled": false });
		const session = new AgentSession({
			agent,
			sessionManager: manager,
			settings,
			modelRegistry: new ModelRegistry(authStorage),
		});
		cleanups.push(async () => session.dispose());
		// The session's own maintenance builds the candidate's context through the same session method.
		const host = {
			agent,
			settings,
			model: () => gpt,
			messages: () => agent.state.messages,
			nonMessageTokenSource: () => ({}),
			sessionManager: manager,
			buildDisplaySessionContext: (model?: Model, options?: { measureOnly?: boolean }) =>
				session.buildDisplaySessionContext(model, options),
			getContextUsage: () => undefined,
		} as unknown as SessionMaintenanceHost;
		const hydrationsBefore = manager.coldStoreStats().hydrations;

		expect(new SessionMaintenance(host).contextFitsModel(claude)).toBe(true);
		expect(behindRemote.filter(id => !isColdEntry(entryOf(manager, id)))).toEqual([]);
		expect(manager.coldStoreStats().hydrations).toBe(hydrationsBefore);
		expect(coldMessages(manager.buildSessionContext({ model: gpt }).messages)).toEqual([]);
	});

	// A /resume or /move that fails and rolls back keeps the agent's context; its next rebuild or
	// prune pass must not leave that context's older messages to be read back on every request.
	it("keeps whole the entries a model's context holds after a rollback restores the session's state", async () => {
		using dir = TempDir.createSync("@omp-cold-boundary-");
		const manager = await open(await writeSession(dir.path(), remoteCompactedSession()));
		cleanups.push(() => manager.close());
		// Claude cannot replay GPT's remote compaction `c2`: its context starts at `c1`'s kept `u1`.
		const behindRemote = ["u1", "c1", "a1", "u2"];
		expect(coldMessages(manager.buildSessionContext({ model: claude }).messages)).toEqual([]);
		expect(behindRemote.filter(id => isColdEntry(entryOf(manager, id)))).toEqual([]);

		manager.restoreState(manager.captureState());
		manager.buildSessionContext();
		expect(behindRemote.filter(id => isColdEntry(entryOf(manager, id)))).toEqual([]);
		manager.recoolEntries();
		expect(behindRemote.filter(id => isColdEntry(entryOf(manager, id)))).toEqual([]);
	});

	// After a switch to another provider whose first rebuild hit a transient read failure, every
	// later request would read the older messages of the new model's context back from the store.
	it("makes the new model's entries whole at the next build after a build that failed to read one", async () => {
		using dir = TempDir.createSync("@omp-cold-boundary-");
		const manager = await open(await writeSession(dir.path(), remoteCompactedSession()));
		cleanups.push(() => manager.close());
		manager.buildSessionContext({ model: gpt });
		const behindRemote = ["u1", "c1", "a1", "u2"];
		expect(behindRemote.filter(id => !isColdEntry(entryOf(manager, id)))).toEqual([]);

		vi.spyOn(ColdEntryStore.prototype, "parse").mockImplementationOnce(() => {
			throw new Error("EIO: i/o error, read");
		});
		expect(() => manager.buildSessionContext({ model: claude })).toThrow("EIO");
		vi.restoreAllMocks();

		expect(coldMessages(manager.buildSessionContext({ model: claude }).messages)).toEqual([]);
		expect(behindRemote.filter(id => isColdEntry(entryOf(manager, id)))).toEqual([]);
	});

	// A notes-backed rollover re-reads that request on every turn while it is cold.
	it("keeps whole the request a context-rollover compaction recovers from before its kept entries, live and after a resume", async () => {
		using dir = TempDir.createSync("@omp-cold-boundary-");
		const file = await writeSession(dir.path(), [
			message("u0", null, user(`u0 the request ${BODY}`)),
			message("a0", "u0", assistant(`a0 ${BODY}`)),
			message("a1", "a0", assistant(`a1 ${BODY}`)),
		]);
		const rollover = { details: { kind: "experimental-context-rollover" } };
		const expectedRoles = ["compactionSummary", "user", "assistant", "assistant"] as const;

		const manager = await open(file);
		manager.appendCompaction(`summary ${BODY}`, undefined, "a1", 1000, rollover);
		manager.appendMessage(assistant(`a2 ${BODY}`));
		const live = manager.buildSessionContext().messages;
		expect(live.map(found => found.role)).toEqual([...expectedRoles]);
		expect(coldMessages(live)).toEqual([]);
		expect(isColdEntry(entryOf(manager, "a0"))).toBe(true);
		await manager.flush();
		await manager.close();

		const resumed = await open(file);
		cleanups.push(() => resumed.close());
		const context = resumed.buildSessionContext().messages;
		expect(context.map(found => found.role)).toEqual([...expectedRoles]);
		expect(coldMessages(context)).toEqual([]);
		expect(isColdEntry(entryOf(resumed, "a0"))).toBe(true);
	});

	it("keeps whole each interjection a context-rollover compaction replays with that request, live and after a resume", async () => {
		using dir = TempDir.createSync("@omp-cold-boundary-");
		const file = await writeSession(dir.path(), [
			message("u0", null, user(`u0 an older request ${BODY}`)),
			message("u1", "u0", user(`u1 the request ${BODY}`)),
			message("a1", "u1", assistant(`a1 ${BODY}`)),
			message("s1", "a1", { ...user(`s1 leave the tests out ${BODY}`), steering: true }),
			message("a2", "s1", assistant(`a2 ${BODY}`)),
			message("s2", "a2", { ...user(`s2 and the docs ${BODY}`), steering: true }),
			message("a3", "s2", assistant(`a3 ${BODY}`)),
		]);
		const ids = ["u0", "u1", "a1", "s1", "a2", "s2", "a3", "a4"];
		const expectReplayed = (manager: SessionManager): void => {
			manager.buildSessionContext();
			const readsBefore = manager.coldStoreStats().materializations;
			const context = manager.buildSessionContext().messages;
			expect(context.slice(1).map(found => ids.find(id => JSON.stringify(found).includes(`${id} `)))).toEqual([
				"u1",
				"s1",
				"s2",
				"a3",
				"a4",
			]);
			expect(coldMessages(context)).toEqual([]);
			expect(manager.coldStoreStats().materializations).toBe(readsBefore);
			// The resumed session numbers its new reply itself, so only the seeded entries have these ids.
			expect(ids.filter(id => id !== "a4" && isColdEntry(entryOf(manager, id)))).toEqual(["u0", "a1", "a2"]);
		};

		const manager = await open(file);
		manager.appendCompaction(`summary ${BODY}`, undefined, "a3", 1000, {
			details: { kind: "experimental-context-rollover" },
		});
		manager.appendMessage(assistant(`a4 ${BODY}`));
		expectReplayed(manager);
		await manager.flush();
		await manager.close();

		const resumed = await open(file);
		cleanups.push(() => resumed.close());
		expectReplayed(resumed);
	});

	// A build that does not know a kind of entry cannot know who reads its fields back.
	it("keeps whole an entry of a kind the policy does not name", async () => {
		using dir = TempDir.createSync("@omp-cold-boundary-");
		const entry = (id: string, parentId: string, fields: object) => ({
			id,
			parentId,
			timestamp: TIMESTAMP,
			...fields,
		});
		const manager = await open(
			await writeSession(dir.path(), [
				message("u0", null, user(`u0 ${BODY}`)),
				entry("n1", "u0", { type: "from_a_newer_build", text: BODY }),
				entry("n2", "n1", { type: "model_preset", preset: BODY }),
				entry("n3", "n2", { type: "custom", customType: "committed-head", data: { systemPrompt: [BODY] } }),
				entry("n4", "n3", { type: "custom", customType: "shake-delta-v1", data: { at: 1, ops: [], note: BODY } }),
				message("k0", "n4", assistant(`k0 ${BODY}`)),
				compaction("c1", "k0", "k0"),
			]),
		);
		cleanups.push(() => manager.close());
		manager.buildSessionContext();
		expect(["u0", "n1", "n2", "n3", "n4"].filter(id => isColdEntry(entryOf(manager, id)))).toEqual(["u0"]);
	});

	// The walk that finds a rollover's request passes over the turn's async-result deliveries and peer
	// IRC messages; reading their records back on every context build costs a parse each per turn.
	it("finds a context-rollover compaction's request past cold custom messages without reading them", async () => {
		using dir = TempDir.createSync("@omp-cold-boundary-");
		const customMessage = (id: string, parentId: string | null, customType: string, details: object) => ({
			type: "custom_message",
			id,
			parentId,
			timestamp: TIMESTAMP,
			customType,
			content: `${id} ${BODY}`,
			display: true,
			details,
			attribution: "agent",
		});
		// The parent's IRC message is the request; ten deliveries and peer messages follow it, more than the
		// record cache keeps.
		const entries: object[] = [
			customMessage("p0", null, "irc:incoming", { from: "0-Main", message: `p0 ${BODY}`, fromParent: true }),
		];
		let parentId = "p0";
		for (let index = 0; index < 10; index++) {
			const id = `x${index}`;
			entries.push(
				index % 2 === 0
					? customMessage(id, parentId, "async-result", { job: id, output: `${id} ${BODY}` })
					: customMessage(id, parentId, "irc:incoming", { from: "0-Peer", message: `${id} ${BODY}` }),
			);
			parentId = id;
		}
		entries.push(
			message("k0", parentId, assistant(`k0 ${BODY}`)),
			compaction("c1", "k0", "k0", { details: { kind: "experimental-context-rollover" } }),
			message("a1", "c1", assistant(`a1 ${BODY}`)),
		);
		const manager = await open(await writeSession(dir.path(), entries));
		cleanups.push(() => manager.close());
		expect(isColdEntry(entryOf(manager, "x0"))).toBe(true);
		expect(isColdEntry(entryOf(manager, "x1"))).toBe(true);
		const readsBefore = manager.coldStoreStats().materializations;

		for (let build = 0; build < 3; build++) {
			const context = manager.buildSessionContext().messages;
			expect(context.map(found => found.role)).toEqual(["compactionSummary", "custom", "assistant", "assistant"]);
			expect(JSON.stringify(context[1])).toContain("p0 ");
		}
		expect(manager.coldStoreStats().materializations).toBe(readsBefore);
	});

	// The cut keeps the newest valid to-do snapshot whole; one an in-place change makes invalid must give way to the
	// one before it, or the to-do list's restore reads that one back from the store.
	it("keeps whole the to-do snapshot before one that updateEntryBody makes invalid", async () => {
		using dir = TempDir.createSync("@omp-cold-boundary-");
		const manager = await open(await writeSession(dir.path(), todoSession()));
		cleanups.push(() => manager.close());
		expect({ t0: isColdEntry(entryOf(manager, "t0")), t1: isColdEntry(entryOf(manager, "t1")) }).toEqual({
			t0: true,
			t1: false,
		});

		manager.updateEntryBody("t1", entry => {
			if (entry.type === "message" && entry.message.role === "toolResult") entry.message.isError = true;
		});
		manager.buildSessionContext({ model: claude });
		expect({ t0: isColdEntry(entryOf(manager, "t0")), t1: isColdEntry(entryOf(manager, "t1")) }).toEqual({
			t0: false,
			t1: true,
		});
	});

	it("gives the cut a scan gives after a patch changes a compaction's preserved data", async () => {
		using dir = TempDir.createSync("@omp-cold-boundary-");
		const manager = await open(await writeSession(dir.path(), remoteCompactedSession()));
		cleanups.push(() => manager.close());
		manager.buildSessionContext({ model: gpt });
		expect(manager.getBranchFromCut()[0]?.id).toBe("a2");

		// Another provider's remote compaction: GPT can no longer replay `c2`, so its context starts at `c1`'s kept `u1`.
		await manager.patchEntries([
			{
				entryId: "c2",
				entry: {
					preserveData: {
						openaiRemoteCompaction: { provider: "another-provider", replacementHistory: [] },
					},
				},
			},
		]);
		const branch = manager.getBranchView();
		const scanned = branch.slice(coldCutPathIndex(branch, readCompactions(branch, gpt)));
		expect(scanned[0]?.id).toBe("u1");
		expect(manager.getBranchFromCut().map(entry => entry.id)).toEqual(scanned.map(entry => entry.id));
	});

	// No field a patch can set is an input of the branch facts today; a patch of each, stored or live, must leave the
	// cut and the cold boundary a scan of the branch gives, so a field that becomes an input fails here first.
	describe("after a patch of every field an entry patch can set", () => {
		// Large values, so every patched entry still has a value to store and its place is the boundary's alone.
		const patches = [
			{ entryId: "c1", entry: { warning: "near the window", tokensAfter: 7, preserveData: { archive: "kept" } } },
			{ entryId: "p1", entry: { content: `p1 elided ${BODY}` } },
			{
				entryId: "a0",
				message: {
					retryRecovery: {
						kind: "auto-retry",
						status: "recovered",
						attempt: 1,
						recoveredAt: TIMESTAMP,
						recovery: "plain",
						note: "retried",
					},
					continued: true,
					contextSnapshot: { promptTokens: 10, nonMessageTokens: 2 },
					elidedOutputTokens: 3,
					content: [{ type: "text", text: `a0 elided ${BODY}` }],
				},
			},
			{ entryId: "t1", message: { prunedAt: 5, content: [{ type: "text", text: `[pruned] ${BODY}` }] } },
			{ entryId: "u0", message: { content: `u0 elided ${BODY}` } },
		] as const;

		/** Turns, a to-do snapshot and a skill request before a context rollover's cut, and a turn after it. */
		function patchedSession(withRecord: boolean): object[] {
			return [
				message("u0", null, user(`u0 the request ${BODY}`)),
				todoCall("a0", "u0", "call-1"),
				todoResult("t1", "a0", "call-1", "the list"),
				{
					type: "custom_message",
					id: "p1",
					parentId: "t1",
					timestamp: TIMESTAMP,
					customType: "skill-prompt",
					content: `p1 the skill ${BODY}`,
					display: true,
					attribution: "user",
				},
				message("k0", "p1", assistant(`k0 ${BODY}`)),
				compaction("c1", "k0", "k0", { details: { kind: "experimental-context-rollover" } }),
				message("a1", "c1", assistant(`a1 ${BODY}`)),
				...(withRecord
					? [
							{
								type: "custom",
								id: "r1",
								parentId: "a1",
								timestamp: TIMESTAMP,
								customType: ENTRY_PATCH_TYPE,
								data: { patches },
							},
						]
					: []),
			];
		}

		/** Each entry whose place, cold or whole, differs from what the full boundary for `model` gives. */
		function misplaced(manager: SessionManager, model: Model): string[] {
			const entries = manager.getEntries();
			const boundary = coldBoundary(entries, manager.getBranchView(), model);
			return entries.filter((entry, index) => belongsCold(boundary, index) !== isColdEntry(entry)).map(e => e.id);
		}

		function expectScanAnswers(manager: SessionManager): void {
			manager.buildSessionContext({ model: claude });
			const branch = manager.getBranchView();
			const scanned = branch.slice(coldCutPathIndex(branch, readCompactions(branch, claude)));
			expect(manager.getBranchFromCut().map(entry => entry.id)).toEqual(scanned.map(entry => entry.id));
			expect(misplaced(manager, claude)).toEqual([]);
			manager.recoolEntries();
			expect(misplaced(manager, claude)).toEqual([]);
		}

		it("keeps the scan's answers after a reopen replays them", async () => {
			using dir = TempDir.createSync("@omp-cold-boundary-");
			const manager = await open(await writeSession(dir.path(), patchedSession(true)));
			cleanups.push(() => manager.close());
			expectScanAnswers(manager);
		});

		it("keeps the scan's answers after patchEntries sets them", async () => {
			using dir = TempDir.createSync("@omp-cold-boundary-");
			const manager = await open(await writeSession(dir.path(), patchedSession(false)));
			cleanups.push(() => manager.close());
			manager.buildSessionContext({ model: gpt });
			manager.recoolEntries();
			await manager.patchEntries(patches as never);
			expectScanAnswers(manager);
		});
	});

	// A patch that displaces a kept-whole snapshot must not leave it whole until the next change of the cut.
	it("re-cools the entries a patch displaces from kept-whole before the next context build", async () => {
		using dir = TempDir.createSync("@omp-cold-boundary-");
		const manager = await open(await writeSession(dir.path(), todoSession()));
		cleanups.push(() => manager.close());
		manager.recoolEntries();
		manager.updateEntryBody("t1", entry => {
			if (entry.type === "message" && entry.message.role === "toolResult") entry.message.isError = true;
		});
		manager.recoolEntries();
		expect(isColdEntry(entryOf(manager, "t1"))).toBe(true);
		expect(wholeButCold(manager)).toEqual([]);
	});

	it("keeps a candidate whose record could not be written", async () => {
		using dir = TempDir.createSync("@omp-cold-boundary-");
		const manager = await open(await writeSession(dir.path(), todoSession()));
		cleanups.push(() => manager.close());
		manager.recoolEntries();
		const written = entryOf(manager, "u0");
		if (written.type !== "message" || written.message.role !== "user") throw new Error("Expected the request");
		expect(isColdEntry(written)).toBe(true);
		// A value whose JSON cannot be written (a toJSON that throws), too large to be kept in memory beside the record:
		// the record cannot be made, so the entry stays whole.
		const unwritable = {
			type: "text" as const,
			text: `u0 unwritable ${BODY}`,
			toJSON: () => {
				throw new Error("no JSON for this value");
			},
		};
		(written.message as UserMessage).content = [unwritable];
		manager.recoolEntries();
		expect(isColdEntry(written)).toBe(false);

		(written.message as UserMessage).content = "u0 written again";
		manager.recoolEntries();
		expect(isColdEntry(written)).toBe(true);
	});

	it("leaves no more whole entries than the full pass after turns that each displace a kept-whole entry", async () => {
		using dir = TempDir.createSync("@omp-cold-boundary-");
		const manager = await open(await writeSession(dir.path(), todoSession()));
		cleanups.push(() => manager.close());
		manager.recoolEntries();
		for (let turn = 0; turn < 4; turn++) {
			const call = manager.appendMessage({
				...assistant(""),
				content: [{ type: "toolCall", id: `call-live-${turn}`, name: "todo", arguments: { op: "replace" } }],
			});
			manager.appendMessage(todoResultMessage(`call-live-${turn}`, `list ${turn}`));
			// A patch large enough that its record has a value to store.
			await manager.patchEntries([
				{ entryId: call, message: { content: [{ type: "text", text: `elided ${BODY}` }] } },
			]);
			manager.recoolEntries();
			expect({ turn, whole: wholeButCold(manager) }).toEqual({ turn, whole: [] });
		}
	});

	// A write to a cold entry that nothing announces can still change which request a rollover recovers.
	it("keeps whole the request a context rollover recovers after a direct write makes a cold message one", async () => {
		using dir = TempDir.createSync("@omp-cold-boundary-");
		const manager = await open(
			await writeSession(dir.path(), [
				message("u0", null, user(`u0 the request ${BODY}`)),
				message("a0", "u0", assistant(`a0 ${BODY}`)),
				{
					type: "custom_message",
					id: "x1",
					parentId: "a0",
					timestamp: TIMESTAMP,
					customType: "irc:incoming",
					content: `x1 the message ${BODY}`,
					display: true,
					details: { from: "0-Peer", message: `x1 ${BODY}` },
					attribution: "agent",
				},
				message("k0", "x1", assistant(`k0 ${BODY}`)),
				compaction("c1", "k0", "k0", { details: { kind: "experimental-context-rollover" } }),
				message("a1", "c1", assistant(`a1 ${BODY}`)),
			]),
		);
		cleanups.push(() => manager.close());
		const peer = entryOf(manager, "x1");
		if (peer.type !== "custom_message") throw new Error("Expected a custom message");
		expect(isColdEntry(peer)).toBe(true);
		// The parent's message now: `details`, a stored field, makes it whole through its accessor.
		(peer as WritableEntry<CustomMessageEntry>).details = { from: "0-Main", message: `x1 ${BODY}`, fromParent: true };
		// The first build applies the cut for the model; the next one reads what that cut left whole.
		manager.buildSessionContext({ model: claude });
		const context = manager.buildSessionContext({ model: claude }).messages;
		expect(JSON.stringify(context[1])).toContain("x1 the message");
		expect(coldMessages(context)).toEqual([]);
	});

	// The end of every pruning turn re-cools; a turn that wrote one older entry must not decide every entry again.
	it("re-cools a written entry without deciding every entry of a long session", async () => {
		using dir = TempDir.createSync("@omp-cold-boundary-");
		const lines: object[] = [message("u0", null, user(`u0 ${BODY}`))];
		let parentId = "u0";
		for (let turn = 1; turn <= 1000; turn++) {
			lines.push(message(`a${turn}`, parentId, assistant(`a${turn} ${BODY}`)));
			lines.push(message(`u${turn}`, `a${turn}`, user(`u${turn} ${BODY}`)));
			parentId = `u${turn}`;
		}
		lines.push(compaction("c1", parentId, parentId), message("tail", "c1", assistant(`tail ${BODY}`)));
		const manager = await open(await writeSession(dir.path(), lines));
		cleanups.push(() => manager.close());
		manager.recoolEntries();
		const written = entryOf(manager, "u500");
		if (written.type !== "message" || written.message.role !== "user") throw new Error("Expected a request");
		expect(isColdEntry(written)).toBe(true);

		const whole = vi.spyOn(coldEntryPolicy, "coldBoundaryUnder");
		const decided = vi.spyOn(coldEntryPolicy, "belongsColdUnder");
		(written.message as UserMessage).content = `u500 written ${BODY}`;
		manager.recoolEntries();
		expect({
			whole: whole.mock.calls.length,
			decided: decided.mock.calls.length,
			cold: isColdEntry(written),
		}).toEqual({ whole: 0, decided: 1, cold: true });
	});

	// The pass runs after every turn: looking through a long session's summarized part would delay each reply's end.
	it("finds where a turn's stale-result pass starts without looking behind the newest compaction", async () => {
		const manager = SessionManager.inMemory();
		for (let turn = 1; turn <= 500; turn++) {
			manager.appendMessage(user(`u${turn}`));
			manager.appendMessage(assistant(`a${turn}`));
		}
		manager.appendCompaction("summary", undefined, manager.getBranch().at(-1)!.id, 1000);
		const last = assistant("after the compaction");
		manager.appendMessage(last);
		const boundary = manager.getBranch().findIndex(entry => entry.type === "compaction");
		const view = manager.getModelBranchView();
		const read = new Set<number>();
		vi.spyOn(manager, "getModelBranchView").mockReturnValue(
			new Proxy(view, {
				get(target, key) {
					if (typeof key === "string" && /^\d+$/.test(key)) read.add(Number(key));
					return Reflect.get(target, key);
				},
			}),
		);
		const host = {
			agent: new Agent({ initialState: { model: claude, systemPrompt: ["Test"], tools: [], messages: [] } }),
			settings: Settings.isolated({ "compaction.enabled": false }),
			model: () => claude,
			promptGeneration: () => 0,
			planReferencePath: () => undefined,
			sessionManager: manager,
		} as unknown as SessionMaintenanceHost;

		await new SessionMaintenance(host).checkCompaction(last);

		expect(read.has(boundary)).toBe(true);
		// The entry the compaction kept is where the pass starts, right before the compaction itself.
		expect([...read].filter(index => index < boundary - 1)).toEqual([]);
	});

	// A warning stamped on the newest compaction moves no cut: the next re-cool and build must not decide every entry.
	it("decides only the entries a compaction patch touched when it changes no input of the cold policy", async () => {
		using dir = TempDir.createSync("@omp-cold-boundary-");
		const lines: object[] = [message("u0", null, user(`u0 ${BODY}`))];
		let parentId = "u0";
		for (let turn = 1; turn <= 1000; turn++) {
			lines.push(message(`a${turn}`, parentId, assistant(`a${turn} ${BODY}`)));
			lines.push(message(`u${turn}`, `a${turn}`, user(`u${turn} ${BODY}`)));
			parentId = `u${turn}`;
		}
		lines.push(compaction("c1", parentId, parentId), message("tail", "c1", assistant(`tail ${BODY}`)));
		const manager = await open(await writeSession(dir.path(), lines));
		cleanups.push(() => manager.close());
		manager.buildSessionContext({ model: claude });
		manager.recoolEntries();

		const whole = vi.spyOn(coldEntryPolicy, "coldBoundaryUnder");
		const decided = vi.spyOn(coldEntryPolicy, "belongsColdUnder");
		await manager.patchEntries([{ entryId: "c1", entry: { warning: "the context is still too large" } }]);
		manager.recoolEntries();
		manager.buildSessionContext({ model: claude });
		// The patched compaction and the patch record appended after it.
		expect(whole.mock.calls.length).toBe(0);
		expect(decided.mock.calls.length).toBeLessThanOrEqual(2);
		// The patch record stays whole wherever it lies: its small values leave its record nothing to store.
		expect(coldButWhole(manager)).toEqual([]);
	});

	// Stamps and shakes change older entries in place with a build after each and no re-cool between: each build's check
	// of the cut must read the change made since the last one, while the re-cool still takes every change.
	it("checks the cut against each change once, and re-cools every change at the next re-cool", async () => {
		using dir = TempDir.createSync("@omp-cold-boundary-");
		const lines: object[] = [message("u0", null, user(`u0 ${BODY}`))];
		let parentId = "u0";
		for (let turn = 1; turn <= 100; turn++) {
			lines.push(message(`a${turn}`, parentId, assistant(`a${turn} ${BODY}`)));
			lines.push(message(`u${turn}`, `a${turn}`, user(`u${turn} ${BODY}`)));
			parentId = `u${turn}`;
		}
		lines.push(compaction("c1", parentId, parentId), message("tail", "c1", assistant(`tail ${BODY}`)));
		const manager = await open(await writeSession(dir.path(), lines));
		cleanups.push(() => manager.close());
		manager.buildSessionContext({ model: claude });
		manager.recoolEntries();

		const checked = vi.spyOn(coldEntries, "isColdEntry");
		const changed: SessionEntry[] = [];
		const visits: number[] = [];
		for (const turn of [10, 20, 30, 40, 50]) {
			await manager.patchEntries([{ entryId: `u${turn}`, message: { content: `u${turn} stamped ${BODY}` } }]);
			changed.push(entryOf(manager, `u${turn}`));
			checked.mockClear();
			manager.buildSessionContext({ model: claude });
			visits.push(checked.mock.calls.filter(([entry]) => changed.includes(entry as SessionEntry)).length);
		}
		checked.mockRestore();
		expect(visits).toEqual([1, 1, 1, 1, 1]);
		expect(changed.filter(entry => isColdEntry(entry)).map(entry => entry.id)).toEqual([]);

		manager.recoolEntries();
		expect(changed.filter(entry => !isColdEntry(entry)).map(entry => entry.id)).toEqual([]);
	});

	// The request an `experimental-context-rollover` compaction recovers is kept whole; a change through
	// updateEntryBody that makes a cold message that request must reach a cut already applied for the model.
	it("keeps whole, at the next build for the same model, a cold message updateEntryBody makes the rollover request", async () => {
		using dir = TempDir.createSync("@omp-cold-boundary-");
		const manager = await open(
			await writeSession(dir.path(), [
				message("u0", null, user(`u0 the request ${BODY}`)),
				message("a0", "u0", assistant(`a0 ${BODY}`)),
				{
					type: "custom_message",
					id: "x1",
					parentId: "a0",
					timestamp: TIMESTAMP,
					customType: "irc:incoming",
					content: `x1 the message ${BODY}`,
					display: true,
					details: { from: "0-Peer" },
					attribution: "agent",
				},
				message("k0", "x1", assistant(`k0 ${BODY}`)),
				compaction("c1", "k0", "k0", { details: { kind: "experimental-context-rollover" } }),
				message("a1", "c1", assistant(`a1 ${BODY}`)),
			]),
		);
		cleanups.push(() => manager.close());
		manager.buildSessionContext({ model: claude });
		expect({ request: isColdEntry(entryOf(manager, "u0")), peer: isColdEntry(entryOf(manager, "x1")) }).toEqual({
			request: false,
			peer: true,
		});

		manager.updateEntryBody("x1", entry => {
			if (entry.type === "custom_message") entry.details = { from: "0-Main", fromParent: true };
		});
		const context = manager.buildSessionContext({ model: claude }).messages;
		expect(JSON.stringify(context[1])).toContain("x1 the message");
		expect(coldMessages(context)).toEqual([]);
		expect({ wholeButCold: wholeButCold(manager), coldButWhole: coldButWhole(manager) }).toEqual({
			wholeButCold: [],
			coldButWhole: [],
		});
	});

	// The newest mode change and to-do HUD choice are read whole wherever they lie, one appended after the cut too.
	it("keeps whole the newest mode change and HUD choice appended after the cut, as the full pass does", async () => {
		using dir = TempDir.createSync("@omp-cold-boundary-");
		const manager = await open(await writeSession(dir.path(), todoSession()));
		cleanups.push(() => manager.close());
		manager.recoolEntries();
		const mode = manager.appendModeChange("plan", { plan: `plan ${BODY}` });
		const hud = manager.appendCustomEntry(TODO_HUD_STATE_CUSTOM_TYPE, { dismissed: true, note: `hud ${BODY}` });
		manager.recoolEntries();
		expect({ mode: isColdEntry(entryOf(manager, mode)), hud: isColdEntry(entryOf(manager, hud)) }).toEqual({
			mode: false,
			hud: false,
		});
		expect(coldButWhole(manager)).toEqual([]);
	});

	// A pre-cut entry with nothing to store stays whole; once a change gives it a value to store, it is cold.
	it.each([
		{
			path: "updateEntryBody",
			grow: async (manager: SessionManager) => {
				manager.updateEntryBody("x0", entry => {
					if (entry.type === "custom_message") entry.content = `x0 ${BODY}`;
				});
			},
		},
		{
			path: "patchEntries",
			grow: async (manager: SessionManager) => {
				await manager.patchEntries([{ entryId: "x0", entry: { content: `x0 ${BODY}` } }]);
			},
		},
		{
			path: "a replicated patch record",
			grow: async (manager: SessionManager) => {
				const record = {
					type: "custom",
					id: "r-replicated",
					parentId: manager.getLeafId(),
					timestamp: TIMESTAMP,
					customType: ENTRY_PATCH_TYPE,
					data: { patches: [{ entryId: "x0", entry: { content: `x0 ${BODY}` } }] },
				} as SessionEntry;
				manager.ingestReplicatedEntry(record);
				manager.applyReplicatedPatches(record);
			},
		},
	])("re-cools an entry before the cut that $path gives a value to store", async ({ grow }) => {
		using dir = TempDir.createSync("@omp-cold-boundary-");
		const manager = await open(await writeSession(dir.path(), smallNoteSession()));
		cleanups.push(() => manager.close());
		manager.recoolEntries();
		expect(isColdEntry(entryOf(manager, "x0"))).toBe(false);

		await grow(manager);
		manager.recoolEntries();
		expect(isColdEntry(entryOf(manager, "x0"))).toBe(true);
		expect(wholeButCold(manager)).not.toContain("x0");
	});

	it("re-cools an entry before the cut that updateEntryBody changes from a kind kept whole to one that goes cold", async () => {
		using dir = TempDir.createSync("@omp-cold-boundary-");
		const manager = await open(
			await writeSession(dir.path(), [
				message("u0", null, user(`u0 ${BODY}`)),
				// A custom type no rule names is kept whole.
				{ type: "custom", id: "w0", parentId: "u0", timestamp: TIMESTAMP, customType: "test.kept", data: BODY },
				message("k0", "w0", assistant(`k0 ${BODY}`)),
				compaction("c1", "k0", "k0"),
				message("a1", "c1", assistant(`a1 ${BODY}`)),
			]),
		);
		cleanups.push(() => manager.close());
		manager.recoolEntries();
		expect(isColdEntry(entryOf(manager, "w0"))).toBe(false);

		manager.updateEntryBody("w0", entry => {
			Object.assign(entry, { type: "custom_message", content: `w0 ${BODY}`, display: false, data: undefined });
		});
		manager.recoolEntries();
		expect(isColdEntry(entryOf(manager, "w0"))).toBe(true);
		expect(wholeButCold(manager)).not.toContain("w0");
	});

	// A notice that names no entry can cover a direct write to any entry: the next re-cool decides every one.
	it("re-cools a whole entry a direct write gives a value to store once a notice that names no entry follows", async () => {
		using dir = TempDir.createSync("@omp-cold-boundary-");
		const manager = await open(await writeSession(dir.path(), smallNoteSession()));
		cleanups.push(() => manager.close());
		manager.recoolEntries();
		const note = entryOf(manager, "x0");
		if (note.type !== "custom_message") throw new Error("Expected a custom message");
		expect(isColdEntry(note)).toBe(false);

		(note as WritableEntry<CustomMessageEntry>).content = `x0 ${BODY}`;
		manager.notifyBodyMutated();
		manager.recoolEntries();
		expect(isColdEntry(note)).toBe(true);
	});

	// The cut applied for a model holds only while its inputs do; a change of a compaction in place moves it.
	it("applies the cut again at the next build for the same model after updateEntryBody moves it", async () => {
		using dir = TempDir.createSync("@omp-cold-boundary-");
		const manager = await open(await writeSession(dir.path(), todoSession()));
		cleanups.push(() => manager.close());
		manager.buildSessionContext({ model: claude });
		expect(isColdEntry(entryOf(manager, "u0"))).toBe(true);

		manager.updateEntryBody("c1", entry => {
			if (entry.type === "compaction") entry.firstKeptEntryId = "u0";
		});
		const context = manager.buildSessionContext({ model: claude }).messages;
		expect(coldMessages(context)).toEqual([]);
		expect(coldButWhole(manager)).toEqual([]);
		expect(wholeButCold(manager)).toEqual([]);
	});

	// A cut applied over an entry whose record cannot be made must not leave a baseline that forgets it.
	it("re-cools an entry a stale cut could not make cold once its value can be written", async () => {
		using dir = TempDir.createSync("@omp-cold-boundary-");
		const manager = await open(await writeSession(dir.path(), smallNoteSession()));
		cleanups.push(() => manager.close());
		manager.buildSessionContext({ model: claude });
		const note = entryOf(manager, "x0");
		if (note.type !== "custom_message") throw new Error("Expected a custom message");
		expect(isColdEntry(note)).toBe(false);

		(note as WritableEntry<CustomMessageEntry>).content = [unwritable(`x0 unwritable ${BODY}`)];
		// Another provider's model: the cut is applied again, deciding every entry.
		manager.buildSessionContext({ model: gpt });
		expect(isColdEntry(note)).toBe(false);

		(note as WritableEntry<CustomMessageEntry>).content = `x0 written ${BODY}`;
		manager.recoolEntries();
		expect(isColdEntry(note)).toBe(true);
	});

	// The re-cool's candidates name entries of the list; a list that replaces it must not keep them alive.
	it("keeps no re-cool candidate of an entry the list no longer holds once the list is replaced", async () => {
		using dir = TempDir.createSync("@omp-cold-boundary-");
		const manager = await open(
			await writeSession(dir.path(), [
				message("u0", null, user(`u0 ${BODY}`)),
				message("side", "u0", assistant(`side ${BODY}`)),
				message("a0", "u0", assistant(`a0 ${BODY}`)),
			]),
		);
		cleanups.push(() => manager.close());
		manager.recoolEntries();
		// Only a weak reference leaves this block.
		const ref = (() => {
			const side = entryOf(manager, "side");
			if (side.type !== "message" || side.message.role !== "assistant") throw new Error("Expected the side reply");
			expect(isColdEntry(side)).toBe(true);
			// A record that cannot be made keeps the entry whole, and a candidate of every later re-cool.
			(side.message as AssistantMessage).content = [unwritable(`side unwritable ${BODY}`)];
			manager.recoolEntries();
			expect(isColdEntry(side)).toBe(false);
			return new WeakRef(side);
		})();

		manager.createBranchedSession("a0");
		expect(manager.getEntry("side")).toBeUndefined();
		for (let round = 0; round < 20 && ref.deref() !== undefined; round++) {
			await Bun.sleep(0);
			Bun.gc(true);
		}
		await Bun.sleep(0);
		expect(ref.deref()).toBeUndefined();
	});

	// A cold entry's marks and caches move only through a change the entry indexes hear of; a write around that fails.
	it("refuses, under test, a direct write to a field a cold entry's marks read, and takes it through updateEntryBody", async () => {
		using dir = TempDir.createSync("@omp-cold-boundary-");
		const manager = await open(
			await writeSession(dir.path(), [
				message("u0", null, user(`u0 the request ${BODY}`)),
				{
					type: "custom_message",
					id: "x1",
					parentId: "u0",
					timestamp: TIMESTAMP,
					customType: "irc:incoming",
					content: `x1 the message ${BODY}`,
					display: true,
					attribution: "agent",
					details: { from: "0-Peer" },
				},
				message("k0", "x1", assistant(`k0 ${BODY}`)),
				compaction("c1", "k0", "k0"),
				message("a1", "c1", assistant(`a1 ${BODY}`)),
			]),
		);
		cleanups.push(() => manager.close());
		const peer = entryOf(manager, "x1");
		const request = entryOf(manager, "u0");
		expect({ peer: isColdEntry(peer), request: isColdEntry(request) }).toEqual({ peer: true, request: true });

		expect(() => Object.assign(peer, { attribution: "user" })).toThrow(TypeError);
		expect(() => Object.assign(request.type === "message" ? request.message : {}, { role: "assistant" })).toThrow(
			TypeError,
		);
		// A write inside a value the entry keeps in memory is a write to the entry.
		expect(() => {
			if (peer.type === "custom_message" && isRecord(peer.details)) peer.details.from = "0-Main";
		}).toThrow(TypeError);
		expect({ peer: isColdEntry(peer), request: isColdEntry(request) }).toEqual({ peer: true, request: true });

		manager.updateEntryBody("x1", entry => {
			if (entry.type !== "custom_message" || !isRecord(entry.details)) throw new Error("Expected the details");
			entry.attribution = "user";
			entry.details.from = "0-Main";
		});
		expect(entryOf(manager, "x1")).toMatchObject({ attribution: "user", details: { from: "0-Main" } });
	});

	// A record without a prototype, or one below a value already frozen, is still a value the cold entry keeps.
	it("refuses, under test, a write inside a null-prototype record or below a frozen value a cold entry keeps", () => {
		using dir = TempDir.createSync("@omp-cold-boundary-");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			const record = Object.assign(Object.create(null) as Record<string, unknown>, { from: "0-Peer" });
			const shared = Object.freeze({ inner: { from: "0-Peer" } });
			const entry = {
				type: "custom_message",
				id: "x1",
				parentId: null,
				timestamp: TIMESTAMP,
				customType: "irc:incoming",
				content: `x1 the message ${BODY}`,
				display: true,
				attribution: "agent",
				details: { record, shared },
			} as SessionEntry;
			expect(convertToColdEntry(entry, () => store)).toBe(true);
			expect(isColdEntry(entry)).toBe(true);
			expect(() => {
				record.from = "0-Main";
			}).toThrow(TypeError);
			expect(() => {
				(shared.inner as { from: string }).from = "0-Main";
			}).toThrow(TypeError);
		} finally {
			store.close();
		}
	});

	// A transport result's checkpoint mark comes from its `details`, which a large result may lack when it goes cold:
	// added later through the session entry type, it would leave the mark answering for the result without it.
	it("answers a checkpoint that updateEntryBody adds to a cold result converted without details, as a fresh read does", async () => {
		using dir = TempDir.createSync("@omp-cold-boundary-");
		const manager = await open(
			await writeSession(dir.path(), [
				message("u0", null, user(`u0 ${BODY}`)),
				message("a0", "u0", {
					...assistant(""),
					content: [{ type: "toolCall", id: "call-0", name: "bash", arguments: { command: "checkpoint" } }],
				}),
				message("t0", "a0", {
					role: "toolResult",
					toolCallId: "call-0",
					toolName: "bash",
					content: [{ type: "text", text: `t0 ${BODY}` }],
					isError: false,
					timestamp: 3,
				}),
				message("k0", "t0", assistant(`k0 ${BODY}`)),
				compaction("c1", "k0", "k0"),
				message("a1", "c1", assistant(`a1 ${BODY}`)),
			]),
		);
		cleanups.push(() => manager.close());
		const result = entryOf(manager, "t0");
		expect({ cold: isColdEntry(result), checkpoint: isSuccessfulCheckpointEntry(result) }).toEqual({
			cold: true,
			checkpoint: false,
		});
		const direct = (entry: SessionEntry): void => {
			if (entry.type !== "message" || entry.message.role !== "toolResult") return;
			// @ts-expect-error A tool result's `details` is a mark input: only the announcing paths write it.
			entry.message.details = { toolCommands: [] };
		};
		void direct;

		manager.updateEntryBody("t0", entry => {
			if (entry.type !== "message" || entry.message.role !== "toolResult") throw new Error("Expected the result");
			entry.message.details = { toolCommands: [{ tool: "checkpoint", mode: "execute", exitCode: 0 }] };
		});
		const fresh: SessionEntry = JSON.parse(JSON.stringify(result));
		expect({ cold: isColdEntry(result), checkpoint: isSuccessfulCheckpointEntry(result) }).toEqual({
			cold: true,
			checkpoint: isSuccessfulCheckpointEntry(fresh),
		});
		expect(isSuccessfulCheckpointEntry(fresh)).toBe(true);
	});
});
