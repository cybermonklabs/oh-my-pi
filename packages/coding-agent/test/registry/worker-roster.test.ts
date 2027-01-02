import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { AgentRegistry, type AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { ensurePersistedRoster, requirePersistedRoster } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { MainThreadLink } from "@oh-my-pi/pi-coding-agent/thread/protocol";
import type { RemoteObject } from "@oh-my-pi/pi-coding-agent/thread/rpc";
import type { WorkerPeer } from "@oh-my-pi/pi-coding-agent/thread/services";
import { agentsThreadService } from "@oh-my-pi/pi-coding-agent/thread/services/agents";
import {
	AGENT_REGISTRY_KIND,
	type AgentRegistryProtocol,
} from "@oh-my-pi/pi-coding-agent/thread/services/agents-protocol";
import { RemoteAgentRegistry } from "@oh-my-pi/pi-coding-agent/thread/services/agents-remote";
import { cleanupTempDirs, tempDir } from "../helpers/tcodingagen38";

const header = (id: string) =>
	JSON.stringify({
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id,
		timestamp: "2027-01-02T00:00:00.000Z",
		cwd: "/p",
	});
const INIT = JSON.stringify({
	type: "session_init",
	id: "si",
	parentId: null,
	timestamp: "2027-01-02T00:00:01.000Z",
	systemPrompt: "review",
	task: "review the diff",
	tools: ["read"],
});

/** A root and 301 subagent transcripts under it: 43 parents with six children each, as a session of many helpers. */
async function writeTree(): Promise<{ rootFile: string; count: number }> {
	const dir = await tempDir("omp-worker-roster-");
	const rootFile = path.join(dir, "root.jsonl");
	const tree = crypto.randomUUID();
	await Bun.write(rootFile, `${header(`${tree}-root`)}\n${INIT}\n`);
	let count = 0;
	for (let parent = 0; parent < 43; parent++) {
		const name = `P${parent}`;
		await Bun.write(path.join(dir, "root", `${name}.jsonl`), `${header(`${tree}-${count++}`)}\n${INIT}\n`);
		for (let child = 0; child < 6; child++) {
			await Bun.write(
				path.join(dir, "root", name, `${name}.C${child}.jsonl`),
				`${header(`${tree}-${count++}`)}\n${INIT}\n`,
			);
		}
	}
	return { rootFile, count };
}

/** Every directory the scans of this test list. */
function countListings(): string[] {
	const listed: string[] = [];
	const realReaddir = fsp.readdir;
	vi.spyOn(fs.promises, "readdir").mockImplementation((async (target: fs.PathLike) => {
		listed.push(String(target));
		return realReaddir(target, { withFileTypes: true });
	}) as unknown as typeof fsp.readdir);
	return listed;
}

/**
 * A subagent worker's proxy of `main`, as the worker builds it, with main's side of the link served in place: the
 * registry calls the main thread serves to a worker. `blocking` records each call that holds the worker until main
 * answers, `asked` each call that does not.
 */
function workerProxyOf(main: AgentRegistry) {
	let served: Record<string, (target: AgentRegistry, ...args: unknown[]) => unknown> | undefined;
	const link = {
		exportClass: (kind: string, _guard: unknown, serve: typeof served) => {
			if (kind === AGENT_REGISTRY_KIND) served = serve;
		},
		importClass: () => {},
	};
	const peer = { threadId: "w1", link: link as unknown as MainThreadLink } satisfies WorkerPeer;
	agentsThreadService.installMain?.(peer);
	if (!served) throw new Error("Expected the agents service to serve the registry");
	const serve = served;
	const blocking: string[] = [];
	const asked: string[] = [];
	const remote = {
		id: 1,
		call: async (method: string, ...args: unknown[]) => {
			asked.push(method);
			return await serve[method](main, ...args);
		},
		callSync: (method: string, ...args: unknown[]) => {
			blocking.push(method);
			return serve[method](main, ...args);
		},
		notify: (method: string, ...args: unknown[]) => {
			serve[method](main, ...args);
		},
	} as unknown as RemoteObject<AgentRegistryProtocol>;
	return {
		worker: new RemoteAgentRegistry(remote),
		blocking,
		asked,
		stop: () => agentsThreadService.onWorkerExit?.(peer, "test done"),
	};
}

const rosterIds = (registry: AgentRegistryApi) =>
	registry
		.list()
		.map(ref => ref.id)
		.sort();

describe("a subagent worker's persisted roster", () => {
	afterEach(async () => {
		vi.restoreAllMocks();
		AgentRegistry.resetGlobalForTests();
		await cleanupTempDirs();
	});

	it("is the main thread's: a worker's first and later roster calls make no blocking call per agent", async () => {
		const { rootFile, count } = await writeTree();
		const main = new AgentRegistry();
		expect(await ensurePersistedRoster(main, rootFile)).toBe(rootFile);
		expect(rosterIds(main)).toHaveLength(count);
		const { worker, blocking, asked, stop } = workerProxyOf(main);
		const listed = countListings();
		try {
			expect(await ensurePersistedRoster(worker, rootFile)).toBe(rootFile);
			expect(await ensurePersistedRoster(worker, rootFile)).toBe(rootFile);
			// Scanning here, the worker asked main once for each agent, and on each later call once for each agent it
			// restored: 600 or more blocking calls.
			expect(blocking).toHaveLength(0);
			expect(asked).toEqual(["rosterRequire", "rosterRequire"]);
			expect(listed.filter(dir => dir.startsWith(path.dirname(rootFile)))).toEqual([]);
			expect(rosterIds(worker)).toEqual(rosterIds(main));
		} finally {
			stop();
		}
	}, 60_000);

	it("is one scan for both threads when a worker asks while the main thread scans", async () => {
		const { rootFile, count } = await writeTree();
		const main = new AgentRegistry();
		const { worker, blocking, stop } = workerProxyOf(main);
		const listed = countListings();
		try {
			const [fromMain, fromWorker] = await Promise.all([
				ensurePersistedRoster(main, rootFile),
				ensurePersistedRoster(worker, rootFile),
			]);
			expect([fromMain, fromWorker]).toEqual([rootFile, rootFile]);
			expect(listed.filter(dir => dir === rootFile.slice(0, -".jsonl".length))).toHaveLength(1);
			expect(blocking).toHaveLength(0);
			expect(rosterIds(main)).toHaveLength(count);
		} finally {
			stop();
		}
	}, 60_000);

	it("stays on the worker for a custom store, whose transcripts the main thread cannot read", async () => {
		const storage = new MemorySessionStorage();
		const rootFile = "/sessions/custom/root.jsonl";
		storage.writeTextSync(rootFile, `${header("custom-root")}\n${INIT}\n`);
		for (const name of ["Critic", "Scout"]) {
			storage.writeTextSync(`/sessions/custom/root/${name}.jsonl`, `${header(`custom-${name}`)}\n${INIT}\n`);
		}
		const main = new AgentRegistry();
		const { worker, asked, stop } = workerProxyOf(main);
		try {
			expect(await requirePersistedRoster(worker, rootFile, storage)).toBe(rootFile);
			expect(rosterIds(worker)).toEqual(["Critic", "Scout"]);
			expect(asked).toEqual([]);
		} finally {
			stop();
		}
	});

	it("rejects on the worker with the main thread's error, where an ensure call goes on without the roster", async () => {
		const main = new AgentRegistry();
		const { worker, asked, stop } = workerProxyOf(main);
		// Without a hint the roster asks the registry for the main session; that read fails on the main thread.
		const lost = vi.spyOn(main, "get").mockImplementation(() => {
			throw new Error("registry lost");
		});
		try {
			await expect(requirePersistedRoster(worker, null)).rejects.toThrow(
				"Cannot read which session the caller belongs to: registry lost",
			);
			expect(await ensurePersistedRoster(worker, null)).toBeUndefined();
			expect(asked).toEqual(["rosterRequire", "rosterRequire"]);
		} finally {
			lost.mockRestore();
			stop();
		}
	});
});
