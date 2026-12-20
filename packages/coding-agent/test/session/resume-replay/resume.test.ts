import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Settings } from "../../../src/config/settings";
import { accountReplay } from "./accounting";
import type { ReplayCompactionProof, ReplayManifest, ReplayProcessInput, ReplayStop } from "./contracts";
import { digest } from "./process-observer";
import {
	proveReplayCompaction,
	readReplayEvents,
	replayCompactionPlan,
	replaySessionFile,
	runReplayProcess,
} from "./process-runner";
import { confined, startReplayPostgres, startReplayServices } from "./services";
import { evaluateReplayStop, type ReplayStopReceipt, type ReplayVerdictRun, verdictForReceipts } from "./verdict";

const manifestFile = process.env.OMP_TEST_REPLAY_MANIFEST;

async function savedSources(root: string, manifest: ReplayManifest): Promise<string> {
	const sources = [
		manifest.work.path,
		manifest.settingsFile,
		manifest.roleSettingsFile,
		...manifest.pluginEntries,
		path.resolve(import.meta.dir, "../../../src/cli.ts"),
		path.join(import.meta.dir, "process-preload.ts"),
		path.join(import.meta.dir, "process-runner.ts"),
		path.join(import.meta.dir, "process-observer.ts"),
	];
	const entries: { path: string; sha256: string }[] = [];
	for (const file of sources) {
		const hasher = new Bun.CryptoHasher("sha256");
		for await (const chunk of Bun.file(file).stream()) hasher.update(chunk);
		entries.push({ path: file, sha256: hasher.digest("hex") });
	}
	const destination = path.join(root, "sources.json");
	await Bun.write(destination, JSON.stringify(entries));
	return digest(JSON.stringify(entries));
}

// A stop's process gets this much of the replay's time to report ready over RPC.
const REPLAY_READY_TIMEOUT_MS = 60_000;
// A turn's listener answers wait at most this long for the turn's first model completion request.
const REPLAY_LISTENER_HOLD_MS = 20_000;

/**
 * The whole replay's limit, in seconds, from OMP_TEST_REPLAY_TIMEOUT_S (run.sh gives `timeout` the same value). The
 * default fits every eligible stop of an acceptance session: one PostgreSQL seed and child per way.
 */
function replayTimeoutSeconds(value: string | undefined): number {
	if (value === undefined || value === "") return 21_600;
	const seconds = Number(value);
	if (!Number.isSafeInteger(seconds) || seconds <= 0) throw new Error("replay-timeout-invalid");
	return seconds;
}
const REPLAY_TIMEOUT_S = replayTimeoutSeconds(process.env.OMP_TEST_REPLAY_TIMEOUT_S);

/**
 * The stops to replay: every eligible stop, or for development only the eligible stops OMP_TEST_REPLAY_ONLY_STOPS
 * names ("63,8,40"), in that order. A subset leaves the other stops without receipts, so its verdict cannot pass;
 * verdict.json then names it as a development subset.
 */
function replayStops(manifest: ReplayManifest, only: string | undefined): { stops: ReplayStop[]; subset: number[] | null } {
	const eligible = manifest.stops.filter(stop => stop.eligible);
	if (only === undefined || only === "") return { stops: eligible, subset: null };
	const subset = only.split(",").map(item => Number(item.trim()));
	const stops = subset.map(k => eligible.find(stop => stop.k === k));
	if (stops.some(stop => stop === undefined) || new Set(subset).size !== subset.length) throw new Error("replay-only-stops-invalid");
	return { stops: stops as ReplayStop[], subset };
}

/** A way's small evidence files, kept under `evidence/` when its stop's directory is removed. */
const KEPT_EVIDENCE = ["result.json", "explain.jsonl", "explain", "failure.json", "failure-message.txt", "proxy-failures.json", "operation-errors.jsonl", "thrown.jsonl"];

