import { afterEach, expect, it, setSystemTime, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { isRecord, logger, stringifyDeepJson } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../../src/config/model-registry";
import { resetSettingsForTest, Settings } from "../../../src/config/settings";
import { isHindsightAppendEntryData, persistAppendClaim } from "../../../src/hindsight/append-entry";
import { HindsightApi } from "../../../src/hindsight/client";
import { loadHindsightConfig } from "../../../src/hindsight/config";
import * as memoryTranscript from "../../../src/hindsight/memory-transcript";
import { HindsightSessionState } from "../../../src/hindsight/state";
import { toCodes } from "../../../src/hindsight/retain-entry";
import { AgentSession } from "../../../src/session/agent-session";
import type { AuthStorage } from "../../../src/session/auth-storage";
import { registerCarryRule } from "../../../src/session/cold-entry-policy";
import { coreSessionReducers } from "../../../src/session/core-reducers";
import { applyEntryPatches } from "../../../src/session/entry-patches";
import { RESUME_RECORD_MAX_BYTES } from "../../../src/session/resume-record";
import type { CompactionEntry, ResumeRecord, SessionEntry, SessionHeader } from "../../../src/session/session-entries";
import { SessionManager } from "../../../src/session/session-manager";
import { type AnySessionReducer, encodeReducerState } from "../../../src/session/session-reducers";
import { FileSessionStorage } from "../../../src/session/session-storage";
import { applyToolResultPrunes } from "../../../src/session/tool-result-prunes";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";
import { asGlobalFetch } from "../../helpers/fetch-mock";
import {
	invalidateReplayBuildMutations,
	keepReplayBuildText,
	rewriteReplayMarker,
	setReplayBuildFields,
} from "./build-writer";
import { assertUnderRunDir, guardNetwork, guardRss, loadPlugins, maxRssMiB, netViolations, PLUGINS } from "./common";
import { replayDiagnose, replayErrorRecord } from "./services";
import {
	heldReplayRecord,
	ReplayBuildStop,
	type ReplayReadLimit,
	type ReplayReadLimitDrop,
	readWorkCopy,
	writeReplayBuildReceipt,
} from "./control-evidence";
import type { ReplayLine, ReplayManifest, ReplayRole, ReplayStop } from "./contracts";
import { type ReplayWritersGate, replayControl, replayWritersGate } from "./controls";
import { replayDiscoveryOverlay } from "./discovery-overlay";
import { assertReplayModelsRouted, checkReplayModels } from "./models-routing";
import { headResolution } from "./models-routing-fixture";
import { REPLAY_MODEL_BASE_URL, REPLAY_MODEL_STANDIN_AUTH } from "./network-guard";
import { ReplayPositionOracle, replayCodeUnits, replayScopeRecord } from "./position-oracle";
import { scanReplayFile, validateReplayPrefix } from "./prefix-storage";
import { replayEligibility, type ReplayMutation, selectReplayStops } from "./stop-selection";

export interface ReplayBuildInput {
	purpose?: "smoke" | "acceptance";
	runDir: string;
	source: string;
	work: string;
	agentDir: string;
	cwd: string;
	expected: { bytes: number; entries: number; sha256: string };
	settingsFile: string;
	roleSettingsFile: string;
	role: ReplayRole;
	modelsBySelector: Record<string, Model>;
	/** The recorded models.yml declaration routed to the model stand-in (models-routing.ts), which each child gets. */
	modelsConfigFile: string;
	recallAnswerFile: string;
	markerApprovalDigest?: string;
}

const jsonBytes = (value: unknown): number =>
	value === undefined ? 0 : Buffer.byteLength(stringifyDeepJson(value) ?? "null", "utf8");

export function assertReplayRecallAnswerAbsent(entry: SessionEntry, answer: string, index: number): void {
	let texts: unknown[] = [];
	let memories: unknown;
	if (entry.type === "custom" && entry.customType === "memory_recall") {
		texts = [Reflect.get(Object(entry.data), "text")];
		memories = Reflect.get(Object(entry.data), "memories");
	} else if (
		entry.type === "custom_message" &&
		(entry.customType === "memory-recall" || entry.customType === "memory-recall-changes")
	) {
		texts =
			typeof entry.content === "string"
				? [entry.content]
				: (entry.content ?? []).filter(block => block.type === "text").map(block => block.text);
		memories = Reflect.get(Object(entry.details), "memories");
	}
	if (Array.isArray(memories)) texts.push(...memories.map(memory => Reflect.get(Object(memory), "text")));
	if (texts.some(text => typeof text === "string" && text.includes(answer)))
		throw new Error(`Replay fixed recall answer occurs in a recorded recall at entry ${index}`);
}

export class ReplayStopModelError extends Error {
	constructor(
		readonly k: number,
		readonly selector: string | null,
	) {
		super(
			selector === null
				? `Replay compaction ${k} has no recorded assistant message before it`
				: `Replay lacks the descriptor of recorded model ${selector}, which served compaction ${k}`,
		);
		this.name = "ReplayStopModelError";
	}
}

/**
 * Counts each refusal of `reducers`' exactness checks by reducer id into `refusals` while `building()` names a
 * compaction under build, spying on the very reducer objects the record builder calls. Returns each spy's restore.
 */
export function countExactRefusals(
	reducers: readonly Pick<AnySessionReducer, "id" | "exact">[],
	building: () => number,
	refusals: Record<string, number>,
): (() => void)[] {
	const restores: (() => void)[] = [];
	for (const reducer of reducers) {
		if (!reducer.exact) continue;
		const exact = reducer.exact.bind(reducer);
		const observation = spyOn(reducer, "exact").mockImplementation(value => {
			const result = exact(value);
			if (!result && building() > 0) refusals[reducer.id] = (refusals[reducer.id] ?? 0) + 1;
			return result;
		});
		restores.push(() => observation.mockRestore());
	}
	return restores;
}

/** The memory transcript's warning where it writes a compaction without a record because its ranges pass one read. */
const READ_LIMIT_WARNING = "Compaction written without its resume record: memory ranges exceed the physical read limit";

/**
 * Records each `logger.warn` the build makes into `file`, under the compaction `k()` names, and its message's digest
 * into `digests`. A warning's message and context can quote session data (Hindsight's contexts carry the error's text),
 * so `file` holds its name, code and digest, and its message and context only under OMP_TEST_REPLAY_DIAGNOSE=1. Of the
 * memory transcript's read-limit warning it also keeps the context's bytes and limit, numbers only, in `file` and in
 * `readLimits` by `k()`, which the build's gate takes (control-evidence.ts `heldReplayRecord`). Returns the spy's
 * restore.
 */
export function recordReplayBuildWarnings(
	file: string,
	k: () => number,
	digests: string[],
	readLimits: Map<number, ReplayReadLimit>,
): () => void {
	const diagnose = replayDiagnose();
	fs.writeFileSync(file, "", { mode: 0o600 });
	const warning = spyOn(logger, "warn").mockImplementation((message: string, context?: unknown) => {
		const record = replayErrorRecord(message, false);
		digests.push(record.messageDigest);
		const readLimit =
			message === READ_LIMIT_WARNING &&
			isRecord(context) &&
			typeof context.bytes === "number" &&
			typeof context.limit === "number"
				? { bytes: context.bytes, limit: context.limit }
				: undefined;
		if (readLimit) readLimits.set(k(), readLimit);
		const detail = diagnose && {
			message,
			context: context === undefined ? null : (stringifyDeepJson(context) ?? String(context)),
		};
		fs.appendFileSync(file, `${JSON.stringify({ k: k(), ...record, ...(readLimit && { readLimit }), ...detail })}\n`);
	});
	return () => warning.mockRestore();
}

/**
 * The clock a stop opens at: one minute after its compaction's recorded time, or, where a model cooldown the session
 * recorded still runs then, one second after the latest such cooldown ends, `cooldownMovedFrom` naming the minute it
 * moved from. The check names no route and no kind of cooldown, so every recorded `model-cooldown` counts.
 */
export function replayResumeClock(
	at: number,
	cooldownEnd: number,
): { resumeAt: number; cooldownMovedFrom: number | null } {
	const minute = at + 60_000;
	return cooldownEnd > minute
		? { resumeAt: cooldownEnd + 1000, cooldownMovedFrom: minute }
		: { resumeAt: minute, cooldownMovedFrom: null };
}
/**
 * Builds `input`'s working copy and its manifest, gating each compaction's record (control-evidence.ts
 * `heldReplayRecord`), and pushes into `readLimitDrops` each compaction a fork-commit control's build carries past for
 * the memory transcript's read limit.
 */
export async function buildReplayManifest(
	input: ReplayBuildInput,
	readLimitDrops: ReplayReadLimitDrop[] = [],
): Promise<ReplayManifest> {
	const purpose = input.purpose ?? "acceptance";
	if (purpose === "acceptance" && process.env.OMP_TEST_REPLAY_SYNTHETIC === "1")
		throw new Error("Acceptance replay refuses synthetic carry rules");
	const control = replayControl(process.env.OMP_TEST_REPLAY_CONTROL);
	for (const file of [
		input.source,
		input.work,
		input.agentDir,
		input.cwd,
		input.settingsFile,
		input.roleSettingsFile,
		input.recallAnswerFile,
		input.modelsConfigFile,
	]) {
		const relative = path.relative(path.resolve(input.runDir), path.resolve(file));
		if (!relative || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
			throw new Error("Replay build path is not confined to its run directory");
	}
	if (path.resolve(input.source) === path.resolve(input.work))
		throw new Error("Replay working copy must not overwrite its export");
	if (typeof input.role.project !== "string" || !/^\S+$/u.test(input.role.project))
		throw new Error("Replay build requires a nonempty recorded role project token");
	// A compaction can precede the first Hindsight record, so the scope's position at every stop needs the scope first.
	const scopes = new Set<string>();
	validateReplayPrefix(input.source, input.expected, entry => {
		const found = replayScopeRecord(entry);
		if (found) scopes.add(found.scope);
	});
	if (scopes.size !== 1) throw new Error(`Replay prefix records ${scopes.size} Hindsight scopes, not one`);
	const scope = [...scopes][0]!;
	const scopeParts: unknown = JSON.parse(scope);
	if (
		!Array.isArray(scopeParts) ||
		scopeParts[0] !== "hindsight" ||
		typeof scopeParts[1] !== "string" ||
		typeof scopeParts[2] !== "string" ||
		!Array.isArray(scopeParts[3]) ||
		!scopeParts[3].every(tag => typeof tag === "string") ||
		!scopeParts[3].includes("project:legion")
	)
		throw new Error("Replay has no valid recorded Legion Hindsight scope");
	const [, scopeServer, scopeBank, scopeTags] = scopeParts as [string, string, string, string[]];
	const recallAnswer = await Bun.file(input.recallAnswerFile).text();
	if (!recallAnswer) throw new Error("Replay recall answer must not be empty");
	const recallAnswerDigest = new Bun.CryptoHasher("sha256").update(recallAnswer).digest("hex");
	const modelsConfig = await Bun.file(input.modelsConfigFile).bytes();
	const modelsConfigDigest = new Bun.CryptoHasher("sha256").update(modelsConfig).digest("hex");
	const first = scanReplayFile(input.source);
	let prefixBytes = 0;
	let header: SessionHeader | undefined;
	for (const physical of first) {
		if (physical.entry.type === "session") {
			header = physical.entry;
			prefixBytes += physical.raw.length;
			break;
		}
		if (physical.entry.type !== "title") throw new Error("Replay header does not precede its entries");
		prefixBytes += physical.raw.length;
	}
	const recordedCwd = path.resolve(header?.cwd ?? ".");
	const cwdWithinRun = path.relative(path.resolve(input.runDir), recordedCwd);
	if (fs.existsSync(recordedCwd) && (cwdWithinRun.startsWith(`..${path.sep}`) || path.isAbsolute(cwdWithinRun)))
		throw new Error("Recorded replay cwd exists outside the confined run directory");
	if (!header) throw new Error("Replay prefix has no session header");
	const sourceFd = fs.openSync(input.source, "r");
	const prefix = Buffer.allocUnsafe(prefixBytes);
	if (fs.readSync(sourceFd, prefix, 0, prefixBytes, 0) !== prefixBytes)
		throw new Error("Replay source header became unavailable");
	await Bun.write(input.work, prefix);
	const plugins = await loadPlugins(input.cwd);
	assertReplayModelsRouted(Bun.YAML.parse(new TextDecoder().decode(modelsConfig)), plugins.customApis);
	const manager = await SessionManager.open(
		input.work,
		path.join(input.agentDir, "sessions"),
		new FileSessionStorage(),
		{ initialCwd: input.cwd, coldStore: false, suppressBreadcrumb: true, throwIfMissing: true },
	);
	if (!manager.isHistoryLoaded()) await manager.loadHistory("replay build requires complete generated history");
	manager.setCwdWithoutRelocation(input.cwd);
	const oracle = new ReplayPositionOracle();
	const lines: ReplayLine[] = [];
	const byId = new Map<string, SessionEntry>();
	const physicalById = new Map<string, ReplayLine>();
	const stops: ReplayStop[] = [];
	// Each selector a model change or a stop names, with its descriptor: the routed models.yml must resolve to each.
	const namedModels = new Map<string, Model>();
	const mutations: ReplayMutation[] = [];
	const unresolvedMutations = new Map<string, { mutation: ReplayMutation; index: number }[]>();
	const forwardMutations = new Map<string, SessionEntry[]>();
	const users: number[] = [];
	const exactRefusals: Record<string, number> = {};
	const restores: (() => void)[] = [];
	// The compactions the build has gated, held or carried past: a carried one makes no stop but takes its number.
	let compactions = 0;
	let building = 0;
	let activeModel: Model | undefined;
	let cooldownEnd = 0;
	let markerBytes = 0;
	let largestMarkerBytes = 0;
	let state: HindsightSessionState | undefined;
	let session: AgentSession | undefined;
	let auth: AuthStorage | undefined;
	let recordedMarker: SessionEntry | undefined;
	const warningDigests: string[] = [];
	const readLimits = new Map<number, ReplayReadLimit>();
	restores.push(
		recordReplayBuildWarnings(
			path.join(input.runDir, "build-warnings.jsonl"),
			() => compactions + 1,
			warningDigests,
			readLimits,
		),
	);
	restores.push(
		...countExactRefusals(
			[...coreSessionReducers().map(([reducer]) => reducer), ...plugins.reducers.values()],
			() => building,
			exactRefusals,
		),
	);
	const fetchStub = spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async (request, init) => {
			if (!recordedMarker || recordedMarker.type !== "custom" || !isHindsightAppendEntryData(recordedMarker.data))
				throw new Error("Replay build refused an unrelated HTTP request");
			const url = new URL(
				request instanceof Request ? request.url : request instanceof URL ? request.href : String(request),
			);
			if (url.origin !== new URL(scopeServer).origin)
				throw new Error("Replay build refused a non-Hindsight HTTP request");
			const method = init?.method ?? (request instanceof Request ? request.method : "GET");
			const data = recordedMarker.data;
			if (method === "GET" && url.pathname.endsWith("/config"))
				return Response.json({ config: { store_document_text: true } });
			if (method === "GET" && url.pathname.includes("/operations/")) {
				const operation = decodeURIComponent(url.pathname.slice(url.pathname.lastIndexOf("/") + 1));
				const open = data.openOperationCodes.some(codes => replayCodeUnits(codes) === operation);
				return Response.json({ status: open ? "pending" : "completed", operation_id: operation });
			}
			if (method === "PUT" && /\/banks\/[^/]+$/.test(url.pathname)) return Response.json({ bank_id: scopeBank });
			if (method === "POST" && url.pathname.endsWith("/memories"))
				return data.refused
					? Response.json({ detail: "Recorded payload refusal" }, { status: 422 })
					: Response.json({ async: true });
			throw new Error("Replay build refused an unexpected Hindsight endpoint");
		}),
	);
	try {
		for (const physical of scanReplayFile(input.source)) {
			if (physical.entry.type === "session" || physical.entry.type === "title") continue;
			const recorded = physical.entry;
			if (recorded.type === "model_change") {
				const model = input.modelsBySelector[recorded.model];
				if (!model) throw new Error(`Replay lacks recorded model capabilities at entry ${physical.line.index}`);
				namedModels.set(recorded.model, model);
				activeModel = model;
			}
			if (!activeModel && recorded.type === "message" && recorded.message.role === "assistant")
				activeModel = input.modelsBySelector[`${recorded.message.provider}/${recorded.message.model}`];
			if (recorded.type === "message" && recorded.message.role === "user") users.push(physical.line.index);
			if (recorded.type === "custom" && recorded.customType === "model-cooldown") {
				const until: unknown = Reflect.get(Object(recorded.data), "untilMs");
				if (typeof until === "number" && Number.isFinite(until)) cooldownEnd = Math.max(cooldownEnd, until);
			}
			assertReplayRecallAnswerAbsent(recorded, recallAnswer, physical.line.index);
			const start = fs.statSync(input.work).size;
			const clock = Date.parse(recorded.timestamp);
			if (!Number.isFinite(clock))
				throw new Error(`Replay entry has an invalid recorded clock at index ${physical.line.index}`);
			setSystemTime(clock);
			if (recorded.parentId === null) manager.resetLeaf();
			else manager.branch(recorded.parentId);
			const started = performance.now();
			const refusalBefore = Object.values(exactRefusals).reduce((sum, count) => sum + count, 0);
			if (recorded.type === "compaction") {
				building = compactions + 1;
				setReplayBuildFields(manager, recorded);
				manager.appendCompaction(
					recorded.summary,
					recorded.shortSummary,
					recorded.firstKeptEntryId,
					recorded.tokensBefore,
					{
						details: recorded.details,
						fromExtension: recorded.fromExtension,
						preserveData: recorded.preserveData,
						method: recorded.method,
						providerReplayThroughEntryId: recorded.providerReplayThroughEntryId,
						tokensAfter: recorded.tokensAfter,
					},
				);
			} else if (recorded.type === "custom" && recorded.customType === "hindsight_append") {
				if (!isHindsightAppendEntryData(recorded.data) || !activeModel)
					throw new Error("Replay marker lacks recorded marker data or model capabilities");
				if (!session) {
					auth = createInMemoryAuthStorage();
					const registry = new ModelRegistry(auth, path.join(input.agentDir, "build-models.yml"), {
						settings: Settings.instance,
					});
					session = new AgentSession({
						agent: new Agent({ initialState: { model: activeModel, systemPrompt: [], tools: [], messages: [] } }),
						sessionManager: manager.cloneCurrentSession({ persist: false }),
						settings: Settings.instance,
						modelRegistry: registry,
						memoryEnabled: false,
						suppressAutoPrewalk: true,
						deferRetryFallbackValidation: true,
						disableExtensionDiscovery: true,
					});
					const config = loadHindsightConfig(Settings.instance);
					state = new HindsightSessionState({
						sessionId: header.id,
						client: new HindsightApi({ baseUrl: scopeServer }),
						bankId: scopeBank,
						retainTags: scopeTags,
						config: { ...config, hindsightApiUrl: scopeServer },
						session,
						banksSet: new Set<string>(),
					});
				}
				recordedMarker = recorded;
				await rewriteReplayMarker(state!, manager, recorded);
				recordedMarker = undefined;
			} else {
				const rawContent = physical.raw.subarray(0, physical.raw.length - 1).toString("utf8");
				keepReplayBuildText(recorded.id, () => rawContent);
				manager.ingestReplicatedEntry(recorded);
			}
			await manager.flush();
			const end = fs.statSync(input.work).size;
			const raw = Buffer.allocUnsafe(end - start);
			const writtenFd = fs.openSync(input.work, "r");
			try {
				if (fs.readSync(writtenFd, raw, 0, raw.length, start) !== raw.length)
					throw new Error("Replay writer did not publish its complete line");
			} finally {
				fs.closeSync(writtenFd);
			}
			const written = JSON.parse(raw.toString("utf8")) as SessionEntry;
			if (
				written.id !== recorded.id ||
				written.parentId !== recorded.parentId ||
				written.timestamp !== recorded.timestamp
			)
				throw new Error("Replay writer changed recorded entry identity");
			if (
				recorded.type !== "compaction" &&
				!(recorded.type === "custom" && recorded.customType === "hindsight_append") &&
				!raw.equals(physical.raw)
			)
				throw new Error(`Replay changed an unpermitted physical line at index ${physical.line.index}`);
			const line: ReplayLine = {
				id: written.id,
				index: physical.line.index,
				start,
				bytes: raw.length,
				digest: new Bun.CryptoHasher("sha256").update(raw).digest("hex"),
			};
			physicalById.set(written.id, line);
			for (const unresolved of unresolvedMutations.get(written.id) ?? [])
				unresolved.mutation.targets[unresolved.index] = line;
			unresolvedMutations.delete(written.id);
			byId.set(written.id, manager.getEntry(written.id)!);
			const forward = forwardMutations.get(written.id);
			if (forward) {
				applyToolResultPrunes(forward, byId);
				applyEntryPatches(forward, byId);
				invalidateReplayBuildMutations(manager);
				forwardMutations.delete(written.id);
			}
			lines.push(line);
			oracle.step(written, line);
			if (
				written.type === "custom" &&
				(written.customType === "hindsight_append" || written.customType === "hindsight_append_pending")
			) {
				markerBytes += line.bytes;
				largestMarkerBytes = Math.max(largestMarkerBytes, line.bytes);
			}
			if (
				written.type === "custom" &&
				(written.customType === "entry_patch" || written.customType === "tool_result_prune")
			) {
				const kind = written.customType === "entry_patch" ? "patch" : "prune";
				const targets: unknown = Reflect.get(Object(written.data), kind === "patch" ? "patches" : "results");
				if (!Array.isArray(targets)) throw new Error("Replay mutation record is malformed");
				const mutation: ReplayMutation = { kind, record: line, targets: [] };
				for (const target of targets) {
					const id: unknown = Reflect.get(Object(target), "entryId");
					if (typeof id !== "string") throw new Error("Replay mutation target has no identity");
					const targetLine = physicalById.get(id);
					const index = mutation.targets.length;
					mutation.targets.push(targetLine ?? null);
					if (!targetLine) {
						const waiting = unresolvedMutations.get(id) ?? [];
						waiting.push({ mutation, index });
						unresolvedMutations.set(id, waiting);
						const records = forwardMutations.get(id) ?? [];
						records.push(written);
						forwardMutations.set(id, records);
					}
				}
				mutations.push(mutation);
				applyToolResultPrunes([written], byId);
				applyEntryPatches([written], byId);
				invalidateReplayBuildMutations(manager);
			}
			if (written.type === "compaction") {
				const built = written.resume;
				const ms = performance.now() - started;
				const refusals = Object.values(exactRefusals).reduce((sum, count) => sum + count, 0) - refusalBefore;
				console.log(
					JSON.stringify({
						mode: "build",
						k: building,
						recordBytes: built ? jsonBytes(built) : 0,
						idSetBytes: built?.ids ? jsonBytes(built.ids) : 0,
						cardTimesBytes: built ? jsonBytes(built.reducers.states["pi-envoy.card-times"]) : 0,
						exactRefusals: { ...exactRefusals },
						elapsedMs: ms,
						peakRssMiB: maxRssMiB(),
						warningDigests: warningDigests.splice(0),
					}),
				);
				const held = heldReplayRecord(building, written, refusals, control, readLimits.get(building));
				if ("limit" in held) {
					readLimitDrops.push(held);
					compactions = building;
					building = 0;
					continue;
				}
				const record = held;
				const branch = written.parentId === null ? [] : manager.getBranch(written.parentId);
				const through = written.providerReplayThroughEntryId
					? branch.findIndex(entry => entry.id === written.providerReplayThroughEntryId)
					: -1;
				if (!written.firstKeptEntryId && written.providerReplayThroughEntryId && through === -1)
					throw new Error(`Replay compaction ${building} lacks its recorded replay-through entry`);
				const independentCutId =
					written.firstKeptEntryId || (through === -1 ? written.id : (branch[through + 1]?.id ?? written.id));
				const cut = physicalById.get(independentCutId);
				if (!cut || record.cutEntryId !== independentCutId)
					throw new Error(`Replay compaction ${building} record disagrees with its independent physical cut`);
				const served = branch.findLast(entry => entry.type === "message" && entry.message.role === "assistant");
				const servedLine = served && physicalById.get(served.id);
				if (served?.type !== "message" || served.message.role !== "assistant" || !servedLine)
					throw new ReplayStopModelError(building, null);
				const selector = `${served.message.provider}/${served.message.model}`;
				const model = input.modelsBySelector[selector];
				if (!model) throw new ReplayStopModelError(building, selector);
				namedModels.set(selector, model);
				const replayThrough = through === -1 ? null : physicalById.get(written.providerReplayThroughEntryId!);
				if (replayThrough === undefined)
					throw new Error(`Replay compaction ${building} lacks its recorded replay-through entry`);
				const eligibility = replayEligibility(
					{ end, cut, firstKept: written.firstKeptEntryId ? cut : null, replayThrough, compaction: line },
					mutations,
				);
				for (const cause of eligibility.causes)
					console.log(JSON.stringify({ mode: "excluded", k: building, cause }));
				let cards = 0;
				for (const entry of branch) {
					const position = physicalById.get(entry.id);
					if (
						position &&
						position.index >= cut.index &&
						entry.type === "custom_message" &&
						entry.customType === "envoy-message" &&
						typeof Reflect.get(Object(entry.details), "event_id") === "string"
					)
						cards++;
				}
				const { resumeAt, cooldownMovedFrom } = replayResumeClock(clock, cooldownEnd);
				stops.push({
					k: building,
					compactionId: written.id,
					entryIndex: line.index,
					end,
					cut,
					compaction: line,
					at: clock,
					resumeAt,
					cooldownMovedFrom,
					eligible: eligibility.eligible,
					exclusion: eligibility.exclusion,
					walk: eligibility.walk,
					position: oracle.snapshot(scope),
					cards,
					comparison: false,
					selectionReasons: [],
					model,
					modelSource: {
						entryId: served.id,
						index: servedLine.index,
						selector,
						descriptorSha256: new Bun.CryptoHasher("sha256").update(JSON.stringify(model)).digest("hex"),
					},
					role: input.role,
					recordBytes: jsonBytes(record),
					idSetBytes: jsonBytes(record.ids),
					cardTimesBytes: jsonBytes(record.reducers.states["pi-envoy.card-times"]),
				});
				compactions = building;
				building = 0;
				guardRss("replay record reconstruction");
			}
		}
		await checkReplayModels({
			bytes: modelsConfig,
			dir: fs.mkdtempSync(path.join(input.runDir, "models-check-")),
			settingsFile: input.settingsFile,
			roleSettingsFile: input.roleSettingsFile,
			models: namedModels,
		});
		const chosen =
			purpose === "smoke"
				? stops.map(stop => ({
						...stop,
						comparison: stop.eligible,
						selectionReasons: stop.eligible ? ["synthetic-smoke"] : [],
					}))
				: selectReplayStops(stops, users);
		if (purpose === "smoke" && chosen.filter(stop => stop.comparison).length !== 1)
			throw new Error("Replay smoke requires exactly one eligible comparison stop");
		const { sha256, bytes } = readWorkCopy(input.work, { checkLines: true });
		const linesFile = `${input.work}.lines.jsonl`;
		await Bun.write(linesFile, lines.map(line => JSON.stringify(line)).join("\n") + "\n");
		const manifest: ReplayManifest = {
			version: 1,
			purpose,
			runDir: input.runDir,
			source: { path: input.source, ...input.expected },
			work: { path: input.work, bytes, sha256 },
			linesFile,
			sessionId: header.id,
			scope,
			reducersDigest: plugins.digest,
			carryRulesDigest: plugins.rules,
			settingsFile: input.settingsFile,
			roleSettingsFile: input.roleSettingsFile,
			pluginEntries: [...PLUGINS],
			recallAnswerFile: input.recallAnswerFile,
			recallAnswerDigest,
			modelsConfigFile: input.modelsConfigFile,
			modelsConfigDigest,
			stops: chosen,
			comparisonStops: chosen.filter(stop => stop.comparison).map(stop => stop.k),
			userEntryIndexes: users,
			exactRefusals,
			markerBytes,
			largestMarkerBytes,
			markerDecision:
				markerBytes <= bytes / 100 ? "not-needed" : input.markerApprovalDigest === sha256 ? "approved" : "required",
			replayOverlay: replayDiscoveryOverlay(chosen.map(stop => stop.model)),
		};
		await Bun.write(`${input.work}.manifest.json`, JSON.stringify(manifest));
		console.log(
			JSON.stringify({
				mode: "build-summary",
				source: input.source,
				work: input.work,
				bytes,
				sha256,
				entries: lines.length,
				compactions: stops.length,
				eligible: chosen.filter(stop => stop.eligible).length,
				comparisonStops: manifest.comparisonStops,
				markerBytes,
				largestMarkerBytes,
				markerDecision: manifest.markerDecision,
			}),
		);
		return manifest;
	} finally {
		if (state) await state.flushRetainQueue();
		state?.dispose();
		if (session) await session.dispose();
		await manager.close();
		auth?.close();
		fetchStub.mockRestore();
		for (const restore of restores) restore();
		setSystemTime();
		fs.closeSync(sourceFd);
	}
}

