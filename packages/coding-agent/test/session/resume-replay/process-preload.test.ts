import { afterEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { IdSetWriter } from "../../../src/session/resume-record";
import type { CompactionEvent, OperationEvent, ReplayEvent, RequestEvent } from "./contracts";
import { REPLAY_MODEL_BASE_URL, REPLAY_MODEL_STANDIN_AUTH } from "./network-guard";
import { digest } from "./process-observer";
import { readReplayServiceEvidence, startRefusingProxy } from "./services";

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

/**
 * A process input of stop 1's way `way` in `dir`, with Dispatch and the daemon at `dispatch` and `daemon` and the
 * refusing proxy at `refusingProxy`: a smoke run of no stored lines, whose id filter is empty.
 */
async function replayInput(
	dir: string,
	way: "partial" | "full",
	dispatch: string,
	daemon: string,
	refusingProxy = "http://127.0.0.1:9",
): Promise<{ inputFile: string; processDir: string }> {
	const processDir = path.join(dir, way);
	await fs.mkdir(processDir);
	const work = path.join(dir, "work.jsonl");
	const skip = `${JSON.stringify({ type: "compaction", id: "compaction", resume: { ids: new IdSetWriter().finish() } })}\n`;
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
			dispatch,
			daemon,
			refusingProxy,
			legionRoot: dir,
		}),
	);
	const inputFile = path.join(processDir, "input.json");
	await Bun.write(
		inputFile,
		JSON.stringify({
			version: 1,
			process: 1,
			stop: 1,
			way,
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
	return { inputFile, processDir };
}

/** Runs `driver` with `args` in a process of its own under the preload and `inputFile`'s way. */
function preloaded(
	dir: string,
	inputFile: string,
	driver: string,
	...args: string[]
): Promise<{ output: string; stderr: string; exitCode: number }> {
	return spawnPreloaded(dir, inputFile, [], [driver, ...args]);
}

/** Runs `argv` in a process of its own under `before`, each preloaded ahead of this one, and `inputFile`'s way. */
async function spawnPreloaded(
	dir: string,
	inputFile: string,
	before: string[],
	argv: string[],
): Promise<{ output: string; stderr: string; exitCode: number }> {
	const child = Bun.spawn(
		[
			process.execPath,
			"--no-env-file",
			"--no-install",
			...before.flatMap(file => ["--preload", file]),
			"--preload",
			path.join(import.meta.dir, "process-preload.ts"),
			...argv,
		],
		{
			cwd: dir,
			env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, OMP_REPLAY_PROCESS_INPUT: inputFile },
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [output, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { output, stderr, exitCode };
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
		const { inputFile, processDir } = await replayInput(dir, "partial", dispatch.url.origin, daemon.url.origin);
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
		const { output, stderr, exitCode } = await preloaded(dir, inputFile, driver, casesFile);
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

// Bun's fetch looks a name up itself, past `dns.lookup` and `Bun.dns.lookup`, and the catalog counts the stand-in's
// `.local` name as a local serving backend's, which a resolver may look for on the network. The stop process answers
// the stand-in's origin before its request reaches Bun's fetch, and a subprocess's request to it goes to the refusing
// proxy. The counter preloaded ahead of the stop process's preload stands for Bun's own fetch, where a lookup would be.
it("answers the model stand-in's origin before any lookup, and sends a subprocess's request to it to the refusing proxy", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "replay-preload-"));
	scratch.push(dir);
	const dispatch = standin();
	const proxyEvents = path.join(dir, "proxy-events.jsonl");
	const proxy = startRefusingProxy(proxyEvents);
	try {
		const { inputFile, processDir } = await replayInput(
			dir,
			"partial",
			dispatch.url.origin,
			"http://127.0.0.1:9",
			`http://127.0.0.1:${proxy.port}`,
		);
		const counter = path.join(dir, "native-fetch.ts");
		await Bun.write(
			counter,
			`const native = globalThis.fetch;
const hosts = [];
globalThis[Symbol.for("test.native-fetch-hosts")] = hosts;
globalThis.fetch = Object.assign(
	(input, init) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		hosts.push(url.hostname);
		return url.hostname === "127.0.0.1" ? native(input, init) : Promise.reject(new Error("test-native-fetch-would-look-up"));
	},
	{ preconnect: native.preconnect },
);
`,
		);
		const driver = path.join(dir, "driver.ts");
		await Bun.write(
			driver,
			`const [models, registered] = process.argv.slice(2);
const outcome = async url => {
	try {
		const response = await fetch(url);
		return [response.status, await response.json()];
	} catch (error) {
		return error.message;
	}
};
const standin = await outcome(models);
const dispatch = await outcome(registered);
const subprocess = Bun.spawnSync(
	[process.execPath, "--no-env-file", "-e", "fetch(" + JSON.stringify(models) + ").then(r => console.log(r.status), e => console.log(e.message))"],
	{ env: { PATH: process.env.PATH } },
);
console.log(JSON.stringify({ standin, dispatch, hosts: globalThis[Symbol.for("test.native-fetch-hosts")], subprocess: subprocess.stdout.toString().trim() }));
`,
		);
		const { output, stderr, exitCode } = await spawnPreloaded(
			dir,
			inputFile,
			[counter],
			[driver, `${REPLAY_MODEL_BASE_URL}/v1/models`, `${dispatch.url.origin}/registered`],
		);
		expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
		const { hosts, ...answers } = JSON.parse(output) as { hosts: string[] };
		expect(hosts).toEqual(["127.0.0.1"]);
		expect(answers).toEqual({
			standin: [200, { data: [{ id: "replay-model", type: "model", display_name: "Replay" }], has_more: false }],
			dispatch: [200, { ok: true }],
			subprocess: "403",
		});
		const events = Bun.JSONL.parse(await Bun.file(path.join(processDir, "events.jsonl")).text()) as ReplayEvent[];
		expect(events.filter(event => event.kind === "status" && event.name === "network-refused")).toEqual([]);
		expect(readReplayServiceEvidence(dir, proxyEvents)?.proxyRefusals).toHaveLength(1);
	} finally {
		proxy.stop();
		await dispatch.stop(true);
	}
}, 60_000);

// Opening a session compresses skill descriptions through the smol role in the background, before the turn. Its
// completion reaches the stand-in through the head's own compressor and transport: the stop process records the provider
// and model it was sent for, and answers in that model's wire API, which here is not the stop model's.
it("answers a background smol completion in the smol model's API and records the provider and model it was sent for", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "replay-preload-"));
	scratch.push(dir);
	const { inputFile, processDir } = await replayInput(dir, "partial", "http://127.0.0.1:9", "http://127.0.0.1:9");
	const modelsFile = path.join(dir, "routed", "models.yml");
	await Bun.write(
		modelsFile,
		Bun.YAML.stringify({
			providers: {
				"smol-gw": {
					baseUrl: REPLAY_MODEL_BASE_URL,
					apiKey: REPLAY_MODEL_STANDIN_AUTH,
					api: "openai-completions",
					models: [
						{
							id: "smol-fixture",
							name: "Smol Fixture",
							input: ["text"],
							contextWindow: 128_000,
							maxTokens: 8192,
						},
					],
				},
			},
		}),
	);
	const driver = path.join(dir, "compress.ts");
	await Bun.write(
		driver,
		`import { Database } from "bun:sqlite";
import { ModelRegistry } from ${JSON.stringify(path.resolve(import.meta.dir, "../../../src/config/model-registry.ts"))};
import { Settings } from ${JSON.stringify(path.resolve(import.meta.dir, "../../../src/config/settings.ts"))};
import { createSkillDescriptionCompressor } from ${JSON.stringify(path.resolve(import.meta.dir, "../../../src/extensibility/skill-descriptions.ts"))};
import { AuthStorage, SqliteAuthCredentialStore } from ${JSON.stringify(path.resolve(import.meta.dir, "../../../src/session/auth-storage.ts"))};
const settings = Settings.isolated({ modelRoles: { smol: "smol-gw/smol-fixture" } });
const registry = new ModelRegistry(new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:"))), process.argv[2], { settings });
const compressor = createSkillDescriptionCompressor(registry, settings);
let text;
try {
	text = await compressor.compress("skill", "A skill description.", "Compress this description.");
} catch (error) {
	text = error.message;
}
console.log(JSON.stringify({ model: compressor.modelKey(), text }));
process.exit(0);
`,
	);
	const { output, stderr, exitCode } = await preloaded(dir, inputFile, driver, modelsFile);
	expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
	expect(JSON.parse(output)).toEqual({
		model: "smol-gw/smol-fixture",
		text: "## Summary\nSynthetic replay compaction summary.\n",
	});
	const events = Bun.JSONL.parse(await Bun.file(path.join(processDir, "events.jsonl")).text()) as ReplayEvent[];
	const completions = events.filter(
		(event): event is RequestEvent =>
			event.kind === "request" && event.service === "model" && event.requestKind === "completion",
	);
	expect(
		completions.map(event => ({ point: event.point, turnOwned: event.turnOwned, dispatched: event.dispatched })),
	).toEqual(
		(["sent", "received", "answered"] as const).map(point => ({
			point,
			turnOwned: false,
			dispatched: { provider: "smol-gw", model: "smol-fixture", api: "openai-completions" },
		})),
	);
}, 60_000);

