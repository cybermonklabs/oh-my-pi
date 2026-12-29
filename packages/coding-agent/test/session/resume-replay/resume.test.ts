import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { $ } from "bun";
import { Settings } from "../../../src/config/settings";
import type { ResumeRecord } from "../../../src/session/session-entries";
import { accountReplay } from "./accounting";
import { loadPlugins, rssMiB } from "./common";
import { decodedCompactionRecord } from "./compaction";
import type {
	ReplayCompactionProof,
	ReplayEvent,
	ReplayGeneratedSizeReceipt,
	ReplayManifest,
	ReplayProcessInput,
	ReplayProcessResult,
	ReplayStop,
} from "./contracts";
import { replayControl, replayRunIdentity, replaySwitch } from "./controls";
import { digest } from "./process-observer";
import {
	failedCompactionProof,
	proveReplayCompaction,
	readReplayEvents,
	replayCompactionPlan,
	replaySessionFile,
	replayStoredCopy,
	runReplayProcess,
} from "./process-runner";
import {
	confined,
	isolatedEnv,
	refusedReplayEnvironment,
	replayLockHeld,
	replayDiagnose,
	replayStartEnvironment,
	startReplayPostgres,
	startReplayServices,
} from "./services";
import { evaluateReplayStop, type ReplayStopReceipt, type ReplayVerdictRun, verdictForReceipts } from "./verdict";

const manifestFile = process.env.OMP_TEST_REPLAY_MANIFEST;
/**
 * The resident size past which this process collects between two stops. A comparison stop leaves gigabytes of events and
 * proofs that nothing holds once it returned, and the next stop's seed would come on top of them. Below this size
 * nothing is collected, so a floor that climbs from stop to stop stays visible.
 */
const COLLECT_ABOVE_MIB = 2_500;