/**
 * Builds `input`'s working copy and writes the build's receipt (control-evidence.ts) with what the writers gate came to
 * (`writersGate`) and the compactions the build carried past for their read limit, whether the build finished or
 * stopped, so a control's left-out records come from the build that left them out. A stop's message can quote session
 * data: build-error.txt holds its name, code and digest, and its text only under OMP_TEST_REPLAY_DIAGNOSE=1; the error
 * thrown carries the digest.
 */
export async function buildReplayWorkingCopy(
	input: ReplayBuildInput,
	legionRoot: string,
	writersGate: ReplayWritersGate,
): Promise<ReplayManifest> {
	let outcome: { manifest: ReplayManifest } | { error: unknown };
	const readLimitDrops: ReplayReadLimitDrop[] = [];
	try {
		outcome = { manifest: await buildReplayManifest(input, readLimitDrops) };
	} catch (error) {
		outcome = { error };
		fs.writeFileSync(
			path.join(input.runDir, "build-error.txt"),
			`${JSON.stringify(replayErrorRecord(error, replayDiagnose()))}\n`,
			{ mode: 0o600 },
		);
	}
	await writeReplayBuildReceipt({
		runDir: input.runDir,
		source: input.expected,
		work: input.work,
		legionRoot,
		writersGate,
		readLimitDrops,
		outcome,
	});
	if ("error" in outcome)
		throw new Error(
			`Replay build failed: sha256=${new Bun.CryptoHasher("sha256").update(String(outcome.error)).digest("hex")}`,
		);
	return outcome.manifest;
}

