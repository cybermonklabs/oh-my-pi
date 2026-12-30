import { describe, expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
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
	input: ["text"],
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
});
