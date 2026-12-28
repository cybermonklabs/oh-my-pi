/**
 * A compaction, and the recovery of a failed turn, after a resume that read a session from its newest compaction on:
 * they prepare, project, look up and write from the entries from the cut on, read no entry before the cut, and write
 * what the same compaction or recovery writes after a full open. Only the cases that read older entries read them:
 * once each, counted in `SessionManager.historyFallbacks` under the case's reason. Ids and the clock are fixed, and
 * each open starts from the same bytes.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, setSystemTime, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { compactionStartsOnPath, prepareCompaction } from "@oh-my-pi/pi-agent-core/compaction";
import { type AssistantMessage, Effort, type Model, streamSimple } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { createMockModel, type MockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { sendSessionUserInput } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/send-user-input-handler";
import { createAgentSession, type CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { CONTEXT_NOTES_ENTRY_TYPE } from "@oh-my-pi/pi-coding-agent/session/context-notes";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { RETRY_REPLACED_TURN_ENTRY_TYPE, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { modelCooldownHoldMessage } from "@oh-my-pi/pi-coding-agent/session/model-cooldown-guard";
import { PREWALK_MODEL_CHANGE_ROLE, type SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import type { SessionMaintenance, SessionMaintenanceHost } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { decodeReducerState, registerSessionReducer } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { unpackOrigins, usageReducer } from "@oh-my-pi/pi-coding-agent/session/session-usage";
import { TurnRecovery, type TurnRecoveryHost } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { ContextNotesTool, type ContextNotesToolDetails } from "@oh-my-pi/pi-coding-agent/tools/context-notes";
import { isRecord, TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { asGlobalFetch } from "../helpers/fetch-mock";
import {
	answer,
	gatewayModelsYml,
	gatewaySessionOptions,
	type MessagesRequest,
	mockGatewayFetch,
	streamedAnswer,
} from "../helpers/anthropic-gateway";
import { mockOpenAIGatewayFetch, openAIGatewayModelsYml } from "../helpers/openai-gateway";
import { ONE_PIXEL_PNG } from "../helpers/skill-image-vision";
import { maintenanceOver } from "./maintenance-host";
import {
	ANTHROPIC_NATIVE_KEPT_NONE,
	assistant,
	deterministic,
	FIXED_NOW,
	FullReadStorage,
	REOPEN_IDS,
	shapeOf,
	user,
} from "./resume-tail-fixture";

const KiB = 1024;
const OPENAI_PROVIDER = "gateway-responses";

/**
 * A reducer whose state folded on from a previous record is refused as not exact while {@link refuseFold} is set, so a
 * new record is built from every entry. Registered before any session of this file is written, so every record holds
 * its state.
 */
let refuseFold = false;
registerSessionReducer({
	id: "test.compaction-reads.refusing",
	version: 1,
	scope: "path",
	retains: "the count of the entries on the path",
	init: () => ({ entries: 0 }),
	step: state => {
		state.entries++;
	},
	exact: () => !refuseFold,
	read: state => state.entries,
	validate: (state): state is { entries: number } =>
		typeof state === "object" && state !== null && "entries" in state && typeof state.entries === "number",
});

/** What {@link generate} wrote. */
interface Fixture {
	dir: string;
	file: string;
	bytes: Uint8Array<ArrayBuffer>;
}

/**
 * The newest compaction of a {@link generate}d session: one that keeps the last 25 messages; an OpenAI-native one that
 * keeps them too; or an Anthropic-native one that summarized every message through a replay-through entry while two
 * more messages were appended, so its cut is the entry after the replay-through entry.
 */
type Newest = "keeps" | "keeps-none" | "openai-native" | "replay-through";

function reply(text: string, provider: string): AssistantMessage {
	const message = assistant(text, provider);
	return provider === OPENAI_PROVIDER ? { ...message, api: "openai-responses" } : message;
}

/** Appends request and reply messages of about 3.5 KB each until the file holds `bytes` more bytes. */
function pad(manager: SessionManager, file: string, bytes: number, provider: string, repliesOnly = false): string[] {
	const storage = new FileSessionStorage();
	const until = storage.statSync(file).size + bytes;
	const ids: string[] = [];
	for (let n = 0; storage.statSync(file).size < until; n++) {
		const text = `message ${n} `.repeat(320);
		ids.push(manager.appendMessage(n % 2 === 0 && !repliesOnly ? user(text) : reply(text, provider)));
	}
	return ids;
}

/**
 * A session of about 1.4 MB at a new file under `dir`, written through `SessionManager` on file storage while
 * {@link deterministic}: a compaction after 300 KiB of requests and replies, `beforeCut`'s appends, 1,100 KiB more
 * (replies only with `repliesOnly`), the newest compaction of the shape `newest` names, then `after` (8) requests and
 * replies of about 2.4 KB each (again replies only with `repliesOnly`), which a compaction that keeps 2,000 tokens
 * partly summarizes, then `tail`'s appends. Its ids start at `ids` (0), so a second session written with another
 * start holds other ids.
 */
async function generate(
	dir: string,
	options: {
		newest: Newest;
		provider?: string;
		beforeCut?: (manager: SessionManager) => void;
		after?: number;
		repliesOnly?: boolean;
		tail?: (manager: SessionManager) => void;
		ids?: number;
	},
): Promise<Fixture> {
	const provider = options.provider ?? "anthropic";
	const undo = deterministic(options.ids);
	try {
		const manager = SessionManager.create(dir, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
		manager.appendModelChange(`${provider}/claude-opus-5-5`);
		await manager.ensureOnDisk();
		const file = manager.getSessionFile()!;
		const first = pad(manager, file, 300 * KiB, provider);
		manager.appendCompaction("summary one", undefined, first.at(-10)!, 1000);
		options.beforeCut?.(manager);
		const kept = pad(manager, file, 1100 * KiB, provider, options.repliesOnly);
		if (options.newest === "keeps-none") {
			manager.appendCompaction("native summary", undefined, "", 1000, { preserveData: ANTHROPIC_NATIVE_KEPT_NONE });
		} else if (options.newest === "replay-through") {
			manager.appendMessage(user("a request appended while the compaction ran"));
			manager.appendMessage(reply("an answer the native summary does not cover", provider));
			manager.appendCompaction("native summary", undefined, "", 1000, {
				providerReplayThroughEntryId: kept.at(-1)!,
				preserveData: ANTHROPIC_NATIVE_KEPT_NONE,
			});
		} else {
			manager.appendCompaction("summary two", undefined, kept.at(-25)!, 1000, {
				preserveData:
					options.newest === "openai-native"
						? {
								openaiRemoteCompaction: {
									provider,
									replacementHistory: [
										{ type: "message", role: "user", content: [{ type: "input_text", text: "replayed" }] },
									],
									compactionItem: { type: "compaction", encrypted_content: "opaque" },
								},
							}
						: undefined,
			});
		}
		for (let n = 0; n < (options.after ?? 8); n++) {
			const text = `after ${n} `.repeat(300);
			manager.appendMessage(n % 2 === 0 && !options.repliesOnly ? user(text) : reply(text, provider));
		}
		options.tail?.(manager);
		await manager.close();
		return { dir, file, bytes: await Bun.file(file).bytes() };
	} finally {
		undo();
	}
}

/**
 * `entry` as its JSON gives it, the reducer states of a compaction's resume record decoded from their compressed
 * text, `core.usage`'s packed origin buckets each as the ids they decode to, sorted, and its id set by its count: its
 * bits hash the ids each run minted, which {@link withMintedIdsNamed} names in text only.
 */
function withRecordStatesDecoded(entry: SessionEntry | undefined): unknown {
	if (!entry) return undefined;
	const plain = JSON.parse(JSON.stringify(entry));
	if (entry.type !== "compaction" || !entry.resume) return plain;
	const { reducers } = entry.resume;
	plain.resume.reducers.states = Object.fromEntries(
		Object.keys(reducers.states).map(id => [id, decodeReducerState(reducers, id)]),
	);
	const usage = plain.resume.reducers.states[usageReducer.id];
	for (const bucket of ["older", "newer"]) {
		const origins = unpackOrigins(usage.origins[bucket]);
		if (!origins) throw new Error(`${usageReducer.id}: the origins of compaction ${entry.id}'s record do not decode`);
		usage.origins[bucket] = Object.keys(origins).sort();
	}
	if (plain.resume.ids) delete plain.resume.ids.bits;
	return plain;
}

/**
 * `value` as JSON, with each entry id minted after the reopen ({@link REOPEN_IDS} on) named by its order of first
 * appearance: a run that reads the entries before the cut draws ids for its cold store, which changes no entry.
 */
function withMintedIdsNamed(value: unknown): string {
	const names = new Map<string, string>();
	return JSON.stringify(value).replace(/\b001[0-9a-f]{5}\b/g, id => {
		let name = names.get(id);
		if (name === undefined) {
			name = `minted-${names.size + 1}`;
			names.set(id, name);
		}
		return name;
	});
}

/** The newest compaction on the leaf's branch, with its record decoded and its minted ids named. */
function newestCompaction(manager: SessionManager): string {
	return withMintedIdsNamed(
		withRecordStatesDecoded(manager.getLoadedBranch().findLast(entry => entry.type === "compaction")),
	);
}

/** The history reads of one run: completed loads, the fallback reasons counted, and the fence hits. */
interface Reads {
	loads: number;
	fallbacks: Record<string, number>;
	fences: number;
}

/** {@link SessionManager}'s counts of history reads at one moment. */
interface Counters {
	loads: number;
	fallbacks: Record<string, number>;
	fences: number;
}

function countersNow(): Counters {
	return {
		loads: SessionManager.transcriptLoads.history,
		fallbacks: { ...SessionManager.historyFallbacks },
		fences: SessionManager.historyFenceHits.total,
	};
}

/** What {@link SessionManager}'s counters moved by since `before`. */
function readsSince(before: Counters): Reads {
	const fallbacks: Record<string, number> = {};
	for (const [reason, count] of Object.entries(SessionManager.historyFallbacks)) {
		const moved = count - (before.fallbacks[reason] ?? 0);
		if (moved > 0) fallbacks[reason] = moved;
	}
	return {
		loads: SessionManager.transcriptLoads.history - before.loads,
		fallbacks,
		fences: SessionManager.historyFenceHits.total - before.fences,
	};
}

/** An `AgentSession` over the session at `file`, opened from `storage`, every model request going to a mock gateway. */
interface Opened {
	session: AgentSession;
	manager: SessionManager;
	/** Each request body the gateway received, oldest first. */
	requests: readonly unknown[];
	close(): Promise<void>;
}

/**
 * Open the session at `file` as a resume does, on the gateway's Anthropic models (`models`, a `models.yml`, where
 * given), or with `openai` on its Responses models, with `settings` and `extensions`; the Anthropic gateway answers each
 * request with `reply` of its number.
 */
async function open(
	f: Fixture,
	storage: SessionStorage,
	options: {
		settings?: Record<string, unknown>;
		extensions?: ExtensionFactory[];
		models?: string;
		openai?: boolean;
		reply?: (turn: number) => Response;
	} = {},
): Promise<Opened> {
	const models = options.models ?? (options.openai ? openAIGatewayModelsYml() : gatewayModelsYml());
	await Bun.write(`${f.dir}/models.yml`, models);
	const fetch = options.openai
		? mockOpenAIGatewayFetch("openai-responses")
		: mockGatewayFetch(options.reply ?? answer);
	const authStorage = createInMemoryAuthStorage();
	const modelRegistry = new ModelRegistry(authStorage, `${f.dir}/models.yml`);
	const manager = await SessionManager.open(f.file, f.dir, storage, { suppressBreadcrumb: true });
	const sessionOptions: CreateAgentSessionOptions = {
		...gatewaySessionOptions({ path: () => f.dir }),
		authStorage,
		modelRegistry,
		settings: Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": false,
			"compaction.methodOrder": ["soft"],
			"compaction.keepRecentTokens": 2000,
			...options.settings,
		}),
		toolNames: [],
		contextFiles: [],
		skills: [],
		extensions: options.extensions,
		sessionManager: manager,
	};
	const { session } = await createAgentSession(sessionOptions);
	return {
		session,
		manager,
		requests: fetch.requests,
		close: async () => {
			await session.dispose();
			authStorage.close();
			fetch.restore();
		},
	};
}