const EXPORT = process.env.OMP_TEST_REPLAY_FILE;
it.skipIf(!EXPORT)(
	"builds the working copy",
	async () => {
		// run.sh hands on what the writers' own test came to before this build (controls.ts `replayWritersGate`).
		const writersGate = replayWritersGate(
			replayControl(process.env.OMP_TEST_REPLAY_CONTROL),
			process.env.OMP_TEST_REPLAY_WRITERS_GATE,
		);
		guardNetwork();
		const file = process.env.OMP_TEST_REPLAY_INPUT;
		if (!file) throw new Error("OMP_TEST_REPLAY_INPUT must name the external recorded replay inputs");
		const input = (await Bun.file(file).json()) as ReplayBuildInput;
		input.source = path.resolve(EXPORT!);
		input.work = path.resolve(process.env.OMP_TEST_REPLAY_WORK ?? input.work);
		assertUnderRunDir({ work: input.work, agentDir: input.agentDir, cwd: input.cwd, input: file });
		process.env.OMP_TEST_REPLAY_MEMORY_SETTINGS = input.settingsFile;
		const recordedSettings = (await Bun.file(input.settingsFile).json()) as Record<string, unknown>;
		await Settings.init({ agentDir: input.agentDir, inMemory: true, overrides: recordedSettings });
		const config = loadHindsightConfig(Settings.instance);
		const roleSettings = Bun.YAML.parse(await Bun.file(input.roleSettingsFile).text()) as Record<string, unknown>;
		const pending: [string, unknown][] = Object.entries(roleSettings);
		while (pending.length > 0) {
			const [key, value] = pending.pop()!;
			if (Object.hasOwn(recordedSettings, key)) {
				if (JSON.stringify(value) !== JSON.stringify(recordedSettings[key]))
					throw new Error("Replay settings do not preserve the recorded role settings");
			} else if (typeof value === "object" && value !== null && !Array.isArray(value)) {
				pending.push(
					...Object.entries(value).map(([child, item]) => [`${key}.${child}`, item] as [string, unknown]),
				);
			} else throw new Error("Replay settings omit a recorded role setting");
		}
		if (
			!config.autoRetain ||
			config.retainMode !== "append" ||
			config.retainEveryNTurns !== 1 ||
			config.retainOverlapTurns !== 0
		)
			throw new Error("Replay requires recorded append memory settings, every turn with no overlap");
		const legionRoot = process.env.OMP_TEST_REPLAY_LEGION_ROOT;
		if (!legionRoot) throw new Error("OMP_TEST_REPLAY_LEGION_ROOT must name the plugins' Legion tree");
		await buildReplayWorkingCopy(input, legionRoot, writersGate);
		if (netViolations.length > 0) throw new Error(`Replay build refused ${netViolations.length} network operations`);
	},
	2_900_000,
);

