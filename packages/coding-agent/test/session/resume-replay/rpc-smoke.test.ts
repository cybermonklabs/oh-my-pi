import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { Settings } from "../../../src/config/settings";
import { loadExtensions } from "../../../src/extensibility/extensions/loader";
import { appendDocumentId, persistAppendClaim, persistAppendMarker } from "../../../src/hindsight/append-entry";
import { toCodes } from "../../../src/hindsight/retain-entry";
import { carryRulesDigest, registerCarryRule } from "../../../src/session/cold-entry-policy";
import type { CompactionEntry, SessionEntry } from "../../../src/session/session-entries";
import { SessionManager } from "../../../src/session/session-manager";
import { sessionReducersDigest } from "../../../src/session/session-reducers";
import { FileSessionStorage } from "../../../src/session/session-storage";
import { EventBus } from "../../../src/utils/event-bus";
import { assistant } from "../resume-tail-fixture";
import { ReplayPositionOracle } from "./position-oracle";
import { scanReplayFile } from "./prefix-storage";
import type {
	ReplayCompactionProof,
	ReplayEvent,
	ReplayGeneratedSizeReceipt,
	ReplayLine,
	ReplayManifest,
	ReplayProcessInput,
	ReplayProcessResult,
	ReplayStop,
} from "./contracts";
import { loadPlugins } from "./common";
import { REPLAY_CONTROLS, type ReplayControlName, replayControl, replayRunIdentity, replaySwitch } from "./controls";
import { replayDiscoveryOverlay } from "./discovery-overlay";
import { checkReplayModels } from "./models-routing";
import { headResolution } from "./models-routing-fixture";
import { REPLAY_MODEL_BASE_URL, REPLAY_MODEL_STANDIN_AUTH, type ReplaySpawn } from "./network-guard";
import { digest } from "./process-observer";
import {
	failedCompactionProof,
	proveReplayCompaction,
	readReplayEvents,
	replayCompactionPlan,
	replaySessionFile,
	runReplayProcess,
} from "./process-runner";
import { isolatedEnv, replayDiagnose, startReplayPostgres, startReplayServices } from "./services";
import { replayEligibility } from "./stop-selection";
import { accountReplay } from "./accounting";
import { evaluateReplayStop, type ReplayStopReceipt, type ReplayVerdictRun, verdictForReceipts } from "./verdict";

const enabled = process.env.OMP_TEST_REPLAY_SMOKE === "1";

const KEPT_QUESTION = "Synthetic kept question.";

/** Each subprocess a way's process spawned, as its spawn snapshot records it. */
function replaySpawns(events: readonly ReplayEvent[]): ReplaySpawn[] {
	return events.flatMap(event =>
		event.kind === "status" && event.name === "spawn" && event.file
			? [JSON.parse(fs.readFileSync(event.file, "utf8")) as ReplaySpawn]
			: [],
	);
}

/** run.sh's generated five-day step: the test in rv3-size.test.ts that writes the receipt. */
const GENERATED_TEST =
	"keeps all 30 records with their id sets within the writer cap and preserves actual reader answers";

/**
 * The generated five-day session's receipt under `control`, made as run.sh's resume step makes it: rv3-size.test.ts on
 * the smoke's plugins in an environment of the smoke's own, writing `<root>/generated-receipt.json`. Under a control
 * its records may fail, so the test's own exit is not read; the verdict judges the receipt, or names it missing.
 */
