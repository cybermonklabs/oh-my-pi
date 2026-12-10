/**
 * The session store harness splits a process's in-memory counters at its first
 * chat request to the mock provider, in the process itself, as the request
 * leaves, and only then: not at another fetch before it, and not again at a
 * later chat request. A store call made after the first chat request, before
 * anything the driver does on hearing it can reach the process, is counted
 * during the turn.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { cleanEnv, type NotMeasured, PRELOAD } from "../scripts/session-store-harness/common";
import type { CounterDump } from "../scripts/session-store-harness/preload";
import { diffDumps, type MemorySummary, summarizeCounters } from "../scripts/session-store-harness/start";

/**
 * A stand-in for Oh My Pi under the preload. Before the turn: a listing, a
 * fetch of the mock's model list and a listing, a chat request to another
 * address and a listing. Then its first chat request to the mock and, while the
 * request is out and before its event loop runs again, a walk of the sessions
 * root; then a second chat request to the mock and a listing. It outlives
 * SIGUSR2, which the mock sends the process as it hears the first chat
 * request; the walk runs before the process can handle that signal.
 */
const FAKE = `
process.on("SIGUSR2", () => {});
class IndexedSessionStorage {
	listFilesSync(_dir, _pattern) { return []; }
	listDirsSync(_dir) { return []; }
	listAllSync() { return []; }
	existsSync(_path) { return false; }
	statSync(_path) { return undefined; }
	refresh(_scope) {}
}
globalThis[Symbol.for("omp.session-store-harness")].instrumentIndexed(IndexedSessionStorage);
const store = new IndexedSessionStorage();
const mock = process.env.OMP_STORE_HARNESS_MOCK_URL;
const role = process.env.FAKE_ROLE_DIR;
const chat = url => fetch(url + "/v1/chat/completions", { method: "POST", body: "{}" });
store.listFilesSync(role, "*.jsonl");
await (await fetch(mock + "/v1/models")).text();
store.listFilesSync(role + "/after-models", "*.jsonl");
await (await chat(process.env.FAKE_OTHER_URL)).text();
store.listFilesSync(role + "/after-other-address", "*.jsonl");
const response = chat(mock);
const until = performance.now() + 800;
while (performance.now() < until) {}
const walkedAt = performance.timeOrigin + performance.now();
store.listDirsSync(process.env.FAKE_SESSIONS_ROOT);
await (await response).text();
const second = chat(mock);
store.listFilesSync(role + "/after-second-chat", "*.jsonl");
await (await second).text();
console.log(JSON.stringify({ walkedAt }));
process.exit(0);
`;

function measured(summary: MemorySummary | NotMeasured): MemorySummary {
	if (typeof summary === "string") throw new Error("the counters were not measured");
	return summary;
}

describe("session store harness: the in-memory turn mark", () => {
	it("counts the calls before the first chat request to the mock up to the turn, and every call after it during", async () => {
		using dir = TempDir.createSync("@omp-store-harness-turn-");
		const sessionsRoot = dir.join("home", ".omp", "agent", "sessions");
		const roleDir = path.join(sessionsRoot, "--work-role--");
		const out = dir.join("counters");
		const fake = dir.join("fake.ts");
		fs.mkdirSync(dir.join("home"), { recursive: true });
		fs.mkdirSync(dir.join("tmp"));
		fs.writeFileSync(fake, FAKE);

		let receivedAt: number | undefined;
		// The mock provider: notes when the first chat request arrived, and sends the process SIGUSR2 at that moment
		// (the process is spawned below, before it can make the request).
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				if (new URL(request.url).pathname.endsWith("/chat/completions") && receivedAt === undefined) {
					receivedAt = performance.timeOrigin + performance.now();
					child.kill("SIGUSR2");
				}
				return Response.json({});
			},
		});
		// Another address, answering a chat request that is not the mock's.
		using other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({}) });
		const child = Bun.spawn([process.execPath, "--preload", PRELOAD, fake], {
			cwd: dir.path(),
			env: cleanEnv(dir.join("home"), dir.join("tmp"), {
				OMP_STORE_HARNESS_OUT: out,
				OMP_STORE_HARNESS_MOCK_URL: `http://127.0.0.1:${server.port}`,
				FAKE_OTHER_URL: `http://127.0.0.1:${other.port}`,
				FAKE_ROLE_DIR: roleDir,
				FAKE_SESSIONS_ROOT: sessionsRoot,
			}),
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
		const { walkedAt } = JSON.parse(stdout.trim()) as { walkedAt: number };
		// The walk came after the mock had the request: between the request and the signal's handler.
		expect(receivedAt).toBeLessThan(walkedAt);

		const dump = JSON.parse(fs.readFileSync(path.join(out, `counters-${child.pid}.json`), "utf8")) as CounterDump;
		expect(dump.beforeTurn).toBeDefined();
		const context = { sessionsRoot, roleDir };
		const upToTurn = measured(summarizeCounters([dump.beforeTurn as CounterDump], dump.pid, context));
		const duringTurn = measured(
			summarizeCounters([diffDumps(dump, dump.beforeTurn as CounterDump)], dump.pid, context),
		);
		expect({ listings: upToTurn.listings.total, rootWalks: upToTurn.listings.rootWalks }).toEqual({
			listings: 3,
			rootWalks: 0,
		});
		expect({ listings: duringTurn.listings.total, rootWalks: duringTurn.listings.rootWalks }).toEqual({
			listings: 2,
			rootWalks: 1,
		});
	}, 30_000);
});