const scratch: string[] = [];
afterEach(() => {
	for (const directory of scratch.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});
it("rejects a wrong exported prefix without exposing its body", async () => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "replay-prefix-"));
	scratch.push(directory);
	const file = path.join(directory, "source.jsonl");
	await Bun.write(
		file,
		'{"type":"session","id":"synthetic","version":3,"cwd":"/","timestamp":"2026-01-01T00:00:00Z"}\n{"type":"custom","id":"entry","parentId":null,"timestamp":"2026-01-01T00:00:00Z","customType":"synthetic","data":"private-fixture-body"}\n',
	);
	const source = await Bun.file(file).bytes();
	const expected = {
		bytes: source.length,
		entries: 1,
		sha256: new Bun.CryptoHasher("sha256").update(source).digest("hex"),
	};
	validateReplayPrefix(file, expected);
	for (const wrong of [
		{ ...expected, bytes: expected.bytes + 1 },
		{ ...expected, entries: 2 },
		{ ...expected, sha256: "0".repeat(64) },
	])
		expect(() => validateReplayPrefix(file, wrong)).toThrow("Replay prefix mismatch");
	expect(() => validateReplayPrefix(file, { bytes: 1, entries: 1, sha256: "0".repeat(64) })).toThrow(
		/Replay prefix mismatch: bytes=\d+ entries=1 sha256=[0-9a-f]{64}/,
	);
});

// The writers' bridges exist only where build-preload.ts rewrote the source modules before they loaded, which no
// import from this file can do: run this test with `--preload ./test/session/resume-replay/build-preload.ts`.
const BUILD_PRELOAD =
	typeof Reflect.get(HindsightSessionState.prototype, Symbol.for("replay.build.marker")) === "function";