async function generatedReceipt(
	root: string,
	plugins: readonly string[],
	control: string,
): Promise<ReplayGeneratedSizeReceipt | undefined> {
	const receipt = path.join(root, "generated-receipt.json");
	const log = fs.openSync(path.join(root, "generated.log"), "a", 0o600);
	const child = Bun.spawn(
		[
			process.execPath,
			"test",
			"--no-env-file",
			"--no-install",
			path.resolve(import.meta.dir, "../rv3-size.test.ts"),
			"-t",
			GENERATED_TEST,
		],
		{
			cwd: path.resolve(import.meta.dir, "../../.."),
			env: {
				...isolatedEnv(path.join(root, "generated")),
				OMP_TEST_RESUME_EXTENSIONS: plugins.join(path.delimiter),
				OMP_TEST_REPLAY_CONTROL: control,
				OMP_TEST_RESUME_SIZE_RECEIPT: receipt,
				// The fixture then builds under the smoke's padding rule too, which the manifest's carry rules include.
				OMP_TEST_REPLAY_SMOKE: "1",
			},
			stdio: ["ignore", log, log],
		},
	);
	fs.closeSync(log);
	await child.exited;
	try {
		return (await Bun.file(receipt).json()) as ReplayGeneratedSizeReceipt;
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
}

/** The synthetic session through the turn before its compaction, as `cwd`'s manager writes it into `sessions`. */
async function writeSyntheticExport(
	cwd: string,
	sessions: string,
	model: Model,
	scope: string,
	stage: "process" | "compaction",
): Promise<{ manager: SessionManager; kept: string }> {
	const manager = SessionManager.create(cwd, sessions, new FileSessionStorage(), { suppressBreadcrumb: true });
	manager.appendSessionInit({
		systemPrompt: ["Synthetic replay fixture."],
		task: "Synthetic replay task.",
		tools: ["read", "write"],
	});
	manager.appendModelChange(`${model.provider}/${model.id}`);
	await manager.ensureOnDisk();
	for (let index = 0; index < 4; index++)
		manager.appendCustomEntry("test.memory-window-padding", { value: "x".repeat(400_000) });
	manager.appendCustomEntry("legion-phase-stall", { state: "working", count: 0, reported: false, lastMessage: "" });
	// A finished list, which the live view clears once a turn starts: the next message starts one, and is the first task.
	manager.appendCustomEntry("user_todo_edit", {
		phases: [{ name: "Synthetic work", tasks: [{ content: "Synthetic step.", status: "completed" }] }],
	});
	manager.appendMessage({ role: "user", content: "Synthetic prior question.", timestamp: Date.now() });
	const prior = manager.appendMessage(assistant("Synthetic prior answer.", model.provider, model.id));
	const document = appendDocumentId(manager.getSessionId(), scope);
	persistAppendClaim(manager, {
		version: 1,
		scopeCodes: toCodes(scope),
		lastEntryCodes: toCodes(prior),
		documentCodes: toCodes(document),
		operationCodes: toCodes("00000000-0000-5000-8000-000000000001"),
		replace: true,
		parts: ["Synthetic prior transcript."],
		sourceTime: Date.now(),
		sessionIdCodes: toCodes(manager.getSessionId()),
		metadata: {},
		entities: [],
	});
	persistAppendMarker(manager, {
		version: 1,
		scopeCodes: toCodes(scope),
		lastEntryCodes: toCodes(prior),
		documentCodes: toCodes(document),
		lastOperationCodes: toCodes("00000000-0000-5000-8000-000000000001"),
		openOperationCodes: [],
		replaceNext: false,
		refused: false,
		entities: [],
		entityClaims: 1,
	});
	const kept = manager.appendMessage({ role: "user", content: KEPT_QUESTION, timestamp: Date.now() });
	manager.appendMessage(assistant("Synthetic kept answer.", model.provider, model.id));
	// A recorded compaction fires with a full window, so its kept context is large enough for snapcompact to
	// reduce it. Ten pairs of about 40 KB stay inside the head's first 512 KiB window back from the end.
	if (stage === "compaction")
		for (let index = 0; index < 10; index++) {
			manager.appendMessage({
				role: "user",
				timestamp: Date.now(),
				content: Array.from(
					{ length: 700 },
					(_, line) => `Synthetic replay context ${index}.${line}: the kept window carries this line.`,
				).join("\n"),
			});
			manager.appendMessage(assistant(`Synthetic context answer ${index}.`, model.provider, model.id));
		}
	await manager.flush();
	return { manager, kept };
}

/** A copy of the export another smoke wrote, opened from `sessions`, and the id of its kept question. */
async function openSyntheticExport(
	exported: string,
	sessions: string,
): Promise<{ manager: SessionManager; kept: string }> {
	const file = path.join(sessions, path.basename(exported));
	fs.mkdirSync(sessions, { recursive: true });
	fs.copyFileSync(exported, file);
	const question = [...scanReplayFile(file)].find(
		({ entry }) =>
			entry.type === "message" && entry.message.role === "user" && entry.message.content === KEPT_QUESTION,
	);
	if (!question?.line.id) throw new Error("smoke-export-kept-missing");
	const manager = await SessionManager.open(file, sessions, new FileSessionStorage(), { suppressBreadcrumb: true });
	return { manager, kept: question.line.id };
}

/**
 * The synthetic stop's manifest: its export, the session through the turn before its compaction, written here or
 * taken from `exported`, and its work, the export with its compaction, whose record the plugins loaded here build.
 * A scratch-copy control and its switch-off run so share one export and differ in their records alone.
 */
export async function syntheticReplayManifest(
	root: string,
	plugins: string[],
	legionRoot: string,
	stage: "process" | "compaction" = "process",
	exported?: string,
): Promise<{ manifest: ReplayManifest; file: string }> {
	const cwd = path.join(root, "seed", "legion");
	fs.mkdirSync(cwd, { recursive: true });
	const settingsFile = path.join(root, "memory.json");
	const settings: Record<string, unknown> = {
		"memory.backend": "hindsight",
		"hindsight.apiUrl": "http://hindsight.replay.invalid",
		"hindsight.bankId": "replay",
		"hindsight.scoping": "per-project-tagged",
		"hindsight.autoRecall": true,
		"hindsight.autoRetain": true,
		"hindsight.retainMode": "append",
		"hindsight.retainEveryNTurns": 1,
		"hindsight.retainOverlapTurns": 0,
		"hindsight.mentalModelsEnabled": false,
		"compaction.enabled": stage === "compaction",
		"retry.enabled": false,
	};
	await Bun.write(settingsFile, JSON.stringify(settings));
	// The operator overlay that pods name in PI_CONFIG_FILES is the role layer a recorded session ran
	// under; its disabledProviders turns off the keyless local servers (ollama, llama.cpp, lm-studio).
	const roleSettingsFile = path.join(root, "role.yml");
	await Bun.write(
		roleSettingsFile,
		Bun.file(path.join(legionRoot, "deploy", "kubernetes", "operator-route", "overlay.yml")),
	);
	const agent = path.join(root, "seed-agent");
	await Settings.init({ cwd, agentDir: agent, inMemory: true, overrides: settings });
	const loaded = await loadExtensions(plugins, cwd, new EventBus());
	if (loaded.errors.length || loaded.extensions.length !== plugins.length)
		throw new Error("smoke-actual-plugins-not-loaded");
	registerCarryRule("test.memory-window-padding", "none");
	// The routed models.yml sends the recorded provider to the stand-in; the stop's descriptor is the head's resolution.
	const modelsConfigFile = path.join(root, "models.yml");
	const routed = { providers: { anthropic: { baseUrl: REPLAY_MODEL_BASE_URL, apiKey: REPLAY_MODEL_STANDIN_AUTH } } };
	await Bun.write(modelsConfigFile, Bun.YAML.stringify(routed));
	const modelsConfig = await Bun.file(modelsConfigFile).bytes();
	const model = headResolution(path.join(root, "head-models"), routed, {
		provider: "anthropic",
		id: "claude-opus-5-5",
	});
	if (!model) throw new Error("smoke-model-unavailable");
	await checkReplayModels({
		bytes: modelsConfig,
		dir: fs.mkdtempSync(path.join(root, "models-check-")),
		settingsFile,
		roleSettingsFile,
		models: new Map([[`${model.provider}/${model.id}`, model]]),
	});
	const scope = JSON.stringify(["hindsight", "http://hindsight.replay.invalid", "replay", ["project:legion"]]);
	const sessions = path.join(root, "seed-sessions");
	const { manager, kept } = exported
		? await openSyntheticExport(exported, sessions)
		: await writeSyntheticExport(cwd, sessions, model, scope, stage);
	const exportFile = exported ?? path.join(root, "export.jsonl");
	const work = manager.getSessionFile();
	if (!work) throw new Error("smoke-session-file-missing");
	if (!exported) fs.copyFileSync(work, exportFile);
	const exportBytes = await Bun.file(exportFile).bytes();
	// Recorded pod compactions carry method "snapcompact" (s5: 63 of 63, s1: 131 of 132), so the fixture records it too.
	const compactionId = manager.appendCompaction("Synthetic summary.", undefined, kept, 100, { method: "snapcompact" });
	await manager.flush();
	const compaction = manager.getEntry(compactionId) as CompactionEntry;
	if (!compaction.resume?.ids || compaction.resumeLeftOut) throw new Error("smoke-genuine-record-missing");
	const sessionId = manager.getSessionId();
	await manager.close();
	const bytes = await Bun.file(work).bytes();
	if (bytes.length <= 1024 * 1024) throw new Error("smoke-partial-fixture-too-small");
	const oracle = new ReplayPositionOracle();
	const lines: ReplayLine[] = [];
	let entryIndex = -1;
	let cut: ReplayLine | undefined;
	let compact: ReplayLine | undefined;
	// The model that served the turn before the compaction: the newest assistant message ahead of it.
	let served: { line: ReplayLine; selector: string } | undefined;
	const userEntryIndexes: number[] = [];
	for (const { line, entry } of scanReplayFile(work)) {
		if (entry.type === "message" && entry.message.role === "user") userEntryIndexes.push(line.index);
		if (entry.type !== "session" && entry.type !== "title") {
			entryIndex = line.index;
			oracle.step(entry as SessionEntry, line);
		}
		lines.push(line);
		if (line.id === kept) cut = line;
		if (line.id === compactionId) compact = line;
		if (!compact && entry.type === "message" && entry.message.role === "assistant")
			served = { line, selector: `${entry.message.provider}/${entry.message.model}` };
	}
	if (!cut || !compact || !served) throw new Error("smoke-fixture-lines-missing");
	const now = Date.parse(compaction.timestamp);
	const walk = replayEligibility(
		{ end: bytes.length, cut, firstKept: cut, replayThrough: null, compaction: compact },
		[],
	);
	if (!walk.eligible) throw new Error("smoke-stop-ineligible");
	const position = oracle.snapshot(scope);
	const stop: ReplayStop = {
		k: 1,
		compactionId,
		entryIndex,
		end: bytes.length,
		cut,
		compaction: compact,
		at: now,
		resumeAt: now + 60_000,
		cooldownMovedFrom: null,
		eligible: true,
		exclusion: null,
		walk: walk.walk,
		position,
		cards: 0,
		comparison: true,
		// As stop selection names it (stop-selection.ts): the append then has to stream the stretch the open left out.
		selectionReasons:
			position.position.kind === "entry" && position.position.line.start < cut.start
				? ["smoke", "held-position-before-cut"]
				: ["smoke"],
		model,
		modelSource: {
			entryId: served.line.id,
			index: served.line.index,
			selector: served.selector,
			descriptorSha256: digest(JSON.stringify(model)),
		},
		role: { role: "implementer", issue: "REPLAY-1", tree: "REPLAY-1", project: "legion", controller: false },
		recordBytes: Buffer.byteLength(JSON.stringify(compaction.resume)),
		idSetBytes: Buffer.byteLength(JSON.stringify(compaction.resume.ids)),
		cardTimesBytes: 0,
	};
	const linesFile = path.join(root, "lines.jsonl");
	await Bun.write(linesFile, lines.map(line => JSON.stringify(line)).join("\n") + "\n");
	const recallAnswerFile = path.join(root, "recall.txt");
	await Bun.write(recallAnswerFile, "Synthetic novel replay memory 672e7eb1.");
	const manifest: ReplayManifest = {
		version: 1,
		userEntryIndexes,
		purpose: "smoke",
		smokeStage: stage,
		runDir: root,
		source: { path: exportFile, bytes: exportBytes.length, entries: compact.index, sha256: digest(exportBytes) },
		work: { path: work, bytes: bytes.length, sha256: digest(bytes) },
		linesFile,
		sessionId,
		scope,
		reducersDigest: sessionReducersDigest(),
		carryRulesDigest: carryRulesDigest(),
		settingsFile,
		roleSettingsFile,
		pluginEntries: plugins,
		recallAnswerFile,
		recallAnswerDigest: digest(await Bun.file(recallAnswerFile).bytes()),
		modelsConfigFile,
		modelsConfigDigest: digest(modelsConfig),
		stops: [stop],
		comparisonStops: [1],
		exactRefusals: {},
		markerBytes: 0,
		largestMarkerBytes: 0,
		markerDecision: "not-needed",
		replayOverlay: replayDiscoveryOverlay([model]),
	};
	const file = path.join(root, "manifest.json");
	await Bun.write(file, JSON.stringify(manifest));
	return { manifest, file };
}

// Each smoke test runs two or three processes in its own timeout; a child gets this much of it, from its spawn, to
// report ready, run its turn and settle.
const SMOKE_READY_TIMEOUT_MS = 60_000;
// A turn's listener answers wait at most this long for the turn's first model completion request.
const SMOKE_LISTENER_HOLD_MS = 20_000;

/**
 * Both ways of the synthetic stop through the real CLI on `backend`, and the verdict over them. A switch
 * control plants its fault in the partial way only, the proof control in the compaction proof's stored copy, and a
 * scratch-copy control is the plugin tree OMP_TEST_RESUME_EXTENSIONS names; its switch-off receipt is `baseline`'s,
 * the replay-input.json of a run of this smoke on the original tree, whose export this run builds its records from.
 * A control run must then give its predicted code and, unless `loose`, no failure the fault does not give. The
 * compaction stage runs the threshold compaction after the turn under D's plan and proves the partial way's record
 * against the full way's fold. Every run leaves its receipts in its own replay-input.json.
 */
async function smokeReplay(
	backend: "file" | "postgres",
	options: { control?: ReplayControlName; stage?: "process" | "compaction"; loose?: boolean; baseline?: string } = {},
): Promise<void> {
	const { control = "", stage = "process", loose = false, baseline } = options;
	const base = process.env.OMP_TEST_REPLAY_RUNS;
	const bin = process.env.OMP_TEST_REPLAY_STACK_BIN;
	const legionRoot = process.env.OMP_TEST_REPLAY_LEGION_ROOT;
	const pgBin = process.env.OMP_TEST_REPLAY_PG_BIN;
	const plugins = (process.env.OMP_TEST_RESUME_EXTENSIONS ?? "").split(path.delimiter).filter(Boolean);
	if (!base || !bin || !legionRoot || plugins.length !== 2 || (backend === "postgres" && !pgBin))
		throw new Error("replay-smoke-prerequisites-missing");
	fs.mkdirSync(base, { recursive: true });
	// PostgreSQL's socket path (`<root>/postgres/.s.PGSQL.<port>`) must stay under 108 bytes, whatever the control.
	const root = fs.mkdtempSync(
		path.join(
			base,
			`rpc-smoke-${backend === "postgres" ? "pg" : backend}-${stage === "compaction" ? "compaction-" : ""}${control ? `${control}-` : ""}`,
		),
	);
	const switchedOff = baseline
		? ((await Bun.file(baseline).json()) as { manifest: ReplayManifest; receipts: ReplayStopReceipt[] })
		: undefined;
	const { manifest, file } = await syntheticReplayManifest(
		root,
		plugins,
		legionRoot,
		stage,
		switchedOff?.manifest.source.path,
	);
	const stop = manifest.stops[0]!;
	const settings = Settings.isolated((await Bun.file(manifest.settingsFile).json()) as Record<string, unknown>);
	const choice = stage === "compaction" ? await replayCompactionPlan(manifest, settings, stop) : null;
	const plan = choice?.plan ?? null;
	const planFile = plan ? path.join(root, "compaction-plan.json") : null;
	if (planFile) await Bun.write(planFile, JSON.stringify(plan));
	const postgres = backend === "postgres" ? await startReplayPostgres(root, pgBin!) : null;
	const identity = await replayRunIdentity({ control, developmentSubset: null, legionRoot });
	// A switch control's stop runs a third process, the partial way with the switch off: its receipt must be clean.
	const switched = replaySwitch(control);
	const ways = [
		{ way: "partial" as const, dir: "partial", control: switched },
		{ way: "full" as const, dir: "full", control: "" as const },
		...(switched ? [{ way: "partial" as const, dir: "baseline", control: "" as const }] : []),
	];
	const loaded = await loadPlugins(root);
	try {
		const processed: ReplayVerdictRun[] = [];
		for (const [index, { way, dir, control: planted }] of ways.entries()) {
			const processDir = path.join(root, dir);
			const resultFile = path.join(processDir, "result.json");
			const services = await startReplayServices({
				runDir: dir === "baseline" ? path.join(root, "baseline-services") : root,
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
					process: index + 1,
					stop: 1,
					way,
					runDir: root,
					processDir,
					manifestFile: file,
					backend,
					dsnFile: null,
					partLayoutFile: postgres ? path.join(processDir, "part-layout.json") : null,
					eventsFile: path.join(processDir, "events.jsonl"),
					writesFile: path.join(processDir, "writes.jsonl"),
					resultFile,
					servicesFile: services.file,
					recallTextFile: manifest.recallAnswerFile,
					fixedIdSeed: 0x100000,
					database: postgres ? `replay_${index + 1}` : null,
					seedTemplate: postgres?.template ?? null,
					idSkipLine: stop.compaction,
					autoCompact: plan !== null,
					compactionPlanFile: planFile,
					control: planted,
					readyTimeoutMs: SMOKE_READY_TIMEOUT_MS,
					listenerHoldMs: SMOKE_LISTENER_HOLD_MS,
					diagnose: replayDiagnose(),
				};
				result = await runReplayProcess(input);
				const events = readReplayEvents(result.eventsFile);
				const accounting = await accountReplay({
					manifest,
					stop,
					events,
					backend,
					partLayoutFile: input.partLayoutFile ?? undefined,
					sessionPath: replaySessionFile(processDir, manifest),
					reducers: loaded.reducers,
				});
				processed.push({ result, events, accounting });
				// pi-legion takes the session id from the session file's name and spawns `jj config path --user` at the
				// open; the spawn goes out with the refusing proxy, and no NO_PROXY, in its environment.
				const proxy = services.config.refusingProxy;
				expect(replaySpawns(events)).toContainEqual({
					argv: ["jj", "config", "path", "--user"],
					proxy: {
						HTTP_PROXY: proxy,
						HTTPS_PROXY: proxy,
						ALL_PROXY: proxy,
						http_proxy: proxy,
						https_proxy: proxy,
						all_proxy: proxy,
					},
					noProxy: false,
				});
			} finally {
				// The host writes receipts until it exits, so its evidence is read after `stop`, and the way's kept
				// result.json is written again to hold what the verdict reads.
				const evidence = await services.stop();
				if (result) {
					result.services = evidence;
					await Bun.write(resultFile, JSON.stringify(result));
				}
			}
		}
		const runs = processed.slice(0, 2);
		const baselineRuns = switched ? [processed[2]!, processed[1]!] : runs;
		const failedPlan = choice?.failure ? failedCompactionProof(stop.k, [choice.failure]) : null;
		const prove = async (proved: ReplayVerdictRun[], proofControl?: "stored-byte") =>
			failedPlan
				? [failedPlan]
				: plan
					? [
							await proveReplayCompaction({
								stop,
								plan,
								settings,
								runDir: root,
								runs: proved,
								control: proofControl,
							}),
						]
					: [];
		// The proof control's switch-off proof reads the stored copy before the control changes a byte of it.
		const baselineCompactions: ReplayCompactionProof[] = await prove(baselineRuns);
		const compactions: ReplayCompactionProof[] =
			control === "proof-stored-byte"
				? await prove(runs, "stored-byte")
				: switched
					? await prove(runs)
					: baselineCompactions;
		if (choice) await Bun.write(path.join(root, "compaction-proof.json"), JSON.stringify(compactions[0]));
		const receipts = [await evaluateReplayStop({ manifest, stop: stop.k, runs, compactions, run: identity })];
		await Bun.write(path.join(root, "replay-input.json"), JSON.stringify({ manifest, receipts }));
		const baselineReceipts =
			control && (switched || control === "proof-stored-byte")
				? [
						await evaluateReplayStop({
							manifest,
							stop: stop.k,
							runs: baselineRuns,
							compactions: baselineCompactions,
							run: { ...identity, control: "" },
						}),
					]
				: switchedOff?.receipts;
		if (baselineReceipts)
			await Bun.write(path.join(root, "baseline-receipt.json"), JSON.stringify(baselineReceipts[0]));
		// A Legion-commit control changes the plugins the generated session is built under too, so the verdict checks
		// its receipt.
		const generated =
			control && REPLAY_CONTROLS[control].mechanism === "legion-commit"
				? await generatedReceipt(root, plugins, control)
				: undefined;
		// The generated session is built under the manifest's carry rules, or the verdict fails generated-declarations-mismatch.
		if (control && REPLAY_CONTROLS[control].mechanism === "legion-commit")
			expect(generated?.declarations?.rules).toBe(manifest.carryRulesDigest);
		const verdict = verdictForReceipts({ manifest, receipts, baselineReceipts, generatedReceipt: generated });
		await Bun.write(path.join(root, "verdict.json"), JSON.stringify(verdict));
		if (control && loose) {
			expect(verdict.control?.predictedCount).toBeGreaterThan(0);
			expect(verdict.status).toBe("fail");
		} else if (control) {
			expect(verdict.control?.other).toEqual([]);
			expect(verdict.control?.counted).toBe(true);
		} else {
			expect(verdict.failures.map(failure => failure.code)).toEqual([]);
			expect(verdict.status).toBe("pass");
		}
	} finally {
		await postgres?.stop();
	}
}

test.skipIf(!enabled)(
	"real RPC file replay opens a genuine partial record and retains one turn",
	() => smokeReplay("file"),
	180_000,
);

test.skipIf(!enabled)(
	"real RPC PostgreSQL replay opens the same record through the counting proxy and retains one turn",
	() => smokeReplay("postgres"),
	240_000,
);

// The two harness checks fail on comparisons and retain gates that name no storage call, so they only have to give
// their code (`missing-retain` also fails the process's settle step); the negative controls of the readers check must
// count under the control rule, and run where the real replay runs them, on PostgreSQL.
for (const [control, backend, loose] of [
	["request-mismatch", "file", true],
	["missing-retain", "file", true],
	["page-repeat", "postgres", false],
	["prefix-fetch-discard", "postgres", false],
	["hindsight-stream-from-zero", "postgres", false],
	["range-from-zero", "postgres", false],
	["stretch-window-twice", "postgres", false],
	["walk-window-repeat", "postgres", false],
	["prefetch-session-parts", "postgres", false],
	["append-stretch-undescribed", "postgres", false],
] as const)
	test.skipIf(!enabled)(
		`real RPC ${backend} replay fails the ${control} control with ${REPLAY_CONTROLS[control].predicted}`,
		() => smokeReplay(backend, { control, loose }),
		// Three processes: the controlled partial way, the full way and the partial way with the switch off.
		360_000,
	);

// Its switch-off receipt comes from a run of this smoke on the original plugin tree, which this process cannot also
// load: OMP_TEST_REPLAY_CONTROL_BASELINE names that run's replay-input.json. Without it the smoke only asserts the
// predicted code, beside `control-baseline-missing`.
const scratchControl = replayControl(process.env.OMP_TEST_REPLAY_CONTROL);
const scratchBaseline = process.env.OMP_TEST_REPLAY_CONTROL_BASELINE || undefined;
test.skipIf(!enabled || scratchControl === "" || REPLAY_CONTROLS[scratchControl].mechanism !== "legion-commit")(
	"real RPC PostgreSQL replay fails the scratch-copy control OMP_TEST_REPLAY_CONTROL names, on the plugins of its copy",
	() =>
		smokeReplay("postgres", {
			control: scratchControl || undefined,
			loose: !scratchBaseline,
			baseline: scratchBaseline,
		}),
	// The generated five-day session's step (up to 300 s) runs before the verdict.
	570_000,
);

test.skipIf(!enabled)(
	"real RPC file replay compacts at the threshold after the turn and proves the record against the full fold",
	() => smokeReplay("file", { stage: "compaction" }),
	240_000,
);

test.skipIf(!enabled)(
	`real RPC file replay fails the proof-stored-byte control with ${REPLAY_CONTROLS["proof-stored-byte"].predicted}`,
	() => smokeReplay("file", { stage: "compaction", control: "proof-stored-byte" }),
	240_000,
);