// The compressor's work is not bounded by the turn command: a compression held at the pause gate, or a credential or
// slot await, can reach the stand-in after the turn began. It stays a background request, numbered apart, so the
// turn's own first request still gets the turn's answer and the compaction plan's usage.
it("keeps a compression held across the turn command a background request, and gives the turn's request its answer", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "replay-preload-"));
	scratch.push(dir);
	const { inputFile, processDir } = await replayInput(dir, "partial", "http://127.0.0.1:9", "http://127.0.0.1:9");
	const planFile = path.join(dir, "compaction-plan.json");
	await Bun.write(planFile, JSON.stringify({ usage: { input: 70_000, output: 50, cacheRead: 0, cacheWrite: 0 } }));
	await Bun.write(inputFile, JSON.stringify({ ...(await Bun.file(inputFile).json()), compactionPlanFile: planFile }));
	const modelsFile = path.join(dir, "routed", "models.yml");
	const gateway = (api: string, id: string) => ({
		baseUrl: REPLAY_MODEL_BASE_URL,
		apiKey: REPLAY_MODEL_STANDIN_AUTH,
		api,
		models: [{ id, name: id, input: ["text"], contextWindow: 200_000, maxTokens: 8192 }],
	});
	await Bun.write(
		modelsFile,
		Bun.YAML.stringify({
			providers: {
				"smol-gw": gateway("openai-completions", "smol-fixture"),
				anthropic: gateway("anthropic-messages", "replay-model"),
			},
		}),
	);
	const source = (file: string) => JSON.stringify(path.resolve(import.meta.dir, "../../../..", file));
	// The preload takes the turn command from its control file on its own interval, so the driver polls for the file it
	// writes back, as the runner does (`waitReceipt`).
	const driver = path.join(dir, "held.ts");
	await Bun.write(
		driver,
		`import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { agentPauseGate } from ${source("agent/src/pause.ts")};
import { completeSimple } from ${source("ai/src/stream.ts")};
import { ModelRegistry } from ${source("coding-agent/src/config/model-registry.ts")};
import { Settings } from ${source("coding-agent/src/config/settings.ts")};
import { createSkillDescriptionCompressor } from ${source("coding-agent/src/extensibility/skill-descriptions.ts")};
import { AuthStorage, SqliteAuthCredentialStore } from ${source("coding-agent/src/session/auth-storage.ts")};
const [modelsFile, processDir] = process.argv.slice(2);
const settings = Settings.isolated({ modelRoles: { smol: "smol-gw/smol-fixture" } });
const registry = new ModelRegistry(new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:"))), modelsFile, { settings });
const compressor = createSkillDescriptionCompressor(registry, settings);
agentPauseGate.pause();
const compression = compressor.compress("skill", "A skill description.", "Compress this description.").catch(error => error.message);
fs.writeFileSync(path.join(processDir, "control.json"), JSON.stringify({ id: 1, name: "turn" }));
for (let wait = 0; !fs.existsSync(path.join(processDir, "control-1.done")); wait++) {
	if (wait === 500) throw new Error("turn command unanswered");
	await Bun.sleep(10);
}
agentPauseGate.resume();
const background = await compression;
const reply = await completeSimple(registry.find("anthropic", "replay-model"), { messages: [{ role: "user", content: "Continue.", timestamp: Date.now() }] }, { apiKey: ${JSON.stringify(REPLAY_MODEL_STANDIN_AUTH)} });
const text = reply.content.filter(block => block.type === "text").map(block => block.text).join("");
const { input, output, cacheRead, cacheWrite } = reply.usage;
console.log(JSON.stringify({ background, foreground: { text, usage: { input, output, cacheRead, cacheWrite } } }));
process.exit(0);
`,
	);
	const { output, stderr, exitCode } = await preloaded(dir, inputFile, driver, modelsFile, processDir);
	expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
	expect(JSON.parse(output)).toEqual({
		background: "## Summary\nSynthetic replay compaction summary.\n",
		foreground: {
			text: "Synthetic replay answer.",
			usage: { input: 70_000, output: 50, cacheRead: 0, cacheWrite: 0 },
		},
	});
	const events = Bun.JSONL.parse(await Bun.file(path.join(processDir, "events.jsonl")).text()) as ReplayEvent[];
	const sent = events.filter(
		(event): event is RequestEvent =>
			event.kind === "request" &&
			event.service === "model" &&
			event.requestKind === "completion" &&
			event.point === "sent",
	);
	expect(sent.map(event => [event.turnOwned, event.startedBy ?? null, event.dispatched?.model])).toEqual([
		[false, "skill-description", "smol-fixture"],
		[true, null, "replay-model"],
	]);
}, 60_000);