it.skipIf(!BUILD_PRELOAD)(
	"uses the actual marker and compaction writers with recorded identities and physical ranges",
	async () => {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), "replay-writers-"));
		scratch.push(directory);
		resetSettingsForTest();
		await Settings.init({
			agentDir: path.join(directory, "agent"),
			inMemory: true,
			overrides: { "compaction.enabled": false, "retry.enabled": false, "secrets.maskSessionStore": false },
		});
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Synthetic writer fixture model is unavailable");
		const manager = SessionManager.create(directory, path.join(directory, "sessions"), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		await manager.ensureOnDisk();
		const auth = createInMemoryAuthStorage();
		const registry = new ModelRegistry(auth, path.join(directory, "models.yml"), { settings: Settings.instance });
		const session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: [], messages: [], tools: [] } }),
			sessionManager: manager.cloneCurrentSession({ persist: false }),
			settings: Settings.instance,
			modelRegistry: registry,
			memoryEnabled: false,
			suppressAutoPrewalk: true,
			deferRetryFallbackValidation: true,
		});
		const scope = JSON.stringify(["hindsight", "http://bank.invalid", "synthetic", ["project:legion"]]);
		const config = loadHindsightConfig(Settings.instance);
		const state = new HindsightSessionState({
			sessionId: manager.getSessionId(),
			client: new HindsightApi({ baseUrl: "http://bank.invalid" }),
			bankId: "synthetic",
			retainTags: ["project:legion"],
			config: { ...config, hindsightApiUrl: "http://bank.invalid" },
			session,
			banksSet: new Set<string>(),
		});
		let refusal = false;
		const requests: string[] = [];
		const fetchStub = spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (input, init) => {
				const url = new URL(String(input));
				requests.push(`${init?.method ?? "GET"} ${url.pathname}`);
				if (init?.method === "POST")
					return refusal ? Response.json({ detail: "Recorded refusal" }, { status: 422 }) : Response.json({});
				return Response.json({ status: "completed", config: { store_document_text: true } });
			}),
		);
		const clock = Date.parse("2026-01-02T00:00:00.000Z");
		try {
			setSystemTime(clock);
			const first: SessionEntry = {
				type: "message",
				id: "message-one",
				parentId: null,
				timestamp: new Date(clock).toISOString(),
				message: { role: "user", content: "first", timestamp: clock },
			};
			const stored = ` \t${JSON.stringify(first)}\r`;
			keepReplayBuildText(first.id, () => stored);
			manager.ingestReplicatedEntry(first);
			await manager.flush();
			persistAppendClaim(manager, {
				version: 1,
				scopeCodes: toCodes(scope),
				lastEntryCodes: toCodes(first.id),
				documentCodes: toCodes("document"),
				operationCodes: toCodes("operation-one"),
				replace: true,
				parts: ["first"],
				sourceTime: clock,
				sessionIdCodes: toCodes(manager.getSessionId()),
				metadata: {},
				entities: [{ type: "topic", text: "one" }],
			});
			await manager.flush();
			await rewriteReplayMarker(state, manager, {
				type: "custom",
				customType: "hindsight_append",
				id: "marker-one",
				parentId: manager.getLeafId(),
				timestamp: new Date(clock).toISOString(),
				data: {
					version: 1,
					scopeCodes: toCodes(scope),
					lastEntryCodes: toCodes(first.id),
					documentCodes: toCodes("document"),
					lastOperationCodes: toCodes("operation-one"),
					openOperationCodes: [],
					replaceNext: false,
					refused: false,
					entities: [{ type: "wrong", text: "old writer" }],
					entityClaims: 99,
				},
			});
			const firstMarker = manager.getEntry("marker-one");
			expect(firstMarker?.type === "custom" ? firstMarker.data : null).toMatchObject({
				entities: [{ type: "topic", text: "one" }],
				entityClaims: 1,
			});
			const second = manager.appendMessage({ role: "user", content: "second", timestamp: clock });
			persistAppendClaim(manager, {
				version: 1,
				scopeCodes: toCodes(scope),
				lastEntryCodes: toCodes(second),
				documentCodes: toCodes("document"),
				operationCodes: toCodes("operation-two"),
				replace: false,
				parts: ["second"],
				sourceTime: clock,
				sessionIdCodes: toCodes(manager.getSessionId()),
				metadata: {},
				entities: [{ type: "topic", text: "two" }],
			});
			await manager.flush();
			refusal = true;
			await rewriteReplayMarker(state, manager, {
				type: "custom",
				customType: "hindsight_append",
				id: "marker-two",
				parentId: manager.getLeafId(),
				timestamp: new Date(clock).toISOString(),
				data: {
					version: 1,
					scopeCodes: toCodes(scope),
					lastEntryCodes: toCodes(second),
					documentCodes: toCodes("document"),
					lastOperationCodes: toCodes("operation-two"),
					openOperationCodes: [],
					replaceNext: false,
					refused: true,
				},
			});
			const secondMarker = manager.getEntry("marker-two");
			expect(secondMarker?.type === "custom" ? secondMarker.data : null).toMatchObject({
				refused: true,
				entities: [{ type: "topic", text: "one" }],
				entityClaims: 2,
			});
			await rewriteReplayMarker(state, manager, {
				type: "custom",
				customType: "hindsight_append",
				id: "marker-restated",
				parentId: manager.getLeafId(),
				timestamp: new Date(clock).toISOString(),
				data: {
					version: 1,
					scopeCodes: toCodes(scope),
					lastEntryCodes: toCodes(second),
					documentCodes: toCodes("document"),
					lastOperationCodes: toCodes("operation-two"),
					openOperationCodes: [],
					replaceNext: false,
					refused: false,
				},
			});
			const restated = manager.getEntry("marker-restated");
			expect(restated?.type === "custom" ? restated.data : null).not.toHaveProperty("entities");
			const file = manager.getSessionFile()!;
			const end = fs.statSync(file).size;
			setReplayBuildFields(manager, {
				type: "compaction",
				id: "compaction-recorded",
				parentId: manager.getLeafId(),
				timestamp: new Date(clock).toISOString(),
			});
			manager.appendCompaction("summary", undefined, second, 100);
			await manager.flush();
			const physical = [...scanReplayFile(file)];
			const rawFirst = physical.find(row => row.line.id === first.id)!;
			const compaction = physical.find(row => row.line.id === "compaction-recorded")!;
			expect(rawFirst.raw.toString("utf8")).toBe(`${stored}\n`);
			expect(compaction.line.start).toBe(end);
			if (compaction.entry.type !== "compaction") throw new Error("Writer persisted another entry kind");
			expect(compaction.entry.resumeLeftOut).toBeUndefined();
			expect(compaction.entry.resume?.ids).toBeDefined();
			expect(compaction.entry.resume?.builtAt).toBe(clock);
			expect(compaction.entry.resume?.cutEntryId).toBe(second);
			expect(jsonBytes(compaction.entry.resume)).toBeLessThanOrEqual(RESUME_RECORD_MAX_BYTES);
			expect(requests.filter(request => request.startsWith("POST"))).toHaveLength(2);
		} finally {
			await state.flushRetainQueue();
			state.dispose();
			await session.dispose();
			await manager.close();
			fetchStub.mockRestore();
			auth.close();
			setSystemTime();
			resetSettingsForTest();
		}
	},
);

it("rejects a fixed answer found in hidden recorded recalls and changed-memory details", () => {
	const base = { id: "recall", parentId: null, timestamp: "2026-01-01T00:00:00Z" };
	const entries: SessionEntry[] = [
		{
			...base,
			type: "custom",
			customType: "memory_recall",
			data: { text: "prefix novel answer suffix", memories: [] },
		},
		{
			...base,
			type: "custom",
			customType: "memory_recall",
			data: { text: "different", memories: [{ id: "memory", text: "novel answer" }] },
		},
		{ ...base, type: "custom_message", customType: "memory-recall", content: "novel answer", display: false },
		{
			...base,
			type: "custom_message",
			customType: "memory-recall-changes",
			content: [{ type: "text", text: "novel answer" }],
			display: false,
		},
		{
			...base,
			type: "custom_message",
			customType: "memory-recall-changes",
			content: "different",
			display: false,
			details: { scope: "synthetic", memories: [{ id: "memory", text: "novel answer" }] },
		},
	];
	for (const entry of entries) {
		expect(() => assertReplayRecallAnswerAbsent(entry, "novel answer", 7)).toThrow(
			"Replay fixed recall answer occurs in a recorded recall at entry 7",
		);
	}
	assertReplayRecallAnswerAbsent(
		{ ...base, type: "custom_message", customType: "other", content: "novel answer", display: false },
		"novel answer",
		7,
	);
});

const SYNTHETIC_SCOPE = JSON.stringify(["hindsight", "http://bank.invalid", "synthetic", ["project:legion"]]);
/** A custom entry type whose `all` carry rule keeps every copy in force, so 270 KB of it passes the record's cap. */
const OVER_CAP_TYPE = "replay-build.over-cap";