/** One run of a feature: the newest compaction it left, its history reads, and whether the history was loaded. */
interface Run {
	compaction: string;
	reads: Reads;
	loaded: boolean;
	result: unknown;
}

/**
 * `feature` on an `AgentSession` over `f`, once after a partial resume and once after a full one, ids and clock
 * fixed: the partial run's first. Each open starts from the stored bytes and reads no history before the feature runs.
 */
async function onBothPaths(
	f: Fixture,
	feature: (opened: Opened) => Promise<unknown>,
	options: Parameters<typeof open>[2] = {},
): Promise<[Run, Run]> {
	const runs: Run[] = [];
	for (const [storage, full] of [
		[new FileSessionStorage(), false],
		[new FullReadStorage(), true],
	] as const) {
		await Bun.write(f.file, f.bytes);
		const undo = deterministic(REOPEN_IDS);
		let opened: Opened | undefined;
		try {
			opened = await open(f, storage, options);
			expect(opened.manager.isHistoryLoaded()).toBe(full);
			const before = countersNow();
			const result = await feature(opened);
			runs.push({
				compaction: newestCompaction(opened.manager),
				reads: readsSince(before),
				loaded: opened.manager.isHistoryLoaded(),
				result,
			});
		} finally {
			await opened?.close();
			undo();
		}
	}
	return [runs[0]!, runs[1]!];
}

const NO_READS: Reads = { loads: 0, fallbacks: {}, fences: 0 };

/** A full run's reads, the history held from the open on. */
const FULL_READS: Reads = { loads: 0, fallbacks: {}, fences: 0 };

describe("compaction after a partial resume", () => {
	afterEach(() => {
		refuseFold = false;
		vi.restoreAllMocks();
	});

	// If this regresses, the first compaction of a resumed process reads the whole session (on a long session, seconds
	// and gigabytes) though it reads no entry before the cut, or writes a compaction a full open would not: another
	// cut, summary, token counts or resume record. The notebook revision before the cut reaches the context after the
	// compaction, so the projected `tokensAfter` counts it as a full open does.
	it("compacts from the entries from the cut on, as after a full open, without reading older history", async () => {
		using dir = TempDir.createSync("@omp-resume-compaction-reads-");
		const f = await generate(dir.path(), {
			newest: "keeps",
			beforeCut: manager =>
				manager.appendCustomEntry("experimental_context_notes", { version: 1, text: "notes before the cut" }),
		});
		const [partial, full] = await onBothPaths(f, async ({ session }) => {
			const result = await session.compact();
			return result.firstKeptEntryId;
		});
		expect(partial.reads).toEqual(NO_READS);
		expect(partial.loaded).toBe(false);
		expect(full.reads).toEqual(FULL_READS);
		expect(partial.compaction).toContain('"resume":');
		expect(partial.compaction).toBe(full.compaction);
		expect(partial.result).toBe(full.result);
	}, 120_000);

	// If this regresses, a compaction under a method that does not reuse the newest, provider-native compaction
	// summarizes only the entries from the cut on, where a full open re-expands the history behind that compaction.
	it("re-expands a native compaction its method cannot reuse after reading the history once, as a full open does", async () => {
		using dir = TempDir.createSync("@omp-resume-compaction-native-");
		const f = await generate(dir.path(), { newest: "openai-native", provider: OPENAI_PROVIDER });
		const [partial, full] = await onBothPaths(f, async ({ session }) => (await session.compact()).firstKeptEntryId, {
			openai: true,
		});
		expect(partial.reads).toEqual({
			loads: 1,
			fallbacks: { "prepare a compaction that starts before the cut": 1 },
			fences: 0,
		});
		expect(full.reads).toEqual(FULL_READS);
		expect(partial.compaction).toBe(full.compaction);
		expect(partial.result).toBe(full.result);
	}, 120_000);

	// If this regresses, a `session_before_compact` handler gets the branch from the cut on, where its contract gives it
	// the branch from the root.
	it("gives a session_before_compact handler the whole branch after reading the history once", async () => {
		using dir = TempDir.createSync("@omp-resume-compaction-hook-");
		const f = await generate(dir.path(), { newest: "keeps" });
		const branches: string[][] = [];
		const extension: ExtensionFactory = pi => {
			pi.on("session_before_compact", event => {
				branches.push(shapeOf(event.branchEntries));
			});
		};
		const [partial, full] = await onBothPaths(f, async ({ session }) => (await session.compact()).firstKeptEntryId, {
			extensions: [extension],
		});
		expect(partial.reads).toEqual({
			loads: 1,
			fallbacks: { "give session_before_compact handlers the whole branch": 1 },
			fences: 0,
		});
		expect(full.reads).toEqual(FULL_READS);
		expect(branches).toHaveLength(2);
		// From the root: the session's first entry, whose parent is none.
		expect(branches[0]![0]).toEndWith("<null");
		expect(branches[0]).toEqual(branches[1]!);
		expect(partial.compaction).toBe(full.compaction);
	}, 120_000);

	// If this regresses, a partial process whose reducer refuses the state folded on from the previous record writes
	// the compaction without its record, or fails, where a full open builds the record from every entry.
	it("builds the record from every entry after reading the history once where a reducer refuses the folded state", async () => {
		using dir = TempDir.createSync("@omp-resume-compaction-refused-");
		const f = await generate(dir.path(), { newest: "keeps" });
		refuseFold = true;
		const [partial, full] = await onBothPaths(f, async ({ session }) => (await session.compact()).firstKeptEntryId);
		expect(partial.reads).toEqual({
			loads: 1,
			fallbacks: {
				[new SessionHistoryNotLoadedError("build a resume record without a usable previous record").message]: 1,
			},
			fences: 0,
		});
		expect(full.reads).toEqual(FULL_READS);
		expect(partial.compaction).toContain('"resume":');
		expect(partial.compaction).toBe(full.compaction);
	}, 120_000);

	// If this regresses, an automatic shake, which reads and may rewrite every entry, reads the history uncounted, or
	// shakes the entries from the cut on alone.
	it("reads the history once for an automatic shake, as a full open shakes", async () => {
		using dir = TempDir.createSync("@omp-resume-compaction-shake-");
		const f = await generate(dir.path(), { newest: "keeps" });
		const [partial, full] = await onBothPaths(
			f,
			async ({ session, manager }) => {
				await session.runIdleCompaction();
				return shapeOf(manager.getBranch());
			},
			{ settings: { "compaction.methodOrder": ["shake"] } },
		);
		expect(partial.reads).toEqual({ loads: 1, fallbacks: { "shake the whole branch": 1 }, fences: 0 });
		expect(full.reads).toEqual(FULL_READS);
		expect(partial.result).toEqual(full.result);
		expect(partial.compaction).toBe(full.compaction);
	}, 120_000);

	// If this regresses, after a native compaction that replays through the entry just before the cut, a partial process
	// summarizes from that compaction on, leaving out the turns appended while it ran, or reads the whole session to
	// find the previous record's cut, where a full open summarizes those turns too from the cut.
	it("compacts after a native compaction that replays through the entry before the cut as a full open does, without reading the history", async () => {
		using dir = TempDir.createSync("@omp-resume-compaction-replay-");
		const f = await generate(dir.path(), { newest: "replay-through" });
		const [partial, full] = await onBothPaths(f, async ({ session }) => (await session.compact()).firstKeptEntryId);
		expect(partial.reads).toEqual(NO_READS);
		expect(full.reads).toEqual(FULL_READS);
		expect(partial.compaction).toContain('"resume":');
		expect(partial.compaction).toBe(full.compaction);
		expect(partial.result).toBe(full.result);
	}, 120_000);
});

/** Entries of a branch, each the child of the one before it. */
function chain(entries: Array<Omit<SessionEntry, "parentId" | "timestamp">>): SessionEntry[] {
	return entries.map(
		(entry, index) =>
			({
				...entry,
				parentId: index === 0 ? null : entries[index - 1]!.id,
				timestamp: new Date(Date.UTC(2026, 10, 1, 0, index)).toISOString(),
			}) as SessionEntry,
	);
}

function messageEntry(id: string, message: AgentMessage): Omit<SessionEntry, "parentId" | "timestamp"> {
	return { type: "message", id, message } as Omit<SessionEntry, "parentId" | "timestamp">;
}

describe("prepareCompaction on a branch read from a compaction's cut on", () => {
	// If this regresses, a branch read from the cut of an OpenAI-native compaction that replays through the entry just
	// before it prepares from that compaction on, leaving out the turns appended while it ran, which the whole branch
	// summarizes from the cut.
	it("starts after an OpenAI-native compaction's replay-through entry just before the branch, as the whole branch does", () => {
		const text = (n: number) => `turn ${n} `.repeat(400);
		const native = {
			openaiRemoteCompaction: {
				provider: "openai",
				replacementHistory: [
					{ type: "message", role: "user", content: [{ type: "input_text", text: "replayed" }] },
				],
				compactionItem: { type: "compaction", encrypted_content: "opaque" },
			},
		};
		const branch = chain([
			messageEntry("u0", user(text(0))),
			messageEntry("a0", assistant(text(1), "openai")),
			messageEntry("through", assistant(text(2), "openai")),
			messageEntry("appended-u", user(text(3))),
			messageEntry("appended-a", assistant(text(4), "openai")),
			{
				type: "compaction",
				id: "native",
				summary: "native summary",
				firstKeptEntryId: "",
				tokensBefore: 1000,
				providerReplayThroughEntryId: "through",
				preserveData: native,
			} as Omit<SessionEntry, "parentId" | "timestamp">,
			...[5, 6, 7, 8, 9, 10].map(n =>
				messageEntry(`after-${n}`, n % 2 === 0 ? assistant(text(n), "openai") : user(text(n))),
			),
		]);
		const settings = { ...compactionModule.DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1500 };
		const fromCut = branch.slice(branch.findIndex(entry => entry.id === "appended-u"));
		expect(compactionStartsOnPath(fromCut, settings)).toBe(true);
		const whole = prepareCompaction(branch, settings);
		const held = prepareCompaction(fromCut, settings);
		expect(whole?.messagesToSummarize.length).toBeGreaterThan(0);
		expect(held).toEqual(whole);
	});
});