// Under `providers.maxInFlightRequests`, pi-ai holds a provider's slot from before dispatch until the response is read
// (stream.ts `acquireProviderInFlightSlot`). A compression that shares the stop's provider and reaches the stand-in
// while the turn's listener answer is held must be answered without that listener answer: only the turn's request
// releases it, and that request cannot dispatch until the compression frees the one slot. The listener answer reaches
// the hold at once, or only once the compression's reply already waits for the service calls in flight.
for (const [name, answerAtOnce] of [
	["without waiting for the listener answer held for the turn", true],
	["once the listener answer in flight when it arrived reaches the turn's hold", false],
] as const)
	it(`answers a compression that holds a one-slot provider ${name}`, async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "replay-preload-"));
		scratch.push(dir);
		const answer = Promise.withResolvers<void>();
		if (answerAtOnce) answer.resolve();
		const listener = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async () => {
				await answer.promise;
				return Response.json({ ok: true });
			},
		});
		try {
			const { inputFile, processDir } = await replayInput(
				dir,
				"partial",
				"http://127.0.0.1:9",
				"http://127.0.0.1:9",
			);
			const servicesFile = path.join(dir, "services.json");
			await Bun.write(
				servicesFile,
				JSON.stringify({ ...(await Bun.file(servicesFile).json()), listener: listener.url.origin }),
			);
			const planFile = path.join(dir, "compaction-plan.json");
			await Bun.write(
				planFile,
				JSON.stringify({ usage: { input: 70_000, output: 50, cacheRead: 0, cacheWrite: 0 } }),
			);
			await Bun.write(
				inputFile,
				JSON.stringify({
					...(await Bun.file(inputFile).json()),
					compactionPlanFile: planFile,
					listenerHoldMs: 10_000,
				}),
			);
			const modelsFile = path.join(dir, "routed", "models.yml");
			const model = (id: string) => ({ id, name: id, input: ["text"], contextWindow: 200_000, maxTokens: 8192 });
			await Bun.write(
				modelsFile,
				Bun.YAML.stringify({
					providers: {
						gw: {
							baseUrl: REPLAY_MODEL_BASE_URL,
							apiKey: REPLAY_MODEL_STANDIN_AUTH,
							api: "openai-completions",
							models: [model("smol-fixture"), model("replay-model")],
						},
					},
				}),
			);
			const source = (file: string) => JSON.stringify(path.resolve(import.meta.dir, "../../../..", file));
			// The driver polls the preload's control and event files, which the preload writes on its own schedule, as the
			// runner does (`waitReceipt`).
			const driver = path.join(dir, "slot.ts");
			await Bun.write(
				driver,
				`import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { completeSimple } from ${source("ai/src/stream.ts")};
import { ModelRegistry } from ${source("coding-agent/src/config/model-registry.ts")};
import { Settings } from ${source("coding-agent/src/config/settings.ts")};
import { createSkillDescriptionCompressor } from ${source("coding-agent/src/extensibility/skill-descriptions.ts")};
import { AuthStorage, SqliteAuthCredentialStore } from ${source("coding-agent/src/session/auth-storage.ts")};
const [modelsFile, processDir, listenerUrl] = process.argv.slice(2);
const until = async (done, what) => {
	for (let wait = 0; !done(); wait++) {
		if (wait === 1000) throw new Error(what);
		await Bun.sleep(10);
	}
};
const eventsFile = path.join(processDir, "events.jsonl");
const logged = match => fs.existsSync(eventsFile) && fs.readFileSync(eventsFile, "utf8").split("\\n").filter(Boolean).some(line => match(JSON.parse(line)));
const settings = await Settings.init({
	inMemory: true,
	cwd: process.cwd(),
	agentDir: path.join(process.cwd(), "agent"),
	overrides: { modelRoles: { smol: "gw/smol-fixture" }, providers: { maxInFlightRequests: { gw: 1 } } },
});
const registry = new ModelRegistry(new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:"))), modelsFile, { settings });
const compressor = createSkillDescriptionCompressor(registry, settings);
fs.writeFileSync(path.join(processDir, "control.json"), JSON.stringify({ id: 1, name: "turn" }));
await until(() => fs.existsSync(path.join(processDir, "control-1.done")), "turn command unanswered");
const held = fetch(listenerUrl + "/registered").then(response => response.status, error => error.message);
await until(() => logged(event => event.service === "listener" && event.point === "sent"), "listener request unsent");
const compression = compressor.compress("skill", "A skill description.", "Compress this description.").catch(error => error.message);
await until(() => logged(event => event.startedBy === "skill-description" && event.point === "sent"), "compression unsent");
const reply = await completeSimple(registry.find("gw", "replay-model"), { messages: [{ role: "user", content: "Continue.", timestamp: Date.now() }] }, { apiKey: ${JSON.stringify(REPLAY_MODEL_STANDIN_AUTH)} });
const text = reply.content.filter(block => block.type === "text").map(block => block.text).join("");
const { input, output, cacheRead, cacheWrite } = reply.usage;
console.log(JSON.stringify({ background: await compression, foreground: { text, usage: { input, output, cacheRead, cacheWrite } }, listener: await held }));
process.exit(0);
`,
			);
			const run = preloaded(dir, inputFile, driver, modelsFile, processDir, listener.url.origin);
			if (!answerAtOnce) {
				const eventsFile = path.join(processDir, "events.jsonl");
				const received = async (): Promise<boolean> =>
					(
						await Bun.file(eventsFile)
							.text()
							.catch(() => "")
					)
						.split("\n")
						.some(
							line => line.includes('"startedBy":"skill-description"') && line.includes('"point":"received"'),
						);
				for (let wait = 0; wait < 3000 && !(await received()); wait++) await Bun.sleep(10);
				answer.resolve();
			}
			const { output, stderr, exitCode } = await run;
			expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
			const events = Bun.JSONL.parse(await Bun.file(path.join(processDir, "events.jsonl")).text()) as ReplayEvent[];
			expect(events.filter(event => event.kind === "status" && event.name === "listener-hold-expired")).toEqual([]);
			expect(JSON.parse(output)).toEqual({
				background: "## Summary\nSynthetic replay compaction summary.\n",
				foreground: {
					text: "Synthetic replay answer.",
					usage: { input: 70_000, output: 50, cacheRead: 0, cacheWrite: 0 },
				},
				listener: 200,
			});
			// The one slot orders the compression's answer before the turn's request is sent; the turn's request releases the
			// listener answer, which lands before the turn's reply.
			const requests = events.filter(
				(event): event is RequestEvent =>
					event.kind === "request" && (event.service === "listener" || event.requestKind === "completion"),
			);
			expect(requests.map(event => [event.service, event.point, event.dispatched?.model ?? null])).toEqual([
				["listener", "sent", null],
				["model", "sent", "smol-fixture"],
				["model", "received", "smol-fixture"],
				["model", "answered", "smol-fixture"],
				["model", "sent", "replay-model"],
				["model", "received", "replay-model"],
				["listener", "received", null],
				["listener", "answered", null],
				["model", "answered", "replay-model"],
			]);
		} finally {
			listener.stop(true);
		}
	}, 60_000);