it("stops the build at a record left out for its size and names its cause in the build's receipt, also on a cut copy", async () => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "replay-left-out-"));
	scratch.push(directory);
	resetSettingsForTest();
	await Settings.init({
		agentDir: path.join(directory, "agent"),
		inMemory: true,
		overrides: { "compaction.enabled": false, "secrets.maskSessionStore": false },
	});
	registerCarryRule(OVER_CAP_TYPE, "all");
	const manager = SessionManager.create(directory, path.join(directory, "sessions"), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	try {
		await manager.ensureOnDisk();
		manager.appendCustomEntry(OVER_CAP_TYPE, { body: "x".repeat(270_000) });
		const kept = manager.appendMessage({ role: "user", content: "kept", timestamp: 1 });
		const compaction = manager.getEntry(manager.appendCompaction("summary", undefined, kept, 10));
		await manager.flush();
		if (compaction?.type !== "compaction") throw new Error("Writer persisted another entry kind");
		let stopped: unknown;
		try {
			heldReplayRecord(1, compaction, 0, "");
		} catch (error) {
			stopped = error;
		}
		expect(stopped).toBeInstanceOf(ReplayBuildStop);
		expect(stopped).toMatchObject({ code: "record-left-out-copies", k: 1 });
		const work = manager.getSessionFile()!;
		const bytes = await Bun.file(work).bytes();
		const receipt = await writeReplayBuildReceipt({
			runDir: directory,
			source: { bytes: 1, entries: 1, sha256: "0".repeat(64) },
			work,
			legionRoot: directory,
			writersGate: "passed",
			readLimitDrops: [{ k: 3, bytes: 17, limit: 16 }],
			outcome: { error: stopped },
		});
		expect(receipt).toMatchObject({
			writersGate: "passed",
			failure: "record-left-out-copies",
			manifestDigest: null,
			work: { bytes: bytes.length, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") },
			records: { compactions: 1, records: 0, unmarked: [], leftOut: { copies: 1 }, firstLeftOut: 1 },
			readLimitDrops: [{ k: 3, bytes: 17, limit: 16 }],
		});
		expect(await Bun.file(path.join(directory, "build-receipt.json")).json()).toEqual(receipt);
		// A failed append whose rollbacks also failed leaves its partial line; the receipt still reads the copy.
		const cut = Buffer.concat([bytes, Buffer.from('{"type":"message","id":"cut')]);
		await Bun.write(work, cut);
		expect(
			await writeReplayBuildReceipt({
				runDir: directory,
				source: { bytes: 1, entries: 1, sha256: "0".repeat(64) },
				work,
				legionRoot: directory,
				writersGate: "skipped",
				readLimitDrops: [],
				outcome: { error: stopped },
			}),
		).toMatchObject({
			writersGate: "skipped",
			failure: "record-left-out-copies",
			work: { bytes: cut.length, sha256: new Bun.CryptoHasher("sha256").update(cut).digest("hex") },
			records: { compactions: 1, records: 0, leftOut: { copies: 1 }, firstLeftOut: 1 },
			readLimitDrops: [],
		});
	} finally {
		await manager.close();
		resetSettingsForTest();
	}
}, 60_000);

it("writes the build's receipt when the build stops before its working copy, with the stop's digest only", async () => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "replay-build-stop-"));
	scratch.push(directory);
	const source = path.join(directory, "source.jsonl");
	await Bun.write(
		source,
		'{"type":"session","id":"synthetic","version":3,"cwd":"/","timestamp":"2026-01-01T00:00:00Z"}\n',
	);
	const expected = { bytes: 1, entries: 1, sha256: "0".repeat(64) };
	const input = {
		runDir: directory,
		source,
		work: path.join(directory, "work.jsonl"),
		agentDir: path.join(directory, "agent"),
		cwd: directory,
		expected,
		settingsFile: path.join(directory, "settings.json"),
		roleSettingsFile: path.join(directory, "role.json"),
		role: { role: "implementer", issue: null, tree: null, project: "infra", controller: false },
		modelsBySelector: {},
		modelsConfigFile: path.join(directory, "models.yml"),
		recallAnswerFile: path.join(directory, "recall.txt"),
	} satisfies ReplayBuildInput;
	await expect(buildReplayWorkingCopy(input, directory, "passed")).rejects.toThrow(
		/^Replay build failed: sha256=[0-9a-f]{64}$/,
	);
	expect(await Bun.file(path.join(directory, "build-receipt.json")).json()).toMatchObject({
		writersGate: "passed",
		failure: "build-failed",
		source: expected,
		work: null,
		records: null,
		manifestDigest: null,
		readLimitDrops: [],
	});
	// Without OMP_TEST_REPLAY_DIAGNOSE the stop's text stays out of the run directory: its name, code and digest only.
	const recorded = await Bun.file(path.join(directory, "build-error.txt")).json();
	expect(Object.keys(recorded).sort()).toEqual(["code", "messageDigest", "name"]);
	expect(recorded.messageDigest).toMatch(/^[0-9a-f]{64}$/);
}, 60_000);

// Hindsight's warnings carry the error's text in their context (`error: String(err)`), which can quote session data.
it("keeps a build warning's name, code and digest, and its text and context only under the diagnose switch", () => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "replay-warnings-"));
	scratch.push(directory);
	const file = path.join(directory, "build-warnings.jsonl");
	const message = "Hindsight: auto-retain failed on the recorded session words";
	const context = { bankId: "bank", error: "Error: the recorded session said hello" };
	const messageDigest = new Bun.CryptoHasher("sha256").update(message).digest("hex");
	const previous = process.env.OMP_TEST_REPLAY_DIAGNOSE;
	const warn = (diagnose: string | undefined): { text: string; digests: string[] } => {
		if (diagnose === undefined) delete process.env.OMP_TEST_REPLAY_DIAGNOSE;
		else process.env.OMP_TEST_REPLAY_DIAGNOSE = diagnose;
		const digests: string[] = [];
		const restore = recordReplayBuildWarnings(file, () => 2, digests, new Map());
		try {
			logger.warn(message, context);
		} finally {
			restore();
		}
		return { text: fs.readFileSync(file, "utf8"), digests };
	};
	try {
		const kept = warn(undefined);
		expect(kept.digests).toEqual([messageDigest]);
		for (const quoted of ["session words", "said hello"]) expect(kept.text).not.toContain(quoted);
		expect(JSON.parse(kept.text)).toEqual({ k: 2, name: "Error", code: null, messageDigest });
		expect(JSON.parse(warn("1").text)).toEqual({
			k: 2,
			name: "Error",
			code: null,
			messageDigest,
			message,
			context: stringifyDeepJson(context),
		});
	} finally {
		if (previous === undefined) delete process.env.OMP_TEST_REPLAY_DIAGNOSE;
		else process.env.OMP_TEST_REPLAY_DIAGNOSE = previous;
	}
});

it("takes the memory transcript's read-limit warning at its compaction by its bytes and limit alone, without the diagnose switch", () => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "replay-read-limit-"));
	scratch.push(directory);
	const file = path.join(directory, "build-warnings.jsonl");
	const piece = 9 * 1024 * 1024;
	const state = {
		...memoryTranscript.memoryTranscriptReducer.init(),
		items: { a: { order: 0, digest: "a".repeat(64) }, b: { order: 1, digest: "b".repeat(64) } },
	};
	const record = {
		cutEntryId: "recorded-cut-entry",
		reducers: { digest: "d", states: { [memoryTranscript.memoryTranscriptReducer.id]: encodeReducerState(state) } },
	} as unknown as ResumeRecord;
	const lines: Record<string, { start: number; bytes: number }> = {
		a: { start: 0, bytes: piece },
		b: { start: piece, bytes: piece },
		"recorded-cut-entry": { start: 2 * piece, bytes: 1 },
	};
	const readLimits = new Map<number, ReplayReadLimit>();
	const previous = process.env.OMP_TEST_REPLAY_DIAGNOSE;
	delete process.env.OMP_TEST_REPLAY_DIAGNOSE;
	let k = 5;
	const restore = recordReplayBuildWarnings(file, () => k, [], readLimits);
	try {
		expect(memoryTranscript.sealMemoryTranscriptRanges(record, id => lines[id], true)).toBeUndefined();
		k = 6;
		logger.warn("Compaction written without its resume record: a named memory line has no stored provenance", {
			bytes: 2 * piece,
			limit: 1,
		});
		logger.warn("Compaction written without its resume record: memory ranges exceed the physical read limit", {
			bytes: String(2 * piece),
			limit: 1,
		});
	} finally {
		restore();
		if (previous !== undefined) process.env.OMP_TEST_REPLAY_DIAGNOSE = previous;
	}
	const readLimit = { bytes: 2 * piece, limit: memoryTranscript.MEMORY_TRANSCRIPT_RANGE_LIMIT };
	expect([...readLimits]).toEqual([[5, readLimit]]);
	const recorded = fs.readFileSync(file, "utf8");
	expect(recorded).not.toContain("recorded-cut-entry");
	expect(
		recorded
			.trim()
			.split("\n")
			.map(line => JSON.parse(line)),
	).toEqual([
		{ k: 5, name: "Error", code: null, messageDigest: expect.any(String), readLimit },
		{ k: 6, name: "Error", code: null, messageDigest: expect.any(String) },
		{ k: 6, name: "Error", code: null, messageDigest: expect.any(String) },
	]);
});