async function savedSources(root: string, manifest: ReplayManifest): Promise<string> {
	const sources = [
		manifest.work.path,
		manifest.settingsFile,
		manifest.roleSettingsFile,
		manifest.modelsConfigFile,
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
// The longest delay a timer takes; RpcClient's ready limit is one.
const MAX_TIMER_MS = 2_147_483_647;

/**
 * A process's limit to report ready over RPC: the time left before the replay's deadline (OMP_TEST_REPLAY_TIMEOUT_S
 * from the test's start), which bounds every process of the replay. A full way opens the whole session, so its ready
 * time grows with the session and no fixed limit fits every session.
 */
function readyTimeoutMs(deadline: number): number {
	return Math.min(Math.max(1, Math.floor(deadline - performance.now())), MAX_TIMER_MS);
}

/**
 * The stops to replay: every eligible stop, or for development only the eligible stops OMP_TEST_REPLAY_ONLY_STOPS
 * names ("63,8,40"), in that order. A subset leaves the other stops without receipts, so its verdict cannot pass;
 * verdict.json then names it as a development subset.
 */
function replayStops(
	manifest: ReplayManifest,
	only: string | undefined,
): { stops: ReplayStop[]; subset: number[] | null } {
	const eligible = manifest.stops.filter(stop => stop.eligible);
	if (only === undefined || only === "") return { stops: eligible, subset: null };
	const subset = only.split(",").map(item => Number(item.trim()));
	const stops = subset.map(k => eligible.find(stop => stop.k === k));
	if (stops.some(stop => stop === undefined) || new Set(subset).size !== subset.length)
		throw new Error("replay-only-stops-invalid");
	return { stops: stops as ReplayStop[], subset };
}

/**
 * A way's small evidence files, kept under `evidence/` when its stop's directory is removed. The `.log` files exist only
 * under OMP_TEST_REPLAY_DIAGNOSE=1; by default each stderr is kept by its length and digest (`.json`). `prof` exists only
 * under OMP_TEST_REPLAY_CPU_PROF=1.
 */
const KEPT_EVIDENCE = [
	"result.json",
	"events.jsonl",
	"events-summary.json",
	"stderr.json",
	"stderr.log",
	"transform-warm.json",
	"transform-warm.log",
	"explain.jsonl",
	"explain",
	"explain-errors.jsonl",
	"explain-failure.json",
	"failure.json",
	"proxy-failures.json",
	"operation-errors.jsonl",
	"thrown.jsonl",
	"stored-bytes.json",
	"ready.json",
	"prof",
];

/**
 * The replay child's own log directory, whose warnings say why a storage call failed: its config root is its process
 * directory's `omp` (`isolatedEnv`). It grows with the replay, so only a failing stop keeps it.
 */
const PRODUCT_LOGS = path.join("omp", "logs");

/**
 * Copies a way's kept evidence to `kept`, replacing what an earlier run kept there: the files above, its
 * network-refusal, spawn and model-route snapshots, the snapshots its events name for plugin reader queries
 * and answers and for the entries it wrote, which the verdict's reader and marker failures point into, and its
 * compaction's record, model, settings and full-fold provenance snapshots (not the full fold's source, a copy of
 * the session), with the record decoded as the proof compares it in `compaction-record-decoded.json`. Where its
 * stop failed, the product's logs too: its `receipt` names a failure, or there is none, as the stop threw before it.
 * Files are mode 600 and directories 700, as the run directory keeps them.
 */
function keepEvidence(
	processDir: string,
	kept: string,
	receipt: Pick<ReplayStopReceipt, "failures"> | undefined,
): void {
	const failed = receipt === undefined || receipt.failures.length > 0;
	fs.rmSync(kept, { recursive: true, force: true });
	const snapshots = path.join(processDir, "snapshots");
	const named = new Set<string>();
	let recordFile: string | undefined;
	const eventsFile = path.join(processDir, "events.jsonl");
	if (fs.existsSync(eventsFile))
		for (const text of fs.readFileSync(eventsFile, "utf8").split("\n")) {
			if (!text) continue;
			const event = JSON.parse(text) as ReplayEvent;
			const files =
				event.kind === "reader"
					? [event.queryFile, event.answerFile]
					: event.kind === "write"
						? [event.entryFile]
						: event.kind === "compaction"
							? [
									event.recordFile,
									event.fullFoldRecordFile,
									event.modelFile,
									event.settingsFile,
									event.exceptionEvidenceFile,
								]
							: event.kind === "operation" && event.reason === "full-fold"
								? [event.snapshotFile]
								: [];
			if (event.kind === "compaction" && event.point === "written") recordFile = event.recordFile;
			for (const file of files)
				if (file && path.dirname(file) === snapshots) named.add(path.join("snapshots", path.basename(file)));
		}
	const names = [
		...KEPT_EVIDENCE,
		...(failed ? [PRODUCT_LOGS] : []),
		...named,
		...(fs.existsSync(snapshots)
			? fs
					.readdirSync(snapshots)
					.filter(name => /-(?:network|spawn|unregistered-model-route|unsupported-model-api)\.json$/.test(name))
					.map(name => path.join("snapshots", name))
			: []),
	];
	const copy = (source: string, target: string): void => {
		if (fs.statSync(source).isDirectory()) {
			fs.mkdirSync(target, { recursive: true, mode: 0o700 });
			for (const name of fs.readdirSync(source)) copy(path.join(source, name), path.join(target, name));
		} else {
			fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
			fs.copyFileSync(source, target);
			fs.chmodSync(target, 0o600);
		}
	};
	for (const name of names) {
		const source = path.join(processDir, name);
		if (fs.existsSync(source)) copy(source, path.join(kept, name));
	}
	if (recordFile && fs.existsSync(recordFile)) {
		let decoded: unknown;
		try {
			decoded = decodedCompactionRecord(JSON.parse(fs.readFileSync(recordFile, "utf8")) as ResumeRecord);
		} catch {
			// The compaction proof names why; the kept file only says that this record did not decode.
			decoded = { error: "record-not-decodable" };
		}
		fs.mkdirSync(kept, { recursive: true, mode: 0o700 });
		fs.writeFileSync(path.join(kept, "compaction-record-decoded.json"), JSON.stringify(decoded), { mode: 0o600 });
	}
}

// Once a stop's directory is removed, a failing stop's kept product log is the only record of the warnings that say
// why it failed; a passing stop's log is not worth its size.
test("keeps a way's product log only for a stop whose receipt names a failure or that threw before its receipt", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "replay-kept-"));
	try {
		const processDir = path.join(root, "partial");
		const env = isolatedEnv(processDir);
		const marker = "lease heartbeat refused in the replay child";
		const utils = Bun.resolveSync("@oh-my-pi/pi-utils", import.meta.dir);
		// The product's logger, under the environment the replay child gets, writes where that child's log is.
		const script = `import { logger } from ${JSON.stringify(utils)}; logger.warn(${JSON.stringify(marker)});`;
		await $`${process.execPath} -e ${script}`.cwd(processDir).env(env).quiet();
		fs.writeFileSync(path.join(processDir, "result.json"), "{}");
		const logged = (kept: string): string[] =>
			fs.readdirSync(kept, { recursive: true, encoding: "utf8" }).filter(name => {
				const file = path.join(kept, name);
				return fs.statSync(file).isFile() && fs.readFileSync(file, "utf8").includes(marker);
			});
		const stops = {
			failed: { failures: [{ code: "sql-unsent", stop: 1 }] },
			passed: { failures: [] },
			threw: undefined,
		};
		for (const [name, receipt] of Object.entries(stops)) keepEvidence(processDir, path.join(root, name), receipt);
		expect(Object.keys(stops).map(name => logged(path.join(root, name)).length)).toEqual([1, 0, 1]);
		expect(fs.existsSync(path.join(root, "passed", "result.json"))).toBe(true);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test.skipIf(!manifestFile)(
	"replays every eligible stop through real RPC and PostgreSQL",
	async () => {
		const lock = process.env.OMP_TEST_REPLAY_LOCK;
		if (!manifestFile || !lock) throw new Error("replay-manifest-and-lock-required");
		const manifest = (await Bun.file(manifestFile).json()) as ReplayManifest;
		if (manifest.purpose !== "acceptance") throw new Error("acceptance-manifest-required");
		const root = manifest.runDir;
		// run.sh starts this process under `env -i` and its `flock -x`.
		const unclean = refusedReplayEnvironment(replayStartEnvironment(), root);
		if (unclean.length > 0) throw new Error(`replay-environment-not-run-sh: ${unclean.join(",")}`);
		if (!(await replayLockHeld(lock))) throw new Error("replay-lock-not-held");
		const plugins = await loadPlugins(root);
		const legionRoot = process.env.OMP_TEST_REPLAY_LEGION_ROOT;
		const bin = process.env.OMP_TEST_REPLAY_STACK_BIN;
		const pgBin = process.env.OMP_TEST_REPLAY_PG_BIN;
		if (!legionRoot || !bin || !pgBin) throw new Error("replay-service-programs-required");
		confined(root, manifest.work.path);
		const sourceDigest = await savedSources(root, manifest);
		const { stops, subset } = replayStops(manifest, process.env.OMP_TEST_REPLAY_ONLY_STOPS);
		// A profiled child runs slower, which changes the timings an acceptance run judges: only a development subset,
		// whose verdict cannot pass, may profile.
		if (process.env.OMP_TEST_REPLAY_CPU_PROF === "1" && subset === null)
			throw new Error("replay-cpu-prof-needs-subset");
		const settings = Settings.isolated((await Bun.file(manifest.settingsFile).json()) as Record<string, unknown>);
		const deadline = performance.now() + REPLAY_TIMEOUT_S * 1000;
		// A switch control runs in the partial way's process; `proof-stored-byte` changes what the compaction proof
		// reads; a scratch-copy control is the trees themselves, which every receipt records.
		const control = replayControl(process.env.OMP_TEST_REPLAY_CONTROL);
		const partialControl = replaySwitch(control);
		const proofControl = control === "proof-stored-byte" ? ("stored-byte" as const) : undefined;
		const identity = await replayRunIdentity({ control, developmentSubset: subset, legionRoot });
		const postgres = await startReplayPostgres(root, pgBin);
		const receipts: ReplayStopReceipt[] = [];
		let processIndex = 0;
		try {
			const replayStop = async (stop: ReplayStop): Promise<void> => {
				const pairRoot = path.join(root, "stops", String(stop.k));
				// A run killed mid-stop leaves its directory (services, wire receipts); each stop starts from an empty one.
				fs.rmSync(pairRoot, { recursive: true, force: true });
				fs.mkdirSync(pairRoot, { recursive: true, mode: 0o700 });
				const runs: ReplayVerdictRun[] = [];
				const proofs: ReplayCompactionProof[] = [];
				const choice = stop.comparison ? await replayCompactionPlan(manifest, settings, stop) : null;
				const plan = choice?.plan ?? null;
				if (choice?.failure) proofs.push(failedCompactionProof(stop.k, [choice.failure]));
				const planFile = plan ? path.join(pairRoot, "compaction-plan.json") : null;
				if (planFile) await Bun.write(planFile, JSON.stringify(plan));
				let receipt: ReplayStopReceipt | undefined;
				try {
					for (const way of (stop.comparison ? ["partial", "full"] : ["partial"]) as ("partial" | "full")[]) {
						const processDir = path.join(pairRoot, way);
						const resultFile = path.join(processDir, "result.json");
						const services = await startReplayServices({
							runDir: pairRoot,
							legionRoot,
							binDir: bin,
							manifest,
							stop,
							way,
							postgres,
						});
						let result: ReplayProcessResult | undefined;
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
								resultFile,
								servicesFile: services.file,
								recallTextFile: manifest.recallAnswerFile,
								fixedIdSeed: 0x100000,
								database: `replay_${processIndex}`,
								seedTemplate: postgres.template,
								idSkipLine: stop.compaction,
								autoCompact: stop.comparison,
								compactionPlanFile: planFile,
								control: way === "partial" ? partialControl : "",
								readyTimeoutMs: readyTimeoutMs(deadline),
								listenerHoldMs: REPLAY_LISTENER_HOLD_MS,
								diagnose: replayDiagnose(),
							};
							result = await runReplayProcess(input);
							const events = readReplayEvents(result.eventsFile);
							const accounting = await accountReplay({
								manifest,
								stop,
								events,
								backend: "postgres",
								partLayoutFile: input.partLayoutFile ?? undefined,
								sessionPath: replaySessionFile(processDir, manifest),
								reducers: plugins.reducers,
							});
							runs.push({ result, events, accounting });
						} finally {
							// The host writes receipts until it exits, so its evidence is read after `stop`, and the way's
							// kept result.json is written again to hold what the verdict reads.
							const evidence = await services.stop();
							if (result) {
								result.services = evidence;
								await Bun.write(resultFile, JSON.stringify(result));
							}
						}
					}
					if (plan && runs.length === 2)
						proofs.push(
							await proveReplayCompaction({ stop, plan, settings, runDir: root, runs, control: proofControl }),
						);
					receipt = await evaluateReplayStop({
						manifest,
						stop: stop.k,
						runs,
						compactions: proofs,
						run: identity,
					});
					// Each way's stored copy (several hundred MB on an acceptance session) is read by now.
					for (const run of runs)
						fs.rmSync(replayStoredCopy(path.dirname(run.result.eventsFile)), { force: true });
					receipts.push(receipt);
					await Bun.write(path.join(root, `receipt-${stop.k}.json`), JSON.stringify(receipt));
					// The receipt carries each compaction failure only as a digest; the proofs name them.
					await Bun.write(path.join(root, `compaction-proofs-${stop.k}.json`), JSON.stringify(proofs));
					await Bun.write(path.join(root, "replay-input.json"), JSON.stringify({ manifest, receipts }));
				} finally {
					const keptStop = path.join(root, "evidence", `stop-${stop.k}`);
					for (const way of ["partial", "full"])
						keepEvidence(path.join(pairRoot, way), path.join(keptStop, way), receipt);
					if (planFile) {
						fs.mkdirSync(keptStop, { recursive: true, mode: 0o700 });
						fs.copyFileSync(planFile, path.join(keptStop, "compaction-plan.json"));
						fs.chmodSync(path.join(keptStop, "compaction-plan.json"), 0o600);
					}
					await fs.promises.rm(pairRoot, { recursive: true, force: true });
				}
			};
			for (const stop of stops) {
				await replayStop(stop);
				const beforeMiB = rssMiB();
				if (beforeMiB <= COLLECT_ABOVE_MIB) continue;
				Bun.gc(true);
				console.log(JSON.stringify({ mode: "collected", k: stop.k, beforeMiB, afterMiB: rssMiB() }));
			}
			// A control run's switch-off receipts: the saved replay-input.json of the same stops' run with no control.
			const baselineFile = process.env.OMP_TEST_REPLAY_CONTROL_BASELINE;
			const baselineReceipts = baselineFile
				? ((await Bun.file(baselineFile).json()) as { receipts: ReplayStopReceipt[] }).receipts
				: undefined;
			// The generated five-day session's receipt (rv3-size.test.ts, run.sh's step before this one) of the same trees
			// and control; where that step wrote none, the verdict fails `generated-receipt-missing`.
			const generatedFile = process.env.OMP_TEST_REPLAY_GENERATED_RECEIPT;
			let generatedReceipt: ReplayGeneratedSizeReceipt | undefined;
			try {
				if (generatedFile) generatedReceipt = (await Bun.file(generatedFile).json()) as ReplayGeneratedSizeReceipt;
			} catch (error) {
				if (!isEnoent(error)) throw error;
			}
			const verdictInput = { manifest, receipts, baselineReceipts, generatedReceipt };
			const verdict = verdictForReceipts(verdictInput);
			if ((await savedSources(root, manifest)) !== sourceDigest) throw new Error("replay-source-changed");
			const ended = await replayRunIdentity({ control, developmentSubset: subset, legionRoot });
			if (JSON.stringify(ended) !== JSON.stringify(identity)) throw new Error("replay-tree-changed");
			// report.sh (run.sh's last step) works the verdict out again from this file, so it holds all the verdict read.
			await Bun.write(path.join(root, "replay-input.json"), JSON.stringify(verdictInput));
			await Bun.write(path.join(root, "verdict.json"), JSON.stringify(verdict));
			if (control !== "") {
				expect(verdict.control?.other).toEqual([]);
				expect(verdict.control?.counted).toBe(true);
			} else {
				expect(verdict.failures.map(failure => failure.code)).toEqual([]);
				expect(verdict.status).toBe("pass");
			}
		} finally {
			await postgres.stop();
		}
	},
	REPLAY_TIMEOUT_S * 1000,
);