describe("speculative compaction after a partial resume", () => {
	afterEach(() => vi.restoreAllMocks());

	// If this regresses, a speculative compaction before the threshold reads the whole session in the background,
	// though it prepares from the cut on, as a full open prepares.
	it("arms from the entries from the cut on, as after a full open, without reading older history", async () => {
		using dir = TempDir.createSync("@omp-resume-compaction-speculation-");
		const f = await generate(dir.path(), { newest: "keeps" });
		const authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundled) throw new Error("Expected built-in model");
		const model = { ...bundled, contextWindow: 100_000 };
		const prepared: unknown[] = [];
		const reads: Reads[] = [];
		try {
			for (const [storage, full] of [
				[new FileSessionStorage(), false],
				[new FullReadStorage(), true],
			] as const) {
				await Bun.write(f.file, f.bytes);
				const undo = deterministic(REOPEN_IDS);
				const manager = await SessionManager.open(f.file, f.dir, storage, { suppressBreadcrumb: true });
				try {
					expect(manager.isHistoryLoaded()).toBe(full);
					const before = countersNow();
					const compact = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
						summary: "speculative summary",
						firstKeptEntryId: preparation.firstKeptEntryId,
						tokensBefore: preparation.tokensBefore,
						details: {},
					}));
					const maintenance = maintenanceOver(manager, model, new ModelRegistry(authStorage));
					maintenance.maybeStartSpeculativeCompaction(50_000 - 8_192, 100_000);
					expect(maintenance.speculationState).toBe("running");
					for (let turn = 0; turn < 1000 && maintenance.speculationState === "running"; turn++) {
						await Bun.sleep(1);
					}
					expect(maintenance.speculationState).toBe("armed");
					expect(compact).toHaveBeenCalledTimes(1);
					const [preparation] = compact.mock.calls[0]!;
					prepared.push(
						withMintedIdsNamed({
							firstKeptEntryId: preparation.firstKeptEntryId,
							messagesToSummarize: preparation.messagesToSummarize,
							recentMessages: preparation.recentMessages,
							tokensBefore: preparation.tokensBefore,
							previousSummary: preparation.previousSummary,
						}),
					);
					reads.push(readsSince(before));
					expect(manager.isHistoryLoaded()).toBe(full);
					maintenance.cancelSpeculation();
					compact.mockRestore();
				} finally {
					await manager.close();
					undo();
				}
			}
		} finally {
			authStorage.close();
		}
		expect(reads).toEqual([NO_READS, FULL_READS]);
		expect(prepared[0]).toBe(prepared[1]);
	}, 120_000);

	// If this regresses, an armed speculation whose check needs the entries before the cut is cancelled and run again
	// at each check in the band, a summarization request each time, until the threshold pass reads them.
	it("keeps an armed speculation whose check needs the entries before the cut", async () => {
		using dir = TempDir.createSync("@omp-resume-compaction-speculation-fence-");
		const f = await generate(dir.path(), { newest: "keeps" });
		const authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundled) throw new Error("Expected built-in model");
		await Bun.write(f.file, f.bytes);
		const undo = deterministic(REOPEN_IDS);
		const manager = await SessionManager.open(f.file, f.dir, new FileSessionStorage(), { suppressBreadcrumb: true });
		try {
			expect(manager.isHistoryLoaded()).toBe(false);
			const compact = summarizeAtOnce();
			const maintenance = maintenanceOver(
				manager,
				{ ...bundled, contextWindow: 100_000 },
				new ModelRegistry(authStorage),
			);
			const band = 50_000 - 8_192;
			maintenance.maybeStartSpeculativeCompaction(band, 100_000);
			for (let turn = 0; turn < 1000 && maintenance.speculationState === "running"; turn++) {
				await Promise.resolve();
			}
			expect(maintenance.speculationState).toBe("armed");
			fenceHeldContextReads();
			for (let check = 0; check < 3; check++) {
				maintenance.maybeStartSpeculativeCompaction(band, 100_000);
				expect(maintenance.speculationState).toBe("armed");
			}
			expect(maintenance.deferThresholdCompactionToSpeculation(50_001, 100_000)).toBe(false);
			expect(maintenance.speculationState).toBe("armed");
			expect(compact).toHaveBeenCalledTimes(1);
		} finally {
			await manager.close();
			undo();
			authStorage.close();
		}
	}, 120_000);

	// If this regresses, the threshold pass of a resumed process drops an armed speculation whose check needs the
	// entries before the cut and pays for a second summarization, where a full open applies the armed summary.
	it("applies an armed speculation whose check needs the entries before the cut after reading them once, as a full open does", async () => {
		using dir = TempDir.createSync("@omp-resume-compaction-speculation-apply-");
		const f = await generate(dir.path(), { newest: "keeps" });
		const [partial, full] = await onBothManagers(f, async (maintenance, { manager }) => {
			const compact = summarizeAtOnce();
			try {
				maintenance.maybeStartSpeculativeCompaction(50_000 - 8_192, 100_000);
				for (let turn = 0; turn < 1000 && maintenance.speculationState === "running"; turn++) {
					await Promise.resolve();
				}
				expect(maintenance.speculationState).toBe("armed");
				fenceHeldContextReads();
				await maintenance.runAutoCompaction("threshold", false, {
					triggerContextTokens: 50_000,
					owner: "maintenance",
				});
				return { summaries: compact.mock.calls.length, compaction: newestCompaction(manager) };
			} finally {
				vi.restoreAllMocks();
			}
		});
		expect(partial.result).toEqual({ summaries: 1, compaction: expect.stringContaining('"automatic summary"') });
		expect(partial.result).toEqual(full.result);
		expect(partial.reads).toEqual({
			loads: 1,
			fallbacks: { "check an armed speculation against the entries before the cut": 1 },
			fences: 0,
		});
		expect(full.reads).toEqual(FULL_READS);
	}, 120_000);

	// If this regresses, a threshold pass the user aborts while it reads the history to check the armed speculation it
	// claimed still applies the armed summary once the read ends.
	it("drops an armed speculation whose pass is aborted while it reads the history to check it", async () => {
		using dir = TempDir.createSync("@omp-resume-compaction-speculation-abort-");
		const f = await generate(dir.path(), { newest: "keeps" });
		const authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundled) throw new Error("Expected built-in model");
		await Bun.write(f.file, f.bytes);
		const undo = deterministic(REOPEN_IDS);
		const manager = await SessionManager.open(f.file, f.dir, new FileSessionStorage(), { suppressBreadcrumb: true });
		try {
			expect(manager.isHistoryLoaded()).toBe(false);
			const compact = summarizeAtOnce();
			const events: string[] = [];
			const maintenance = maintenanceOver(
				manager,
				{ ...bundled, contextWindow: 100_000 },
				new ModelRegistry(authStorage),
				{
					abortHandoff: () => {},
					emitSessionEvent: async event => {
						events.push(event.type);
					},
				},
			);
			maintenance.maybeStartSpeculativeCompaction(50_000 - 8_192, 100_000);
			for (let turn = 0; turn < 1000 && maintenance.speculationState === "running"; turn++) {
				await Promise.resolve();
			}
			expect(maintenance.speculationState).toBe("armed");
			fenceHeldContextReads();
			let aborted = false;
			const load = SessionManager.prototype.loadHistory;
			vi.spyOn(SessionManager.prototype, "loadHistory").mockImplementation(function (
				this: SessionManager,
				reason?: string,
			) {
				if (reason === "check an armed speculation against the entries before the cut" && !aborted) {
					aborted = true;
					maintenance.abortCompaction();
				}
				return load.call(this, reason);
			});
			const before = { compaction: newestCompaction(manager), leaf: manager.getLeafId() };
			await maintenance.runAutoCompaction("threshold", false, {
				triggerContextTokens: 50_000,
				owner: "maintenance",
			});
			expect(aborted).toBe(true);
			expect({ compaction: newestCompaction(manager), leaf: manager.getLeafId() }).toEqual(before);
			expect(events).not.toContain("auto_compaction_start");
			expect(maintenance.speculationState).toBe("idle");
			expect(compact).toHaveBeenCalledTimes(1);
		} finally {
			vi.restoreAllMocks();
			await manager.close();
			undo();
			authStorage.close();
		}
	}, 120_000);
});

/**
 * Make the reader whose query is the entries held (the context a projection reads from before the cut) meet the
 * fence, as a state the record cannot serve would: no stored session builds one, so the check that cannot tell is
 * forced. A manager that holds every entry builds that context without it.
 */
function fenceHeldContextReads(): void {
	const read = SessionManager.prototype.readReducer;
	vi.spyOn(SessionManager.prototype, "readReducer").mockImplementation(function (
		this: SessionManager,
		...args: Parameters<typeof read>
	) {
		if (Array.isArray(args[1])) throw new SessionHistoryNotLoadedError("read the context held before the cut");
		return read.apply(this, args);
	} as typeof read);
}

/**
 * `run` on a {@link maintenanceOver} the session `f`, once after a partial resume and once after a full one, ids and
 * clock fixed, on the built-in Claude Sonnet 4.5 with a 100,000-token window: each run's result and history reads, the
 * partial run's first.
 */
async function onBothManagers(
	f: Fixture,
	run: (
		maintenance: SessionMaintenance,
		context: { model: Model; modelRegistry: ModelRegistry; manager: SessionManager },
	) => Promise<unknown>,
	members: Partial<SessionMaintenanceHost> = {},
	settings: Record<string, unknown> = {},
): Promise<[{ result: unknown; reads: Reads }, { result: unknown; reads: Reads }]> {
	const authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("anthropic", "test-key");
	const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!bundled) throw new Error("Expected built-in model");
	const model: Model = { ...bundled, contextWindow: 100_000 };
	const runs: { result: unknown; reads: Reads }[] = [];
	try {
		for (const [storage, full] of [
			[new FileSessionStorage(), false],
			[new FullReadStorage(), true],
		] as const) {
			await Bun.write(f.file, f.bytes);
			const undo = deterministic(REOPEN_IDS);
			const manager = await SessionManager.open(f.file, f.dir, storage, { suppressBreadcrumb: true });
			try {
				expect(manager.isHistoryLoaded()).toBe(full);
				const modelRegistry = new ModelRegistry(authStorage);
				const before = countersNow();
				const maintenance = maintenanceOver(manager, model, modelRegistry, members, settings);
				const result = await run(maintenance, { model, modelRegistry, manager });
				runs.push({ result, reads: readsSince(before) });
			} finally {
				await manager.close();
				undo();
			}
		}
	} finally {
		authStorage.close();
	}
	return [runs[0]!, runs[1]!];
}

describe("overflow recovery after a partial resume", () => {
	afterEach(() => vi.restoreAllMocks());

	// If this regresses, a trusted payload rejection in a resumed process meets the fence where it looks for older
	// history to reclaim, and the recovery fails, where a full open compacts.
	it("finds reclaimable history for a trusted payload rejection from the entries from the cut on", async () => {
		using dir = TempDir.createSync("@omp-resume-compaction-payload-");
		const f = await generate(dir.path(), { newest: "keeps" });
		const recoveries: string[] = [];
		const [partial, full] = await onBothManagers(
			f,
			async maintenance => {
				const rejected = {
					role: "assistant",
					content: [{ type: "text", text: "" }],
					api: "anthropic-messages",
					provider: "anthropic",
					model: "claude-sonnet-4-5",
					stopReason: "error",
					errorMessage:
						"413 request body exceeds the configured payload limit (type=invalid_request_error param=request_too_large)",
					usage: {
						input: 1000,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 1000,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					timestamp: Date.now(),
				} as AssistantMessage;
				rejected.errorId = AIError.classifyMessage(rejected);
				return maintenance.checkCompaction(rejected, "maintenance");
			},
			{
				runRecoveryCompactionWithRollback: async (reason: string) => {
					recoveries.push(reason);
					return { continuationScheduled: true };
				},
			} as Partial<SessionMaintenanceHost>,
		);
		expect(partial.reads).toEqual(NO_READS);
		expect(full.reads).toEqual(FULL_READS);
		expect(recoveries).toEqual(["overflow", "overflow"]);
		expect(partial.result).toEqual(full.result);
	}, 120_000);

	// If this regresses, a context promotion in a resumed process meets the fence where it compares the compactions the
	// two models read, where a full open promotes.
	it("judges a context promotion target from the entries from the cut on", async () => {
		using dir = TempDir.createSync("@omp-resume-compaction-promotion-");
		const f = await generate(dir.path(), { newest: "keeps" });
		const [partial, full] = await onBothManagers(f, async (maintenance, { model, modelRegistry }) => {
			const target = modelRegistry
				.getAvailable()
				.find(
					candidate =>
						candidate.provider === "anthropic" &&
						candidate.id !== model.id &&
						(candidate.contextWindow ?? 0) > model.contextWindow!,
				);
			if (!target) throw new Error("Expected a built-in Anthropic model with a larger window");
			const promoted = await maintenance.resolveContextPromotionTarget(
				{ ...model, contextPromotionTarget: `${target.provider}/${target.id}` },
				model.contextWindow!,
				"maintenance",
			);
			return promoted && `${promoted.provider}/${promoted.id}`;
		});
		expect(partial.reads).toEqual(NO_READS);
		expect(full.reads).toEqual(FULL_READS);
		expect(partial.result).toBeString();
		expect(partial.result).toBe(full.result);
	}, 120_000);
});

/** A summarizer that answers at once, for a compaction whose summary text this file does not read. */
function summarizeAtOnce() {
	return vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
		summary: "automatic summary",
		firstKeptEntryId: preparation.firstKeptEntryId,
		tokensBefore: preparation.tokensBefore,
		details: {},
	}));
}