it("counts exactness refusals only while a compaction is built, and stops the build at a refused record", () => {
	const reducer = { id: "test.exact", exact: (state: unknown) => state === "exact" };
	const refusals: Record<string, number> = {};
	let building = 0;
	const restores = countExactRefusals([reducer], () => building, refusals);
	try {
		expect(reducer.exact("other")).toBe(false);
		building = 1;
		expect(reducer.exact("exact")).toBe(true);
		expect(reducer.exact("other")).toBe(false);
		expect(refusals).toEqual({ "test.exact": 1 });
	} finally {
		for (const restore of restores) restore();
	}
	const compaction = { type: "compaction", id: "c", resume: { ids: { count: 0, bits: "" } } } as CompactionEntry;
	expect(() => heldReplayRecord(1, compaction, 1, "")).toThrow(
		expect.objectContaining({ code: "record-exact-refusal", k: 1 }),
	);
});

it("opens a stop a minute after its compaction, or a second after a recorded cooldown that still runs then", () => {
	const at = Date.parse("2026-01-03T00:00:00.000Z");
	expect(replayResumeClock(at, 0)).toEqual({ resumeAt: at + 60_000, cooldownMovedFrom: null });
	expect(replayResumeClock(at, at + 60_000)).toEqual({ resumeAt: at + 60_000, cooldownMovedFrom: null });
	expect(replayResumeClock(at, at + 90_000)).toEqual({ resumeAt: at + 91_000, cooldownMovedFrom: at + 60_000 });
});

/**
 * A 1.6 MB session with one compaction for an infra role. Its model change names `recorded` while `served` answers
 * the turn the compaction follows, as a fallback route does without writing a model change. Its one Hindsight claim
 * and marker come before the compaction, or after it, as a session's first marker can. With `overCapCopy`, a copy kept
 * in force (`OVER_CAP_TYPE`) takes past its cap the record of the compaction whose cut it comes before: the first, or a
 * second compaction after a second turn (`second`). Its models.yml routes both models' providers to the stand-in, and
 * each model's descriptor is the head's resolution of that file.
 */
async function syntheticBuildInput(
	recorded: Model,
	served: Model,
	options: { markerAfterCompaction?: boolean; overCapCopy?: "first" | "second" } = {},
): Promise<{ input: ReplayBuildInput; reply: string }> {
	const { markerAfterCompaction = false, overCapCopy } = options;
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "replay-build-"));
	scratch.push(directory);
	const cwd = path.join(directory, "legion");
	fs.mkdirSync(cwd, { recursive: true });
	const agentDir = path.join(directory, "agent");
	const settingsFile = path.join(directory, "settings.json");
	const roleSettingsFile = path.join(directory, "role.json");
	const recallAnswerFile = path.join(directory, "recall.txt");
	const settings = {
		"memory.backend": "hindsight",
		"hindsight.apiUrl": "http://bank.invalid",
		"hindsight.bankId": "synthetic",
		"hindsight.autoRecall": true,
		"hindsight.autoRetain": true,
		"hindsight.retainMode": "append",
		"hindsight.retainEveryNTurns": 1,
		"hindsight.retainOverlapTurns": 0,
		"hindsight.mentalModelsEnabled": false,
		"hindsight.scoping": "per-project-tagged",
		"compaction.enabled": false,
		"retry.enabled": false,
		"secrets.maskSessionStore": false,
	};
	await Bun.write(settingsFile, JSON.stringify(settings));
	await Bun.write(roleSettingsFile, "{}");
	await Bun.write(recallAnswerFile, "Synthetic answer absent from the recorded fixture.");
	const modelsConfigFile = path.join(directory, "models.yml");
	const routed = {
		providers: Object.fromEntries(
			[recorded.provider, served.provider].map(provider => [
				provider,
				{ baseUrl: REPLAY_MODEL_BASE_URL, apiKey: REPLAY_MODEL_STANDIN_AUTH },
			]),
		),
	};
	await Bun.write(modelsConfigFile, Bun.YAML.stringify(routed));
	const modelsBySelector: Record<string, Model> = {};
	for (const model of [recorded, served]) {
		const descriptor = headResolution(path.join(directory, `head-${model.provider}`), routed, model);
		if (!descriptor) throw new Error("Synthetic routed fixture model is unresolved");
		modelsBySelector[`${model.provider}/${model.id}`] = descriptor;
	}
	resetSettingsForTest();
	await Settings.init({ cwd, agentDir, inMemory: true, overrides: settings });
	const clock = Date.parse("2026-01-03T00:00:00.000Z");
	setSystemTime(clock);
	const manager = SessionManager.create(cwd, path.join(directory, "source-sessions"), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	let source: string | undefined;
	let reply: string;
	try {
		manager.appendModelChange(`${recorded.provider}/${recorded.id}`);
		await manager.ensureOnDisk();
		for (let index = 0; index < 4; index++)
			manager.appendCustomEntry("test.memory-window-padding", { value: "x".repeat(400_000) });
		if (overCapCopy === "first") manager.appendCustomEntry(OVER_CAP_TYPE, { body: "x".repeat(270_000) });
		const position = manager.appendMessage({
			role: "user",
			content: "Synthetic recorded question.",
			timestamp: clock,
		});
		const recordMarker = (): void => {
			persistAppendClaim(manager, {
				version: 1,
				scopeCodes: toCodes(SYNTHETIC_SCOPE),
				lastEntryCodes: toCodes(position),
				documentCodes: toCodes("document"),
				operationCodes: toCodes("operation"),
				replace: true,
				parts: ["Synthetic recorded transcript."],
				sourceTime: clock,
				sessionIdCodes: toCodes(manager.getSessionId()),
				metadata: {},
				entities: [],
			});
			manager.appendCustomEntry("hindsight_append", {
				version: 1,
				scopeCodes: toCodes(SYNTHETIC_SCOPE),
				lastEntryCodes: toCodes(position),
				documentCodes: toCodes("document"),
				lastOperationCodes: toCodes("operation"),
				openOperationCodes: [],
				replaceNext: false,
				refused: false,
			});
		};
		if (!markerAfterCompaction) recordMarker();
		const kept = manager.appendMessage({ role: "user", content: "Synthetic kept question.", timestamp: clock });
		const answer: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "Synthetic served answer." }],
			api: served.api,
			provider: served.provider,
			model: served.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: clock,
		};
		reply = manager.appendMessage(answer);
		manager.appendCompaction("Synthetic summary.", undefined, kept, 100);
		if (markerAfterCompaction) recordMarker();
		if (overCapCopy === "second") {
			manager.appendCustomEntry(OVER_CAP_TYPE, { body: "x".repeat(270_000) });
			const keptAgain = manager.appendMessage({
				role: "user",
				content: "Synthetic second question.",
				timestamp: clock,
			});
			manager.appendMessage({ ...answer });
			manager.appendCompaction("Synthetic second summary.", undefined, keptAgain, 100);
		}
		await manager.flush();
		source = manager.getSessionFile();
	} finally {
		await manager.close();
	}
	if (!source) throw new Error("Synthetic build fixture has no source");
	const bytes = await Bun.file(source).bytes();
	const entries = [...scanReplayFile(source)].filter(record => record.line.index >= 0).length;
	return {
		reply,
		input: {
			purpose: "smoke",
			runDir: directory,
			source,
			work: path.join(directory, "work.jsonl"),
			agentDir,
			cwd,
			expected: { bytes: bytes.length, entries, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") },
			settingsFile,
			roleSettingsFile,
			role: { role: "implementer", issue: "REPLAY-1", tree: "REPLAY-1", project: "infra", controller: false },
			modelsBySelector,
			modelsConfigFile,
			recallAnswerFile,
		},
	};
}

it.skipIf(PLUGINS.length === 0 || process.env.OMP_TEST_REPLAY_SYNTHETIC !== "1")(
	"keeps the recorded infra role project distinct from the Legion Hindsight tag",
	async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Synthetic project fixture model is unavailable");
		try {
			const { input } = await syntheticBuildInput(model, model);
			for (const project of ["", "two tokens"])
				await expect(buildReplayManifest({ ...input, role: { ...input.role, project } })).rejects.toThrow(
					"Replay build requires a nonempty recorded role project token",
				);
			const manifest = await buildReplayManifest(input);
			expect(manifest.stops.map(stop => stop.role.project)).toEqual(["infra"]);
			expect(manifest.scope).toBe(SYNTHETIC_SCOPE);
			expect(manifest.comparisonStops).toEqual([1]);
			expect(manifest.stops[0]!.eligible).toBe(true);
		} finally {
			setSystemTime();
			resetSettingsForTest();
		}
	},
	60_000,
);

