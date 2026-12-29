/**
 * Generated sessions for the check that a partial resume gives the model and each reader what a full resume gives:
 * every entry kind a resume reads, pi-envoy's and pi-legion's included, written through `SessionManager` on file
 * storage while Hindsight appends to its bank as Legion's pods run it (`append` mode, a retain every user turn, no
 * overlap), its claims and markers written by the head's own writer (`HindsightSessionState`, through the retain
 * harness's {@link Process}) against a {@link FakeBank}. Ids and the clock are fixed while a session is written under
 * {@link deterministic}.
 */
import { setSystemTime } from "bun:test";
import type { SessionReducer } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	appendDocumentId,
	HINDSIGHT_APPEND_PENDING_ENTRY_TYPE,
	type HindsightAppendPendingEntryData,
	persistAppendClaim,
} from "@oh-my-pi/pi-coding-agent/hindsight/append-entry";
import { computeBankScope, hindsightRecallScope } from "@oh-my-pi/pi-coding-agent/hindsight/bank";
import { hindsightRecordedServer } from "@oh-my-pi/pi-coding-agent/hindsight/client";
import type { HindsightConfig } from "@oh-my-pi/pi-coding-agent/hindsight/config";
import {
	fromCodes,
	HINDSIGHT_RETAIN_ENTRY_TYPE,
	retainedPosition,
	toCodes,
} from "@oh-my-pi/pi-coding-agent/hindsight/retain-entry";
import { MEMORY_RECALL_MESSAGE_TYPE, persistRecall } from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import {
	GOAL_MODE_CONTEXT_MESSAGE_TYPE,
	PLAN_MODE_CONTEXT_MESSAGE_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { isRecord } from "@oh-my-pi/pi-utils";
import { appendConfig, appendSettings, FakeBank, Process } from "../hindsight-retain-harness";
import { rolloverWriter } from "./composition-rollover";
import {
	ANTHROPIC_NATIVE_KEPT_NONE,
	appendEveryKind,
	appendRewoundCheckpoint,
	assistant,
	declareResumeExtensions,
	FIXED_NOW,
	FOLDED_CARD_TYPE,
	FullReadStorage,
	KiB,
	type NewestCompaction,
	OPENAI_NATIVE_COMPACTION,
	toolResult,
	usage,
	user,
} from "./resume-tail-fixture";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Origins a usage state keeps whole: its newest two buckets of 1,024 (`USAGE_ORIGIN_BUCKET`). */
const KEPT_USAGE_ORIGINS = 2 * 1024;
/** Refusals of one document a memory state keeps by id; the next one moves the oldest into its filter. */
const KEPT_REFUSALS = 16;

/** The Hindsight config of Legion's pods: `append` mode, a retain every user turn, no overlap turns. */
export function podHindsightConfig(): HindsightConfig {
	return appendConfig();
}

/** The settings an SDK session of a pod opens with under Hindsight, compaction and retries off as the tests run. */
export function podSettings() {
	return appendSettings({ "compaction.enabled": false, "retry.enabled": false });
}

/** The scope string a Hindsight state of `bankId` writes its markers and claims under (`#retainScope`). */
export function retainScopeOf(config: HindsightConfig, bankId: string): string {
	return JSON.stringify(["hindsight", hindsightRecordedServer(config), bankId, []]);
}

/** The custom type of an extension's keyed record, carried by a newest rule while its `until` lies ahead. */
export const KEYED_TYPE = "fixture.resume-same.keyed";
/** The tool whose results carry a count, which the extension's counter rebuilds its state from. */
export const COUNTER_TOOL = "resume_counter";

/** The counts the counter tool's own results carry, in path order: what the tool rebuilds at session start. */
export const counterReducer: SessionReducer<number[], number[]> = {
	id: "fixture.resume-same.counter",
	version: 1,
	scope: "path",
	retains: "the counts the counter tool's results carry",
	init: () => [],
	step(state, entry) {
		if (entry.type !== "message" || entry.message.role !== "toolResult" || entry.message.toolName !== COUNTER_TOOL)
			return;
		const details = entry.message.details;
		if (isRecord(details) && typeof details.count === "number") state.push(details.count);
	},
	read: state => [...state],
	validate: (state): state is number[] => Array.isArray(state) && state.every(count => typeof count === "number"),
};

/** The keyed records in force at `now` among `entries`: the newest of each key, while its `until` lies ahead. */
export function keyedInForce(entries: readonly SessionEntry[], now: number): Record<string, number> {
	const newest = new Map<string, number>();
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== KEYED_TYPE || !isRecord(entry.data)) continue;
		const { keys, until } = entry.data;
		if (!Array.isArray(keys) || typeof until !== "number") continue;
		for (const key of keys) if (typeof key === "string") newest.set(key, until);
	}
	return Object.fromEntries([...newest].filter(([, until]) => until > now).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** Declare the carry rules the generated sessions' extension records need, before any record is built or read. */
export function registerPodRules(): void {
	registerCarryRule(KEYED_TYPE, {
		rule: "newest",
		key: entry => {
			const data = entry.type === "custom" ? entry.data : undefined;
			if (!isRecord(data) || !Array.isArray(data.keys)) return [];
			return data.keys.filter((key): key is string => typeof key === "string");
		},
		untilField: "until",
	});
	registerCarryRule(FOLDED_CARD_TYPE, "none");
}

/** What {@link generatePodSession} wrote, for the readers' queries and the checks' counts. */
export interface PodSession {
	file: string;
	/** The newest compaction. */
	newest: string;
	/** The scope the pod's Hindsight state retains to, and the scope of the bank it moved from. */
	scope: string;
	oldScope: string;
	/** The append documents of the two scopes. */
	documents: { scope: string; documentId: string }[];
	/** The recall scopes the hidden recalls name, and every recalled text. */
	recallScopes: string[];
	recallTexts: string[];
	/**
	 * Roster blocks, Envoy events and card ids, workspace notices, vendor base exposures (oldest first), the Envoy
	 * session, vibe owners, date-and-cwd roots.
	 */
	rosterBlocks: string[];
	events: string[];
	cards: string[];
	workspaceNotices: string[];
	vendorExposures: Record<string, unknown>[];
	envoySession: string;
	vibeOwners: string[];
	dateCwdRoots: string[];
	/** The marker shape at the newest cut, by what the marker names. */
	heldShape: "user text" | "assistant text" | "assistant text before user text" | "marker after the cut";
	/** The time of the session's newest entry: an open reads at a later time, never before a record's build. */
	endedAt: number;
	/** The entry a small fork branches at: before the side calls, so it counts few usage origins. */
	forkPoint: string;
}

/** Tool calls of the `read` tool with results of about 3.7 KB each, until the file holds `bytes` more; returns the calls. */
function padCalls(manager: SessionManager, file: string, bytes: number, label: string): string[] {
	const storage = new FileSessionStorage();
	const until = storage.statSync(file).size + bytes;
	const calls: string[] = [];
	for (let n = 0; storage.statSync(file).size < until; n++) {
		const id = `call-${label}-${n}`;
		calls.push(
			manager.appendMessage({
				...assistant("", "anthropic"),
				content: [{ type: "toolCall", id, name: "read", arguments: { path: `src/${label}-${n % 40}.ts` } }],
				stopReason: "toolUse",
			}),
		);
		manager.appendMessage({
			...toolResult("read", undefined),
			toolCallId: id,
			content: [{ type: "text", text: `${label} ${n} `.repeat(400).slice(0, 3700) }],
		});
	}
	return calls;
}

/** A reply that calls a tool and says nothing: a newest message without text. */
function silentCall(manager: SessionManager, id: string): string {
	return manager.appendMessage({
		...assistant("", "anthropic"),
		content: [{ type: "toolCall", id, name: "bash", arguments: { command: "make" } }],
		stopReason: "toolUse",
	});
}

/**
 * The marker a `last-turn` retain of a build from before retains wrote their window first appended once the bank
 * answered: the scope and the entry it sent through, with no pending record behind it. Sessions those builds wrote
 * hold them, and only the per-role hold of the newest messages with text keeps the entry it names where a newer
 * message has no text or a newer user message has text.
 */
function olderBuildRetain(manager: SessionManager, scope: string, lastEntryId: string): void {
	manager.appendCustomEntry(HINDSIGHT_RETAIN_ENTRY_TYPE, { version: 1, scope, lastEntryId });
}

/** `count` side calls' usage rows, each its own origin; returns their ids. */
function sideCalls(manager: SessionManager, count: number, purpose = "side"): string[] {
	const ids: string[] = [];
	for (let n = 0; n < count; n++) {
		const id = manager.appendModelUsage(
			{
				purpose,
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-side",
				usage: usage(3, 0.125),
				stopReason: "stop",
			},
			{ sessionId: manager.getSessionId(), parentId: manager.getLeafId() },
		);
		if (id) ids.push(id);
	}
	return ids;
}

/** The counter tool's call and its result carrying `count`. */
function counterCall(manager: SessionManager, count: number): void {
	const id = `call-counter-${count}`;
	manager.appendMessage({
		...assistant("", "anthropic"),
		content: [{ type: "toolCall", id, name: COUNTER_TOOL, arguments: {} }],
		stopReason: "toolUse",
	});
	manager.appendMessage({ ...toolResult(COUNTER_TOOL, { count }), toolCallId: id });
}

/**
 * The core readers' own kinds the every-kind rounds do not write: cooldowns, prompts and their holds, tool definitions,
 * rosters, Vibe, date and cwd, image drops, autoresearch control and plan and goal mode notes.
 */
function appendCoreKinds(manager: SessionManager, round: number, written: PodSession): void {
	manager.appendCustomEntry("model-cooldown", {
		route: `anthropic/r${round}`,
		untilMs: Date.now() + (round % 2 ? -HOUR : 30 * DAY),
		cause: "rate",
	});
	const digest = `prompt-${round % 2}`;
	manager.appendCustomEntry("system-prompt", { digest, blocks: [`prompt ${round}`] });
	manager.appendCustomEntry("system-prompt-digest", digest);
	// A hold of the prompt each round, one told in full, with a setting it names; the third round ends the other
	// digest's hold.
	manager.appendCustomEntry("system-prompt-hold", {
		digest,
		since: FIXED_NOW + round,
		...(round === 2 && { toldInFull: true }),
	});
	manager.appendCustomEntry("system-prompt-held-settings", {
		digest,
		hold: `hold-${round % 2}`,
		settings: [{ id: `setting-${round}`, value: round }],
	});
	if (round === 3) manager.appendCustomEntry("system-prompt-hold-end", { digest: "prompt-0" });
	// Tool definitions the branch stores: one name defined again each other round.
	manager.appendCustomEntry("tool-definitions", [
		{
			name: `stored-tool-${round % 2}`,
			description: `stored in round ${round}`,
			parameters: { type: "object", properties: {} },
		},
	]);
	manager.appendCustomEntry("provider-image-drop", {
		version: 1,
		turn: `user#${round % 2}`,
		budget: 8,
		dropped: [`image-${round}`],
	});
	manager.appendCustomEntry(
		"autoresearch-control",
		round === 1 ? { mode: "on", goal: "the first goal" } : { mode: round === 2 ? "off" : "clear" },
	);
	manager.appendCustomMessageEntry(
		round % 2 ? PLAN_MODE_CONTEXT_MESSAGE_TYPE : GOAL_MODE_CONTEXT_MESSAGE_TYPE,
		`mode note ${round}`,
		false,
	);
	for (let n = 0; n < 3; n++) {
		const block = `roster-block-${round}-${n}`;
		written.rosterBlocks.push(block);
		manager.appendCustomEntry("subagent-irc-roster", {
			block,
			roster: {
				peers: [{ id: `peer-${round}-${n}`, displayName: `Peer ${n}`, kind: "subagent", status: "running" }],
				parkedCount: n,
				omittedCount: 0,
			},
		});
	}
	const parentSessionId = manager.getSessionId();
	for (const ownerId of written.vibeOwners) {
		const id = `vibe-${round}-${ownerId}`;
		const named = { version: 1, id, ownerId, parentSessionId };
		manager.appendCustomEntry("vibe-session-lifecycle", {
			...named,
			action: "spawn",
			cli: "good",
			agent: "task",
			childSessionFile: `${id}.jsonl`,
			createdAt: Date.now(),
		});
		manager.appendCustomEntry("vibe-session-lifecycle", { ...named, action: "turn-started", turn: 1 });
		manager.appendCustomEntry("vibe-session-lifecycle", { ...named, action: "turn-settled", turn: 1 });
		if (round % 2)
			manager.appendCustomEntry("vibe-session-lifecycle", { ...named, action: "tombstone", reason: "mode-exit" });
	}
	// Round 1 places each conversation's reminder on its first turn, keyed by the conversation and with its digest.
	for (const conversation of written.dateCwdRoots) {
		manager.appendCustomEntry("date-cwd-reminder", {
			conversation,
			turn: round === 1 ? conversation : `user#${round}`,
			reminder: `Current date: 2026-11-0${1 + (round % 5)}. Working directory: /work.`,
			placement: round % 2 ? "prefix" : "control",
			...(round === 1 && { firstTurn: `digest-${conversation}` }),
		});
	}
}

/** One entry of each pi-envoy and pi-legion kind a Legion pod writes, `round` in their values. */
function appendPluginKinds(manager: SessionManager, round: number, written: PodSession): void {
	const session = written.envoySession;
	const at = Date.now();
	const event = `evt-${round}`;
	const card = `card-${round}`;
	written.events.push(event);
	written.cards.push(card);
	if (round === 1) {
		manager.appendCustomEntry("legion-managed-session", { session_id: session });
		manager.appendCustomEntry("envoy-role-claim", {
			role: "implementer",
			session_id: session,
			client_instance_id: "pod-process",
		});
	}
	manager.appendCustomMessageEntry("envoy-message", `envoy:\n  id: ${event}\n---\ncard ${round}`, true, {
		event_id: event,
		envoyCard: card,
	});
	manager.appendCustomEntry("envoy-card-delivered", { event_id: event, at });
	manager.appendCustomEntry("envoy-card-delivered", { event_id: event, at, clock_offset: 250 * round });
	manager.appendCustomEntry("envoy-replay-delivered", { event_id: event, at });
	manager.appendCustomEntry("envoy-consumer-state", {
		session_id: session,
		resume: { stream_id: "stream-pod", seq: round },
		follows: { [`notifications.issue.POD-${round}.>`]: at },
	});
	manager.appendCustomEntry("envoy-replay-state", { topics: [`notifications.issue.POD-${round}.>`], unfollowed: [] });
	manager.appendCustomEntry("envoy-replay-notice", {
		id: `notice-${round}`,
		content: "The Envoy stream was recreated.",
	});
	if (round > 1) manager.appendCustomEntry("envoy-replay-notice", { id: `notice-${round - 1}`, handed: true });
	const message = `msg-${round}`;
	manager.appendCustomEntry("envoy-dispatch-handled-attempt", { message_id: message, attempt: 1 });
	const address = { session_id: session, message_id: `command-${round}`, attempt: 1 };
	manager.appendCustomEntry("envoy-dispatch-command-receipt", {
		...address,
		state: "pending",
		mode: "steer",
		body: "/status",
		confirmed_at_ms: at,
	});
	manager.appendCustomEntry("envoy-dispatch-command-receipt", { ...address, state: "spent" });
	const request = manager.appendMessage(user(`dispatch message ${round}`));
	manager.appendCustomEntry("envoy-user-turn-origin", { message_entry_id: request, origin: "dispatch" });
	manager.appendCustomEntry("envoy-dispatch-message-taken", {
		session_id: session,
		message_id: message,
		message_key: `user@${at}`,
	});
	manager.appendMessage(assistant(`handled dispatch message ${round}`, "anthropic"));
	manager.appendCustomEntry("envoy-answers-sent", {
		after: `user@${at}`,
		blocks: [
			`[Dispatch: what people wrote to this session in the last 72 hours, newest first, word for word. Reference, not a new request.]\n\n1 items`,
		],
		words: [
			JSON.stringify([
				"message",
				`item-${round}`,
				"a person",
				new Date(at).toISOString(),
				null,
				null,
				null,
				`words ${round}`,
				"own",
			]),
		],
		taken_rule: true,
		snapshot: {
			items: [
				{
					kind: "message",
					id: `target-${round}`,
					at: new Date(at).toISOString(),
					author: { kind: "person", id: "person-1", name: "Ada" },
					href: `https://dispatch.test/messages/target-${round}`,
					owner: null,
					ref: null,
					relation: "direct",
					targeted: true,
					text: `message ${round}`,
				},
			],
			options: { now: at },
			shown: [],
		},
	});
	manager.appendCustomEntry("legion-controller-records-reread", {
		after: `user@${at}`,
		text: `Legion runtime: your job and your open records\n\nopen records at round ${round}`,
		readAt: new Date(at).toISOString(),
	});
	const notice = `workspace-${round}`;
	written.workspaceNotices.push(notice);
	manager.appendCustomMessageEntry(
		"legion-workspace-recreated",
		"The workspace was recreated from its branch.",
		true,
		{ id: notice },
	);
	manager.appendCustomEntry("legion-phase-stall", {
		state: "waiting",
		count: round,
		reported: false,
		lastMessage: `waiting ${round}`,
	});
	manager.appendCustomMessageEntry("legion-phase-reminder", `The current phase still owes work (${round}).`, true);
	manager.appendCustomEntry("legion-stall-watch", { call: `call-${round}`, state: "told", at });
	// A vendor base exposure, another each round, then the record of a Task child whose lineage is lost, which is none.
	const exposure = {
		v: 1,
		live: {
			experiment: "vendor-base",
			arm: "vendor",
			issueKey: "POD-1",
			status: "failed",
			detail: `Error: the vendor base module threw in round ${round}`,
			surface: "system_prompt",
			transform: "vendor-base",
		},
	};
	written.vendorExposures.push(exposure);
	manager.appendCustomEntry("experiments", exposure);
	manager.appendCustomEntry("experiments", {
		v: 1,
		live: { issueKey: null, ancestry: "unverified", rootSessionId: `ses_root_${round}` },
	});
	manager.appendCustomEntry("envoy-stream-branch", { id: `branch-${round}` });
	manager.appendCustomEntry("envoy-dispatch-first", { content: `dispatch first ${round}` });
	manager.appendCustomEntry("envoy-runtime-context", { kind: "model", text: `runtime context ${round}`, at });
	manager.appendCustomEntry("envoy-stop-withdrawn", { turnId: `turn-${round}`, messageIds: [message], at });
	// Stale-ask ledgers of the session and of another, then an entry their reader refuses: its `prompted` is a list.
	const stamp = new Date(at).toISOString();
	manager.appendCustomEntry("envoy-stale-asks-prompted", {
		session_id: session,
		prompted: { [`ask-${round}`]: stamp },
	});
	manager.appendCustomEntry("envoy-stale-asks-prompted", {
		session_id: "other",
		prompted: { [`ask-other-${round}`]: stamp },
	});
	manager.appendCustomEntry("envoy-stale-asks-prompted", { session_id: session, prompted: [`ask-${round}`] });
	manager.appendCustomMessageEntry("dispatch-ask-reminder", "An ask is still open.", false);
	// The first task's reflection, which pi-legion records once a session.
	if (round === 1) {
		const reflection = JSON.stringify({ memoryReflection: "what the bank knows of the task" });
		manager.appendCustomMessageEntry("legion-first-reflection", reflection, false, { status: "ok" });
	}
	// The to-do list, open in round 1 and all ended in round 3. Round 2 comes after a person cleared the list, which a
	// resume must restore empty.
	if (round === 2) return;
	const tasks = [
		{ content: `read ${round}`, status: "completed" },
		{ content: `drop ${round}`, status: "abandoned" },
		round === 1
			? { content: "build 1", status: "blocked", blocker: "the review" }
			: { content: `build ${round}`, status: "completed" },
	];
	manager.appendMessage(toolResult("todo", { op: "init", phases: [{ name: `work ${round}`, tasks }] }));
}

/** Hidden recalls of both scopes, as the memory backend writes a recall it delivers hidden. */
function hiddenRecalls(manager: SessionManager, written: PodSession, round: number): void {
	for (const scope of written.recallScopes) {
		const text = `recall ${round} of ${scope.length % 7}`;
		written.recallTexts.push(text);
		persistRecall(manager, scope, { text, memories: [] });
		manager.appendCustomMessageEntry(MEMORY_RECALL_MESSAGE_TYPE, text, false);
	}
}

/** The claim of `scope` whose operation is `operation`: its data, without the window the first send carried. */
function claimOf(manager: SessionManager, scope: string, operation: string): HindsightAppendPendingEntryData {
	for (const entry of manager.getEntries()) {
		if (entry.type !== "custom" || entry.customType !== HINDSIGHT_APPEND_PENDING_ENTRY_TYPE) continue;
		const data = entry.data as HindsightAppendPendingEntryData;
		if (fromCodes(data.scopeCodes) !== scope || fromCodes(data.operationCodes) !== operation) continue;
		const { firstEntryCodes: _window, ...claim } = data;
		return claim;
	}
	throw new Error(`no claim of ${operation} in ${scope}`);
}

/** The operations of `scope`'s claims, oldest first. */
function claimedOperations(manager: SessionManager, scope: string): string[] {
	return manager.getEntries().flatMap(entry => {
		if (entry.type !== "custom" || entry.customType !== HINDSIGHT_APPEND_PENDING_ENTRY_TYPE) return [];
		const data = entry.data as HindsightAppendPendingEntryData;
		return fromCodes(data.scopeCodes) === scope ? [fromCodes(data.operationCodes)] : [];
	});
}

/**
 * The claim of `operation` written again, as a process that lost track of its claim leaves one: the scope's
 * unfinished record, which the next retain sends again (`#finishUnfinished`) and settles with a marker of its own
 * operation. Its operation has left the refusals a memory state keeps, so every fold marks it unsure.
 */
function repeatClaim(manager: SessionManager, scope: string, operation: string): void {
	const entries = manager.getEntries();
	const position = retainedPosition(entries, scope);
	if (position.index === -1) throw new Error(`no position in ${scope}`);
	persistAppendClaim(manager, {
		...claimOf(manager, scope, operation),
		lastEntryCodes: toCodes(entries[position.index]!.id),
		sourceTime: Date.now(),
	});
}

/**
 * A session of about 3 MB at a new file under `dir`, written under {@link deterministic}: every entry kind a resume
 * reads, a side branch, two compactions (the newest of the shape `newest` names), a cleared to-do, credential pins of
 * two providers, hidden recalls of two scopes, a keyed record a newer one ended, an unreadable transfer marker after a
 * valid one, the counter tool's results, side calls right before the newest compaction's first kept entry, the
 * pi-envoy and pi-legion kinds, and a copy of a usage origin evicted before it, before the newest cut, and with
 * `copyAfterCut` another after it. Hindsight appends after each user turn as the pods run it; the bank refuses 18 claims of one document, then a
 * claim of a refused operation the state no longer keeps is sent again and refused (a pending doubtful claim its own
 * marker settles), another is sent again and accepted (an accepted doubt) and a later union clears it; a bank the
 * session moved from keeps an accepted doubt that no later union clears. The newest cut follows an older build's
 * last-turn marker of the scope, with no pending record behind it, that names an entry before the cut while the newest
 * message has no text, or a newer user message has text; or (`keeps-none-ended`) the compaction is written while the
 * pod's retain is in flight, so its marker lies after the cut. With `rollover` (a `keeps` session), the newest compaction
 * is the one the product's rollover writer writes under `compaction.experimentalContextManagement`, after a request over
 * the 16 KiB a record keeps of a rollover request whole.
 */
export async function generatePodSession(
	dir: string,
	newest: NewestCompaction,
	options: { copyAfterCut?: boolean; rollover?: boolean } = {},
): Promise<PodSession> {
	await declareResumeExtensions(dir);
	const config = podHindsightConfig();
	const bankId = computeBankScope(config, dir).bankId;
	const oldBankId = `${bankId}-before-move`;
	const manager = SessionManager.create(dir, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
	const bank = new FakeBank();
	const pod = new Process(manager, bank, config, { bankId, settings: podSettings() });
	const moved = new Process(manager, bank, config, { bankId: oldBankId, settings: podSettings() });
	const scope = retainScopeOf(config, bankId);
	const oldScope = retainScopeOf(config, oldBankId);
	const written: PodSession = {
		file: "",
		newest: "",
		scope,
		oldScope,
		documents: [],
		recallScopes: [hindsightRecallScope(config, { bankId }), hindsightRecallScope(config, { bankId: oldBankId })],
		recallTexts: [],
		rosterBlocks: [],
		events: [],
		cards: [],
		workspaceNotices: [],
		vendorExposures: [],
		envoySession: "",
		vibeOwners: ["main", "planner"],
		dateCwdRoots: ["conversation-0", "conversation-1"],
		heldShape: "marker after the cut",
		forkPoint: "",
		endedAt: 0,
	};
	const turn = async (text: string, omp = pod) => {
		manager.appendMessage(user(text));
		manager.appendMessage(assistant(`reply to ${text}`, "anthropic"));
		await omp.endTurn();
	};
	manager.appendSessionInit({ systemPrompt: ["system"], task: "task", tools: ["read"] });
	// Only the explicit default selects Sonnet; the replies infer Opus and the ephemeral fallback is ignored, so a
	// resume that dropped the model reducer's stored state would send its first request to another model.
	manager.appendModelChange("anthropic/claude-sonnet-4-6");
	manager.appendModelChange("anthropic/claude-opus-5-5", "smol");
	manager.appendModelChange("anthropic/claude-opus-5-5", "fallback");
	manager.appendCredentialPin("openai", "openai-pin");
	await manager.ensureOnDisk();
	const file = manager.getSessionFile()!;
	written.file = file;
	written.envoySession = manager.getSessionId();
	written.documents = [
		{ scope, documentId: appendDocumentId(manager.getSessionId(), scope) },
		{ scope: oldScope, documentId: appendDocumentId(manager.getSessionId(), oldScope) },
	];
	await manager.setSessionName("Generated", "user");
	const olderRequest = appendEveryKind(manager, 1);
	const counted = manager.getEntries().find(entry => entry.type === "message" && entry.message.role === "assistant")!;
	await pod.endTurn();
	const tip = manager.getLeafId()!;
	// A side branch, left; its reply is copied onto the main branch, so a fork of the main branch holds the copy alone.
	manager.branch(olderRequest);
	appendEveryKind(manager, 2);
	const offBranch = manager
		.getEntries()
		.findLast(entry => entry.type === "message" && entry.message.role === "assistant")!;
	manager.branch(tip);
	manager.appendEntryCopies([offBranch]);
	manager.appendCredentialPin("anthropic", "anthropic-pin");
	manager.appendMessage(assistant("pinned", "anthropic"));
	appendCoreKinds(manager, 1, written);
	appendPluginKinds(manager, 1, written);
	await pod.endTurn();
	hiddenRecalls(manager, written, 1);
	manager.appendCustomEntry(KEYED_TYPE, { keys: ["alpha"], until: FIXED_NOW + 30 * DAY });
	manager.appendCustomEntry(KEYED_TYPE, { keys: ["beta", "gamma"], until: FIXED_NOW + 30 * DAY });
	manager.appendCustomMessageEntry("session-transfer", "arrived", false, {
		kind: "arrived",
		fromCwd: "/old/cwd",
		cwd: dir,
	});
	counterCall(manager, 1);
	counterCall(manager, 2);

	// The bank the session moved from: 17 refused claims, a claim of the first refused operation sent again and
	// accepted, then a claim whose send fails and stays unfinished, so no later union ends the accepted doubt.
	bank.refuseStatus = request => (request.bankId === oldBankId ? 422 : undefined);
	for (let n = 0; n < KEPT_REFUSALS + 1; n++) await turn(`refused before the move ${n}`, moved);
	bank.refuseStatus = undefined;
	const movedFirst = claimedOperations(manager, oldScope)[0]!;
	repeatClaim(manager, oldScope, movedFirst);
	bank.onRequest = request => {
		if (request.bankId === oldBankId && request.operationId !== movedFirst) throw new Error("bank unavailable");
	};
	await turn("accepted again before the move", moved);
	bank.onRequest = undefined;

	// The pod's scope: 18 refused claims, so the first two refused operations leave the kept refusals. The first is
	// sent again and refused: a pending doubtful claim that a marker of its own operation settles. The second is sent
	// again and accepted, and the claim after it is accepted with a union over it: an accepted doubt a later union ends.
	bank.refuseStatus = request => (request.bankId === bankId ? 422 : undefined);
	const acceptedBefore = claimedOperations(manager, scope).length;
	for (let n = 0; n < KEPT_REFUSALS + 2; n++) await turn(`refused ${n}`);
	const [first, second] = claimedOperations(manager, scope).slice(acceptedBefore);
	repeatClaim(manager, scope, first!);
	bank.refuseStatus = request => (request.operationId === first ? 422 : undefined);
	await turn("refused again");
	bank.refuseStatus = undefined;
	repeatClaim(manager, scope, second!);
	await turn("accepted again");
	written.forkPoint = manager.getLeafId()!;

	// Usage origins past the two buckets a state keeps, so the earliest leave it.
	sideCalls(manager, KEPT_USAGE_ORIGINS + 1100);
	await turn("after the side calls");
	padCalls(manager, file, 600 * KiB, "older");
	const padded = padCalls(manager, file, 300 * KiB, "summarized");
	manager.appendCompaction("summary one", undefined, padded.at(-20)!, 1000);
	appendEveryKind(manager, 3);
	await pod.endTurn();
	// A to-do cleared by the user: a resume restores an empty list.
	manager.appendCustomEntry("user_todo_edit", { phases: [] });
	// The card reducer keeps both numbers apart from the core history; the first card's later time also puts a
	// timestamp backwards between entries.
	setSystemTime(new Date(Date.now() + HOUR));
	manager.appendCustomMessageEntry(FOLDED_CARD_TYPE, "card one", true, { n: 1 });
	setSystemTime(new Date(Date.now() - HOUR));
	manager.appendCustomMessageEntry(FOLDED_CARD_TYPE, "card two", true, { n: 2 });
	appendCoreKinds(manager, 2, written);
	appendPluginKinds(manager, 2, written);
	await pod.endTurn();
	hiddenRecalls(manager, written, 2);
	// The newest record of key alpha ends it; beta and gamma stay in force.
	manager.appendCustomEntry(KEYED_TYPE, { keys: ["alpha"], until: Date.now() - 1 });
	// A transfer marker of a newer build's form, which this build cannot read: the valid one before it still answers.
	manager.appendCustomMessageEntry("session-transfer", "arrived", false, {
		kind: "arrived",
		from: "newer build field",
	});
	counterCall(manager, 3);
	// A copy of a reply counted before the side calls evicted its origin: before the newest cut.
	manager.appendEntryCopies([counted]);
	padCalls(manager, file, 300 * KiB, "kept");
	await turn("before the newest compaction");

	let newestId: string;
	if (newest === "keeps" || newest === "unreplayable") {
		// The reply with text is followed by a call without text and its result, which an older build's last-turn retain
		// names it after; then side calls, right before the newest compaction's first kept entry, another call.
		// Under `rollover`, a request over the 16 KiB a bound keeps of a rollover request whole.
		manager.appendMessage(user(`the request before the cut${options.rollover ? ` ${"r".repeat(20 * KiB)}` : ""}`));
		const answer = manager.appendMessage(assistant("the answer before the cut", "anthropic"));
		silentCall(manager, "call-after-answer");
		manager.appendMessage({ ...toolResult("bash", undefined), toolCallId: "call-after-answer" });
		olderBuildRetain(manager, scope, answer);
		sideCalls(manager, 3, "title");
		const firstKept = silentCall(manager, "call-before-cut");
		manager.appendMessage({ ...toolResult("bash", undefined), toolCallId: "call-before-cut" });
		written.heldShape = "assistant text";
		if (options.rollover) {
			// The product's writer under `compaction.experimentalContextManagement` picks its own cut.
			const writer = await rolloverWriter();
			try {
				const rollover = await writer.write(manager);
				if (!rollover) throw new Error("The rollover writer wrote no compaction");
				newestId = rollover.id;
			} finally {
				writer.close();
			}
		} else {
			newestId = manager.appendCompaction("summary two", undefined, firstKept, 1000, {
				preserveData: newest === "unreplayable" ? OPENAI_NATIVE_COMPACTION : undefined,
			});
		}
		appendEveryKind(manager, 4);
		appendCoreKinds(manager, 3, written);
		appendPluginKinds(manager, 3, written);
		hiddenRecalls(manager, written, 3);
		counterCall(manager, 4);
		appendRewoundCheckpoint(manager);
		manager.appendMessage(user("the last request"));
		manager.appendMessage(assistant("the last answer", "anthropic"));
	} else if (newest === "replay-through") {
		appendRewoundCheckpoint(manager);
		manager.appendMessage(user("the last request"));
		const answer = manager.appendMessage(assistant("the answer before the native summary", "anthropic"));
		// A newer request with text arrives; an older build's last-turn retain names the reply before it.
		manager.appendMessage(user("a newer request"));
		olderBuildRetain(manager, scope, answer);
		written.heldShape = "assistant text before user text";
		sideCalls(manager, 3, "title");
		const through = manager.appendMessage(assistant("the answer the native summary covers", "anthropic"));
		manager.appendMessage(user("a request appended while the compaction ran"));
		manager.appendMessage(assistant("an answer the native summary does not cover", "anthropic"));
		newestId = manager.appendCompaction("native summary", undefined, "", 1000, {
			providerReplayThroughEntryId: through,
			preserveData: ANTHROPIC_NATIVE_KEPT_NONE,
		});
	} else {
		appendEveryKind(manager, 4);
		await pod.endTurn();
		appendRewoundCheckpoint(manager);
		const request = manager.appendMessage(user("the last request"));
		let compaction = "";
		if (newest === "keeps-none-cut-off") {
			// The turn is cut off after a call without text and its result; an older build's last-turn retain names
			// the request.
			silentCall(manager, "call-make");
			manager.appendMessage({ ...toolResult("bash", undefined), toolCallId: "call-make" });
			olderBuildRetain(manager, scope, request);
			written.heldShape = "user text";
			sideCalls(manager, 3, "title");
			compaction = manager.appendCompaction("native summary", undefined, "", 1000, {
				preserveData: ANTHROPIC_NATIVE_KEPT_NONE,
			});
		} else {
			manager.appendMessage(assistant("the last answer", "anthropic"));
			// An auto-compaction that summarized every message, written while the retain was in flight: its marker
			// lies after the cut and names the answer before it.
			bank.onRequest = () => {
				bank.onRequest = undefined;
				sideCalls(manager, 3, "title");
				compaction = manager.appendCompaction("native summary", undefined, "", 1000, {
					preserveData: ANTHROPIC_NATIVE_KEPT_NONE,
				});
			};
			await pod.endTurn();
			written.heldShape = "marker after the cut";
		}
		newestId = compaction;
		// Then the pod stopped the process.
		manager.appendCustomEntry("session_exit", {
			reason: "SIGTERM",
			kind: "signal",
			recordedAt: new Date(Date.now()).toISOString(),
		});
	}
	if (options.copyAfterCut) {
		// After the cut: a copy of a side call whose origin left the kept buckets long before. A partial open reads
		// every entry for it at its first usage read.
		manager.appendEntryCopies([manager.getEntries().find(entry => entry.type === "model_usage")!]);
	}
	// A card after the cut, earlier than the card before it: a reader of branch time must see the later pre-cut time.
	manager.appendCustomMessageEntry("relay-message", "a card after the cut", true, { event_id: "after-cut" });
	written.newest = newestId;
	written.endedAt = Date.now();
	pod.state.dispose();
	moved.state.dispose();
	await manager.flush();
	await manager.close();
	return written;
}

/**
 * A fork of `session`'s main branch at its leaf (`createBranchedSession`), at a new file: it holds the copy of the side
 * branch's reply without its original, compacted, then copies, after its cut, of that reply, of the copy, and of a side
 * call another session made, none an origin the fork's newest two usage buckets hold.
 */
export async function forkPodSession(dir: string, session: PodSession): Promise<PodSession> {
	const manager = await SessionManager.open(session.file, dir, new FullReadStorage(), { suppressBreadcrumb: true });
	const original = manager
		.getEntries()
		.find(entry => entry.copyOf !== undefined && entry.type === "message" && entry.message.role === "assistant")!;
	const offBranch = manager.getEntry(original.copyOf!)!;
	const foreign = {
		...manager.getEntries().find(entry => entry.type === "model_usage")!,
		id: "f00dcafe",
	} as SessionEntry;
	const file = manager.createBranchedSession(manager.getLeafId()!)!;
	const fork = manager.getEntries();
	const kept = fork.findLast(entry => entry.type === "message" && entry.message.role === "user")!;
	const compaction = manager.appendCompaction("fork summary", undefined, kept.id, 1000);
	manager.appendMessage(user("the fork's request"));
	manager.appendMessage(assistant("the fork's answer", "anthropic"));
	manager.appendEntryCopies([original, offBranch, foreign]);
	await manager.flush();
	await manager.close();
	return { ...session, file, newest: compaction, envoySession: manager.getSessionId(), endedAt: Date.now() };
}

/**
 * A fork of `session` at its entry before the side calls (`createBranchedSession`), at a new file of fewer than 2,048
 * usage origins, so no record of it drops one: grown with tool calls, compacted, then copies in that compaction's kept
 * tail of a side call and a reply the fork never held (the original session made them after the fork's point), a
 * second compaction whose record folds those copies, and after its cut copies of two more origins it never counted.
 */
export async function smallForkPodSession(dir: string, session: PodSession): Promise<PodSession> {
	const manager = await SessionManager.open(session.file, dir, new FullReadStorage(), { suppressBreadcrumb: true });
	const all = manager.getEntries();
	const after = all.slice(all.findIndex(entry => entry.id === session.forkPoint) + 1);
	const rows = after.filter(entry => entry.type === "model_usage");
	const replies = after.filter(entry => entry.type === "message" && entry.message.role === "assistant");
	const file = manager.createBranchedSession(session.forkPoint)!;
	const grown = padCalls(manager, file, 1200 * KiB, "fork");
	manager.appendCompaction("small fork summary", undefined, grown.at(-10)!, 1000);
	manager.appendEntryCopies([rows[0]!, replies[0]!]);
	manager.appendMessage(user("the small fork's request"));
	manager.appendMessage(assistant("the small fork's answer", "anthropic"));
	const kept = padCalls(manager, file, 40 * KiB, "fork-kept");
	const compaction = manager.appendCompaction("small fork summary two", undefined, kept.at(-3)!, 1000);
	manager.appendEntryCopies([rows[1]!, replies[1]!]);
	// The fork holds round 1's checkpoint: rewound, as a resume of a pending one runs its rewind reminder forever.
	appendRewoundCheckpoint(manager);
	manager.appendMessage(user("the small fork's last request"));
	manager.appendMessage(assistant("the small fork's last answer", "anthropic"));
	await manager.flush();
	await manager.close();
	return { ...session, file, newest: compaction, envoySession: manager.getSessionId(), endedAt: Date.now() };
}