describe("automatic compaction after a partial resume", () => {
	afterEach(() => vi.restoreAllMocks());

	// If this regresses, the context projected after an automatic compaction committed in a resumed process (its
	// `tokensAfter` checked again after the progress guard) starts from the record that compaction wrote, finds no
	// entry of it among the entries held from the open's cut, and reads the whole session.
	it("projects the committed compaction's context without reading older history, as after a full open", async () => {
		using dir = TempDir.createSync("@omp-resume-compaction-auto-");
		const f = await generate(dir.path(), { newest: "keeps" });
		const [partial, full] = await onBothManagers(f, async (maintenance, { manager }) => {
			summarizeAtOnce();
			await maintenance.runAutoCompaction("threshold", false, {
				triggerContextTokens: 50_000,
				owner: "maintenance",
			});
			return newestCompaction(manager);
		});
		expect(partial.reads).toEqual(NO_READS);
		expect(full.reads).toEqual(FULL_READS);
		expect(partial.result).toContain('"automatic summary"');
		expect(partial.result).toBe(full.result);
	}, 120_000);

	// If this regresses, applying an armed speculative compaction in a resumed process reads the whole session when it
	// projects the committed compaction's context.
	it("applies an armed speculative compaction without reading older history, as after a full open", async () => {
		using dir = TempDir.createSync("@omp-resume-compaction-armed-");
		const f = await generate(dir.path(), { newest: "keeps" });
		const [partial, full] = await onBothManagers(f, async (maintenance, { manager }) => {
			summarizeAtOnce();
			maintenance.maybeStartSpeculativeCompaction(50_000 - 8_192, 100_000);
			for (let turn = 0; turn < 1000 && maintenance.speculationState === "running"; turn++) {
				await Promise.resolve();
			}
			expect(maintenance.speculationState).toBe("armed");
			await maintenance.runAutoCompaction("threshold", false, {
				triggerContextTokens: 50_000,
				owner: "maintenance",
			});
			expect(maintenance.speculationState).toBe("idle");
			return newestCompaction(manager);
		});
		expect(partial.reads).toEqual(NO_READS);
		expect(full.reads).toEqual(FULL_READS);
		expect(partial.result).toContain('"automatic summary"');
		expect(partial.result).toBe(full.result);
	}, 120_000);

	// If this regresses, a notes-backed rollover whose request lies before the cut, kept there by its place only,
	// projects its `tokensAfter` without that request, or fails, where a full open counts it.
	it("projects a rollover's request from before the cut after reading the history once, as a full open does", async () => {
		using dir = TempDir.createSync("@omp-resume-compaction-rollover-");
		const f = await generate(dir.path(), {
			newest: "keeps",
			repliesOnly: true,
			beforeCut: manager => manager.appendMessage(user(`the request ${"of the run ".repeat(2_000)}`)),
		});
		const [partial, full] = await onBothManagers(
			f,
			async (maintenance, { manager }) => {
				await maintenance.runAutoCompaction("threshold", false, {
					triggerContextTokens: 50_000,
					owner: "maintenance",
				});
				return newestCompaction(manager);
			},
			{ hasExperimentalContextRolloverTools: () => true } as Partial<SessionMaintenanceHost>,
			{ "compaction.experimentalContextManagement": true },
		);
		expect(Object.keys(partial.reads.fallbacks)).toEqual([
			expect.stringContaining("recovers a request from before the cut"),
		]);
		expect(partial.reads.loads).toBe(1);
		expect(full.reads).toEqual(FULL_READS);
		expect(partial.result).toContain("experimental-context-rollover");
		expect(partial.result).toBe(full.result);
	}, 120_000);
});