it.skipIf(PLUGINS.length === 0 || process.env.OMP_TEST_REPLAY_SYNTHETIC !== "1")(
	"takes each stop's model from the assistant message that served the turn before the compaction",
	async () => {
		const recorded = getBundledModel("anthropic", "claude-sonnet-4-5");
		const served = getBundledModel("openai", "gpt-4o-mini");
		if (!recorded || !served) throw new Error("Synthetic serving-model fixture models are unavailable");
		const recordedSelector = `${recorded.provider}/${recorded.id}`;
		const servedSelector = `${served.provider}/${served.id}`;
		try {
			const { input, reply } = await syntheticBuildInput(recorded, served);
			const descriptor = input.modelsBySelector[servedSelector];
			const missing = await buildReplayManifest({
				...input,
				work: path.join(input.runDir, "missing.jsonl"),
				modelsBySelector: { [recordedSelector]: input.modelsBySelector[recordedSelector]! },
			}).then(
				() => undefined,
				(error: unknown) => error,
			);
			expect(missing).toBeInstanceOf(ReplayStopModelError);
			expect(missing).toMatchObject({ k: 1, selector: servedSelector });
			const manifest = await buildReplayManifest(input);
			const replyLine = [...scanReplayFile(input.source)].find(record => record.line.id === reply)!.line;
			expect(manifest.stops).toHaveLength(1);
			expect(manifest.stops[0]!.model).toBe(descriptor);
			expect(manifest.stops[0]!.modelSource).toEqual({
				entryId: reply,
				index: replyLine.index,
				selector: servedSelector,
				descriptorSha256: new Bun.CryptoHasher("sha256").update(JSON.stringify(descriptor)).digest("hex"),
			});
			const routed = await Bun.file(input.modelsConfigFile).bytes();
			expect(manifest).toMatchObject({
				modelsConfigFile: input.modelsConfigFile,
				modelsConfigDigest: new Bun.CryptoHasher("sha256").update(routed).digest("hex"),
			});
		} finally {
			setSystemTime();
			resetSettingsForTest();
		}
	},
	60_000,
);

it.skipIf(PLUGINS.length === 0 || process.env.OMP_TEST_REPLAY_SYNTHETIC !== "1")(
	"refuses a models file with headers, and a served model the routed file resolves unlike its descriptor",
	async () => {
		const recorded = getBundledModel("anthropic", "claude-sonnet-4-5");
		const served = getBundledModel("openai", "gpt-4o-mini");
		if (!recorded || !served) throw new Error("Synthetic routing fixture models are unavailable");
		const servedSelector = `${served.provider}/${served.id}`;
		try {
			const { input } = await syntheticBuildInput(recorded, served);
			const routed = Bun.YAML.parse(await Bun.file(input.modelsConfigFile).text()) as {
				providers: Record<string, Record<string, unknown>>;
			};
			const headed = path.join(input.runDir, "headed-models.yml");
			await Bun.write(
				headed,
				Bun.YAML.stringify({
					providers: {
						...routed.providers,
						openai: { ...routed.providers.openai, headers: { "x-litellm-tags": "recorded" } },
					},
				}),
			);
			const refusal = (work: string, change: Partial<ReplayBuildInput>) =>
				buildReplayManifest({ ...input, work: path.join(input.runDir, work), ...change }).then(
					() => undefined,
					(error: unknown) => error,
				);
			expect(await refusal("headed.jsonl", { modelsConfigFile: headed })).toMatchObject({
				code: "replay-models-headers",
				at: "providers.openai.headers",
			});
			expect(
				await refusal("bundled.jsonl", {
					modelsBySelector: { ...input.modelsBySelector, [servedSelector]: served },
				}),
			).toMatchObject({ code: "replay-models-selector-mismatch", at: servedSelector });
		} finally {
			setSystemTime();
			resetSettingsForTest();
		}
	},
	60_000,
);

it.skipIf(PLUGINS.length === 0 || process.env.OMP_TEST_REPLAY_SYNTHETIC !== "1")(
	"builds a compaction that precedes the session's first Hindsight record with no held position",
	async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Synthetic first-marker fixture model is unavailable");
		try {
			const { input } = await syntheticBuildInput(model, model, { markerAfterCompaction: true });
			const manifest = await buildReplayManifest(input);
			expect(manifest.scope).toBe(SYNTHETIC_SCOPE);
			expect(manifest.stops).toHaveLength(1);
			expect(manifest.stops[0]!.position).toMatchObject({
				position: { kind: "none" },
				rawPosition: { kind: "none" },
				markerId: null,
				pendingId: null,
				unfinishedId: null,
			});
		} finally {
			setSystemTime();
			resetSettingsForTest();
		}
	},
	60_000,
);

it.skipIf(PLUGINS.length === 0 || process.env.OMP_TEST_REPLAY_SYNTHETIC !== "1")(
	"writes the build's own receipt naming the cause of the record its compaction left out",
	async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Synthetic left-out fixture model is unavailable");
		try {
			registerCarryRule(OVER_CAP_TYPE, "all");
			const { input } = await syntheticBuildInput(model, model, { overCapCopy: "first" });
			await expect(buildReplayWorkingCopy(input, input.runDir, "passed")).rejects.toThrow(
				/^Replay build failed: sha256=[0-9a-f]{64}$/,
			);
			expect(await Bun.file(path.join(input.runDir, "build-receipt.json")).json()).toMatchObject({
				failure: "record-left-out-copies",
				source: input.expected,
				manifestDigest: null,
				records: { compactions: 1, records: 0, leftOut: { copies: 1 }, firstLeftOut: 1 },
			});
		} finally {
			setSystemTime();
			resetSettingsForTest();
		}
	},
	60_000,
);

it.skipIf(PLUGINS.length === 0 || process.env.OMP_TEST_REPLAY_SYNTHETIC !== "1")(
	"carries a fork-commit control's build alone past a compaction written without a record for its read limit",
	async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Synthetic read-limit fixture model is unavailable");
		const readLimit = { bytes: 16_843_479, limit: 16_777_216 };
		const previous = process.env.OMP_TEST_REPLAY_CONTROL;
		/** The build under `control` whose first compaction's memory ranges pass the read limit. */
		const build = async (control: string) => {
			process.env.OMP_TEST_REPLAY_CONTROL = control;
			const { input } = await syntheticBuildInput(model, model, { overCapCopy: "second" });
			let cutEntryId = "";
			const seal = spyOn(memoryTranscript, "sealMemoryTranscriptRanges").mockImplementationOnce(record => {
				cutEntryId = record.cutEntryId;
				logger.warn("Compaction written without its resume record: memory ranges exceed the physical read limit", {
					...readLimit,
					cutEntryId,
				});
				return undefined;
			});
			try {
				await expect(buildReplayWorkingCopy(input, input.runDir, "passed")).rejects.toThrow(
					/^Replay build failed: sha256=[0-9a-f]{64}$/,
				);
			} finally {
				seal.mockRestore();
			}
			const warnings = fs.readFileSync(path.join(input.runDir, "build-warnings.jsonl"), "utf8");
			expect(cutEntryId).not.toBe("");
			expect(warnings).not.toContain(cutEntryId);
			const logged: { k: number; readLimit?: unknown }[] = warnings
				.trim()
				.split("\n")
				.map(line => JSON.parse(line));
			return {
				receipt: await Bun.file(path.join(input.runDir, "build-receipt.json")).json(),
				readLimits: logged.filter(warning => warning.readLimit),
				compactions: [...new Set(logged.map(warning => warning.k))],
			};
		};
		try {
			registerCarryRule(OVER_CAP_TYPE, "all");
			const carried = await build("memory-transcript-17195b0b");
			expect(carried.readLimits).toEqual([expect.objectContaining({ k: 1, readLimit })]);
			// The second compaction takes its own number, though the first made no stop: its left-out warning names it.
			expect(carried.compactions).toEqual([1, 2]);
			expect(carried.receipt).toMatchObject({
				failure: "record-left-out-copies",
				records: { compactions: 2, records: 0, unmarked: [1], leftOut: { copies: 1 }, firstLeftOut: 2 },
				readLimitDrops: [{ k: 1, ...readLimit }],
			});
			const stopped = await build("");
			expect(stopped.readLimits).toEqual([expect.objectContaining({ k: 1, readLimit })]);
			expect(stopped.compactions).toEqual([1]);
			expect(stopped.receipt).toMatchObject({
				failure: "record-not-whole",
				records: { compactions: 1, records: 0, unmarked: [1], leftOut: {}, firstLeftOut: null },
				readLimitDrops: [],
			});
		} finally {
			if (previous === undefined) delete process.env.OMP_TEST_REPLAY_CONTROL;
			else process.env.OMP_TEST_REPLAY_CONTROL = previous;
			setSystemTime();
			resetSettingsForTest();
		}
	},
	120_000,
);
