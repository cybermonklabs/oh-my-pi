/**
 * Where main looks for the transcript of a subagent hosted on a worker. With a session storage thread (the CLI's
 * store on PostgreSQL or MySQL/MariaDB), a worker boots with a client of that thread as its default store, so the
 * transcripts of the agents it hosts are rows in main's store, not files. Main records, for every ref the worker
 * registers, the store the worker opens its sessions on: a kill of such an agent records its tombstone in that store,
 * and a roster scan a run on the worker asks for, through the store its session is on, finds its parked siblings
 * (E9 sent the worker's roster calls to main; the join has no such call, and a run scans with its own store). The
 * scan registers what it finds with main, naming the worker's client of the storage thread as the transcript's store:
 * that client crosses the link as main's own client of the same thread, and a ref main sends back names the worker's
 * (`thread/services/identity`).
 *
 * Each case runs a real storage thread on a database of its own and a real `SubagentWorker` with the agents service
 * (`fixtures/worker-store-worker.ts`). PostgreSQL and MySQL/MariaDB when `OMP_TEST_SQL_POSTGRES_URL` /
 * `OMP_TEST_SQL_MYSQL_URL` name a server.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { AgentRegistry, agentTranscriptStorage, MAIN_AGENT_ID } from "../../src/registry/agent-registry";
// The SDK first, as the session runtime loads it: the thread services below import it back.
import "../../src/sdk";
import { AgentLifecycleManager } from "../../src/registry/agent-lifecycle";
import { ensurePersistedRoster } from "../../src/registry/persisted-agents";
import { defaultSessionStorage, setDefaultSessionStorage } from "../../src/session/session-storage";
import { StorageThreadHost } from "../../src/session/storage-thread-host";
import type { ThreadService } from "../../src/thread/services";
import { agentsThreadService } from "../../src/thread/services/agents";
import { asyncJobsThreadService } from "../../src/thread/services/async-jobs";
import { identityThreadService } from "../../src/thread/services/identity";
import { SubagentWorker } from "../../src/thread/subagent-worker";
import type { WorkerStoreProbe, WorkerStoreProbeGlobals } from "../fixtures/worker-store-worker";
import { cliDatabase, ROW_LEASE_BACKENDS } from "../session/sql-session-lease-fixture";

const cleanups: (() => Promise<void> | void)[] = [];

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
});

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) {
		try {
			await cleanup();
		} catch {}
	}
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

/** A transcript a roster scan accepts: the header of session `id` and one user turn. */
function transcript(id: string): string {
	const header = { type: "session", version: 3, id, timestamp: "2026-11-02T00:00:00.000Z", cwd: "/tmp" };
	const prompt = {
		type: "message",
		id: "u1",
		parentId: null,
		timestamp: "2026-11-02T00:00:01.000Z",
		message: { role: "user", content: "work", timestamp: 1 },
	};
	return `${JSON.stringify(header)}\n${JSON.stringify(prompt)}\n`;
}

/**
 * A storage thread on a database of its own on `url`, installed as main's default store as the CLI installs it, and
 * a subagent worker started with a link to it; each ends with the case.
 */