// The partial way's manager appends a compaction at once, and the full way's builds its record first, across turns of
// the event loop. Each child loads the session manager through this preload's rewrite: both paths must load, take the
// compaction's one fixed id, and record its build's begin and end.
it("loads the session manager through the rewrite, with one fixed compaction id and one build on either path", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "replay-preload-"));
	scratch.push(dir);
	const driver = path.join(dir, "compact.ts");
	await Bun.write(
		driver,
		`import { SessionManager } from ${JSON.stringify(path.resolve(import.meta.dir, "../../../src/session/session-manager.ts"))};
import { registerSessionReducer, sessionReducersDigest } from ${JSON.stringify(path.resolve(import.meta.dir, "../../../src/session/session-reducers.ts"))};
let settingsCalls = 0;
let settingsReads = 0;
let payloadReads = 0;
registerSessionReducer({ id: "test.preload-settings", version: 1, scope: "file", retains: "nothing", init: () => null, step() {}, read: state => state, validate: state => state === null }, { settings: () => { settingsCalls++; return { get value() { settingsReads++; return "unchanged"; } }; } });
sessionReducersDigest();
const manager = SessionManager.inMemory("/project");
for (let index = 0; index < 3; index++) manager.appendMessage({ role: "user", content: "turn " + index, timestamp: Date.now() });
const kept = manager.appendMessage({ role: "user", content: "kept turn", timestamp: Date.now() });
const observer = globalThis[Symbol.for("omp.resume-replay.observer")];
const maintenance = { __replaySnapshot: () => ({ model: null, settings: null, window: 0 }) };
const options = { preserveData: { get openaiRemoteCompaction() { payloadReads++; return undefined; } } };
const id = await observer.call(maintenance, "SessionMaintenance.runAutoCompaction", ["threshold"], () => process.argv[2] === "full"
	? manager.appendCompactionBuilt("summary", undefined, kept, 1000, options)
	: manager.appendCompaction("summary", undefined, kept, 1000, options));
const leaf = manager.getLeafEntry();
observer.written(leaf, JSON.stringify(leaf));
console.log(JSON.stringify({ id, appended: leaf?.type === "compaction" ? leaf.id : null, resume: leaf?.type === "compaction" && leaf.resume !== undefined, callbacks: [settingsCalls > 0, settingsReads > 0, payloadReads > 0] }));
`,
	);
	const ways = [];
	for (const way of ["partial", "full"] as const) {
		const { inputFile, processDir } = await replayInput(dir, way, "http://127.0.0.1:9", "http://127.0.0.1:9");
		const { output, stderr, exitCode } = await preloaded(dir, inputFile, driver, way);
		const events = Bun.JSONL.parse(await Bun.file(path.join(processDir, "events.jsonl")).text()) as ReplayEvent[];
		expect(
			events.filter(event => event.kind === "status" && event.name === "compaction-final-section-callback"),
		).toEqual([]);
		const builds = events.filter(
			(event): event is OperationEvent => event.kind === "operation" && event.name === "buildResumeRecordCandidate",
		);
		const fullFold = builds.find(event => event.reason === "full-fold");
		const provenance = fullFold?.snapshotFile ? await Bun.file(fullFold.snapshotFile).json() : null;
		const written = events.find(
			(event): event is CompactionEvent => event.kind === "compaction" && event.point === "written",
		);
		ways.push({
			exitCode,
			stderr,
			compaction: output.trim() === "" ? null : JSON.parse(output),
			builds: builds.map(event => [event.point, event.operation === builds[0]!.operation, event.reason ?? null]),
			recorded: events.flatMap(event =>
				event.kind === "entry-recorded" ? [[event.entryType, event.operationName]] : [],
			),
			attachedFile: provenance
				? {
						matches: written?.recordFile === provenance.recordFile,
						record: await Bun.file(provenance.recordFile).json(),
					}
				: null,
		});
	}
	const id = digest(`7:${JSON.stringify(["compaction", null])}:0:0`).slice(0, 8);
	expect(ways).toEqual([
		{
			exitCode: 0,
			stderr: "",
			attachedFile: null,
			compaction: { id, appended: id, resume: true, callbacks: [true, true, true] },
			builds: [
				["begin", true, null],
				["end", true, null],
			],
			recorded: [
				["message", "SessionManager.appendMessage"],
				["message", "SessionManager.appendMessage"],
				["message", "SessionManager.appendMessage"],
				["message", "SessionManager.appendMessage"],
				["compaction", "SessionManager.appendCompaction"],
			],
		},
		{
			exitCode: 0,
			stderr: "",
			compaction: { id, appended: id, resume: true, callbacks: [true, true, true] },
			attachedFile: { matches: true, record: expect.objectContaining({ builtAt: Date.UTC(2026, 11, 20, 12) }) },
			builds: [
				["begin", true, null],
				["end", true, "full-fold"],
			],
			recorded: [
				["message", "SessionManager.appendMessage"],
				["message", "SessionManager.appendMessage"],
				["message", "SessionManager.appendMessage"],
				["message", "SessionManager.appendMessage"],
				["compaction", "SessionManager.appendCompactionBuilt"],
			],
		},
	]);
}, 120_000);

