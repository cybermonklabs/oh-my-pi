import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	MemorySessionStorage,
	type SessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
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
		.flatMap(entry =>
			entry.type === "message" && entry.message.role === "user" ? [String(entry.message.content)] : [],
		);

async function openStore(kind: string): Promise<SessionStorage> {
	if (kind === "a file") return new FileSessionStorage();
	if (kind === "memory") return new MemorySessionStorage();
	const url = process.env.OMP_TEST_SQL_POSTGRES_URL;
	if (!url) throw new Error("OMP_TEST_SQL_POSTGRES_URL is not set");
	const client = new SQL(url, { max: 2 });
	const storage = await SqlSessionStorage.create({
		client,
		claims: true,
		table: `reload_${process.pid}_${Date.now()}`,
	});
	cleanup.push(async () => {
		await storage.drain();
		await client.end();
	});
	return storage;
}

interface Reload {
	dir: string;
	file: string;
	storage: SessionStorage;
}

/**
 * A session of one turn, and a reload of it that records a turn just before each adoption `recordsAt` answers for.
 * `recorded` runs once the first of those turns is stored, `beforeTurn` before each of them; `asks` gives the path the
 * reload names.
 */
async function reloadRecording(
	kind: string,
	recordsAt: (read: number) => boolean,
	during: {
		recorded?: (reload: Reload) => Promise<unknown>;
		beforeTurn?: (read: number, reload: Reload) => Promise<unknown>;
		asks?: (reload: Reload) => string | Promise<string>;
	} = {},
) {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-reload-"));
	cleanup.push(() => fs.rm(dir, { recursive: true, force: true }));
	const storage = await openStore(kind);
	const manager = SessionManager.create(dir, dir, storage);
	manager.appendMessage(user("before"));
	manager.appendMessage(assistant("answer"));
	await manager.flush();
	const file = manager.getSessionFile()!;
	const id = manager.getSessionId();
	const asked = (await during.asks?.({ dir, file, storage })) ?? file;
	const recorded: string[] = [];
	// Each read of the session is preceded by one drain of the store and followed by another.
	const drain = storage.drain.bind(storage);
	let drains = 0;
	storage.drain = async drained => {
		const read = ++drains / 2;
		if (Number.isInteger(read) && recordsAt(read)) {
			await during.beforeTurn?.(read, { dir, file, storage });
			recorded.push(`meanwhile ${read}`);
			manager.appendMessage(user(`meanwhile ${read}`));
		}
		await drain(drained);
		if (recorded.length === 1 && during.recorded) {
			const step = during.recorded;
			during.recorded = undefined;
			await drain(drained);
			await step({ dir, file, storage });
		}
	};
	const outcome = await manager.setSessionFile(asked).then(
		() => "adopted",
		error => (error as Error).name,
	);
	storage.drain = drain;
	const shown = texts(manager);
	const sameId = manager.getSessionId() === id;
	manager.appendMessage(user("after"));
	manager.appendMessage(assistant("last"));
	await manager.close();
	const again = await SessionManager.open(manager.getSessionFile()!, undefined, storage);
	const stored = texts(again);
	await again.close();
	return { outcome, recorded, shown, stored, sameId, dir, file, storage };
}

/** Another session's transcript with one turn, `bytes` long when that is given. */
const otherSession = (cwd: string, bytes?: number): string => {
	const timestamp = new Date().toISOString();
	const body = [
		{ type: "session", version: 3, id: Bun.randomUUIDv7(), timestamp, cwd },
		{
			type: "message",
			id: "other-1",
			parentId: null,
			timestamp,
			message: { role: "user", content: "other", timestamp: 1 },
		},
	]
		.map(line => `${JSON.stringify(line)}\n`)
		.join("");
	return bytes === undefined ? body : `${body.slice(0, -1).padEnd(bytes - 1)}\n`;
};
const KEPT = {
	outcome: "adopted",
	sameId: true,
	shown: ["before", "meanwhile 1"],
	stored: ["before", "meanwhile 1", "after"],
};

