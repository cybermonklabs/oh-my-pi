/**
 * `agent://` and `history://` lookups on a key-indexed session store: a store
 * answers a synchronous call only for a key it has loaded, and keeps a
 * per-directory index of the keys it holds.
 */
import { SQL } from "bun";
import { afterEach, beforeEach, expect, it, spyOn } from "bun:test";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { resetRegisteredArtifactDirsForTests } from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { resourceText } from "../helpers/resource-text";
import { sessionJsonl, userMessage } from "../helpers/ucodingagen8";

/** The measurement counter a listing of the index reports the keys it visits to. */
const COUNTERS = Symbol.for("omp.session-store-harness");

/** A transcript the roster scan registers: one user turn and the assistant's `reply`. */
function transcript(id: string, reply: string): string {
	return sessionJsonl(id, [
		{ type: "message", id: "m1", message: userMessage(`task of ${id}`) },
		{
			type: "message",
			id: "m2",
			message: {
				role: "assistant",
				content: [{ type: "text", text: reply }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "test-model",
				usage: {},
				stopReason: "stop",
				timestamp: 2,
			},
		},
	]);
}

function registerForeignWorker(sessionFile: string): void {
	AgentRegistry.global().register({
		id: "Worker",
		displayName: "foreign worker",
		kind: "sub",
		session: null,
		sessionFile,
		status: "parked",
	});
}

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	InternalUrlRouter.resetForTests();
	resetRegisteredArtifactDirsForTests();
});

afterEach(() => {
	delete (globalThis as Record<symbol, unknown>)[COUNTERS];
	AgentRegistry.resetGlobalForTests();
	InternalUrlRouter.resetForTests();
	resetRegisteredArtifactDirsForTests();
});

it.each(["agent", "history"] as const)(
	"climbs a key-indexed store's unloaded parents to the caller's root before it serves a foreign agent (%s://)",
	async scheme => {
		using tmp = TempDir.createSync("@indexed-root-climb-");
		const database = `sqlite://${tmp.join("sessions.db")}`;
		const writerClient = new SQL(database);
		const readerClient = new SQL(database);
		try {
			const writer = await SqlSessionStorage.create({ client: writerClient });
			const root = tmp.join("a", "main.jsonl");
			const caller = tmp.join("a", "main", "Lead.jsonl");
			const foreign = tmp.join("b", "main", "Worker.jsonl");
			await writer.writeText(root, sessionJsonl("root-a"));
			await writer.writeText(caller, transcript("lead-a", "lead work"));
			await writer.writeText(
				tmp.join("a", "main", "Worker.jsonl"),
				transcript("worker-a", "caller worker progress"),
			);
			await writer.writeText(tmp.join("b", "main.jsonl"), sessionJsonl("root-b"));
			await writer.writeText(foreign, transcript("worker-b", "foreign worker progress"));
			await writer.drain();
			// A store that has loaded nothing yet, as a subagent's store is when its session resumes.
			const storage = await SqlSessionStorage.create({ client: readerClient });
			expect(storage.isLoaded(root)).toBe(false);
			registerForeignWorker(foreign);

			const resource = await InternalUrlRouter.instance().resolve(`${scheme}://Worker`, {
				sessionFile: caller,
				storage,
			});
			const text = resourceText(resource);
			expect(text).toContain("caller worker progress");
			expect(text).not.toContain("foreign worker progress");
		} finally {
			await writerClient.end();
			await readerClient.end();
		}
	},
);

it("refreshes only the caller tree's key range for a repeated foreign read on a key-indexed store", async () => {
	using tmp = TempDir.createSync("@indexed-scoped-refresh-");
	const database = `sqlite://${tmp.join("sessions.db")}`;
	const client = new SQL(database);
	const otherClient = new SQL(database);
	try {
		const storage = await SqlSessionStorage.create({ client });
		const root = tmp.join("a", "main.jsonl");
		const callerDir = tmp.join("a", "main");
		const foreign = tmp.join("b", "main", "Worker.jsonl");
		await storage.writeText(root, sessionJsonl("root-a"));
		await storage.writeText(tmp.join("a", "main", "Local.jsonl"), transcript("local-a", "local work"));
		await storage.writeText(foreign, transcript("worker-b", "foreign worker progress"));
		registerForeignWorker(foreign);
		const router = InternalUrlRouter.instance();
		const context = { sessionFile: root, storage };
		expect(resourceText(await router.resolve("agent://Worker", context))).toContain("foreign worker progress");

		// Another process adds a transcript outside the caller's tree.
		const outside = tmp.join("c", "Other.jsonl");
		const other = await SqlSessionStorage.create({ client: otherClient });
		await other.writeText(outside, transcript("other-c", "other work"));
		await other.drain();

		const refresh = spyOn(storage, "refresh");
		try {
			expect(resourceText(await router.resolve("agent://Worker", context))).toContain("foreign worker progress");
			expect(refresh.mock.calls).toEqual([[{ dirs: [callerDir] }]]);
		} finally {
			refresh.mockRestore();
		}
		// The check read no row outside the caller's tree.
		expect(storage.existsSync(outside)).toBe(false);
	} finally {
		await client.end();
		await otherClient.end();
	}
});

it("tracks a key-indexed tree's transcript rows from its directory index, and only for a tree it has loaded", async () => {
	using tmp = TempDir.createSync("@indexed-track-rows-");
	const database = `sqlite://${tmp.join("sessions.db")}`;
	const writerClient = new SQL(database);
	const readerClient = new SQL(database);
	try {
		const writer = await SqlSessionStorage.create({ client: writerClient });
		const dir = tmp.join("a", "main");
		await writer.writeText(tmp.join("a", "main", "One.jsonl"), transcript("one", "one"));
		await writer.writeText(tmp.join("a", "main", "One", "One.Two.jsonl"), transcript("two", "two"));
		for (let n = 0; n < 40; n++) {
			await writer.writeText(tmp.join("elsewhere", `E${n}.jsonl`), transcript(`e${n}`, "elsewhere"));
		}
		await writer.drain();

		const storage = await SqlSessionStorage.create({ client: readerClient });
		// Rows this store has not loaded are nothing to compare against.
		expect(storage.trackTranscriptIndex(dir)).toBeUndefined();

		await storage.refresh();
		let visited = 0;
		(globalThis as Record<symbol, unknown>)[COUNTERS] = { visitKeys: (n: number) => (visited += n) };
		const snapshot = storage.trackTranscriptIndex(dir);
		expect(snapshot).toBeDefined();
		expect(visited, "the tree's two transcripts, not the 40 elsewhere").toBe(2);
		visited = 0;
		expect(snapshot?.(new Set())).toBe(true);
		expect(visited).toBe(2);
		delete (globalThis as Record<symbol, unknown>)[COUNTERS];

		await writer.writeText(tmp.join("a", "main", "Three.jsonl"), transcript("three", "three"));
		await writer.drain();
		await storage.refresh({ dirs: [dir] });
		expect(snapshot?.(new Set())).toBe(false);
	} finally {
		await writerClient.end();
		await readerClient.end();
	}
});