it("keeps caller payload getters outside the final compaction section in the real preload", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "replay-final-section-"));
	scratch.push(dir);
	const driver = path.join(dir, "getter.ts");
	await Bun.write(
		driver,
		`import { SessionManager } from ${JSON.stringify(path.resolve(import.meta.dir, "../../../src/session/session-manager.ts"))};
const manager = SessionManager.inMemory("/project");
manager.appendMessage({ role: "user", content: "before", timestamp: Date.now() });
const kept = manager.appendMessage({ role: "user", content: "kept", timestamp: Date.now() });
const observer = globalThis[Symbol.for("omp.resume-replay.observer")];
const emit = observer.emit.bind(observer);
const abort = new AbortController();
let armed = false;
observer.emit = (event, ...args) => {
	const result = emit(event, ...args);
	if (event.kind === "operation" && event.name === "buildResumeRecordCandidate" && event.point === "end") armed = true;
	return result;
};
let reads = 0;
const preserveData = { get openaiRemoteCompaction() { reads++; if (armed) abort.abort(); return undefined; } };
const id = await manager.appendCompactionBuilt("summary", undefined, kept, 1000, { preserveData }, abort.signal);
console.log(JSON.stringify({ appended: manager.getLeafEntry()?.id === id, reads, armed }));
`,
	);
	const { inputFile, processDir } = await replayInput(dir, "full", "http://127.0.0.1:9", "http://127.0.0.1:9");
	const result = await preloaded(dir, inputFile, driver);
	const events = Bun.JSONL.parse(await Bun.file(path.join(processDir, "events.jsonl")).text()) as ReplayEvent[];
	expect(
		events.filter(event => event.kind === "status" && event.name === "compaction-final-section-callback"),
	).toEqual([]);
	expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({ exitCode: 0, stderr: "" });
	expect(JSON.parse(result.output)).toEqual({ appended: true, reads: 1, armed: true });
}, 120_000);

it.each(["getter", "plain"] as const)(
	"keeps reducer-retained fold copies out of final carried serialization (%s)",
	async mutation => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "replay-retained-fold-"));
		scratch.push(dir);
		const driver = path.join(dir, "retained-fold.ts");
		await Bun.write(
			driver,
			`import { SessionManager } from ${JSON.stringify(path.resolve(import.meta.dir, "../../../src/session/session-manager.ts"))};
import { registerSessionReducer } from ${JSON.stringify(path.resolve(import.meta.dir, "../../../src/session/session-reducers.ts"))};
import { registerCarryRule } from ${JSON.stringify(path.resolve(import.meta.dir, "../../../src/session/cold-entry-policy.ts"))};
const observer = globalThis[Symbol.for("omp.resume-replay.observer")];
const abort = new AbortController();
let retained;
let ready = false;
let installed = false;
let reads = 0;
registerCarryRule("test.retained-fold", "all");
registerSessionReducer({
	id: "test.retained-fold", version: 1, scope: "file", retains: "nothing",
	init: () => null,
	step(state, entry) {
		if (entry.type === "custom" && entry.customType === "test.retained-fold") {
			retained = entry;
		}
	},
	read: state => state, validate: state => state === null
}, { settings: () => {
	if (ready && retained && !installed) {
		installed = true;
		if (process.argv[2] === "getter") Object.defineProperty(retained.data, "text", { enumerable: true, configurable: true, get() { reads++; abort.abort(); return "mutated"; } });
		else retained.data.text = "mutated";
	}
	return "unchanged";
} });
const manager = SessionManager.inMemory("/project");
const target = manager.appendCustomEntry("test.retained-fold", { text: "journal" });
const kept = manager.appendMessage({ role: "user", content: "kept", timestamp: Date.now() });
const emit = observer.emit.bind(observer);
observer.emit = (event, ...args) => {
	const result = emit(event, ...args);
	if (event.kind === "operation" && event.name === "buildResumeRecordCandidate" && event.point === "end") ready = true;
	return result;
};
const id = await manager.appendCompactionBuilt("summary", undefined, kept, 1000, {}, abort.signal);
const entry = manager.getLeafEntry();
const carried = entry?.type === "compaction" ? entry.resume?.carried.find(item => item.entry.id === target)?.entry.data : null;
console.log(JSON.stringify({ appended: entry?.id === id, installed, reads, aborted: abort.signal.aborted, carried, journal: manager.getEntry(target).data, separate: retained.data !== manager.getEntry(target).data }));
`,
		);
		const { inputFile, processDir } = await replayInput(dir, "full", "http://127.0.0.1:9", "http://127.0.0.1:9");
		const result = await preloaded(dir, inputFile, driver, mutation);
		const events = Bun.JSONL.parse(await Bun.file(path.join(processDir, "events.jsonl")).text()) as ReplayEvent[];
		expect(
			events.filter(event => event.kind === "status" && event.name === "compaction-final-section-callback"),
		).toEqual([]);
		expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({ exitCode: 0, stderr: "" });
		expect(JSON.parse(result.output)).toEqual({
			appended: true,
			installed: true,
			reads: 0,
			aborted: false,
			carried: { text: "journal" },
			journal: { text: "journal" },
			separate: true,
		});
	},
	120_000,
);

