import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const step of cleanup.splice(0).reverse()) await step();
});

const user = (text: string) => ({ role: "user" as const, content: text, timestamp: Date.now() });
const assistant = (text: string) => ({
	role: "assistant" as const,
	content: [{ type: "text" as const, text }],
	api: "anthropic-messages" as const,
	provider: "anthropic" as const,
	model: "claude-sonnet-4-5",
	stopReason: "stop" as const,
	timestamp: Date.now(),
	usage: {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
});
const texts = (manager: SessionManager): string[] =>
	manager
		.getBranch()
		.flatMap(entry => (entry.type === "message" && entry.message.role === "user" ? [String(entry.message.content)] : []));

async function openStore(kind: string): Promise<SessionStorage> {
	if (kind === "a file") return new FileSessionStorage();
	const url = process.env.OMP_TEST_SQL_POSTGRES_URL;
	if (!url) throw new Error("OMP_TEST_SQL_POSTGRES_URL is not set");
	const client = new SQL(url, { max: 2 });
	const storage = await SqlSessionStorage.create({ client, claims: true, table: `reload_${process.pid}_${Date.now()}` });
	cleanup.push(async () => {
		await storage.drain();
		await client.end();
	});
	return storage;
}

for (const kind of ["a file", "PostgreSQL"]) {
	test.skipIf(kind === "PostgreSQL" && !process.env.OMP_TEST_SQL_POSTGRES_URL)(
		`a turn recorded while ${kind} is read again stays in the session once, on its branch`,
		async () => {
			const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-reload-"));
			cleanup.push(() => fs.rm(dir, { recursive: true, force: true }));
			const storage = await openStore(kind);
			const faults: string[] = [];
			let settledAt = -1;
			for (let turn = 0; settledAt < 0 || turn <= settledAt; turn++) {
				const manager = SessionManager.create(dir, path.join(dir, `s${turn}`), storage);
				for (let index = 0; index < 40; index++) {
					manager.appendMessage(user(`before ${index}`));
					manager.appendMessage(assistant(`answer ${index} ${"x".repeat(2_000)}`));
				}
				await manager.flush();
				const file = manager.getSessionFile()!;
				let settled = false;
				const reload = manager.setSessionFile(file).finally(() => {
					settled = true;
				});
				for (let step = 0; step < turn && !settled; step++) await setImmediate();
				if (settled) settledAt = turn;
				manager.appendMessage(user("meanwhile"));
				await reload;
				const inMemory = texts(manager).filter(text => text === "meanwhile").length;
				manager.appendMessage(user("after"));
				manager.appendMessage(assistant("last"));
				await manager.flush();
				const onBranch = texts(manager);
				await manager.close();
				const again = await SessionManager.open(file, undefined, storage);
				const stored = texts(again);
				await again.close();
				const seen = [inMemory, ...[onBranch, stored].map(list => list.filter(text => text === "meanwhile").length)];
				if (seen.some(count => count !== 1) || !stored.includes("after")) faults.push(`step ${turn}: ${seen.join("/")}`);
			}
			expect({ faults: faults.slice(0, 12), count: faults.length, steps: settledAt }).toEqual({
				faults: [],
				count: 0,
				steps: settledAt,
			});
		},
		300_000,
	);
}