describe("compaction around a history read after a partial resume", () => {
	afterEach(() => {
		refuseFold = false;
		vi.restoreAllMocks();
	});

	// If this regresses, an automatic compaction that reads the history to build its record, while the user starts a
	// new session, writes the old session's summary into the new session once the read ends.
	it("drops a compaction whose history read ends after the session was replaced", async () => {
		using dir = TempDir.createSync("@omp-resume-compaction-replaced-");
		const f = await generate(dir.path(), { newest: "keeps" });
		refuseFold = true;
		await Bun.write(f.file, f.bytes);
		const undo = deterministic(REOPEN_IDS);
		const opened = await open(f, new FileSessionStorage());
		let replaced: Promise<boolean> | undefined;
		try {
			expect(opened.manager.isHistoryLoaded()).toBe(false);
			const load = SessionManager.prototype.loadHistory;
			vi.spyOn(SessionManager.prototype, "loadHistory").mockImplementation(function (
				this: SessionManager,
				reason?: string,
			) {
				const loading = load.call(this, reason);
				if (!reason?.includes("resume record") || replaced) return loading;
				replaced = opened.session.newSession();
				const next = replaced;
				return loading.then(() => next).then(() => undefined);
			});
			await opened.session.runIdleCompaction();
			expect(await replaced).toBe(true);
			expect(opened.session.sessionManager.getSessionFile()).not.toBe(f.file);
			expect(opened.session.sessionManager.getEntries().filter(entry => entry.type === "compaction")).toEqual([]);
		} finally {
			await opened.close();
			undo();
		}
		const stored = await SessionManager.open(f.file, f.dir, new FullReadStorage(), { suppressBreadcrumb: true });
		try {
			expect(stored.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(2);
		} finally {
			await stored.close();
		}
	}, 120_000);

	// If this regresses, a handoff the user aborts while its commit reads the history to build its record still appends
	// its compaction and replaces the live context once the read ends.
	it("drops a handoff aborted while its commit reads the history", async () => {
		using dir = TempDir.createSync("@omp-resume-compaction-handoff-abort-");
		const f = await generate(dir.path(), { newest: "keeps" });
		refuseFold = true;
		await Bun.write(f.file, f.bytes);
		const undo = deterministic(REOPEN_IDS);
		const opened = await open(f, new FileSessionStorage());
		try {
			expect(opened.manager.isHistoryLoaded()).toBe(false);
			const context = JSON.stringify(opened.session.agent.state.messages);
			let aborted = false;
			const load = SessionManager.prototype.loadHistory;
			vi.spyOn(SessionManager.prototype, "loadHistory").mockImplementation(function (
				this: SessionManager,
				reason?: string,
			) {
				if (reason?.includes("resume record") && !aborted) {
					aborted = true;
					opened.session.abortCompaction();
				}
				return load.call(this, reason);
			});
			expect(await opened.session.handoff()).toBeUndefined();
			expect(aborted).toBe(true);
			expect(opened.manager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(2);
			expect(JSON.stringify(opened.session.agent.state.messages)).toBe(context);
		} finally {
			await opened.close();
			undo();
		}
	}, 120_000);

	// If this regresses, a handoff after a compaction that kept no entry, with fewer than two messages from its cut on,
	// refuses as a session without messages, where a full open counts the messages before the cut.
	it("counts the messages before the cut for a handoff after reading the history once", async () => {
		using dir = TempDir.createSync("@omp-resume-compaction-handoff-");
		const f = await generate(dir.path(), { newest: "keeps-none", after: 1 });
		const [partial, full] = await onBothPaths(f, async ({ session }) => {
			try {
				await session.handoff();
				return "handed off";
			} catch (error) {
				return error instanceof Error ? error.message : String(error);
			}
		});
		expect(partial.reads).toEqual({
			loads: 1,
			fallbacks: { "count the messages before the cut for a handoff": 1 },
			fences: 0,
		});
		expect(full.reads).toEqual(FULL_READS);
		expect(partial.result).not.toBe("Nothing to hand off (no messages yet)");
		expect(partial.result).toBe(full.result);
		expect(partial.compaction).toBe(full.compaction);
	}, 120_000);
});

/** An Anthropic stream frame: `event` with `data`. */
function sseFrame(event: string, data: unknown): string {
	return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** A streamed reply of `frames`. */
function sse(frames: string): Response {
	return new Response(frames, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const MESSAGE_START_FRAME = sseFrame("message_start", {
	type: "message_start",
	message: {
		id: "msg_failed",
		type: "message",
		role: "assistant",
		model: "claude-opus-5-5",
		content: [],
		stop_reason: null,
		stop_sequence: null,
		usage: { input_tokens: 10, output_tokens: 0 },
	},
});

/** The gateway's answer to a request past the model's window. */
function promptTooLong(): Response {
	return Response.json(
		{
			type: "error",
			error: { type: "invalid_request_error", message: "prompt is too long: 1000001 tokens > 1000000 maximum" },
		},
		{ status: 400 },
	);
}

/**
 * A reply that spent its output cap on reasoning over a prompt of `inputTokens`, which fill the window unless given: a
 * length stop with no text.
 */
function lengthStop(turn: number, inputTokens = 990_000): Response {
	return streamedAnswer(
		turn,
		{ type: "thinking", thinking: "" },
		[{ type: "thinking_delta", thinking: "planning the answer" }],
		"max_tokens",
		{ inputTokens },
	);
}

/**
 * A per-minute rate limit inside the open message, before any output: the provider leaves the wait and the resend to
 * turn recovery, which drops the failed turn from the live context and records the drop.
 */
function rateLimited(): Response {
	return sse(
		MESSAGE_START_FRAME +
			sseFrame("error", {
				type: "error",
				error: {
					type: "rate_limit_error",
					message:
						"This request would exceed your organization's rate limit of 10,000,000 input tokens per minute.",
				},
			}),
	);
}

/** A reply that ends its turn on unsigned reasoning alone: an empty stop, which the session drops and asks again. */
function reasoningOnlyStop(turn: number): Response {
	return streamedAnswer(
		turn,
		{ type: "thinking", thinking: "" },
		[{ type: "thinking_delta", thinking: "thinking it over" }],
		"end_turn",
	);
}

/** The gateway's Claude Opus 5.5 with a larger-window Claude Sonnet 4.6 as its context promotion target. */
const PROMOTION_MODELS_YML = `${gatewayModelsYml(200_000)}      - {id: claude-sonnet-4-6, name: Claude Sonnet 4.6, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75}}
    modelOverrides:
      claude-opus-5-5: {contextPromotionTarget: anthropic/claude-sonnet-4-6}
`;

/**
 * Recoveries that drop the turn a prompt ran and compact nothing: the settings and replies that lead to each, the model
 * each request of the prompt goes to, and how many of the dropped turns a branch marker records.
 */
const DROPPED_TURNS: {
	recovery: string;
	settings?: Record<string, unknown>;
	models?: string;
	reply: (turn: number) => Response;
	requested: string[];
	markers: number;
}[] = [
	{
		recovery: "promotes the model after an overflow",
		settings: { "contextPromotion.enabled": true },
		models: PROMOTION_MODELS_YML,
		reply: turn => (turn === 1 ? promptTooLong() : answer(turn)),
		requested: ["claude-opus-5-5", "claude-sonnet-4-6"],
		markers: 0,
	},
	{
		recovery: "retries a length stop that left room in the window",
		settings: { "compaction.enabled": true },
		reply: turn => (turn === 1 ? lengthStop(turn, 10) : answer(turn)),
		requested: Array(2).fill("claude-opus-5-5"),
		markers: 0,
	},
	{
		recovery: "gives up on empty stops at the retry cap",
		reply: reasoningOnlyStop,
		requested: Array(4).fill("claude-opus-5-5"),
		markers: 4,
	},
	{
		recovery: "gives up on length stops at the retry cap",
		settings: { "compaction.enabled": true },
		reply: turn => lengthStop(turn, 10),
		requested: Array(4).fill("claude-opus-5-5"),
		markers: 1,
	},
];

/**
 * Moves the fixed clock a minute past the one the session was written under: a resumed process stamps the turns it
 * runs later than every message it stored before.
 */
function resumeLater(): void {
	setSystemTime(new Date(FIXED_NOW + 60_000));
}

/**
 * The newest entries of the branch, without the wall-clock measures a stored reply carries, and `requests`, as JSON
 * with each id minted after the reopen named: what a recovery stored and what the turn sent.
 */
function turnOutcome(manager: SessionManager, requests: readonly unknown[]): string {
	const entries = manager.getLoadedBranch().slice(-10);
	return withMintedIdsNamed(
		JSON.parse(
			JSON.stringify({ entries, requests }, (key, value) =>
				key === "duration" || key === "ttft" ? undefined : value,
			),
		),
	);
}

describe("turn recovery after a partial resume", () => {
	afterEach(() => vi.restoreAllMocks());

	// If this regresses, an overflow in a resumed process reads the whole session to find the newest compaction and the
	// failed turn's entry before its recovery compaction, though both lie after the cut.
	it("recovers from an overflow by a compaction as after a full open, without reading older history", async () => {
		using dir = TempDir.createSync("@omp-resume-turn-overflow-");
		const f = await generate(dir.path(), { newest: "keeps" });
		const [partial, full] = await onBothPaths(
			f,
			async ({ session, manager, requests }) => {
				resumeLater();
				summarizeAtOnce();
				await session.prompt("the next request");
				await session.waitForIdle();
				return turnOutcome(manager, requests);
			},
			{ settings: { "compaction.enabled": true }, reply: turn => (turn === 1 ? promptTooLong() : answer(turn)) },
		);
		expect(partial.reads).toEqual(NO_READS);
		expect(partial.loaded).toBe(false);
		expect(full.reads).toEqual(FULL_READS);
		expect(partial.compaction).toContain('"automatic summary"');
		expect(partial.compaction).toBe(full.compaction);
		expect(partial.result).toBe(full.result);
	}, 120_000);

	// If this regresses, a length stop that filled the window reads the whole session before its recovery compaction.
	it("recovers from a length stop by a compaction as after a full open, without reading older history", async () => {
		using dir = TempDir.createSync("@omp-resume-turn-length-");
		const f = await generate(dir.path(), { newest: "keeps" });
		const [partial, full] = await onBothPaths(
			f,
			async ({ session, manager, requests }) => {
				resumeLater();
				summarizeAtOnce();
				await session.prompt("the next request");
				await session.waitForIdle();
				return turnOutcome(manager, requests);
			},
			{ settings: { "compaction.enabled": true }, reply: turn => (turn === 1 ? lengthStop(turn) : answer(turn)) },
		);
		expect(partial.reads).toEqual(NO_READS);
		expect(partial.loaded).toBe(false);
		expect(full.reads).toEqual(FULL_READS);
		expect(partial.compaction).toContain('"automatic summary"');
		expect(partial.compaction).toBe(full.compaction);
		expect(partial.result).toBe(full.result);
	}, 120_000);

	// If this regresses, an automatic retry after a rate limit reads the whole session to find the dropped turn's own
	// entry when it records the drop, though this process wrote that entry after the cut.
	it("records the turn an automatic retry drops as after a full open, without reading older history", async () => {
		using dir = TempDir.createSync("@omp-resume-turn-retry-");
		const f = await generate(dir.path(), { newest: "keeps" });
		const [partial, full] = await onBothPaths(
			f,
			async ({ session, manager, requests }) => {
				resumeLater();
				// The spy on the prototype outlives the first open's run: each run awaits its own records.
				const records = vi.spyOn(TurnRecovery.prototype, "recordDroppedTurn");
				records.mockClear();
				await session.prompt("the next request");
				await session.waitForIdle();
				// The drop is recorded without delaying the retry's wait: the outcome waits for that record.
				await Promise.all(records.mock.results.map(result => result.value));
				return turnOutcome(manager, requests);
			},
			{
				settings: {
					"retry.enabled": true,
					"retry.baseDelayMs": 1,
					"retry.maxDelayMs": 10,
					"retry.maxRetries": 2,
					"retry.modelFallback": false,
				},
				reply: turn => (turn === 1 ? rateLimited() : answer(turn)),
			},
		);
		expect(partial.reads).toEqual(NO_READS);
		expect(partial.loaded).toBe(false);
		expect(full.reads).toEqual(FULL_READS);
		expect(full.result).toContain('"dropped":true');
		expect(full.result).toContain('"status":"recovered"');
		expect(partial.result).toBe(full.result);
	}, 120_000);

	// If this regresses, a manual Retry of the failed turn a resumed session ends on reads the whole session first.
	it("retries the failed turn a session ends on as after a full open, without reading older history", async () => {
		using dir = TempDir.createSync("@omp-resume-turn-manual-retry-");
		const f = await generate(dir.path(), {
			newest: "keeps",
			tail: manager => {
				manager.appendMessage(user("the last request"));
				manager.appendMessage({
					...reply("a partial answer", "anthropic"),
					stopReason: "error",
					errorMessage: "stream failed",
				});
			},
		});
		const [partial, full] = await onBothPaths(f, async ({ session, manager, requests }) => {
			resumeLater();
			const retried = await session.retry();
			await session.waitForIdle();
			return { retried, outcome: turnOutcome(manager, requests) };
		});
		expect(partial.reads).toEqual(NO_READS);
		expect(partial.loaded).toBe(false);
		expect(full.reads).toEqual(FULL_READS);
		expect(partial.result).toEqual({
			retried: true,
			outcome: expect.stringContaining(RETRY_REPLACED_TURN_ENTRY_TYPE),
		});
		expect(partial.result).toEqual(full.result);
	}, 120_000);

	// If this regresses, an empty stop in a resumed process reads the whole session to find its own entry before the
	// branch marker that drops it.
	it("drops an empty stop durably as after a full open, without reading older history", async () => {
		using dir = TempDir.createSync("@omp-resume-turn-empty-stop-");
		const f = await generate(dir.path(), { newest: "keeps" });
		const [partial, full] = await onBothPaths(
			f,
			async ({ session, manager, requests }) => {
				resumeLater();
				await session.prompt("the next request");
				await session.waitForIdle();
				return turnOutcome(manager, requests);
			},
			{ reply: turn => (turn === 1 ? reasoningOnlyStop(turn) : answer(turn)) },
		);
		expect(partial.reads).toEqual(NO_READS);
		expect(partial.loaded).toBe(false);
		expect(full.reads).toEqual(FULL_READS);
		expect(full.result).toContain('"discardedEntryId"');
		expect(partial.result).toBe(full.result);
	}, 120_000);

	// If this regresses, a recovery that drops its turn without a compaction reads the whole session in a resumed process
	// to find that turn's entry, though this process ran the turn after the cut, or leaves another branch than a full
	// open.
	it.each(DROPPED_TURNS)(
		"$recovery as after a full open, without reading older history",
		async ({ settings, models, reply: gatewayReply, requested, markers }) => {
			using dir = TempDir.createSync("@omp-resume-turn-dropped-");
			const f = await generate(dir.path(), { newest: "keeps" });
			const [partial, full] = await onBothPaths(
				f,
				async ({ session, manager, requests }) => {
					resumeLater();
					await session.prompt("the next request");
					await session.waitForIdle();
					const held = manager.getLoadedBranch();
					return {
						requested: requests.map(request => (request as MessagesRequest).model),
						markers: held.filter(
							entry =>
								entry.type === "branch_summary" &&
								isRecord(entry.details) &&
								"discardedEntryId" in entry.details,
						).length,
						repliesWithNoText: held.filter(
							entry =>
								entry.type === "message" &&
								entry.message.role === "assistant" &&
								!entry.message.content.some(block => block.type === "text"),
						).length,
						outcome: turnOutcome(manager, requests),
					};
				},
				{ settings, models, reply: gatewayReply },
			);
			expect(full.result).toMatchObject({ requested, markers, repliesWithNoText: 0 });
			expect(partial.reads).toEqual(NO_READS);
			expect(partial.loaded).toBe(false);
			expect(full.reads).toEqual(FULL_READS);
			expect(partial.result).toEqual(full.result);
		},
		120_000,
	);
});

/** The mock API source of the refused route's models. */
const REFUSAL_MOCK_API = "test/resume-record-turn-reads";

/** An OpenAI route the turn starts on, and a sibling route of the same provider, answered by mock-API models. */
const REFUSAL_MODELS_YML = `providers:
  gateway-openai:
    api: openai-responses
    baseUrl: http://127.0.0.1:1/v1
    auth: none
    models:
      - id: openai/gpt-6.1-sol
        name: gpt-6.1-sol
        contextWindow: 400000
        maxTokens: 128000
      - id: openai/gpt-6-sol
        name: gpt-6-sol
        contextWindow: 400000
        maxTokens: 128000
`;

describe("a refused route after a partial resume", () => {
	beforeAll(() => registerMockApi(REFUSAL_MOCK_API));
	afterAll(() => unregisterCustomApis(REFUSAL_MOCK_API));
	afterEach(() => vi.restoreAllMocks());

	// If this regresses, a turn the model-cooldown guard held reads the whole session to find its own entry before the
	// marker that drops it, then walks to the next route.
	it("drops the held turn and walks to the next route as after a full open, without reading older history", async () => {
		using dir = TempDir.createSync("@omp-resume-turn-refused-");
		const f = await generate(dir.path(), { newest: "keeps" });
		await Bun.write(`${dir.path()}/refusal-models.yml`, REFUSAL_MODELS_YML);
		vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "anthropic-test-key");
		const modelRegistry = new ModelRegistry(authStorage, `${dir.path()}/refusal-models.yml`);
		const gateway = modelRegistry.find("gateway-openai", "openai/gpt-6.1-sol");
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!gateway || !sonnet) throw new Error("Expected the gateway route and the bundled Sonnet");
		const gatewayRoute = `${gateway.provider}/${gateway.id}`;
		const sonnetRoute = `${sonnet.provider}/${sonnet.id}`;
		const runs: { reads: Reads; loaded: boolean; result: string }[] = [];
		try {
			for (const [storage, full] of [
				[new FileSessionStorage(), false],
				[new FullReadStorage(), true],
			] as const) {
				await Bun.write(f.file, f.bytes);
				const undo = deterministic(REOPEN_IDS);
				const manager = await SessionManager.open(f.file, f.dir, storage, { suppressBreadcrumb: true });
				try {
					expect(manager.isHistoryLoaded()).toBe(full);
					resumeLater();
					modelRegistry.clearSuppressedSelectors();
					const requested: string[] = [];
					const mocks = new Map<string, MockModel>();
					const mockFor = (model: Model): MockModel => {
						const route = `${model.provider}/${model.id}`;
						let mock = mocks.get(route);
						if (!mock) {
							mock = createMockModel({
								provider: model.provider,
								id: model.id,
								handler: () => {
									requested.push(route);
									if (model.identity.class !== "openai") return { content: ["answered by Claude"] };
									// The guard holds the call: the route cools, and the held send does not go out.
									const untilMs = Date.now() + 60_000;
									modelRegistry.suppressSelector(route, untilMs, "cooldown");
									return {
										stopReason: "error",
										errorMessage: modelCooldownHoldMessage(route, untilMs, "cooldown"),
									};
								},
							});
							mocks.set(route, mock);
						}
						return mock;
					};
					const agent = new Agent({
						getApiKey: model => `${model.provider}-test-key`,
						initialState: { model: gateway, systemPrompt: ["Test"], tools: [], messages: [] },
						streamFn: (model, context, options) => streamSimple(mockFor(model), context, options),
					});
					const settings = Settings.isolated({
						"compaction.enabled": false,
						"retry.baseDelayMs": 1,
						"retry.maxRetries": 3,
						"retry.modelFallback": true,
						"retry.fallbackChains": { [gatewayRoute]: [sonnetRoute] },
					});
					settings.setModelRole("default", gatewayRoute);
					const before = countersNow();
					const session = new AgentSession({ agent, sessionManager: manager, settings, modelRegistry });
					try {
						await session.prompt("Review this change");
						await session.waitForIdle();
						expect(requested).toEqual([gatewayRoute, sonnetRoute]);
						runs.push({
							reads: readsSince(before),
							loaded: manager.isHistoryLoaded(),
							result: turnOutcome(manager, requested),
						});
					} finally {
						await session.dispose();
					}
				} finally {
					await manager.close();
					undo();
				}
			}
		} finally {
			authStorage.close();
		}
		const [partial, full] = runs as [(typeof runs)[number], (typeof runs)[number]];
		expect(partial.reads).toEqual(NO_READS);
		expect(partial.loaded).toBe(false);
		expect(full.reads).toEqual(FULL_READS);
		expect(full.result).toContain('"discardedEntryId"');
		expect(partial.result).toBe(full.result);
	}, 120_000);

	// If this regresses, a session read from an OpenAI-native compaction fails on the history fence where its router
	// judges the fit of a Claude fallback, whose context is the history behind that compaction: a turn whose OpenAI
	// route cools ends without walking ("walk"), the request's rate-limit check (`retry.rateLimitWalksChain`) fails the
	// request before it goes out ("rate-limit check"), or a prompt's images, fitted for the route its run will most
	// likely take while the OpenAI route cools, fail the prompt before it starts, attached ("image attachment") or named
	// by an `@` mention ("image mention"), where a full open walks, or sends. Once the history is read, a compaction pass
	// reads nothing more.
	it.each([
		{ check: "walk" },
		{ check: "rate-limit check" },
		{ check: "image attachment" },
		{ check: "image mention" },
	] as const)(
		"reads the history once where the router weighs a route that cannot replay the newest compaction ($check), as a full open does",
		async ({ check }) => {
			const walksChain = check === "rate-limit check";
			const imagePrompt = check === "image attachment" || check === "image mention";
			using dir = TempDir.createSync("@omp-resume-turn-walk-");
			const f = await generate(dir.path(), { newest: "openai-native", provider: "gateway-openai" });
			await Bun.write(`${dir.path()}/shot.png`, Buffer.from(ONE_PIXEL_PNG, "base64"));
			await Bun.write(`${dir.path()}/refusal-models.yml`, REFUSAL_MODELS_YML);
			vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
			const authStorage = createInMemoryAuthStorage();
			authStorage.keys.setRuntime("anthropic", "anthropic-test-key");
			const modelRegistry = new ModelRegistry(authStorage, `${dir.path()}/refusal-models.yml`);
			const gateway = modelRegistry.find("gateway-openai", "openai/gpt-6.1-sol");
			const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!gateway || !sonnet) throw new Error("Expected the gateway route and the bundled Sonnet");
			const gatewayRoute = `${gateway.provider}/${gateway.id}`;
			const sonnetRoute = `${sonnet.provider}/${sonnet.id}`;
			const runs: {
				reads: Reads;
				loaded: boolean;
				result: string;
				fromCut: number;
				compaction: Reads & { answer: string };
			}[] = [];
			try {
				for (const [storage, full] of [
					[new FileSessionStorage(), false],
					[new FullReadStorage(), true],
				] as const) {
					await Bun.write(f.file, f.bytes);
					const undo = deterministic(REOPEN_IDS);
					const manager = await SessionManager.open(f.file, f.dir, storage, { suppressBreadcrumb: true });
					try {
						expect(manager.isHistoryLoaded()).toBe(full);
						resumeLater();
						modelRegistry.clearSuppressedSelectors();
						// While the OpenAI route cools, the route an image prompt's run will most likely take is Claude.
						if (imagePrompt) modelRegistry.suppressSelector(gatewayRoute, Date.now() + 60_000, "cooldown");
						const requested: string[] = [];
						const mocks = new Map<string, MockModel>();
						const mockFor = (model: Model): MockModel => {
							const route = `${model.provider}/${model.id}`;
							let mock = mocks.get(route);
							if (!mock) {
								mock = createMockModel({
									provider: model.provider,
									id: model.id,
									handler: () => {
										requested.push(route);
										if (model.identity.class !== "openai") return { content: ["answered by Claude"] };
										if (walksChain) return { content: ["answered by GPT"] };
										const untilMs = Date.now() + 60_000;
										modelRegistry.suppressSelector(route, untilMs, "cooldown");
										return {
											stopReason: "error",
											errorMessage: modelCooldownHoldMessage(route, untilMs, "cooldown"),
										};
									},
								});
								mocks.set(route, mock);
							}
							return mock;
						};
						let session: AgentSession | undefined = undefined;
						const agent = new Agent({
							getApiKey: model => `${model.provider}-test-key`,
							initialState: { model: gateway, systemPrompt: ["Test"], tools: [], messages: [] },
							// As the SDK's stream function does, the request's options read the rate-limit check.
							streamFn: async (model, context, options) => {
								await session?.hasRateLimitFallback(model);
								return streamSimple(mockFor(model), context, options);
							},
						});
						const settings = Settings.isolated({
							"compaction.enabled": false,
							"retry.baseDelayMs": 1,
							"retry.maxRetries": 3,
							"retry.modelFallback": true,
							"retry.fallbackChains": { [gatewayRoute]: [sonnetRoute] },
							"retry.rateLimitWalksChain": walksChain,
							"retry.rateLimitFallbackMaxContextTokens": 10_000_000,
						});
						settings.setModelRole("default", gatewayRoute);
						const before = countersNow();
						session = new AgentSession({ agent, sessionManager: manager, settings, modelRegistry });
						try {
							if (check === "image attachment") {
								await session.prompt("Describe this image", {
									images: [{ type: "image", data: ONE_PIXEL_PNG, mimeType: "image/png" }],
								});
							} else if (check === "image mention") {
								await session.prompt("Describe @shot.png");
							} else {
								await session.prompt("Review this change");
							}
							await session.waitForIdle();
							expect(requested).toEqual(
								imagePrompt ? [sonnetRoute] : walksChain ? [gatewayRoute] : [gatewayRoute, sonnetRoute],
							);
							const reads = readsSince(before);
							const afterWalk = countersNow();
							const answer = await session.compact().then(
								result => result.summary,
								(error: Error) => error.message,
							);
							runs.push({
								reads,
								loaded: manager.isHistoryLoaded(),
								result: turnOutcome(manager, requested),
								fromCut: manager.getBranchFromCut().length,
								compaction: { ...readsSince(afterWalk), answer },
							});
						} finally {
							await session.dispose();
						}
					} finally {
						await manager.close();
						undo();
					}
				}
			} finally {
				authStorage.close();
			}
			const [partial, full] = runs as [(typeof runs)[number], (typeof runs)[number]];
			const fence = new SessionHistoryNotLoadedError(
				`read core.model-context (no compaction ${sonnet.id} can replay)`,
			);
			expect(full.reads).toEqual(FULL_READS);
			expect(full.result).toContain(walksChain ? "answered by GPT" : "answered by Claude");
			expect(partial).toEqual({ ...full, reads: { loads: 1, fallbacks: { [fence.message]: 1 }, fences: 1 } });
			expect(partial.compaction).toMatchObject(NO_READS);
		},
		120_000,
	);
});

describe("a route choice around a session switch after a partial resume", () => {
	afterEach(() => vi.restoreAllMocks());

	// If this regresses, a side turn (`/btw`, an extension's ephemeral turn) whose route choice reads the history of
	// one session read from its newest compaction, while a switch to another such session lands, fails on the fence of
	// the session the switch opened, instead of reading that session's history too and ending with the side turn's own
	// retryable refusal of a switched session.
	it("reads the history of the session a switch opened during a route choice's history read", async () => {
		using dir = TempDir.createSync("@omp-resume-route-switch-");
		const first = await generate(dir.path(), { newest: "openai-native", provider: "gateway-openai" });
		const second = await generate(dir.path(), { newest: "openai-native", provider: "gateway-openai", ids: 0x800000 });
		await Bun.write(`${dir.path()}/refusal-models.yml`, REFUSAL_MODELS_YML);
		vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "anthropic-test-key");
		const modelRegistry = new ModelRegistry(authStorage, `${dir.path()}/refusal-models.yml`);
		const gateway = modelRegistry.find("gateway-openai", "openai/gpt-6.1-sol");
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!gateway || !sonnet) throw new Error("Expected the gateway route and the bundled Sonnet");
		const gatewayRoute = `${gateway.provider}/${gateway.id}`;
		const sonnetRoute = `${sonnet.provider}/${sonnet.id}`;
		const undo = deterministic(REOPEN_IDS);
		const manager = await SessionManager.open(first.file, first.dir, new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			expect(manager.isHistoryLoaded()).toBe(false);
			resumeLater();
			modelRegistry.clearSuppressedSelectors();
			modelRegistry.suppressSelector(gatewayRoute, Date.now() + 60_000, "cooldown");
			const requested: string[] = [];
			const sideModel = (model: Model): MockModel =>
				createMockModel({
					provider: model.provider,
					id: model.id,
					handler: () => {
						requested.push(`${model.provider}/${model.id}`);
						return { content: ["answered by Claude"] };
					},
				});
			const agent = new Agent({
				getApiKey: model => `${model.provider}-test-key`,
				initialState: { model: gateway, systemPrompt: ["Test"], tools: [], messages: [] },
			});
			const settings = Settings.isolated({
				"compaction.enabled": false,
				"retry.modelFallback": true,
				"retry.fallbackChains": { [gatewayRoute]: [sonnetRoute] },
			});
			settings.setModelRole("default", gatewayRoute);
			// The first history read (the side turn's) waits until the switch has landed.
			const loadHistory = manager.loadHistory.bind(manager);
			const reading = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let held = false;
			vi.spyOn(manager, "loadHistory").mockImplementation(reason => {
				const load = loadHistory(reason);
				if (held) return load;
				held = true;
				reading.resolve();
				return release.promise.then(() => load);
			});
			const before = countersNow();
			const session = new AgentSession({
				agent,
				sessionManager: manager,
				settings,
				modelRegistry,
				sideStreamFn: (model, context, options) => streamSimple(sideModel(model), context, options),
			});
			try {
				const turn = session.runEphemeralTurn({ promptText: "A side question", tools: false }).then(
					result => result.replyText,
					(error: Error) => `${error.name}: ${error.message}`,
				);
				await reading.promise;
				expect(await session.switchSession(second.file, { keepModel: true })).toBe(true);
				expect(manager.isHistoryLoaded()).toBe(false);
				release.resolve();
				const fence = new SessionHistoryNotLoadedError(
					`read core.model-context (no compaction ${sonnet.id} can replay)`,
				);
				expect({ reply: await turn, requested, reads: readsSince(before) }).toEqual({
					reply: "Error: Active session changed during ephemeral turn; retry.",
					requested: [],
					reads: { loads: 2, fallbacks: { [fence.message]: 2 }, fences: 2 },
				});
			} finally {
				await session.dispose();
			}
		} finally {
			await manager.close();
			authStorage.close();
			undo();
		}
	}, 120_000);
});