it("keeps a real partial manager's compaction payload cloneable through the built fallback", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "replay-partial-payload-"));
	scratch.push(dir);
	const driver = path.join(dir, "partial-payload.ts");
	await Bun.write(
		driver,
		`import { SessionManager } from ${JSON.stringify(path.resolve(import.meta.dir, "../../../src/session/session-manager.ts"))};
import { FileSessionStorage } from ${JSON.stringify(path.resolve(import.meta.dir, "../../../src/session/session-storage.ts"))};
import { registerCarryRule } from ${JSON.stringify(path.resolve(import.meta.dir, "../../../src/session/cold-entry-policy.ts"))};
import { structuredCloneDeep } from ${JSON.stringify(path.resolve(import.meta.dir, "../../../../utils/src/json-clone.ts"))};
registerCarryRule("test.partial-payload-padding", "none");
const seed = SessionManager.create(process.cwd(), process.cwd(), new FileSessionStorage(), { suppressBreadcrumb: true });
await seed.ensureOnDisk();
for (let index = 0; index < 4; index++) seed.appendCustomEntry("test.partial-payload-padding", { text: "x".repeat(400000) });
const firstKept = seed.appendMessage({ role: "user", content: "first kept", timestamp: Date.now() });
seed.appendCompaction("first summary", undefined, firstKept, 1000);
const file = seed.getSessionFile();
await seed.close();
const manager = await SessionManager.open(file, process.cwd(), new FileSessionStorage(), { suppressBreadcrumb: true });
const partialBefore = !manager.isHistoryLoaded();
const kept = manager.appendMessage({ role: "user", content: "new kept", timestamp: Date.now() });
const details = { tag: "details", when: new Date("2026-12-20T12:00:00Z") };
const preserveData = { tag: "preserved", nested: [1, 2] };
const id = await manager.appendCompactionBuilt("second summary", undefined, kept, 1000, { details, preserveData });
const entry = manager.getLeafEntry();
let cloneError = null;
let cloned;
try { cloned = structuredCloneDeep(entry); }
catch (error) { cloneError = error.name; }
console.log(JSON.stringify({
	partialBefore, partialAfter: !manager.isHistoryLoaded(), appended: entry?.id === id,
	cloneError, detailsIdentity: entry?.details === details, preserveIdentity: entry?.preserveData === preserveData,
	details: cloned?.details, preserveData: cloned?.preserveData, date: Object.prototype.toString.call(cloned?.details.when) === "[object Date]"
}));
await manager.close();
`,
	);
	const { inputFile } = await replayInput(dir, "partial", "http://127.0.0.1:9", "http://127.0.0.1:9");
	const result = await preloaded(dir, inputFile, driver);
	expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({ exitCode: 0, stderr: "" });
	expect(JSON.parse(result.output)).toEqual({
		partialBefore: true,
		partialAfter: true,
		appended: true,
		cloneError: null,
		detailsIdentity: true,
		preserveIdentity: true,
		details: { tag: "details", when: "2026-12-20T12:00:00.000Z" },
		preserveData: { tag: "preserved", nested: [1, 2] },
		date: true,
	});
}, 120_000);

