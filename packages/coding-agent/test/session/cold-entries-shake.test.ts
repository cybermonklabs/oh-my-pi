/**
 * Contract: what the model reads of a branch has every shake of it applied, also to an entry before the compaction
 * cut whose body lies in the cold store. Such an edit waits until a reader reads the entry: neither the build of a
 * context nor the read of the branch view on a turn reads an older body back.
 */
import { afterEach, describe, expect, it } from "bun:test";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { convertToColdEntry, isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import { ColdEntryStore } from "@oh-my-pi/pi-coding-agent/session/cold-entry-store";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	applyShakeImages,
	projectShakeBranch,
	SHAKE_DELTA_TYPE,
	shakePlanDelta,
} from "@oh-my-pi/pi-coding-agent/session/shake-delta";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistantMsg } from "../utilities";

/** Larger than any value a cold entry keeps in memory. */
const BODY = "x".repeat(4096);
const IMAGE = { type: "image" as const, mimeType: "image/png", data: Buffer.alloc(1600, 2).toString("base64") };

function reply(call: string): AssistantMessage {
	return {
		...assistantMsg(""),
		content: [
			{ type: "thinking", thinking: `thinking ${BODY}` },
			{ type: "text", text: `head ${BODY} tail` },
			{ type: "toolCall", id: call, name: "read", arguments: { path: BODY } },
		],
		stopReason: "toolUse",
	};
}

function output(call: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: call,
		toolName: "read",
		content: [{ type: "text", text: `result ${BODY}` }, IMAGE],
		details: { path: BODY },
		isError: false,
		timestamp: 3,
	};
}

const REPLACED = { level: "elide" as const, replacement: "short", replacementTokens: 1 };
const digest = (text: string) => Bun.hash.wyhash(text, 0n).toString(16);

/**
 * Two rounds of a call and its result and an extension's message, each edit a shake can make spread over three shakes,
 * then a compaction that keeps the last prompt.
 */
async function shakenSession(manager: SessionManager, compaction: { remote?: boolean } = {}) {
	manager.appendMessage({ role: "user", content: `ask ${BODY}`, timestamp: 1 });
	const firstReply = manager.appendMessage(reply("call-1"));
	const firstResult = manager.appendMessage(output("call-1"));
	const note = manager.appendCustomMessageEntry("test-note", `note ${BODY}`, true);
	const secondReply = manager.appendMessage(reply("call-2"));
	const secondResult = manager.appendMessage(output("call-2"));
	const contextSnapshot = { promptTokens: 900, nonMessageTokens: 100 };
	await manager.appendShakeDelta({
		at: 10,
		ops: [
			{ kind: "images", entryId: firstResult },
			{ kind: "thinking", entryId: firstReply },
			{ kind: "prune", entryId: secondResult, toolCallId: "call-2", notice: "pruned" },
			{
				...REPLACED,
				kind: "block",
				entryId: note,
				blockIndex: -1,
				start: 5,
				end: 5 + BODY.length,
				tokens: 100,
				digest: digest(BODY),
			},
		],
		anchor: { entryId: secondReply, tokensRemoved: 50, contextSnapshot },
	});
	await manager.appendShakeDelta({
		at: 20,
		ops: [
			{
				...REPLACED,
				kind: "prose",
				entryId: firstReply,
				blockIndex: 0,
				start: 5,
				end: 5 + BODY.length,
				tokens: 100,
				digest: digest(BODY),
			},
			{
				...REPLACED,
				kind: "toolResult",
				entryId: firstResult,
				toolCallId: "call-1",
				digest: digest(`result ${BODY}`),
			},
		],
	});
	await manager.appendShakeDelta({
		at: 30,
		ops: [
			{
				...REPLACED,
				kind: "toolExchange",
				entryId: firstResult,
				assistantId: firstReply,
				toolCallId: "call-1",
				toolName: "read",
				callTokens: 40,
			},
		],
		anchor: { entryId: secondReply, tokensRemoved: 25, contextSnapshot },
	});
	const kept = manager.appendMessage({ role: "user", content: "go on", timestamp: 4 });
	manager.appendCompaction(
		"summary",
		undefined,
		kept,
		500,
		compaction.remote
			? {
					preserveData: {
						openaiRemoteCompaction: {
							provider: "openai",
							replacementHistory: [{ type: "compaction", encrypted_content: "data" }],
						},
					},
				}
			: {},
	);
	return { firstReply, firstResult, note, secondReply, secondResult };
}