for (const kind of ["a file", "PostgreSQL"]) {
	const testStore = test.skipIf(kind === "PostgreSQL" && !process.env.OMP_TEST_SQL_POSTGRES_URL);

	testStore(
		`a turn recorded after ${kind} was read again, before the read is adopted, stays on the branch`,
		async () => {
			const { outcome, shown, stored } = await reloadRecording(kind, read => read === 1);
			expect({ outcome, shown, stored }).toEqual({
				outcome: "adopted",
				shown: ["before", "meanwhile 1"],
				stored: ["before", "meanwhile 1", "after"],
			});
		},
	);

	testStore(`a turn during the first read of ${kind} and one during the second both stay on the branch`, async () => {
		const { outcome, shown, stored } = await reloadRecording(kind, read => read <= 2);
		expect({ outcome, shown, stored }).toEqual({
			outcome: "adopted",
			shown: ["before", "meanwhile 1", "meanwhile 2"],
			stored: ["before", "meanwhile 1", "meanwhile 2", "after"],
		});
	});

	testStore(`a session in ${kind} that records during every read keeps its state and every turn`, async () => {
		const { outcome, recorded, shown, stored } = await reloadRecording(kind, () => true);
		expect(outcome).toBe("SessionStillWrittenError");
		expect(recorded.length).toBeGreaterThan(1);
		expect(shown).toEqual(["before", ...recorded]);
		expect(stored).toEqual(["before", ...recorded, "after"]);
	});
}

test("a session whose journal goes while a reload reads it twice keeps its id and writes every turn back", async () => {
	const { outcome, sameId, shown, stored } = await reloadRecording("a file", read => read === 1, {
		recorded: ({ file }) => fs.unlink(file),
	});
	expect({ outcome, sameId, shown, stored }).toEqual(KEPT);
});

for (const kind of ["a file", "memory", "PostgreSQL"]) {
	const testStore = test.skipIf(kind === "PostgreSQL" && !process.env.OMP_TEST_SQL_POSTGRES_URL);

	// The size this session expects is the file's in the second row, so only a look at the header tells them apart.
	for (const length of ["another", "the same"]) {
		testStore(
			`a session in ${kind} whose journal becomes another session's of ${length} length leaves it`,
			async () => {
				const reload = await reloadRecording(kind, read => read === 1, {
					recorded: async ({ dir, file, storage }) => {
						const bytes = Buffer.byteLength(await storage.readText(file));
						await storage.writeText(file, otherSession(dir, length === "the same" ? bytes : undefined));
					},
				});
				const { outcome, sameId, shown, stored } = reload;
				expect({ outcome, sameId, shown, stored }).toEqual({ ...KEPT, sameId: false });
				expect(await reload.storage.readText(reload.file)).not.toContain("after");
			},
		);
	}

	testStore(`a session in ${kind} that a turn during a reload moves to a sibling stays there with it`, async () => {
		const { outcome, sameId, shown, stored } = await reloadRecording(kind, read => read <= 2, {
			beforeTurn: async (read, { dir, file, storage }) => {
				if (read === 2) await storage.writeText(file, otherSession(dir));
			},
		});
		expect({ outcome, sameId, shown, stored }).toEqual({
			outcome: "adopted",
			sameId: false,
			shown: ["before", "meanwhile 1", "meanwhile 2"],
			stored: ["before", "meanwhile 1", "meanwhile 2", "after"],
		});
	});
}

test("a reload through a symbolic link keeps a turn recorded during the read", async () => {
	const { outcome, sameId, shown, stored } = await reloadRecording("a file", read => read === 1, {
		asks: async ({ dir, file }) => {
			const link = path.join(dir, "link.jsonl");
			await fs.symlink(file, link);
			return link;
		},
	});
	expect({ outcome, sameId, shown, stored }).toEqual(KEPT);
});

for (const kind of ["memory", "PostgreSQL"]) {
	const testStore = test.skipIf(kind === "PostgreSQL" && !process.env.OMP_TEST_SQL_POSTGRES_URL);

	testStore(
		`a reload from ${kind} reads the same key twice when another spelling of it appears in between`,
		async () => {
			const spelled = ({ dir, file }: Reload): string => `${dir}/./${path.basename(file)}`;
			const reload = await reloadRecording(kind, read => read === 1, {
				asks: spelled,
				recorded: reload => reload.storage.writeText(spelled(reload), otherSession(reload.dir)),
			});
			const { outcome, sameId, shown, stored } = reload;
			expect({ outcome, sameId, shown, stored }).toEqual(KEPT);
			expect(await reload.storage.readText(spelled(reload))).not.toContain("after");
		},
	);
}