it.each(["settings callback", "payload getter", "entry_patch", "tool_result_prune", "custom body"] as const)(
	"names an r71-shaped %s in the real preload final section",
	async kind => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "replay-final-tripwire-"));
		scratch.push(dir);
		const driver = path.join(dir, "forbidden.ts");
		await Bun.write(
			driver,
			`import { SessionManager } from ${JSON.stringify(path.resolve(import.meta.dir, "../../../src/session/session-manager.ts"))};
import { registerSessionReducer, sessionReducersDigest } from ${JSON.stringify(path.resolve(import.meta.dir, "../../../src/session/session-reducers.ts"))};
import { laterChangesBeforeCut } from ${JSON.stringify(path.resolve(import.meta.dir, "../../../src/session/resume-record.ts"))};
let calls = 0;
const settings = () => { calls++; return "unchanged"; };
registerSessionReducer({ id: "000.test.forbidden", version: 1, scope: "file", retains: "nothing", init: () => null, step() {}, read: state => state, validate: state => state === null }, { settings });
const manager = SessionManager.inMemory("/project");
manager.appendMessage({ role: "user", content: "before", timestamp: Date.now() });
const kept = manager.appendMessage({ role: "user", content: "kept", timestamp: Date.now() });
const observer = globalThis[Symbol.for("omp.resume-replay.observer")];
const payload = observer.compactionPayload({ get openaiRemoteCompaction() { calls++; return undefined; } });
const kind = process.argv[2];
const entryType = kind === "custom body" ? "test.final-body" : kind;
const field = kind === "entry_patch" ? "patches" : kind === "tool_result_prune" ? "results" : "value";
const journal = kind === "entry_patch" || kind === "tool_result_prune" || kind === "custom body";
let entryId;
const invoke = () => {
	if (kind === "settings callback") sessionReducersDigest();
	else if (journal && kind !== "custom body") laterChangesBeforeCut([], 0, [manager.getEntry(entryId)]);
	else if (journal) observer.compactionJournalEntry(manager.getEntry(entryId)).data[field];
	else payload.openaiRemoteCompaction;
};
const finalSection = observer.compactionFinalSection.bind(observer);
observer.compactionFinalSection = enter => {
	finalSection(enter);
	if (!enter) return;
	invoke();
};
const emit = observer.emit.bind(observer);
observer.emit = (event, ...args) => {
	const result = emit(event, ...args);
	if (journal && !entryId && event.kind === "operation" && event.name === "buildResumeRecordCandidate" && event.point === "end") {
		entryId = manager.appendCustomEntry(entryType, Object.freeze({ get [field]() { calls++; return []; } }));
	}
	return result;
};
let error = null;
try { await manager.appendCompactionBuilt("summary", undefined, kept, 1000); }
catch (caught) { error = caught.message; }
const appended = manager.getLeafEntry()?.type === "compaction";
observer.compactionFinalSection = finalSection;
const inserted = observer.compactionInserted.bind(observer);
let afterInsertion = false;
observer.compactionInserted = type => {
	inserted(type);
	if (type === "compaction") { invoke(); afterInsertion = true; }
};
await manager.appendCompactionBuilt("second summary", undefined, kept, 1000);
console.log(JSON.stringify({ error, appended, afterInsertion }));
`,
		);
		const { inputFile, processDir } = await replayInput(dir, "full", "http://127.0.0.1:9", "http://127.0.0.1:9");
		const result = await preloaded(dir, inputFile, driver, kind);
		const label =
			kind === "settings callback"
				? "settings:000.test.forbidden"
				: kind === "entry_patch"
					? "entry-data:entry_patch.patches"
					: kind === "tool_result_prune"
						? "entry-data:tool_result_prune.results"
						: kind === "custom body"
							? "entry-data:test.final-body.value"
							: "payload.openaiRemoteCompaction";
		const events = Bun.JSONL.parse(await Bun.file(path.join(processDir, "events.jsonl")).text()) as ReplayEvent[];
		expect(
			events.filter(event => event.kind === "status" && event.name === "compaction-final-section-callback"),
		).toEqual([expect.objectContaining({ ok: false, detail: label })]);
		expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({ exitCode: 0, stderr: "" });
		expect(JSON.parse(result.output)).toEqual({
			error: `replay-compaction-final-section-callback:${label}`,
			appended: false,
			afterInsertion: true,
		});
	},
	120_000,
);

it("rebuilds a pre-cut mutation during source filing and attaches only the matching record and source", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "replay-filing-mutation-"));
	scratch.push(dir);
	const driver = path.join(dir, "mutate.ts");
	await Bun.write(
		driver,
		`import { SessionManager } from ${JSON.stringify(path.resolve(import.meta.dir, "../../../src/session/session-manager.ts"))};
import { registerCarryRule } from ${JSON.stringify(path.resolve(import.meta.dir, "../../../src/session/cold-entry-policy.ts"))};
import { sessionReducersDigest } from ${JSON.stringify(path.resolve(import.meta.dir, "../../../src/session/session-reducers.ts"))};
sessionReducersDigest();
registerCarryRule("filing-padding", "none");
const manager = SessionManager.inMemory("/project");
const target = manager.appendCustomEntry("filing-target", { version: "before" });
for (let index = 0; index < 512; index++) manager.appendCustomEntry("filing-padding", { text: "x".repeat(16384) });
const kept = manager.appendMessage({ role: "user", content: "kept", timestamp: Date.now() });
const observer = globalThis[Symbol.for("omp.resume-replay.observer")];
const emit = observer.emit.bind(observer);
let scheduled = false;
let mutated = false;
observer.emit = (event, ...args) => {
	const result = emit(event, ...args);
	if (!scheduled && event.kind === "operation" && event.name === "replay.full-fold-evidence" && event.point === "begin") {
		scheduled = true;
		setImmediate(() => {
			manager.updateEntryBody(target, entry => { entry.data = { version: "after" }; });
			mutated = true;
		});
	}
	return result;
};
const maintenance = { __replaySnapshot: () => ({ model: null, settings: null, window: 0 }) };
const id = await observer.call(maintenance, "SessionMaintenance.runAutoCompaction", ["threshold"], () =>
	manager.appendCompactionBuilt("summary", undefined, kept, 1000));
const entry = manager.getLeafEntry();
observer.written(entry, JSON.stringify(entry));
console.log(JSON.stringify({ id, mutated, carried: entry.resume.carried.find(item => item.entry.id === target)?.entry.data }));
`,
	);
	const { inputFile, processDir } = await replayInput(dir, "full", "http://127.0.0.1:9", "http://127.0.0.1:9");
	const result = await preloaded(dir, inputFile, driver);
	expect({ code: result.exitCode, stderr: result.stderr }).toEqual({ code: 0, stderr: "" });
	expect(JSON.parse(result.output)).toMatchObject({ mutated: true, carried: { version: "after" } });
	const events = Bun.JSONL.parse(await Bun.file(path.join(processDir, "events.jsonl")).text()) as ReplayEvent[];
	const builds = events.filter(
		(event): event is OperationEvent => event.kind === "operation" && event.reason === "full-fold",
	);
	const evidence = [];
	for (const build of builds) {
		const proof = await Bun.file(build.snapshotFile!).json();
		const record = await Bun.file(proof.recordFile).json();
		const source = Bun.JSONL.parse(await Bun.file(proof.sourceFile).text()) as {
			customType?: string;
			data?: unknown;
		}[];
		evidence.push({
			matches: proof.buildOperation === build.operation && proof.compactionId === JSON.parse(result.output).id,
			record:
				record?.carried.find(
					(item: { entry: { customType?: string } }) => item.entry.customType === "filing-target",
				)?.entry.data ?? null,
			source: source.find(entry => entry.customType === "filing-target")?.data,
		});
	}
	expect(evidence).toEqual([
		{ matches: true, record: null, source: { version: "before" } },
		{ matches: true, record: { version: "after" }, source: { version: "after" } },
	]);
}, 120_000);

