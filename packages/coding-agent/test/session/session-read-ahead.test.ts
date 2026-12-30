import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import type { Message } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ProviderImageClamp, sessionImageDropRecord } from "@oh-my-pi/pi-coding-agent/session/provider-image-budget";
import { loadSessionFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { captureFetchBodies, LeanSessionKit } from "../helpers/sdk-lean-session";

const TIMESTAMP = "2026-12-06T11:00:00.000Z";
const MODEL = { api: "openai-completions", provider: "openai", model: "gpt-4o-mini" };
const USAGE = {
	input: 1,
	output: 1,
	cacheRead: 32,
	cacheWrite: 0,
	totalTokens: 34,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** The model of the stored turns; {@link captureFetchBodies} answers for it. */
const STUB_MODEL = buildModel({
	id: MODEL.model,
	name: MODEL.model,
	api: "openai-completions",
	provider: MODEL.provider,
	baseUrl: "http://127.0.0.1:9/v1",
	reasoning: false,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4096,
});

async function storedSession(kit: LeanSessionKit, rows: readonly object[]): Promise<SessionManager> {
	const file = kit.dir.join("stored.jsonl");
	const header = { type: "session", version: 3, id: Bun.randomUUIDv7(), timestamp: TIMESTAMP, cwd: kit.dir.path() };
	const entries = rows.map((row, index) => ({
		id: `row${index}`,
		parentId: index === 0 ? null : `row${index - 1}`,
		timestamp: TIMESTAMP,
		...row,
	}));
	await Bun.write(file, [header, ...entries].map(line => `${JSON.stringify(line)}\n`).join(""));
	return SessionManager.open(file, undefined, undefined, { suppressBreadcrumb: true });
}

function storedTurns(attribution: unknown, cacheRefresh: unknown): object[] {
	return [
		{ type: "message", message: { role: "user", content: "first", timestamp: 1, attribution } },
		{
			type: "message",
			message: {
				role: "assistant",
				...MODEL,
				content: [{ type: "text", text: "done" }],
				usage: USAGE,
				stopReason: "stop",
				timestamp: 2,
			},
		},
		{ type: "model_usage", purpose: "cache-warm", ...MODEL, stopReason: "stop", usage: USAGE, cacheRefresh },
	];
}

describe("what a session reads ahead as it is created", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	// If this regresses, one damaged record keeps a stored session from ever starting again.
	it("starts, answers a turn and stores it after a cache refresh without its outcome", async () => {
		await using kit = new LeanSessionKit("@omp-read-ahead-", { keys: ["openai"] });
		const manager = await storedSession(kit, storedTurns("user", null));
		const file = manager.getSessionFile()!;
		const requests = captureFetchBodies();
		try {
			const session = await kit.start({ sessionManager: manager, model: STUB_MODEL });
			await session.prompt("the next turn");
			await manager.flush();
			expect(requests.at(-1)).toContain("the next turn");
		} finally {
			await kit.disposeSessions();
			await manager.close();
		}
		const { entries } = await loadSessionFile(file);
		const turns = entries.flatMap(entry => (entry.type === "message" ? [entry.message] : [])).slice(2);
		expect(turns).toMatchObject([
			{ role: "user", content: [{ type: "text", text: "the next turn" }] },
			{ role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" },
		]);
	});

	it("starts a session whose stored attribution cannot be converted to text", async () => {
		await using kit = new LeanSessionKit("@omp-read-ahead-", { keys: ["openai"] });
		const manager = await storedSession(kit, storedTurns({ toString: null }, { sentAt: 3, hit: true }));
		try {
			const session = await kit.start({ sessionManager: manager });
			expect(session.messages.map(message => message.role)).toEqual(["user", "assistant"]);
		} finally {
			await kit.disposeSessions();
			await manager.close();
		}
	});

	// If this regresses, the first turn of a long session waits for walks that the start used to make, or a session
	// whose stored entries cannot be read at that moment does not start.
	it.each([
		["reads what the first turn asks of the stored entries", false],
		["starts though each of those reads fails", true],
	])("%s", async (_name, failing) => {
		await using kit = new LeanSessionKit("@omp-read-ahead-prime-", { keys: ["openai"] });
		const manager = await storedSession(kit, [
			...storedTurns("user", { sentAt: 3, hit: true }),
			{ type: "message", message: { role: "fileMention", files: [], timestamp: 4 } },
			{
				type: "custom",
				customType: "system-prompt",
				data: { digest: "stored", blocks: ["text"], journalOnly: true },
			},
			{ type: "custom", customType: "provider-image-drop", data: { version: 1, turn: "t", budget: 4, dropped: [] } },
		]);
		const read = new Set<string>();
		const watch = (reader: string, holder: object | undefined, field: string): void => {
			if (!holder || !(field in holder)) throw new Error(`Expected a stored ${field}`);
			const value: unknown = Reflect.get(holder, field);
			let fails = failing;
			Object.defineProperty(holder, field, {
				configurable: true,
				enumerable: true,
				get: () => {
					read.add(reader);
					if (!fails) return value;
					fails = false;
					throw new Error(`The stored ${field} cannot be read`);
				},
			});
		};
		const mention = manager.getEntry("row3");
		watch("prompt cache", manager.getEntry("row2"), "cacheRefresh");
		watch("stored messages", mention?.type === "message" ? mention.message : undefined, "timestamp");
		const prompt = manager.getEntry("row4");
		watch("prompt digests", prompt?.type === "custom" ? Object(prompt.data) : undefined, "blocks");
		watch("image drops", manager.getEntry("row5"), "data");
		const requests = captureFetchBodies();
		try {
			const session = await kit.start({ sessionManager: manager, model: STUB_MODEL });
			expect([...read].sort()).toEqual(["image drops", "prompt cache", "prompt digests", "stored messages"]);
			read.clear();
			await session.prompt("the next turn");
			await manager.flush();
			expect(requests.at(-1)).toContain("the next turn");
			// Only a prompt-bound model's turn asks for the prompt cache; a warming delay asks for it with every model.
			session.promptCacheExpiresAt();
			expect([...read].sort()).toEqual(
				failing ? ["image drops", "prompt cache", "prompt digests", "stored messages"] : [],
			);
		} finally {
			await kit.disposeSessions();
			await manager.close();
		}
	});

	// If this regresses, the first request sends other images than the other writer's last one, or drops others.
	it("honors an image drop that another writer stored before the first request", async () => {
		await using kit = new LeanSessionKit("@omp-read-ahead-drop-", { keys: ["openai"] });
		const vision = buildModel({
			id: "umans-glm-5.2",
			name: "umans-glm-5.2",
			api: "anthropic-messages",
			provider: "umans",
			baseUrl: "https://api.code.umans.ai",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 8192,
		});
		const image = {
			type: "image" as const,
			data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4//8/AwAI/AL+KDvF2AAAAABJRU5ErkJggg==",
			mimeType: "image/png",
		};
		const turn = (timestamp: number, images: number): Message => ({
			role: "user",
			timestamp,
			content: [
				{ type: "text", text: `turn ${timestamp}` },
				...Array.from({ length: images }, () => ({ ...image })),
			],
		});
		const shared = [turn(10, 3), turn(20, 3), turn(30, 3)];
		const manager = await storedSession(
			kit,
			shared.map(message => ({ type: "message", message })),
		);
		try {
			const session = await kit.start({ sessionManager: manager });
			await manager.ensureOnDisk();
			await manager.flush();
			const other = SessionManager.inMemory(kit.dir.path());
			new ProviderImageClamp(undefined, sessionImageDropRecord(other)).clampImageCount(
				{ messages: [...shared, turn(40, 3)] },
				vision,
			);
			const drop = other.getEntries().find(entry => entry.type === "custom");
			if (!drop) throw new Error("Expected the other writer's drop");
			await other.close();
			await fs.appendFile(
				manager.getSessionFile()!,
				`${JSON.stringify({ ...drop, parentId: manager.getLeafId() })}\n`,
			);
			manager.appendMessage(turn(50, 5) as never);
			await manager.flush();
			expect(manager.getEntry(drop.id)).toBeDefined();
			const context = await session.agent.buildSideRequestContext([...shared, turn(50, 5)], { model: vision });
			expect(
				context.messages.map(({ content }) =>
					Array.isArray(content) ? content.filter(part => part.type === "image").length : 0,
				),
			).toEqual([0, 0, 2, 5]);
		} finally {
			await kit.disposeSessions();
			await manager.close();
		}
	});
});
