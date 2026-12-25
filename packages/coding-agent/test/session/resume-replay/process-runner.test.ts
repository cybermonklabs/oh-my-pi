import { afterEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ptree } from "@oh-my-pi/pi-utils";
import { RESUME_RECORD_MAX_BYTES, recordWithinCap } from "../../../src/session/resume-record";
import type { ResumeRecord } from "../../../src/session/session-entries";
import { SessionManager } from "../../../src/session/session-manager";
import { FileSessionStorage } from "../../../src/session/session-storage";
import type { ReplayEvent, ReplayModelCaller } from "./contracts";
import { type ReplayRoleModels, replayPresentedModel } from "./models-routing";
import {
	assertReplayModelCompletions,
	copyReplayModelsConfig,
	keepReplayStderr,
	readEndedReplayEvents,
	readReplayEvents,
	readWayEvents,
	replayCompactionRecordSizes,
	replayModelChanges,
	replayPluginRoot,
	replaySessionFile,
	replayWayCompleted,
	watchReplayRss,
} from "./process-runner";

const scratch: string[] = [];
afterEach(async () => {
	for (const dir of scratch.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function scratchDir(prefix: string): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	scratch.push(dir);
	return dir;
}

// The child's models.yml is the routed file the build checked, whose bytes the manifest's digest names.
it("gives the child the manifest's models file only when its bytes are the ones the manifest's digest names", async () => {
	const dir = await scratchDir("replay-models-config-");
	const modelsConfigFile = path.join(dir, "routed.yml");
	const routed = "providers: {}\n";
	await Bun.write(modelsConfigFile, routed);
	const child = path.join(dir, "agent", "models.yml");
	await fs.mkdir(path.dirname(child));
	const otherDigest = new Bun.CryptoHasher("sha256").update("providers: { other: {} }\n").digest("hex");
	await expect(copyReplayModelsConfig({ modelsConfigFile, modelsConfigDigest: otherDigest }, child)).rejects.toThrow(
		"replay-models-config-digest-mismatch",
	);
	expect(await Bun.file(child).exists()).toBe(false);
	const routedDigest = new Bun.CryptoHasher("sha256").update(routed).digest("hex");
	await copyReplayModelsConfig({ modelsConfigFile, modelsConfigDigest: routedDigest }, child);
	expect(await Bun.file(child).text()).toBe(routed);
});

it("probes selected capabilities of the child's active model against the recorded descriptor at the stand-in's address", () => {
	const recorded = getBundledModel("google", "gemini-2.5-flash");
	if (!recorded) throw new Error("fixture-model-missing");
	expect(replayModelChanges(replayPresentedModel(recorded), recorded)).toEqual([]);
	expect(replayModelChanges(recorded, recorded)).toEqual(["baseUrl"]);
	expect(
		replayModelChanges(
			{ ...replayPresentedModel(recorded), contextWindow: (recorded.contextWindow ?? 0) + 1 },
			recorded,
		),
	).toEqual(["contextWindow"]);
});

/**
 * A model completion the stand-in received, dispatched for `dispatched` as the stop process recorded it, its body
 * naming `model`: turn-owned, or sent at the open before the turn, by the skill-description compressor where
 * `startedBy` says so.
 */
async function completion(
	dir: string,
	requestId: number,
	turnOwned: boolean,
	dispatched: ReplayModelCaller | undefined,
	model: string,
	startedBy?: "skill-description",
): Promise<ReplayEvent> {
	const bodyFile = path.join(dir, `${requestId}-request-model.body`);
	await Bun.write(bodyFile, JSON.stringify({ model, messages: [] }));
	return {
		process: 1,
		stop: 1,
		way: "partial",
		order: requestId,
		operation: 0,
		phase: turnOwned ? "turn" : "startup",
		elapsedMs: requestId,
		rssBytes: 1,
		kind: "request",
		service: "model",
		requestKind: "completion",
		requestId,
		bodyFile,
		bodyDigest: "0".repeat(64),
		probe: false,
		turnOwned,
		point: "sent",
		...(dispatched && { dispatched }),
		...(startedBy && { startedBy }),
	};
}

// As at a stop the session's fallback served: the stop's model is not the one every role is assigned, at the same
// provider.
const SERVED = { provider: "anthropic-gw", id: "sonnet-fixture" };
const ASSIGNED = { provider: "anthropic-gw", id: "opus-fixture", api: "anthropic-messages" };
const ROLES: ReplayRoleModels = { default: ASSIGNED, smol: ASSIGNED, tiny: ASSIGNED };
const STOP_CALLER: ReplayModelCaller = { provider: "anthropic-gw", model: "sonnet-fixture", api: "anthropic-messages" };
const SMOL_CALLER: ReplayModelCaller = { provider: "anthropic-gw", model: "opus-fixture", api: "anthropic-messages" };

// Opening a session compresses skill descriptions through the smol role in the background, before the turn, so such a
// completion is held to a role's assigned model and the turn's to the stop's.
it("passes the turn's completion of the stop model and an earlier one of the smol role's model at the same provider", async () => {
	const dir = await scratchDir("replay-completions-");
	const events = [
		await completion(dir, 1, false, SMOL_CALLER, "opus-fixture"),
		await completion(dir, 2, true, STOP_CALLER, "sonnet-fixture"),
	];
	expect(() => assertReplayModelCompletions(events, SERVED, ROLES, dir)).not.toThrow();
});

it("refuses a completion before the turn of a model no role is assigned", async () => {
	const dir = await scratchDir("replay-completions-");
	const unassigned = { ...SMOL_CALLER, model: "haiku-fixture" };
	const events = [
		await completion(dir, 1, false, unassigned, "haiku-fixture"),
		await completion(dir, 2, true, STOP_CALLER, "sonnet-fixture"),
	];
	expect(() => assertReplayModelCompletions(events, SERVED, ROLES, dir)).toThrow(
		"replay-model-request-not-role-model",
	);
});

it("refuses a turn-owned completion of a role's model that is not the stop's", async () => {
	const dir = await scratchDir("replay-completions-");
	const events = [await completion(dir, 1, true, SMOL_CALLER, "opus-fixture")];
	expect(() => assertReplayModelCompletions(events, SERVED, ROLES, dir)).toThrow(
		"replay-model-request-not-stop-model",
	);
});

it("refuses a turn-owned completion of the stop model id through a declared provider no stop records", async () => {
	const dir = await scratchDir("replay-completions-");
	const events = [await completion(dir, 1, true, { ...STOP_CALLER, provider: "unused-gw" }, "sonnet-fixture")];
	expect(() => assertReplayModelCompletions(events, SERVED, ROLES, dir)).toThrow(
		"replay-model-request-not-stop-model",
	);
});

it("refuses a completion without its recorded caller, one whose body names another model, and a stop without one", async () => {
	const dir = await scratchDir("replay-completions-");
	expect(() => assertReplayModelCompletions([], SERVED, ROLES, dir)).toThrow("replay-model-request-missing");
	const uncalled = [await completion(dir, 1, true, undefined, "sonnet-fixture")];
	expect(() => assertReplayModelCompletions(uncalled, SERVED, ROLES, dir)).toThrow(
		"replay-model-request-caller-missing",
	);
	const renamed = [await completion(dir, 2, true, STOP_CALLER, "other-fixture")];
	expect(() => assertReplayModelCompletions(renamed, SERVED, ROLES, dir)).toThrow(
		"replay-model-request-not-caller-model",
	);
});

// The compressor takes the smol role's model, or the tiny role's where smol resolves none
// (skill-descriptions.ts `createSkillDescriptionCompressor`), so its completions are held to that one model.
it("holds a compressor completion to the smol role's model, and to the tiny role's where smol is assigned none", async () => {
	const dir = await scratchDir("replay-completions-");
	const slow = { provider: "anthropic-gw", id: "slow-fixture", api: "anthropic-messages" };
	const roles: ReplayRoleModels = { ...ROLES, slow };
	const smolCompression = [await completion(dir, 1, false, SMOL_CALLER, "opus-fixture", "skill-description")];
	expect(() => assertReplayModelCompletions(smolCompression, SERVED, roles, dir)).not.toThrow();
	const slowCaller = { provider: "anthropic-gw", model: "slow-fixture", api: "anthropic-messages" };
	const slowCompression = [await completion(dir, 2, false, slowCaller, "slow-fixture", "skill-description")];
	expect(() => assertReplayModelCompletions(slowCompression, SERVED, roles, dir)).toThrow(
		"replay-model-request-not-smol-model",
	);
	const tiny = { provider: "anthropic-gw", id: "haiku-fixture", api: "anthropic-messages" };
	const tinyCaller = { provider: "anthropic-gw", model: "haiku-fixture", api: "anthropic-messages" };
	const tinyCompression = [await completion(dir, 3, false, tinyCaller, "haiku-fixture", "skill-description")];
	expect(() => assertReplayModelCompletions(tinyCompression, SERVED, { default: ASSIGNED, tiny }, dir)).not.toThrow();
});

// The child can still send requests after the turn settled (a compression still pending, the settle, the drain after
// stdin closes), so the check that a completed way passes reads its whole log once the child exited.
it("fails a way whose log gains an answered wrong-model completion after the turn settled", async () => {
	const dir = await scratchDir("replay-completions-");
	const turn = await completion(dir, 1, true, STOP_CALLER, "sonnet-fixture");
	const late = { ...(await completion(dir, 2, true, SMOL_CALLER, "opus-fixture")), order: 11 };
	const settled: ReplayEvent = {
		process: 1,
		stop: 1,
		way: "partial",
		order: 10,
		operation: 0,
		phase: "turn",
		elapsedMs: 10,
		rssBytes: 1,
		kind: "status",
		name: "turn-complete",
		ok: true,
	};
	const eventsFile = path.join(dir, "events.jsonl");
	const log = (events: ReplayEvent[]) =>
		Bun.write(eventsFile, events.map(event => `${JSON.stringify(event)}\n`).join(""));
	const way = { exitCode: 0, proxyFailures: 0, storedBytes: "matched" as const, eventsFile, runDir: dir };
	const answered = (event: ReplayEvent): ReplayEvent[] =>
		(["sent", "received", "answered"] as const).map(point => ({ ...event, point }) as ReplayEvent);
	await log([...answered(turn), settled]);
	expect(replayWayCompleted(way, SERVED, ROLES)).toBe(true);
	await log([...answered(turn), settled, ...answered(late)]);
	expect(() => replayWayCompleted(way, SERVED, ROLES)).toThrow("replay-model-request-not-stop-model");
});

// pi-legion takes the session id only from a name of Oh My Pi's own form (legion packages/pi-shared/src/jj-attribution.ts,
// `TOP_LEVEL_TRANSCRIPT`); under any other name its claim start never spawns `jj config path --user`.
it("names the stop's session file as Oh My Pi names the session's own file", async () => {
	const dir = await scratchDir("replay-session-name-");
	const manager = SessionManager.create(dir, path.join(dir, "sessions"), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	manager.appendMessage({ role: "user", content: "Synthetic question.", timestamp: Date.now() });
	await manager.ensureOnDisk();
	const file = manager.getSessionFile();
	const sessionId = manager.getSessionId();
	await manager.close();
	if (!file) throw new Error("fixture-session-file-missing");
	const named = replaySessionFile(path.join(dir, "process"), {
		sessionId,
		work: { path: file, bytes: 0, sha256: "" },
	});
	expect(path.basename(named)).toBe(path.basename(file));
	const uuid = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
	expect(new RegExp(`^\\d{4}-\\d{2}-\\d{2}T[\\d-]+Z_(${uuid})\\.jsonl$`).exec(path.basename(named))?.[1]).toBe(
		sessionId,
	);
	expect(() =>
		replaySessionFile(path.join(dir, "process"), { sessionId: "other", work: { path: file, bytes: 0, sha256: "" } }),
	).toThrow("replay-session-header-invalid");
});

// Legion's launch names each plugin by its package root; a root that loads another module than the entry the records
// were built under would change every stop's reducer declarations.
it("finds the package root that declares exactly the plugin entry, and refuses one that declares more", async () => {
	const dir = await scratchDir("replay-plugin-root-");
	const root = path.join(dir, "pi-envoy");
	const entry = path.join(root, "extensions", "envoy.ts");
	await Bun.write(entry, "export default () => {};\n");
	await Bun.write(
		path.join(root, "package.json"),
		JSON.stringify({ name: "pi-envoy", omp: { extensions: ["extensions/envoy.ts"], skills: ["dist/skills"] } }),
	);
	expect(replayPluginRoot(entry)).toBe(root);
	await Bun.write(path.join(root, "extensions", "other.ts"), "export default () => {};\n");
	await Bun.write(
		path.join(root, "package.json"),
		JSON.stringify({ name: "pi-envoy", omp: { extensions: ["extensions/envoy.ts", "extensions/other.ts"] } }),
	);
	expect(() => replayPluginRoot(entry)).toThrow("replay-plugin-root-missing");
});

// The report posts each run compaction's record size beside the writer's cap, so it must be the writer's measure: a
// record the writer keeps at exactly the cap posts the cap, and one byte more posts past it.
it("posts a run compaction's record and card-times sizes as the writer measures them", async () => {
	const dir = await scratchDir("replay-record-sizes-");
	const cardTimes = "é".repeat(1000);
	const record = (padding: string): ResumeRecord => ({
		version: 1,
		sessionId: "session",
		rules: "rules",
		storeMaskRules: "off",
		reducers: { digest: "digest", states: { "pi-envoy.card-times": cardTimes, padding } },
		builtAt: 0,
		entryCount: 1,
		cutEntryId: "cut",
		ids: { count: 1, bits: "bits" },
		carried: [],
	});
	const file = path.join(dir, "record.json");
	await Bun.write(file, JSON.stringify(record("")));
	const base = replayCompactionRecordSizes(file);
	expect(base.cardTimesBytes).toBe(2 * cardTimes.length + 2);
	expect(base.idSetBytes).toBe(Buffer.byteLength(JSON.stringify({ count: 1, bits: "bits" })));
	const atCap = record("x".repeat(RESUME_RECORD_MAX_BYTES - base.recordBytes));
	await Bun.write(file, JSON.stringify(atCap));
	expect(replayCompactionRecordSizes(file).recordBytes).toBe(RESUME_RECORD_MAX_BYTES);
	expect(recordWithinCap(atCap)).toBe(atCap);
	const pastCap = record("x".repeat(RESUME_RECORD_MAX_BYTES - base.recordBytes + 1));
	await Bun.write(file, JSON.stringify(pastCap));
	expect(replayCompactionRecordSizes(file).recordBytes).toBe(RESUME_RECORD_MAX_BYTES + 1);
	expect(recordWithinCap(pastCap)).not.toBe(pastCap);
	await Bun.write(file, "null");
	expect(replayCompactionRecordSizes(file)).toEqual({ recordBytes: 0, idSetBytes: 0, cardTimesBytes: 0 });
});

// A child's stderr can quote session content; the kept evidence holds only its length and digest unless the run was
// started with OMP_TEST_REPLAY_DIAGNOSE=1.
it("keeps a child's stderr by its length and digest, and its text only under the switch", async () => {
	const dir = await scratchDir("replay-stderr-");
	const text = "error: the recorded session said hello\n";
	await keepReplayStderr(new Response(text).body!, dir, "stderr", false);
	expect(await fs.readdir(dir)).toEqual(["stderr.json"]);
	expect(await Bun.file(path.join(dir, "stderr.json")).json()).toEqual({
		bytes: Buffer.byteLength(text),
		sha256: new Bun.CryptoHasher("sha256").update(text).digest("hex"),
	});
	await keepReplayStderr(new Response(text).body!, dir, "warm", true);
	expect(await Bun.file(path.join(dir, "warm.log")).text()).toBe(text);
});

const statusEvent = (order: number): ReplayEvent => ({
	process: 1,
	stop: 1,
	way: "partial",
	order,
	phase: "turn",
	operation: 0,
	elapsedMs: order,
	rssBytes: 0,
	kind: "status",
	name: "turn-complete",
	ok: true,
});

// The runner checks the turn's model requests while the child may still be appending events; a line cut by that read
// must not fail the way. After the child exited on its own, a cut line is a fault the strict read must report.
it("reads only the lines the child ended while it appends, and refuses a cut line after it exited", async () => {
	const dir = await scratchDir("replay-events-");
	const file = path.join(dir, "events.jsonl");
	const ended = [statusEvent(1), statusEvent(2)];
	const ends = ended.map(item => `${JSON.stringify(item)}\n`).join("");
	const appending = JSON.stringify(statusEvent(3));
	for (const tail of [appending, appending.slice(0, Math.floor(appending.length / 2))]) {
		await Bun.write(file, ends + tail);
		expect(readEndedReplayEvents(file)).toEqual({ events: ended, cut: true });
		expect(() => readReplayEvents(file)).toThrow();
	}
	await Bun.write(file, `${ends}${appending}\n`);
	expect(readEndedReplayEvents(file)).toEqual({ events: [...ended, statusEvent(3)], cut: false });
	expect(readReplayEvents(file)).toEqual([...ended, statusEvent(3)]);
});

// The runner stops or kills the child of a way that failed (`client.stop()` after the failure, an RSS watch's kill),
// which can end its events inside a line. A throw from that read would replace the way's named failure and skip its
// result and kept evidence; a child that exited on its own after a complete way ended every line.
it("reads a failed way's ended events and records the cut, and keeps a complete way's read strict", async () => {
	const dir = await scratchDir("replay-way-events-");
	const file = path.join(dir, "events.jsonl");
	const ended = [statusEvent(1), statusEvent(2)];
	const ends = ended.map(item => `${JSON.stringify(item)}\n`).join("");
	const appending = JSON.stringify(statusEvent(3));
	for (const tail of [appending, appending.slice(0, Math.floor(appending.length / 2))]) {
		await Bun.write(file, ends + tail);
		expect(() => readWayEvents(file, false)).not.toThrow();
		expect(readWayEvents(file, false)).toEqual({ events: ended, cut: true });
		expect(() => readWayEvents(file, true)).toThrow();
	}
	await Bun.write(file, `${ends}${appending}\n`);
	expect(readWayEvents(file, false)).toEqual({ events: [...ended, statusEvent(3)], cut: false });
	expect(readWayEvents(file, true)).toEqual({ events: [...ended, statusEvent(3)], cut: false });
});

const MIB = 1024 * 1024;

// A full open or a record built from every entry holds the child's event loop for minutes, so its own interval guard
// never runs; the parent's sampler must stop it there. Like the CLI, the child handles SIGTERM, which a held event
// loop never runs: only the hard kill stops it.
it("stops a child past the limit while a synchronous loop holds its event loop, and names the sample", async () => {
	const child = ptree.spawn(
		[
			process.execPath,
			"-e",
			'process.on("SIGTERM", () => {}); const held = Buffer.alloc(512 * 1024 * 1024, 1); const until = Date.now() + 30_000; while (Date.now() < until) held[0]++;',
		],
		{ stdin: "ignore" },
	);
	const watch = watchReplayRss(child.proc.pid, 256 * MIB, () => child.kill(undefined, -1));
	const started = performance.now();
	const code = await child.exited;
	watch.close();
	expect(code).toBe(137);
	expect(performance.now() - started).toBeLessThan(15_000);
	expect(watch.overLimitBytes).toBeGreaterThan(256 * MIB);
	expect(watch.peakBytes).toBeGreaterThanOrEqual(watch.overLimitBytes!);
}, 60_000);

// The sampler reads /proc on a real 250 ms timer, so the child holds its memory for several ticks before it exits.
it("leaves a child under the limit to its own exit and keeps its peak", async () => {
	const child = ptree.spawn(
		[process.execPath, "-e", "const held = Buffer.alloc(64 * 1024 * 1024, 1); setTimeout(() => held[0]++, 1500);"],
		{ stdin: "ignore" },
	);
	let stops = 0;
	const watch = watchReplayRss(child.proc.pid, 4096 * MIB, () => stops++);
	const code = await child.exited;
	watch.close();
	expect(code).toBe(0);
	expect(stops).toBe(0);
	expect(watch.overLimitBytes).toBeNull();
	expect(watch.peakBytes).toBeGreaterThan(64 * MIB);
}, 60_000);

// The runner watches its own resident set too, through the seed and the whole way. The sampler runs on a real 250 ms
// timer, so the test holds the memory for several ticks.
it("watches this process and calls stop once when it passes the limit", async () => {
	const limit = process.memoryUsage().rss + 128 * MIB;
	let stops = 0;
	const watch = watchReplayRss(process.pid, limit, () => stops++);
	const held = Buffer.alloc(256 * MIB, 1);
	await Bun.sleep(1000);
	watch.close();
	expect(held[0]).toBe(1);
	expect(stops).toBe(1);
	expect(watch.overLimitBytes).toBeGreaterThan(limit);
});
