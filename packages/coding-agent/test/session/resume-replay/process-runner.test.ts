import { afterEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ptree } from "@oh-my-pi/pi-utils";
import { ModelsConfigFile } from "../../../src/config/models-config";
import { RESUME_RECORD_MAX_BYTES, recordWithinCap } from "../../../src/session/resume-record";
import type { ResumeRecord } from "../../../src/session/session-entries";
import { SessionManager } from "../../../src/session/session-manager";
import { FileSessionStorage } from "../../../src/session/session-storage";
import {
	keepReplayStderr,
	replayCompactionRecordSizes,
	replayModelChanges,
	replayPluginRoot,
	replayPresentedModel,
	replaySessionFile,
	watchReplayRss,
	writeReplayModelsConfig,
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

it("writes a models.yml the product loads from a descriptor holding a resolver-only compat value, and probes the whole descriptor", async () => {
	const bundled = getBundledModel("google", "gemini-2.5-flash");
	if (!bundled) throw new Error("fixture-model-missing");
	// The resolver gives a Google host `toolStrictMode: "mixed"`, which the models.yml schema does not accept.
	const recorded = { ...bundled, compat: { ...bundled.compat, toolStrictMode: "mixed" } } as Model;
	const dir = await scratchDir("replay-models-config-");
	const file = path.join(dir, "models.yml");
	expect(await writeReplayModelsConfig(file, recorded)).toEqual(["toolStrictMode"]);
	const config = ModelsConfigFile.relocate(file);
	config.invalidate();
	const loaded = config.tryLoad();
	expect(loaded.status).toBe("ok");
	const written = loaded.value?.providers?.[recorded.provider]?.models?.[0];
	const { toolStrictMode: _refused, ...kept } = recorded.compat as Record<string, unknown>;
	expect(written?.compat).toEqual(kept);
	// The probe compares the child's model with the recorded descriptor, not with what the file kept.
	expect(replayModelChanges(replayPresentedModel(recorded), recorded)).toEqual([]);
	expect(
		replayModelChanges(
			{ ...replayPresentedModel(recorded), contextWindow: (recorded.contextWindow ?? 0) + 1 },
			recorded,
		),
	).toEqual(["contextWindow"]);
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
});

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
});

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
