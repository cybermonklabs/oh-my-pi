import { afterEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ReplayEvent, RequestEvent } from "./contracts";
import { REPLAY_MODEL_BASE_URL } from "./network-guard";
import { digest } from "./process-observer";

const scratch: string[] = [];
afterEach(async () => {
	for (const dir of scratch.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

const HINDSIGHT = "https://hindsight.invalid";

/**
 * A Dispatch or daemon stand-in: `/registered` answered, `/missing-ask` a registered route's own 404, and every other
 * path the stand-ins' 404 of an unregistered route.
 */
function standin(): Bun.Server<undefined> {
	return Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: request => {
			const { pathname } = new URL(request.url);
			if (pathname === "/registered") return Response.json({ ok: true });
			if (pathname === "/missing-ask") return Response.json({ error: "no such ask" }, { status: 404 });
			return Response.json({ error: "unregistered-fixture-route" }, { status: 404 });
		},
	});
}

// The verdict fails every request marked refused (`request-refused`), so the stop process's own fetch must mark each
// route no stand-in answers before the stand-in throws or its 404 returns, and leave each answered route unmarked.
// The preload replaces process-wide functions for good, so it runs in a process of its own.
it("marks each request no stand-in route answers as refused in the stop process's fetch, and no answered one", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "replay-preload-"));
	scratch.push(dir);
	const dispatch = standin();
	const daemon = standin();
	try {
		const processDir = path.join(dir, "partial");
		await fs.mkdir(processDir);
		const work = path.join(dir, "work.jsonl");
		const skip = `${JSON.stringify({ type: "compaction", id: "compaction", resume: { ids: { bits: "", count: 0 } } })}\n`;
		await Bun.write(work, skip);
		const linesFile = path.join(dir, "lines.jsonl");
		await Bun.write(linesFile, "");
		const recallTextFile = path.join(dir, "recall.txt");
		await Bun.write(recallTextFile, "Synthetic recall.");
		const manifestFile = path.join(dir, "manifest.json");
		await Bun.write(
			manifestFile,
			JSON.stringify({
				version: 1,
				purpose: "smoke",
				linesFile,
				scope: JSON.stringify(["hindsight", HINDSIGHT, "bank", ["project:legion"]]),
				sessionId: "replayed-session",
				work: { path: work, bytes: skip.length, sha256: digest(skip) },
				pluginEntries: [],
				stops: [
					{
						k: 1,
						end: skip.length,
						entryIndex: 0,
						cut: { start: 0 },
						resumeAt: Date.UTC(2026, 11, 20, 12),
						model: {
							id: "replay-model",
							name: "Replay",
							api: "anthropic-messages",
							provider: "anthropic",
							baseUrl: REPLAY_MODEL_BASE_URL,
							reasoning: false,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 200_000,
							maxTokens: 8192,
						},
					},
				],
			}),
		);
		const servicesFile = path.join(dir, "services.json");
		await Bun.write(
			servicesFile,
			JSON.stringify({
				version: 1,
				listener: "http://127.0.0.1:9",
				nats: "http://127.0.0.1:9",
				dispatch: dispatch.url.origin,
				daemon: daemon.url.origin,
				refusingProxy: "http://127.0.0.1:9",
				legionRoot: dir,
			}),
		);
		const inputFile = path.join(dir, "input.json");
		await Bun.write(
			inputFile,
			JSON.stringify({
				version: 1,
				process: 1,
				stop: 1,
				way: "partial",
				runDir: dir,
				processDir,
				manifestFile,
				backend: "file",
				dsnFile: null,
				partLayoutFile: null,
				eventsFile: path.join(processDir, "events.jsonl"),
				writesFile: path.join(processDir, "writes.jsonl"),
				resultFile: path.join(processDir, "result.json"),
				servicesFile,
				recallTextFile,
				fixedIdSeed: 7,
				database: null,
				seedTemplate: null,
				idSkipLine: { id: "compaction", index: 0, start: 0, bytes: skip.length, digest: digest(skip) },
				autoCompact: false,
				compactionPlanFile: null,
				control: "",
				readyTimeoutMs: 30_000,
				listenerHoldMs: 1000,
				diagnose: false,
			}),
		);
		const cases = [
			{ url: `${HINDSIGHT}/v1/default/banks/bank/config`, method: "GET", service: "hindsight", kind: "bank-config" },
			{
				url: `${HINDSIGHT}/v1/default/banks/bank/memories`,
				method: "DELETE",
				service: "hindsight",
				kind: "unregistered",
			},
			{ url: `${HINDSIGHT}/v2/elsewhere`, method: "GET", service: "hindsight", kind: "unregistered" },
			{ url: `${REPLAY_MODEL_BASE_URL}/v1/models`, method: "GET", service: "model", kind: "models" },
			{ url: `${REPLAY_MODEL_BASE_URL}/v1/embeddings`, method: "POST", service: "model", kind: "completion" },
			{ url: `${dispatch.url.origin}/registered`, method: "GET", service: "dispatch", kind: "http" },
			{ url: `${dispatch.url.origin}/missing-ask`, method: "GET", service: "dispatch", kind: "http" },
			{ url: `${dispatch.url.origin}/unregistered`, method: "GET", service: "dispatch", kind: "http" },
			{ url: `${daemon.url.origin}/unregistered`, method: "GET", service: "daemon", kind: "http" },
		];
		const casesFile = path.join(dir, "cases.json");
		await Bun.write(casesFile, JSON.stringify(cases));
		const driver = path.join(dir, "driver.ts");
		await Bun.write(
			driver,
			`const outcomes = [];
for (const { url, method } of await Bun.file(process.argv[2]).json()) {
	try {
		outcomes.push((await fetch(url, { method })).status);
	} catch (error) {
		outcomes.push(error.message);
	}
}
console.log(JSON.stringify(outcomes));
`,
		);
		const child = Bun.spawn(
			[
				process.execPath,
				"--no-env-file",
				"--no-install",
				"--preload",
				path.join(import.meta.dir, "process-preload.ts"),
				driver,
				casesFile,
			],
			{
				cwd: dir,
				env: {
					PATH: process.env.PATH,
					HOME: dir,
					TMPDIR: dir,
					OMP_REPLAY_PROCESS_INPUT: inputFile,
					OMP_TEST_REPLAY_RSS_LIMIT_MIB: "2048",
				},
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const [output, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
		expect(JSON.parse(output)).toEqual([
			200,
			"replay-hindsight-route-unregistered",
			"replay-hindsight-route-unregistered",
			200,
			"replay-model-route-unregistered",
			200,
			404,
			404,
			404,
		]);
		const events = Bun.JSONL.parse(await Bun.file(path.join(processDir, "events.jsonl")).text()) as ReplayEvent[];
		const requests = new Map<number, RequestEvent[]>();
		for (const event of events)
			if (event.kind === "request") requests.set(event.requestId, [...(requests.get(event.requestId) ?? []), event]);
		const recorded = [...requests.values()].map(points => {
			const error = points.find(point => point.point === "error");
			const outcome = error
				? error.refused
					? "refused"
					: "failed"
				: points.some(point => point.point === "answered")
					? "answered"
					: "unanswered";
			return [points[0]!.service, points[0]!.requestKind, points[0]!.method, points[0]!.pathDigest, outcome];
		});
		const outcomes = [
			"answered",
			"refused",
			"refused",
			"answered",
			"refused",
			"answered",
			"answered",
			"refused",
			"refused",
		];
		expect(recorded).toEqual(
			cases.map(({ url, method, service, kind }, index) => {
				const target = new URL(url);
				return [service, kind, method, digest(target.pathname + target.search), outcomes[index]];
			}),
		);
	} finally {
		await dispatch.stop(true);
		await daemon.stop(true);
	}
}, 60_000);
