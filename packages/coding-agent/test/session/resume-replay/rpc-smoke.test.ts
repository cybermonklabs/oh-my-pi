import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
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
import type { ReplayCompactionProof, ReplayLine, ReplayManifest, ReplayProcessInput, ReplayStop } from "./contracts";
import { replayDiscoveryOverlay } from "./discovery-overlay";
import { digest } from "./process-observer";
import {
	proveReplayCompaction,
	readReplayEvents,
	replayCompactionPlan,
	replaySessionFile,
	runReplayProcess,
} from "./process-runner";
import { startReplayPostgres, startReplayServices } from "./services";
import { replayEligibility } from "./stop-selection";
import { accountReplay } from "./accounting";
import { type ReplayVerdictRun, verdictForReplay } from "./verdict";

const enabled = process.env.OMP_TEST_REPLAY_SMOKE === "1";

export async function syntheticReplayManifest(
	root: string,
	plugins: string[],
	legionRoot: string,
	stage: "process" | "compaction" = "process",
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
	const model = getBundledModel("anthropic", "claude-opus-5-5");
	if (!model) throw new Error("smoke-model-unavailable");
	const manager = SessionManager.create(cwd, path.join(root, "seed-sessions"), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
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
	manager.appendMessage({ role: "user", content: "Synthetic prior question.", timestamp: Date.now() });
	const prior = manager.appendMessage(assistant("Synthetic prior answer.", model.provider, model.id));
	const scope = JSON.stringify(["hindsight", "http://hindsight.replay.invalid", "replay", ["project:legion"]]);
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
	const kept = manager.appendMessage({ role: "user", content: "Synthetic kept question.", timestamp: Date.now() });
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
	// Recorded pod compactions carry method "snapcompact" (s5: 63 of 63, s1: 131 of 132), so the fixture records it too.
	const compactionId = manager.appendCompaction("Synthetic summary.", undefined, kept, 100, { method: "snapcompact" });
	await manager.flush();
	const compaction = manager.getEntry(compactionId) as CompactionEntry;
	if (!compaction.resume?.ids || compaction.resumeLeftOut) throw new Error("smoke-genuine-record-missing");
	const sessionId = manager.getSessionId();
	const work = manager.getSessionFile();
	if (!work) throw new Error("smoke-session-file-missing");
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
	for (const { line, entry } of scanReplayFile(work)) {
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
		position: oracle.snapshot(scope),
		cards: 0,
		answersLine: null,
		comparison: true,
		selectionReasons: ["smoke"],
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
		purpose: "smoke",
		smokeStage: stage,
		runDir: root,
		source: { path: work, bytes: bytes.length, entries: entryIndex + 1, sha256: digest(bytes) },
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

// Each smoke test runs two processes in its own timeout; a child gets this much of it to report ready.
const SMOKE_READY_TIMEOUT_MS = 60_000;
// A turn's listener answers wait at most this long for the turn's first model completion request.
const SMOKE_LISTENER_HOLD_MS = 20_000;

type SmokeControl = Exclude<ReplayProcessInput["control"], "none" | "yield-prefix">;

/** The failure each control must cause in the verdict: the defect it plants, caught by its own gate. */
const CONTROL_FAILURES: Record<SmokeControl, string> = {
	"request-mismatch": "provider-request-mismatch",
	"missing-retain": "retain-missing",
	"page-repeat": "database-part-repeated-in-call",
	"prefix-fetch-discard": "database-part-outside-permission",
};

/**
 * Both ways of the synthetic stop through the real CLI on `backend`, and the verdict over them. A
 * control plants its defect in the partial way only, and the verdict must then fail with its code.
 * The compaction stage runs the threshold compaction after the turn under D's plan and proves the
 * partial way's record against the full way's fold.
 */
async function smokeReplay(
	backend: "file" | "postgres",
	options: { control?: SmokeControl; stage?: "process" | "compaction" } = {},
): Promise<void> {
	const { control, stage = "process" } = options;
	const base = process.env.OMP_TEST_REPLAY_RUNS;
	const bin = process.env.OMP_TEST_REPLAY_STACK_BIN;
	const legionRoot = process.env.OMP_TEST_REPLAY_LEGION_ROOT;
	const pgBin = process.env.OMP_TEST_REPLAY_PG_BIN;
	const plugins = (process.env.OMP_TEST_RESUME_EXTENSIONS ?? "").split(path.delimiter).filter(Boolean);
	if (!base || !bin || !legionRoot || plugins.length !== 2 || (backend === "postgres" && !pgBin))
		throw new Error("replay-smoke-prerequisites-missing");
	fs.mkdirSync(base, { recursive: true });
	const root = fs.mkdtempSync(
		path.join(
			base,
			`rpc-smoke-${backend}-${stage === "compaction" ? "compaction-" : ""}${control ? `${control}-` : ""}`,
		),
	);
	const { manifest, file } = await syntheticReplayManifest(root, plugins, legionRoot, stage);
	const stop = manifest.stops[0]!;
	const settings = Settings.isolated((await Bun.file(manifest.settingsFile).json()) as Record<string, unknown>);
	const choice = stage === "compaction" ? await replayCompactionPlan(manifest, settings, stop) : null;
	const plan = choice?.plan ?? null;
	const planFile = plan ? path.join(root, "compaction-plan.json") : null;
	if (planFile) await Bun.write(planFile, JSON.stringify(plan));
	const postgres = backend === "postgres" ? await startReplayPostgres(root, pgBin!) : null;
	try {
		const runs: ReplayVerdictRun[] = [];
		for (const [index, way] of (["partial", "full"] as const).entries()) {
			const processDir = path.join(root, way);
			const services = await startReplayServices({
				runDir: root,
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
					resultFile: path.join(processDir, "result.json"),
					servicesFile: services.file,
					recallTextFile: manifest.recallAnswerFile,
					fixedIdSeed: 0x100000,
					database: postgres ? `replay_${index + 1}` : null,
					seedTemplate: postgres?.template ?? null,
					idSkipLine: stop.compaction,
					autoCompact: plan !== null,
					compactionPlanFile: planFile,
					control: control && way === "partial" ? control : "none",
					readyTimeoutMs: SMOKE_READY_TIMEOUT_MS,
					listenerHoldMs: SMOKE_LISTENER_HOLD_MS,
				};
				const result = await runReplayProcess(input);
				const events = readReplayEvents(result.eventsFile);
				const accounting = await accountReplay({
					manifest,
					stop,
					events,
					backend,
					partLayoutFile: input.partLayoutFile ?? undefined,
					sessionPath: replaySessionFile(processDir, manifest.sessionId),
				});
				runs.push({ result, events, accounting });
			} finally {
				await services.stop();
			}
		}
		const compactions: ReplayCompactionProof[] = choice?.failure
			? [
					{
						stop: stop.k,
						failures: [choice.failure],
						entryFile: null,
						recordFile: null,
						entryDigest: null,
						recordDigest: null,
					},
				]
			: plan
				? [await proveReplayCompaction({ stop, plan, settings, runDir: root, runs })]
				: [];
		if (choice) await Bun.write(path.join(root, "compaction-proof.json"), JSON.stringify(compactions[0]));
		const verdict = await verdictForReplay({ manifest, runs, compactions });
		await Bun.write(path.join(root, "verdict.json"), JSON.stringify(verdict));
		if (control) {
			expect(verdict.failures.map(failure => failure.code)).toContain(CONTROL_FAILURES[control]);
			expect(verdict.status).toBe("fail");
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

for (const [control, backend] of [
	["request-mismatch", "file"],
	["missing-retain", "file"],
	["page-repeat", "postgres"],
	["prefix-fetch-discard", "postgres"],
] as const)
	test.skipIf(!enabled)(
		`real RPC ${backend} replay fails the ${control} control with ${CONTROL_FAILURES[control]}`,
		() => smokeReplay(backend, { control }),
		240_000,
	);

test.skipIf(!enabled)(
	"real RPC file replay compacts at the threshold after the turn and proves the record against the full fold",
	() => smokeReplay("file", { stage: "compaction" }),
	240_000,
);