describe("a model selection after a partial resume", () => {
	beforeAll(() => registerMockApi(REFUSAL_MOCK_API));
	afterAll(() => unregisterCustomApis(REFUSAL_MOCK_API));
	afterEach(() => vi.restoreAllMocks());

	// If this regresses, choosing a model whose router serves a fallback that cannot replay the newest compaction (a
	// cooling OpenAI model's chain reaching Claude after an OpenAI-native compaction) fails on the history fence before
	// it rebuilds the context, and leaves the session served by Claude on the OpenAI model's context with the history
	// unread, where a full open rebuilds the context Claude reads.
	it("reads the history once before it serves a fallback route that cannot replay the newest compaction, as a full open serves it", async () => {
		using dir = TempDir.createSync("@omp-resume-model-selection-");
		const f = await generate(dir.path(), { newest: "openai-native", provider: "gateway-openai" });
		await Bun.write(`${dir.path()}/refusal-models.yml`, REFUSAL_MODELS_YML);
		vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "anthropic-test-key");
		const modelRegistry = new ModelRegistry(authStorage, `${dir.path()}/refusal-models.yml`);
		const gateway = modelRegistry.find("gateway-openai", "openai/gpt-6.1-sol");
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!gateway || !sonnet) throw new Error("Expected the gateway route and the bundled Sonnet");
		const gatewayRoute = `${gateway.provider}/${gateway.id}`;
		const sonnetRoute = `${sonnet.provider}/${sonnet.id}`;
		const runs: { reads: Reads; served: string; loaded: boolean; messages: string }[] = [];
		try {
			for (const [storage, full] of [
				[new FileSessionStorage(), false],
				[new FullReadStorage(), true],
			] as const) {
				await Bun.write(f.file, f.bytes);
				const undo = deterministic(REOPEN_IDS);
				const manager = await SessionManager.open(f.file, f.dir, storage, { suppressBreadcrumb: true });
				try {
					expect(manager.isHistoryLoaded()).toBe(full);
					modelRegistry.clearSuppressedSelectors();
					const agent = new Agent({
						getApiKey: model => `${model.provider}-test-key`,
						initialState: { model: gateway, systemPrompt: ["Test"], tools: [], messages: [] },
					});
					const settings = Settings.isolated({
						"compaction.enabled": false,
						"retry.modelFallback": true,
						"retry.fallbackChains": { [gatewayRoute]: [sonnetRoute] },
					});
					settings.setModelRole("default", gatewayRoute);
					const session = new AgentSession({ agent, sessionManager: manager, settings, modelRegistry });
					try {
						modelRegistry.suppressSelector(gatewayRoute, Date.now() + 60_000, "cooldown");
						const before = countersNow();
						await session.setModel(gateway);
						runs.push({
							reads: readsSince(before),
							served: `${session.model?.provider}/${session.model?.id}`,
							loaded: manager.isHistoryLoaded(),
							messages: JSON.stringify(session.messages),
						});
					} finally {
						await session.dispose();
					}
				} finally {
					await manager.close();
					undo();
				}
			}
		} finally {
			authStorage.close();
		}
		const [partial, full] = runs as [(typeof runs)[number], (typeof runs)[number]];
		const fence = new SessionHistoryNotLoadedError(`read core.model-context (no compaction ${sonnet.id} can replay)`);
		expect(full).toMatchObject({ reads: FULL_READS, served: sonnetRoute, loaded: true });
		expect(partial).toEqual({ ...full, reads: { loads: 1, fallbacks: { [fence.message]: 1 }, fences: 1 } });
	}, 120_000);

	// If this regresses, a selection reads its route before its requested-model change ends the fallback the session
	// serves on, and stays on that fallback where a walk-only cooldown holds the requested model only as a return; or it
	// reads that route after the change with the history unread, and a chain route that cannot replay the newest
	// compaction meets the fence after the requested model was written.
	it("serves the route its own requested-model change leads to, reading the history before it writes, as a full open serves it", async () => {
		using dir = TempDir.createSync("@omp-resume-model-reselection-");
		const f = await generate(dir.path(), { newest: "openai-native", provider: "gateway-openai" });
		await Bun.write(`${dir.path()}/refusal-models.yml`, REFUSAL_MODELS_YML);
		vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "anthropic-test-key");
		const modelRegistry = new ModelRegistry(authStorage, `${dir.path()}/refusal-models.yml`);
		const gateway = modelRegistry.find("gateway-openai", "openai/gpt-6.1-sol");
		const sibling = modelRegistry.find("gateway-openai", "openai/gpt-6-sol");
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!gateway || !sibling || !sonnet) throw new Error("Expected both gateway routes and the bundled Sonnet");
		const routeOf = (model: Model | undefined) => model && `${model.provider}/${model.id}`;
		const gatewayRoute = `${gateway.provider}/${gateway.id}`;
		const siblingRoute = `${sibling.provider}/${sibling.id}`;
		const sonnetRoute = `${sonnet.provider}/${sonnet.id}`;
		const runs: {
			reads: Reads;
			servedBefore: string | undefined;
			served: string | undefined;
			requested: string | undefined;
			change: unknown;
			messages: string;
		}[] = [];
		try {
			for (const [storage, full] of [
				[new FileSessionStorage(), false],
				[new FullReadStorage(), true],
			] as const) {
				await Bun.write(f.file, f.bytes);
				const undo = deterministic(REOPEN_IDS);
				const manager = await SessionManager.open(f.file, f.dir, storage, { suppressBreadcrumb: true });
				try {
					expect(manager.isHistoryLoaded()).toBe(full);
					modelRegistry.clearSuppressedSelectors();
					const agent = new Agent({
						getApiKey: model => `${model.provider}-test-key`,
						initialState: { model: gateway, systemPrompt: ["Test"], tools: [], messages: [] },
						streamFn: (model, context, options) =>
							streamSimple(
								createMockModel({
									provider: model.provider,
									id: model.id,
									handler: () => ({ content: [`answered by ${model.id}`] }),
								}),
								context,
								options,
							),
					});
					const settings = Settings.isolated({
						"compaction.enabled": false,
						"retry.modelFallback": true,
						"retry.fallbackChains": { [gatewayRoute]: [siblingRoute, sonnetRoute] },
					});
					settings.setModelRole("default", gatewayRoute);
					const session = new AgentSession({ agent, sessionManager: manager, settings, modelRegistry });
					try {
						// A cooldown that holds every request sends the turn to the sibling: the session serves on a fallback.
						modelRegistry.suppressSelector(gatewayRoute, FIXED_NOW + 1_000, "cooldown");
						await session.prompt("Review this change");
						await session.waitForIdle();
						const servedBefore = routeOf(session.model);
						// Then a walk-only cooldown holds the gateway only as a return from that fallback.
						setSystemTime(new Date(FIXED_NOW + 2_000));
						modelRegistry.suppressSelector(gatewayRoute, FIXED_NOW + 60_000, "usage", true);
						const before = countersNow();
						await session.setModel(gateway);
						const change = manager.getEntries().findLast(entry => entry.type === "model_change");
						runs.push({
							reads: readsSince(before),
							servedBefore,
							served: routeOf(session.model),
							requested: routeOf(session.requestedModel),
							change: change?.type === "model_change" && { model: change.model, role: change.role },
							// A request's measured duration is the only field two runs never share.
							messages: JSON.stringify(session.messages, (key, value) =>
								key === "duration" ? undefined : value,
							),
						});
					} finally {
						await session.dispose();
					}
				} finally {
					await manager.close();
					undo();
				}
			}
		} finally {
			authStorage.close();
		}
		const [partial, full] = runs as [(typeof runs)[number], (typeof runs)[number]];
		const fence = new SessionHistoryNotLoadedError(`read core.model-context (no compaction ${sonnet.id} can replay)`);
		expect(full).toMatchObject({
			reads: FULL_READS,
			servedBefore: siblingRoute,
			served: gatewayRoute,
			requested: gatewayRoute,
			change: { model: gatewayRoute, role: "default" },
		});
		expect(partial).toEqual({ ...full, reads: { loads: 1, fallbacks: { [fence.message]: 1 }, fences: 1 } });
	}, 120_000);
});