test.skipIf(!manifestFile)(
	"replays every eligible stop through real RPC and PostgreSQL",
	async () => {
		if (!manifestFile || !process.env.OMP_TEST_REPLAY_LOCK) throw new Error("replay-manifest-and-lock-required");
		const manifest = (await Bun.file(manifestFile).json()) as ReplayManifest;
		if (manifest.purpose !== "acceptance") throw new Error("acceptance-manifest-required");
		const root = manifest.runDir;
		const legionRoot = process.env.OMP_TEST_REPLAY_LEGION_ROOT;
		const bin = process.env.OMP_TEST_REPLAY_STACK_BIN;
		const pgBin = process.env.OMP_TEST_REPLAY_PG_BIN;
		if (!legionRoot || !bin || !pgBin) throw new Error("replay-service-programs-required");
		confined(root, manifest.work.path);
		const sourceDigest = await savedSources(root, manifest);
		const { stops, subset } = replayStops(manifest, process.env.OMP_TEST_REPLAY_ONLY_STOPS);
		const settings = Settings.isolated((await Bun.file(manifest.settingsFile).json()) as Record<string, unknown>);
		const postgres = await startReplayPostgres(root, pgBin);
		const receipts: ReplayStopReceipt[] = [];
		let processIndex = 0;
		try {
			for (const stop of stops) {
				const pairRoot = path.join(root, "stops", String(stop.k));
				fs.mkdirSync(pairRoot, { recursive: true, mode: 0o700 });
				const runs: ReplayVerdictRun[] = [];
				const proofs: ReplayCompactionProof[] = [];
				const choice = stop.comparison ? await replayCompactionPlan(manifest, settings, stop) : null;
				const plan = choice?.plan ?? null;
				if (choice?.failure)
					proofs.push({
						stop: stop.k,
						failures: [choice.failure],
						entryFile: null,
						recordFile: null,
						entryDigest: null,
						recordDigest: null,
					});
				const planFile = plan ? path.join(pairRoot, "compaction-plan.json") : null;
				if (planFile) await Bun.write(planFile, JSON.stringify(plan));
				try {
					for (const way of (stop.comparison ? ["partial", "full"] : ["partial"]) as ("partial" | "full")[]) {
						const processDir = path.join(pairRoot, way);
						const services = await startReplayServices({
							runDir: pairRoot,
							legionRoot,
							binDir: bin,
							manifest,
							stop,
							way,
							postgres,
						});
						try {
							const input: ReplayProcessInput = {
								version: 1,
								process: ++processIndex,
								stop: stop.k,
								way,
								runDir: root,
								processDir,
								manifestFile,
								backend: "postgres",
								dsnFile: null,
								partLayoutFile: path.join(processDir, "part-layout.json"),
								eventsFile: path.join(processDir, "events.jsonl"),
								writesFile: path.join(processDir, "writes.jsonl"),
								resultFile: path.join(processDir, "result.json"),
								servicesFile: services.file,
								recallTextFile: manifest.recallAnswerFile,
								fixedIdSeed: 0x100000,
								database: `replay_${processIndex}`,
								seedTemplate: postgres.template,
								idSkipLine: stop.compaction,
								autoCompact: stop.comparison,
								compactionPlanFile: planFile,
								control: (process.env.OMP_TEST_REPLAY_CONTROL ?? "none") as ReplayProcessInput["control"],
								readyTimeoutMs: REPLAY_READY_TIMEOUT_MS,
								listenerHoldMs: REPLAY_LISTENER_HOLD_MS,
							};
							const result = await runReplayProcess(input);
							const events = readReplayEvents(result.eventsFile);
							const accounting = await accountReplay({
								manifest,
								stop,
								events,
								backend: "postgres",
								partLayoutFile: input.partLayoutFile ?? undefined,
								sessionPath: replaySessionFile(processDir, manifest.sessionId),
							});
							runs.push({ result, events, accounting });
						} finally {
							await services.stop();
						}
					}
					if (plan && runs.length === 2)
						proofs.push(await proveReplayCompaction({ stop, plan, settings, runDir: root, runs }));
					const receipt = await evaluateReplayStop({ manifest, stop: stop.k, runs, compactions: proofs });
					receipts.push(receipt);
					await Bun.write(path.join(root, `receipt-${stop.k}.json`), JSON.stringify(receipt));
					await Bun.write(path.join(root, "replay-input.json"), JSON.stringify({ manifest, receipts }));
				} finally {
					for (const way of ["partial", "full"]) {
						const processDir = path.join(pairRoot, way);
						const kept = path.join(root, "evidence", `stop-${stop.k}`, way);
						for (const name of KEPT_EVIDENCE) {
							const source = path.join(processDir, name);
							if (!fs.existsSync(source)) continue;
							fs.mkdirSync(kept, { recursive: true, mode: 0o700 });
							fs.cpSync(source, path.join(kept, name), { recursive: true });
						}
					}
					await fs.promises.rm(pairRoot, { recursive: true, force: true });
				}
			}
			const verdict = verdictForReceipts({ manifest, receipts });
			if ((await savedSources(root, manifest)) !== sourceDigest) throw new Error("replay-source-changed");
			await Bun.write(path.join(root, "verdict.json"), JSON.stringify(subset ? { developmentSubset: subset, ...verdict } : verdict));
			expect(verdict.failures.map(failure => failure.code)).toEqual([]);
			expect(verdict.status).toBe("pass");
		} finally {
			await postgres.stop();
		}
	},
	REPLAY_TIMEOUT_S * 1000,
);