async function startStoreAndWorker(adapter: (typeof ROW_LEASE_BACKENDS)[number]["adapter"], url: string) {
	const db = await cliDatabase(adapter, url);
	cleanups.push(async () => await db[Symbol.asyncDispose]());
	const host = await StorageThreadHost.start({
		dsn: db.dsn,
		poolMax: 2,
		idleTimeoutSeconds: 20,
		createTable: true,
		source: "OMP_SESSION_SQL_DSN_FILE",
		dsnFile: "(test)",
		openOnFirstUse: false,
	});
	cleanups.push(() => host.shutdown());
	const previous = defaultSessionStorage();
	setDefaultSessionStorage(host.main);
	cleanups.push(() => setDefaultSessionStorage(previous));
	const probe = Promise.withResolvers<WorkerStoreProbe>();
	const probeService: ThreadService = {
		name: "worker-store-probe",
		globals: (): WorkerStoreProbeGlobals => ({ ready: received => probe.resolve(received) }),
	};
	const worker = new SubagentWorker({
		entry: new URL("../fixtures/worker-store-worker.ts", import.meta.url),
		services: [identityThreadService, agentsThreadService, asyncJobsThreadService, probeService],
		initTimeoutMs: 20_000,
	});
	cleanups.push(() => worker.terminate("test end"));
	await worker.ready;
	const dir = TempDir.createSync("@omp-worker-transcript-storage-");
	cleanups.push(() => dir.remove());
	return { host, probe: await probe.promise, dir };
}

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`a worker-hosted subagent whose transcript the storage thread on ${adapter} holds`, () => {
		it("is killed, and its kill recorded where its transcript is", async () => {
			const { host, probe, dir } = await startStoreAndWorker(adapter, url ?? "");
			const workerId = "Worker-Sub";
			const root = dir.join("main.jsonl");
			const sessionFile = dir.join("main", `${workerId}.jsonl`);
			await probe.write(root, transcript("main"));
			await probe.write(sessionFile, transcript(workerId));
			// The case under test: the worker's store is a client of the storage thread, and the transcript is a row
			// in main's store, with no directory on disk beside it.
			expect(await probe.storeKind()).toBe("RemoteSessionStorage");
			expect(await host.main.exists(sessionFile)).toBe(true);
			expect(fs.existsSync(path.dirname(sessionFile))).toBe(false);

			expect(await probe.register(workerId, MAIN_AGENT_ID, sessionFile)).toBe("running");
			const ref = AgentRegistry.global().get(workerId);
			if (!ref) throw new Error(`main's registry holds no ${workerId}`);
			const killed = await AgentLifecycleManager.global()
				.release(workerId, ref, { tombstone: true })
				.then(
					ok => ({ ok }),
					error => ({ error: String(error) }),
				);

			expect(killed).toEqual({ ok: true });
			// The join writes a kill marker through the store the transcript is in (`persistAgentTombstone`): a row
			// beside the transcript's, no file on disk.
			expect(await host.main.exists(`${sessionFile}.tombstone`)).toBe(true);
			expect(fs.existsSync(`${sessionFile}.tombstone`)).toBe(false);
			expect(AgentRegistry.global().get(workerId)).toMatchObject({ status: "aborted", session: null });
			// As a restart reads it: a fresh registry scanning the transcripts through main's store lists it killed.
			const fresh = new AgentRegistry();
			await ensurePersistedRoster(fresh, root, host.main);
			expect(fresh.get(workerId)).toMatchObject({ status: "aborted", sessionFile });
		}, 90_000);

		it("is found, parked, by the roster a run on the worker asks for", async () => {
			const { host, probe, dir } = await startStoreAndWorker(adapter, url ?? "");
			const parkedId = "Parked-Sub";
			const root = dir.join("main.jsonl");
			const sessionFile = dir.join("main", `${parkedId}.jsonl`);
			await probe.write(root, transcript("main"));
			await probe.write(sessionFile, transcript(parkedId));
			expect(await probe.storeKind()).toBe("RemoteSessionStorage");
			expect(await host.main.exists(sessionFile)).toBe(true);
			expect(fs.existsSync(path.dirname(sessionFile))).toBe(false);
			expect(AgentRegistry.global().get(parkedId)).toBeUndefined();

			const seen = await probe.roster(root, parkedId);

			expect(seen).toEqual({ root, status: "parked", sessionFile, ownStore: true });
			const ref = AgentRegistry.global().get(parkedId);
			expect(ref).toMatchObject({ status: "parked", session: null, sessionFile });
			expect(ref && agentTranscriptStorage(ref)).toBe(host.main);
		}, 90_000);
	});
}