/** The prewalk judge's answers (`/v1/systemone`): the route question each task asks, `direct` once `replies` run out. */
function stubPrewalkJudge(replies: Array<{ choice: "prewalk" | "primary" | "direct" }>): void {
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async input => {
			if (!String(input).endsWith("/v1/systemone")) throw new Error(`unexpected request: ${String(input)}`);
			const choice = replies.shift()?.choice ?? "direct";
			const probabilities = { prewalk: 0.05, primary: 0.05, direct: 0.05, [choice]: 0.9 };
			return Response.json({
				model: "jev",
				answers: { route: { type: "choice", choice, probabilities, confidence: 0.9 } },
				usage: { input_tokens: 8, output_tokens: 2 },
			});
		}),
	);
}

const prewalkToolSchema = type({});
const prewalkTools: AgentTool[] = ["todo", "write"].map(name => ({
	name,
	label: name,
	description: name,
	parameters: prewalkToolSchema,
	async execute() {
		return { content: [{ type: "text" as const, text: `${name} done` }], details: undefined };
	},
}));

describe("a prewalk withdrawal after a partial resume", () => {
	afterEach(() => vi.restoreAllMocks());

	// If this regresses, withdrawing a tagged follow-up that an abort left queued, while the session is idle, restores
	// the handed-off model through a route choice that meets the history fence after the requested model was written:
	// the restored model's change is never stored, and a reopen goes back to the planning model. A chain keyed at the
	// handed-off effort is reached only at the effort the withdrawal restores, so the read before the writes judges the
	// routes at that effort.
	it.each([
		["a session prompt", "the route"],
		["an agent prompt", "the route"],
		["a session prompt", "the route at the restored effort"],
	] as const)(
		"restores the handed-off model's route, model change and view as a full open does, reading the history once first, for the next run started by %s, its chain keyed by %s",
		async (start, chainKey) => {
			using dir = TempDir.createSync("@omp-resume-prewalk-withdraw-");
			const f = await generate(dir.path(), { newest: "openai-native", provider: "gateway-openai" });
			await Bun.write(`${dir.path()}/refusal-models.yml`, REFUSAL_MODELS_YML);
			vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
			const authStorage = createInMemoryAuthStorage();
			authStorage.keys.setRuntime("anthropic", "anthropic-test-key");
			authStorage.keys.setRuntime("typesafe", "ts-key");
			const modelRegistry = new ModelRegistry(authStorage, `${dir.path()}/refusal-models.yml`);
			const planning = modelRegistry.find("gateway-openai", "openai/gpt-6.1-sol");
			const target = modelRegistry.find("gateway-openai", "openai/gpt-6-sol");
			const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!planning || !target || !sonnet) throw new Error("Expected both gateway routes and the bundled Sonnet");
			const routeOf = (model: Model | undefined) => model && `${model.provider}/${model.id}`;
			const planningRoute = `${planning.provider}/${planning.id}`;
			const targetRoute = `${target.provider}/${target.id}`;
			const sonnetRoute = `${sonnet.provider}/${sonnet.id}`;
			const toolCall = (id: string): MockResponse => ({
				content: [{ type: "toolCall", id, name: id, arguments: {} }],
				stopReason: "toolUse",
			});
			const runs: {
				reads: Reads;
				withdrawn: unknown;
				changes: unknown;
				notices: string[];
				requested: string | undefined;
				served: string | undefined;
				view: string;
			}[] = [];
			try {
				for (const [storage, full] of [
					[new FileSessionStorage(), false],
					[new FullReadStorage(), true],
				] as const) {
					await Bun.write(f.file, f.bytes);
					const undo = deterministic(REOPEN_IDS);
					const manager = await SessionManager.open(f.file, f.dir, storage, { suppressBreadcrumb: true });
					try {
						expect(manager.isHistoryLoaded()).toBe(full);
						modelRegistry.clearSuppressedSelectors();
						stubPrewalkJudge([{ choice: "prewalk" }]);
						const mock = createMockModel({
							responses: [
								toolCall("todo"),
								toolCall("write"),
								{ content: ["task one done"] },
								{ content: ["independent request done"] },
								{ content: ["request after the withdrawal done"] },
							],
						});
						const requested: string[] = [];
						const contexts: string[] = [];
						const agent = new Agent({
							getApiKey: model => `${model.provider}-test-key`,
							initialState: {
								model: planning,
								systemPrompt: ["Test"],
								tools: prewalkTools,
								messages: [],
								thinkingLevel: Effort.High,
							},
							streamFn: (model, context, options) => {
								requested.push(`${model.provider}/${model.id}`);
								contexts.push(
									JSON.stringify(context.messages, (key, value) => (key === "duration" ? undefined : value)),
								);
								return mock.stream(model, context, options);
							},
						});
						const settings = Settings.isolated({
							"compaction.enabled": false,
							"prewalk.enabled": false,
							"prewalk.auto": "on",
							"retry.modelFallback": true,
							modelRoles: { judge: "typesafe/jev-1.14.0" },
						});
						settings.setModelRole("default", planningRoute);
						settings.setModelRole("smol", `${targetRoute}:low`);
						const session = new AgentSession({
							agent,
							sessionManager: manager,
							settings,
							modelRegistry,
							toolRegistry: new Map(prewalkTools.map(tool => [tool.name, tool])),
							thinkingLevel: Effort.High,
						});
						const notices: string[] = [];
						session.subscribe(event => {
							if (event.type === "notice" && event.source === "prewalk") notices.push(event.message);
						});
						try {
							// Task one plans on the planning model and hands off to the target at its first write.
							await session.prompt("trace the sync engine, then fix the stale cursor");
							expect(routeOf(session.model)).toBe(targetRoute);
							// A tagged follow-up queued behind an independent request returns to the planning model, and its
							// request is held at its key.
							const followUp = "start another planning task";
							const independent = "independent work before a follow-up";
							const entered = Promise.withResolvers<void>();
							const release = Promise.withResolvers<void>();
							const credentialsEntered = Promise.withResolvers<Model>();
							const credentials = Promise.withResolvers<string>();
							let holdCredentials = false;
							const removeGate = session.agent.addBeforeModelCall(async context => {
								const messages = JSON.stringify(context.messages);
								if (messages.includes(followUp)) holdCredentials = true;
								else if (messages.includes(independent)) {
									entered.resolve();
									await release.promise;
								}
							});
							session.agent.getApiKey = model => () => {
								if (!holdCredentials) return `${model.provider}-test-key`;
								credentialsEntered.resolve(model);
								return credentials.promise;
							};
							const tag = "bridge-msg-1";
							const running = session.agent.prompt(independent);
							try {
								await withTimeout(
									entered.promise,
									5_000,
									"the independent request did not reach its model gate",
								);
								expect(await sendSessionUserInput(session, followUp, { tag, deliverAs: "followUp" })).toEqual({
									handled: "prompt",
								});
								release.resolve();
								const drafted = await withTimeout(
									credentialsEntered.promise,
									5_000,
									"the follow-up did not reach its key",
								);
								expect(routeOf(drafted)).toBe(planningRoute);
								// Aborted before it is sent, and not withdrawn: the follow-up goes back to its queue.
								const aborting = session.abort({ reason: USER_INTERRUPT_LABEL });
								holdCredentials = false;
								credentials.reject(new DOMException("The run was aborted", "AbortError"));
								await aborting;
								await running;
								await session.waitForIdle();
							} finally {
								release.resolve();
								credentials.resolve(`${planning.provider}-test-key`);
								removeGate();
							}
							// The follow-up is back in its queue, and the session idles on the planning model it returned to.
							expect(session.isStreaming).toBe(false);
							expect(
								session.agent.peekFollowUpQueue().some(message => JSON.stringify(message).includes(followUp)),
							).toBe(true);
							expect(routeOf(session.requestedModel)).toBe(planningRoute);
							notices.length = 0;
							// While idle, the target starts cooling, and its chain reaches Claude, which cannot replay the
							// newest compaction.
							modelRegistry.suppressSelector(targetRoute, Date.now() + 60_000, "cooldown");
							cfgRetryFallbackChains.set(settings, {
								[chainKey === "the route" ? targetRoute : `${targetRoute}:low`]: [sonnetRoute],
							});
							const leafBefore = manager.getLeafId();
							const before = countersNow();
							const withdrawn = session
								.withdrawQueued([tag])
								.withdrawn.map(({ tag, state }) => ({ tag, state }));
							// The next run starts at once, while the restore can still be reading the history; a synthetic
							// session prompt starts no prewalk task.
							if (start === "a session prompt") {
								await session.prompt("an unrelated request after the withdrawal", { synthetic: true });
							} else {
								await session.agent.prompt("an unrelated request after the withdrawal");
							}
							await session.waitForIdle();
							const branch = manager.getLoadedBranch();
							runs.push({
								reads: readsSince(before),
								withdrawn,
								changes: branch
									.slice(branch.findIndex(entry => entry.id === leafBefore) + 1)
									.flatMap(entry => (entry.type === "model_change" ? [[entry.model, entry.role]] : [])),
								notices,
								requested: requested.at(-1),
								served: routeOf(session.model),
								view: contexts.at(-1) ?? "",
							});
						} finally {
							await session.dispose();
						}
					} finally {
						await manager.close();
						undo();
					}
				}
			} finally {
				authStorage.close();
			}
			const [partial, full] = runs as [(typeof runs)[number], (typeof runs)[number]];
			const fence = new SessionHistoryNotLoadedError(
				`read core.model-context (no compaction ${sonnet.id} can replay)`,
			);
			expect(full).toMatchObject({
				reads: FULL_READS,
				withdrawn: [{ tag: "bridge-msg-1", state: "queued" }],
				changes: [[targetRoute, PREWALK_MODEL_CHANGE_ROLE]],
				notices: [],
				requested: sonnetRoute,
				served: sonnetRoute,
			});
			expect(partial).toEqual({ ...full, reads: { loads: 1, fallbacks: { [fence.message]: 1 }, fences: 1 } });
		},
		120_000,
	);
});