const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

const anthropicModel = buildModel({
	id: "claude-sonnet-4-5",
	name: "Sonnet",
	provider: "anthropic",
	api: "anthropic-messages",
	baseUrl: "http://localhost:4000",
	reasoning: true,
	input: ["text", "image"],
	contextWindow: 200_000,
	maxTokens: 64_000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
});

describe("a shake of an entry before the cut", () => {
	const opened: SessionManager[] = [];

	afterEach(async () => {
		for (const manager of opened.splice(0)) await manager.close();
	});

	/** The session {@link shakenSession} stores, opened with its older entries in the cold store and with all in memory. */
	async function openBoth(dir: TempDir, compaction: { remote?: boolean } = {}) {
		const written = SessionManager.create(dir.path(), dir.join("sessions"), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		const ids = await shakenSession(written, compaction);
		await written.ensureOnDisk();
		await written.close();
		const file = written.getSessionFile()!;
		const open = async (coldStore: boolean) => {
			const manager = await SessionManager.open(file, undefined, new FileSessionStorage(), {
				suppressBreadcrumb: true,
				coldStore,
			});
			opened.push(manager);
			manager.buildSessionContext();
			return manager;
		};
		const whole = await open(false);
		// One process holds the claim of a session file at a time.
		await opened.pop()!.close();
		return { ids, whole, cold: await open(true) };
	}

	it("reads as it does with every entry in memory, and leaves the entry itself as it was", async () => {
		using dir = TempDir.createSync("@omp-cold-shake-");
		const { ids, whole, cold } = await openBoth(dir);
		for (const id of Object.values(ids)) expect(isColdEntry(cold.getEntry(id)!)).toBe(true);

		expect(plain(cold.getModelBranch())).toEqual(plain(whole.getModelBranch()));
		expect(plain(cold.getBranch())).toEqual(plain(whole.getBranch()));
		const firstReply = cold.getModelBranchView().find(entry => entry.id === ids.firstReply);
		expect(plain(firstReply)).toMatchObject({
			message: {
				content: [
					{ type: "text", text: "head short tail" },
					{ type: "toolCall", id: "call-1", arguments: {} },
				],
			},
		});
		for (const id of Object.values(ids)) expect(isColdEntry(cold.getEntry(id)!)).toBe(true);
	});

	it("reads no older body on a turn, and one body for one entry read", async () => {
		using dir = TempDir.createSync("@omp-cold-shake-");
		const { ids, cold } = await openBoth(dir);
		const read = () => {
			const { materializations, hydrations } = cold.coldStoreStats();
			return { materializations, hydrations };
		};
		const before = read();
		for (let turn = 0; turn < 3; turn++) {
			const id = cold.appendMessage(output(`turn-${turn}`));
			await cold.appendShakeDelta({
				at: 40 + turn,
				ops: [{ kind: "prune", entryId: id, toolCallId: `turn-${turn}`, notice: "pruned" }],
			});
			cold.buildSessionContext();
			const view = cold.getModelBranchView();
			expect(view.find(entry => entry.id === id)).toMatchObject({ message: { content: [{ text: "pruned" }] } });
			for (const entry of view)
				if (entry.type === "message" && entry.message.role === "toolResult") entry.message.toolCallId;
		}
		expect(read()).toEqual(before);

		const pruned = cold.getModelBranchView().find(entry => entry.id === ids.secondResult);
		expect(pruned).toMatchObject({ message: { content: [{ type: "text", text: "pruned" }], prunedAt: 10 } });
		expect(read()).toEqual({ ...before, materializations: before.materializations + 1 });
	});

	it("counts the shortened history for a model that cannot read the remote compaction", async () => {
		using dir = TempDir.createSync("@omp-cold-shake-");
		const { whole, cold } = await openBoth(dir, { remote: true });
		const measured = cold.buildSessionContext({ model: anthropicModel, measureOnly: true }).messages;
		expect(plain(measured)).toEqual(
			plain(whole.buildSessionContext({ model: anthropicModel, measureOnly: true }).messages),
		);
		expect(JSON.stringify(measured)).not.toContain(IMAGE.data);
		expect(plain(cold.buildSessionContext({ model: anthropicModel }).messages)).toEqual(plain(measured));
	});

	it("leaves a second shake no image and no thinking to remove again", async () => {
		using dir = TempDir.createSync("@omp-cold-shake-");
		const { ids, cold } = await openBoth(dir);
		const branch = cold.getModelBranch();
		const firstResult = branch.find(entry => entry.id === ids.firstResult)!;
		expect(applyShakeImages(firstResult).removed).toBe(0);
		const kinds = branch.flatMap(entry =>
			entry.type === "message" && entry.message.role === "assistant" && entry.id === ids.firstReply
				? entry.message.content.map(block => block.type)
				: [],
		);
		expect(kinds).toEqual(["text", "toolCall"]);
	});

	it("keeps no body of an entry a later compaction moved to the cold store", async () => {
		using dir = TempDir.createSync("@omp-cold-shake-");
		const { cold } = await openBoth(dir);
		const id = cold.appendMessage(output("late"));
		await cold.appendShakeDelta({ at: 50, ops: [{ kind: "images", entryId: id }] });
		cold.buildSessionContext();
		expect(isColdEntry(cold.getEntry(id)!)).toBe(false);
		const kept = cold.appendMessage({ role: "user", content: "next", timestamp: 5 });
		cold.appendCompaction("later", undefined, kept, 500);
		cold.buildSessionContext();
		expect(isColdEntry(cold.getEntry(id)!)).toBe(true);

		const before = cold.coldStoreStats().materializations;
		const seen = cold.getModelBranchView().find(entry => entry.id === id);
		expect(cold.coldStoreStats().materializations).toBe(before);
		expect(seen).toMatchObject({ message: { content: [{ type: "text", text: `result ${BODY}` }] } });
		expect(cold.coldStoreStats().materializations).toBe(before + 1);
	});

	it("reads the same whichever of a call and its result lie in the store", async () => {
		using dir = TempDir.createSync("@omp-cold-shake-");
		const manager = SessionManager.inMemory(dir.path());
		await shakenSession(manager);
		const source = plain(manager.getBranch()) as SessionEntry[];
		const expected = plain(projectShakeBranch(source));
		const targets = source.filter(entry => entry.type === "message" || entry.type === "custom_message");
		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			for (let subset = 1; subset < 2 ** targets.length; subset++) {
				const branch = structuredClone(source);
				for (const [index, target] of targets.entries()) {
					if ((subset & (2 ** index)) === 0) continue;
					expect(
						convertToColdEntry(
							branch.find(entry => entry.id === target.id)!,
							() => store,
						),
					).toBe(true);
				}
				expect(plain(projectShakeBranch(branch))).toEqual(expected);
			}
		} finally {
			store.close();
		}
	});

	// The store cuts such a text, and a passage that reaches past the cut is found there by what the cut leaves of it.
	it("plans the next shake of a text the store cuts as it does with the text in memory", () => {
		using dir = TempDir.createSync("@omp-cold-shake-");
		const text = "1234567890".repeat(75_000);
		const manager = SessionManager.inMemory(dir.path());
		const id = manager.appendMessage({ role: "user", content: text, timestamp: 1 });
		const passage = (entry: SessionEntry, end: number) => {
			if (entry.type !== "message" || entry.message.role !== "user") throw new Error("Expected the prompt");
			const { content } = entry.message;
			if (typeof content !== "string") throw new Error("Expected a string");
			return {
				region: {
					kind: "prose" as const,
					entry,
					blockIndex: -1,
					start: 0,
					end,
					originalText: content.slice(0, end),
					entryIndex: 0,
					turnIndex: 0,
					inProtectTail: false,
					tokens: 1,
					label: "",
				},
				...REPLACED,
				regionNumber: 1,
				score: 0,
			};
		};
		manager.appendCustomEntry(SHAKE_DELTA_TYPE, shakePlanDelta([passage(manager.getEntry(id)!, 320_000)]));
		const rest = text.length - 320_000 + REPLACED.replacement.length;
		const [whole] = shakePlanDelta([passage(projectShakeBranch(manager.getBranch())[0]!, rest)]).ops;
		expect(whole).toHaveProperty("persisted");

		const store = ColdEntryStore.open(new BlobStore(dir.join("blobs")));
		try {
			expect(convertToColdEntry(manager.getEntry(id)!, () => store)).toBe(true);
			expect(shakePlanDelta([passage(projectShakeBranch(manager.getBranch())[0]!, rest)]).ops).toEqual([whole!]);
		} finally {
			store.close();
		}
	});
});