it("files the actual full-fold source when the product rejects a previous record", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "replay-filing-fallback-"));
	scratch.push(dir);
	const driver = path.join(dir, "fallback.ts");
	await Bun.write(
		driver,
		`import { SessionManager } from ${JSON.stringify(path.resolve(import.meta.dir, "../../../src/session/session-manager.ts"))};
import { buildResumeRecordCandidate } from ${JSON.stringify(path.resolve(import.meta.dir, "../../../src/session/resume-record.ts"))};
const manager = SessionManager.inMemory("/project");
manager.appendMessage({ role: "user", content: "before", timestamp: Date.now() });
const first = manager.appendMessage({ role: "user", content: "first kept", timestamp: Date.now() });
manager.appendCompaction("first", undefined, first, 1000);
const kept = manager.appendMessage({ role: "user", content: "new kept", timestamp: Date.now() });
let rejected = false;
const record = buildResumeRecordCandidate({
	sessionId: manager.getSessionId(),
	entries: manager.getEntries(),
	path: manager.getBranch(),
	compaction: { type: "compaction", id: "fallback", firstKeptEntryId: kept, summary: "next", tokensBefore: 1000 },
	copy: entry => JSON.parse(JSON.stringify(entry)),
	now: Date.now(),
	holdsEveryEntry: true,
	baseProvenanceInvalid: () => { rejected = true; return true; },
});
console.log(JSON.stringify({ rejected, count: record?.entryCount }));
`,
	);
	const { inputFile, processDir } = await replayInput(dir, "full", "http://127.0.0.1:9", "http://127.0.0.1:9");
	const result = await preloaded(dir, inputFile, driver);
	expect({ code: result.exitCode, stderr: result.stderr, output: result.output.trim() }).toEqual({
		code: 0,
		stderr: "",
		output: '{"rejected":true,"count":3}',
	});
	const events = Bun.JSONL.parse(await Bun.file(path.join(processDir, "events.jsonl")).text()) as ReplayEvent[];
	const build = events.find(
		(event): event is OperationEvent =>
			event.kind === "operation" && event.reason === "full-fold" && event.compactionId === "fallback",
	)!;
	const proof = await Bun.file(build.snapshotFile!).json();
	expect({ operation: proof.buildOperation, count: proof.inputEntryCount, base: proof.baseRecordId }).toEqual({
		operation: build.operation,
		count: 4,
		base: null,
	});
	const source = Bun.JSONL.parse(await Bun.file(proof.sourceFile).text()) as { type: string }[];
	expect(source.map(entry => entry.type)).toEqual(["message", "message", "compaction", "message"]);
}, 120_000);

it("keeps cancelled compaction ordinals and evidence separate from the next attached compaction", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "replay-filing-cancel-"));
	scratch.push(dir);
	const driver = path.join(dir, "cancel.ts");
	await Bun.write(
		driver,
		`import { SessionManager } from ${JSON.stringify(path.resolve(import.meta.dir, "../../../src/session/session-manager.ts"))};
import { registerCarryRule } from ${JSON.stringify(path.resolve(import.meta.dir, "../../../src/session/cold-entry-policy.ts"))};
import { sessionReducersDigest } from ${JSON.stringify(path.resolve(import.meta.dir, "../../../src/session/session-reducers.ts"))};
sessionReducersDigest();
registerCarryRule("cancel-padding", "none");
const manager = SessionManager.inMemory("/project");
for (let index = 0; index < 512; index++) manager.appendCustomEntry("cancel-padding", { text: "x".repeat(16384) });
const kept = manager.appendMessage({ role: "user", content: "kept", timestamp: Date.now() });
const observer = globalThis[Symbol.for("omp.resume-replay.observer")];
const emit = observer.emit.bind(observer);
const abort = new AbortController();
let scheduled = false;
observer.emit = (event, ...args) => {
	const result = emit(event, ...args);
	if (!scheduled && event.kind === "operation" && event.name === "replay.full-fold-evidence" && event.point === "begin") {
		scheduled = true;
		setImmediate(() => abort.abort());
	}
	return result;
};
const cancelled = await manager.appendCompactionBuilt("cancelled", undefined, kept, 1000, {}, abort.signal);
const maintenance = { __replaySnapshot: () => ({ model: null, settings: null, window: 0 }) };
const next = await observer.call(maintenance, "SessionMaintenance.runAutoCompaction", ["threshold"], () =>
	manager.appendCompactionBuilt("accepted", undefined, kept, 1000));
const entry = manager.getLeafEntry();
observer.written(entry, JSON.stringify(entry));
console.log(JSON.stringify({ cancelled: cancelled ?? null, next, appended: entry.id }));
`,
	);
	const { inputFile, processDir } = await replayInput(dir, "full", "http://127.0.0.1:9", "http://127.0.0.1:9");
	const result = await preloaded(dir, inputFile, driver);
	expect({ code: result.exitCode, stderr: result.stderr, output: result.output.trim() }).toEqual({
		code: 0,
		stderr: "",
		output: '{"cancelled":null,"next":"d4c67f60","appended":"d4c67f60"}',
	});
	const events = Bun.JSONL.parse(await Bun.file(path.join(processDir, "events.jsonl")).text()) as ReplayEvent[];
	const builds = events.filter(
		(event): event is OperationEvent => event.kind === "operation" && event.name === "buildResumeRecordCandidate",
	);
	expect(builds.map(build => [build.point, build.compactionId])).toEqual([
		["begin", "d4bc636d"],
		["begin", "d4c67f60"],
		["end", "d4c67f60"],
	]);
	const proof = await Bun.file(builds[2]!.snapshotFile!).json();
	const written = events.find(
		(event): event is CompactionEvent => event.kind === "compaction" && event.point === "written",
	)!;
	expect(written.recordFile).toBe(proof.recordFile);
	const accepted = await Bun.file(written.entryFile!).json();
	expect(await Bun.file(proof.recordFile).json()).toEqual(accepted.resume);
	expect(events.filter(event => event.kind === "status" && event.name === "compaction-attempt-unrecorded")).toEqual([
		expect.objectContaining({ ok: false, detail: "d4bc636d" }),
	]);
}, 120_000);