/**
 * `run` with the context notes tool of the session `f`, once after a partial resume and once after a full one, ids and
 * clock fixed: the details of each call it makes, the history reads, and whether the history was loaded, the partial
 * run's first.
 */
async function onBothNotebooks(
	f: Fixture,
	run: (tool: ContextNotesTool) => Promise<ContextNotesToolDetails[]>,
): Promise<[Omit<Run, "compaction">, Omit<Run, "compaction">]> {
	const settings = Settings.isolated({ "compaction.experimentalContextManagement": true });
	const runs: Omit<Run, "compaction">[] = [];
	for (const [storage, full] of [
		[new FileSessionStorage(), false],
		[new FullReadStorage(), true],
	] as const) {
		await Bun.write(f.file, f.bytes);
		const undo = deterministic(REOPEN_IDS);
		const manager = await SessionManager.open(f.file, f.dir, storage, { suppressBreadcrumb: true });
		try {
			expect(manager.isHistoryLoaded()).toBe(full);
			const before = countersNow();
			const tool = ContextNotesTool.createIf({
				cwd: f.dir,
				hasUI: false,
				settings,
				getSessionFile: () => manager.getSessionFile() ?? null,
				getSessionId: () => manager.getSessionId(),
				getSessionSpawns: () => null,
				sessionManager: manager,
			});
			if (!tool) throw new Error("Expected the context notes tool");
			const details = await run(tool);
			runs.push({
				reads: readsSince(before),
				loaded: manager.isHistoryLoaded(),
				result: withMintedIdsNamed(details),
			});
		} finally {
			await manager.close();
			undo();
		}
	}
	return [runs[0]!, runs[1]!];
}

describe("context notes after a partial resume", () => {
	// If this regresses, the context notes tool in a resumed process walks the whole branch to read the notebook and
	// the leaf, meets the fence and fails, where a full open answers and saves.
	it("reads and replaces the notebook from the entries from the cut on, as after a full open", async () => {
		using dir = TempDir.createSync("@omp-resume-context-notes-");
		const f = await generate(dir.path(), {
			newest: "keeps",
			tail: manager =>
				manager.appendCustomEntry(CONTEXT_NOTES_ENTRY_TYPE, { version: 1, text: "notes after the cut" }),
		});
		const [partial, full] = await onBothNotebooks(f, async tool => {
			const read = await tool.execute("read", {});
			const saved = await tool.execute("write", { text: "notes the resumed process wrote" });
			const reread = await tool.execute("reread", {});
			return [read.details!, saved.details!, reread.details!];
		});
		expect(partial.reads).toEqual(NO_READS);
		expect(partial.loaded).toBe(false);
		expect(full.reads).toEqual(FULL_READS);
		expect(partial.result).toContain('"notes after the cut"');
		expect(partial.result).toContain('"notes the resumed process wrote"');
		expect(partial.result).toBe(full.result);
	}, 120_000);

	// If this regresses, the context notes tool in a resumed process answers that no notes are stored where the newest
	// revision lies before the cut, and the agent goes on without the notes a full open gives it.
	it("reads a notebook whose newest revision lies before the cut after reading the history once, as a full open does", async () => {
		using dir = TempDir.createSync("@omp-resume-context-notes-before-cut-");
		const f = await generate(dir.path(), {
			newest: "keeps",
			beforeCut: manager => {
				manager.appendCustomEntry(CONTEXT_NOTES_ENTRY_TYPE, { version: 1, text: "older notes" });
				manager.appendCustomEntry(CONTEXT_NOTES_ENTRY_TYPE, { version: 1, text: "notes before the cut" });
			},
		});
		const [partial, full] = await onBothNotebooks(f, async tool => [(await tool.execute("read", {})).details!]);
		expect(full.result).toContain('"notes before the cut"');
		expect(partial.result).toBe(full.result);
		expect(partial.reads).toEqual({
			loads: 1,
			fallbacks: { "read the context notes before the cut": 1 },
			fences: 0,
		});
		expect(full.reads).toEqual(FULL_READS);
	}, 120_000);
});

/**
 * A `TurnRecovery` over `manager` whose agent holds `messages`, idle until `streaming()` says otherwise, every message
 * already persisted and no stored entry known by id; `continued` collects each continuation it schedules.
 */
function recoveryOver(
	manager: SessionManager,
	messages: AgentMessage[],
	streaming: () => boolean,
	continued: unknown[],
): TurnRecovery {
	const host = {
		agent: {
			state: { messages },
			replaceMessages: (next: AgentMessage[]) => messages.splice(0, messages.length, ...next),
		},
		sessionManager: manager,
		isStreaming: streaming,
		isCompacting: () => false,
		waitForSessionMessagePersistence: () => Promise.resolve(),
		persistedAssistantEntryId: () => undefined,
		withBashBranchTransition: (operation: () => void) => operation(),
		scheduleAgentContinue: (options: unknown) => continued.push(options),
	} as unknown as TurnRecoveryHost;
	return new TurnRecovery(host, { deferFallbackChainValidation: true });
}

/** A failed reply the session never stored. */
function unstoredFailure(text: string): AssistantMessage {
	return { ...reply(text, "anthropic"), stopReason: "error", errorMessage: "stream failed" };
}

describe("turn recovery around a history read after a partial resume", () => {
	afterEach(() => vi.restoreAllMocks());

	// If this regresses, a run that claims the session while Retry reads the entries before the cut for the failed
	// turn's entry still sees Retry mark the turn, replace the live messages from its earlier snapshot and schedule a
	// continuation.
	it("ends a Retry with nothing written when a run claims the session during its history read", async () => {
		using dir = TempDir.createSync("@omp-resume-retry-busy-");
		const f = await generate(dir.path(), { newest: "keeps" });
		await Bun.write(f.file, f.bytes);
		const undo = deterministic(REOPEN_IDS);
		const manager = await SessionManager.open(f.file, f.dir, new FileSessionStorage(), { suppressBreadcrumb: true });
		try {
			expect(manager.isHistoryLoaded()).toBe(false);
			// Stamped as the stored messages are, so an entry before the cut may store it: Retry reads the history.
			const failed = unstoredFailure("a partial answer");
			const prompt = user("the last request");
			const messages: AgentMessage[] = [prompt, failed];
			let streaming = false;
			const load = SessionManager.prototype.loadHistory;
			vi.spyOn(SessionManager.prototype, "loadHistory").mockImplementation(function (
				this: SessionManager,
				reason?: string,
			) {
				streaming = true;
				return load.call(this, reason);
			});
			const continued: unknown[] = [];
			const retried = await recoveryOver(manager, messages, () => streaming, continued).retry();
			expect(manager.isHistoryLoaded()).toBe(true);
			expect(retried).toBe(false);
			expect(continued).toEqual([]);
			expect(messages).toEqual([prompt, failed]);
			expect(
				manager
					.getEntries()
					.some(entry => entry.type === "custom" && entry.customType === RETRY_REPLACED_TURN_ENTRY_TYPE),
			).toBe(false);
		} finally {
			await manager.close();
			undo();
		}
	}, 120_000);

	// If this regresses, after a compaction this process wrote, a turn the session never stored that is stamped before a
	// message between the open's cut and the new cut reads the whole session, though no entry before the open's cut is
	// stamped as late.
	it("drops an unstored turn after a compaction this process wrote without reading older history", async () => {
		using dir = TempDir.createSync("@omp-resume-unstored-after-compaction-");
		const f = await generate(dir.path(), { newest: "keeps" });
		await Bun.write(f.file, f.bytes);
		const undo = deterministic(REOPEN_IDS);
		const manager = await SessionManager.open(f.file, f.dir, new FileSessionStorage(), { suppressBreadcrumb: true });
		try {
			expect(manager.isHistoryLoaded()).toBe(false);
			setSystemTime(new Date(FIXED_NOW + 60_000));
			const failed = unstoredFailure("a turn that failed before any entry was written");
			// A message written later in the same turn, then a compaction kept from after it.
			setSystemTime(new Date(FIXED_NOW + 120_000));
			manager.appendMessage(user("a note written while the turn ran"));
			const kept = manager.appendCustomEntry("test.cut", { note: "after the note" });
			manager.appendCompaction("a summary written while the turn runs", undefined, kept, 1000);
			const before = countersNow();
			await recoveryOver(manager, [failed], () => false, []).dropPersistedAssistantTurn(failed);
			expect(readsSince(before)).toEqual(NO_READS);
			expect(manager.isHistoryLoaded()).toBe(false);
		} finally {
			await manager.close();
			undo();
		}
	}, 120_000);
});
