import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { compactionKeptStart } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { stringifyDeepJson } from "@oh-my-pi/pi-utils";
import { Settings } from "../../../src/config/settings";
import { loadExtensions } from "../../../src/extensibility/extensions/loader";
import { carryKindRuleOf, carryOf, carryRulesDigest, registerCarryRule } from "../../../src/session/cold-entry-policy";
import { RESUME_RECORD_MAX_BYTES, readResumeIdSet, readResumeRecord } from "../../../src/session/resume-record";
import type { CompactionEntry, SessionEntry } from "../../../src/session/session-entries";
import { SessionManager } from "../../../src/session/session-manager";
import {
	foldSessionReducer,
	readSessionReducer,
	type AnySessionReducer,
	type SessionReducer,
	sessionReducerIdentities,
	sessionReducersDigest,
} from "../../../src/session/session-reducers";
import { keptTodoTasks } from "../plugin-states";
import type { ReplayGeneratedSizeReceipt, ReplayTreeIdentity } from "./contracts";
import {
	isReplayControl,
	REPLAY_CONTROLS,
	type ReplayControlName,
	type ReplayControlSpec,
	replayTreeIdentity,
} from "./controls";

const HOUR = 3_600_000;
const START = Date.parse("2026-12-01T00:00:00.000Z");
const MESSAGE = "envoy-message";
const WORDS = [
	"Keep the current role, command receipts and original answer blocks when the session resumes.",
	"A transport acknowledgement does not authorize a command. Keep the addressed session and attempt together.",
	"The recorded delivery time belongs to the card, and replay does not replace it with the restart time.",
	"Only the newest answers list is current. Preserve the earlier list exactly where the request first sent it.",
	"A handed notice stays handed after restart. A held notice keeps its first text until it is handed.",
	"Use a disposable session store and count the encoded reducer states and the complete entry identifier set.",
].join(" ");
/**
 * The session reducers pi-envoy and pi-legion register, in the order they declare them: `envoySessionReducers`
 * (packages/pi-envoy/src/session-reducers.ts, declared in extensions/envoy.ts), then `legionSessionReducers`
 * (packages/pi-legion/src/session-reducers.ts, declared in extensions/legion.ts).
 */
export const PLUGIN_REDUCERS: readonly string[] = [
	"pi-envoy.role-record",
	"pi-envoy.branch-started",
	"pi-envoy.legion-managed",
	"pi-envoy.handled-attempts",
	"pi-envoy.command-receipts",
	"pi-envoy.replay-ledger",
	"pi-envoy.held-notices",
	"pi-envoy.consumer-state",
	"pi-envoy.card-times",
	"pi-envoy.live-context",
	"pi-envoy.card-reads",
	"pi-envoy.user-turn-origins",
	"pi-envoy.stale-asks",
	"pi-envoy.todo-plan",
	"pi-legion.phase-stall",
	"pi-legion.workspace-notices",
	"pi-legion.trial-journal",
	"pi-legion.vendor-base-record",
	"pi-legion.first-task",
];

/**
 * The `prompted` map of the session's stale-ask ledger written in `hour`: the ask opened in each of the last 72 hours,
 * still open, stamped when it opened.
 */
function staleAskLedger(hour: number): Record<string, string> {
	const from = Math.max(0, hour - 71);
	return Object.fromEntries(
		Array.from({ length: hour - from + 1 }, (_, n) => [
			`ask-${from + n}`,
			new Date(START + (from + n) * HOUR + 25 * 60_000).toISOString(),
		]),
	);
}

/**
 * An exposure of the vendor base trial as pi-legion's `journalVendorBase` writes it (packages/pi-legion/extensions/
 * legion.ts): the trial journals one only when it differs from the branch's newest, so the two take turns.
 */
function vendorExposure(status: "applied" | "failed") {
	return {
		v: 1,
		live: {
			experiment: "vendor-base",
			arm: "vendor",
			issueKey: "PROOF-2",
			status,
			...(status === "failed" && { detail: "Error: the vendor base module threw" }),
			surface: "system_prompt",
			transform: "vendor-base",
		},
	};
}

/** The records of pi-legion's trial journal that a row asks about: only `newest` is the branch's newest exposure. */
interface VendorExposures {
	newest?: unknown;
	/** The exposure before the newest, which no longer counts as journaled. */
	older?: unknown;
	/** A system prompt arm's record, journaled after the newest exposure and none itself. */
	arm?: unknown;
}

/** What `pi-envoy.todo-plan` answers: the branch's newest to-do list, and whether a turn started after it. */
interface TodoPlan {
	plan: { entries: { content: string; status: string; phase: string }[]; omitted: number; finished: boolean };
	followed: boolean;
}

/**
 * The tasks of the to-do list written in `hour`, each 200 characters that compression at most halves, and far more of
 * them than `pi-envoy.todo-plan` keeps: a record is measured with a full state. An open list is open by its last task
 * alone, which the state does not keep.
 */
function todoTasks(hour: number, finished: boolean): { content: string; status: string }[] {
	const digest = (name: "sha512" | "sha256", n: number) =>
		new Bun.CryptoHasher(name).update(`${hour}.${n}`).digest("hex");
	return Array.from({ length: 120 }, (_, n) => ({
		content: `task ${String(n).padStart(3, "0")}${digest("sha512", n)}${digest("sha256", n)}`,
		status: finished || n < 119 ? "completed" : "pending",
	}));
}

export interface PluginSizeRow {
	hour: number;
	record: boolean;
	idSet: boolean;
	idSetCoversPrefix: boolean;
	resumeLeftOut: boolean;
	bytes?: number;
	cardStateBytes?: number;
	differ: string[];
	rawPluginCopies: number;
	reducerCount: number;
}

export interface PluginSizeFixtureResult {
	hours: number;
	cards: number;
	turns: number;
	people: number;
	commands: number;
	writes: number;
	phaseStalls: number;
	legacyGateEntries: number;
	legacyGateRecordEntries: number;
	legacyGatePayloadBytes: number;
	followChanges: number;
	phaseReminders: number;
	vendorExposures: number;
	todoLists: number;
	reducers: string[];
	/**
	 * The digests of every registered reducer and of the carry rules, which stay the same while the session is written;
	 * the digest of the plugin reducers' identities; and the head's plugin reducers the run lacks.
	 */
	declarations: { reducers: string; rules: string; plugins: string; removed: string[] };
	trees: PluginTrees;
	rows: PluginSizeRow[];
}

/** The fork the fixture runs from and the Legion tree whose plugins it loads. */
interface PluginTrees {
	fork: ReplayTreeIdentity;
	legion: ReplayTreeIdentity;
}

class FixtureFailure extends Error {
	constructor(
		readonly code: string,
		/** What the fixture says of the failure on stderr, where its code alone does not say what to change. */
		readonly explanation?: string,
	) {
		super(code);
	}
}

function requirePlugins(inputs: readonly string[]): string[] {
	const plugins = inputs.map(input => path.resolve(input));
	if (
		plugins.length !== 2 ||
		!plugins.some(file => file.endsWith(path.join("pi-envoy", "extensions", "envoy.ts"))) ||
		!plugins.some(file => file.endsWith(path.join("pi-legion", "extensions", "legion.ts")))
	) {
		throw new FixtureFailure("plugin-input");
	}
	return plugins;
}

/** OMP_TEST_REPLAY_CONTROL as the fixture takes it: empty for no control, else the name of one the harness defines. */
function fixtureControl(value: string): ReplayControlName | "" {
	if (value !== "" && !isReplayControl(value)) throw new FixtureFailure("control-unknown");
	return value;
}

/** The head's plugin reducers a run under `control` lacks: the one a Legion-commit control removes, else none. */
function removedReducers(control: ReplayControlName | ""): string[] {
	if (control === "") return [];
	const spec: ReplayControlSpec = REPLAY_CONTROLS[control];
	return spec.mechanism === "legion-commit" && spec.reducer !== undefined ? [spec.reducer] : [];
}

/**
 * Fails unless the Legion tree holds both plugins at a commit with no change, and a control commit is in it exactly
 * where `control` is named, its patch verified; the fork plants none.
 */
function checkTrees(plugins: readonly string[], trees: PluginTrees, control: ReplayControlName | ""): void {
	const { legion } = trees;
	if (legion.commit === null || plugins.some(file => path.relative(legion.root, file).startsWith("..")))
		throw new FixtureFailure("plugin-tree-unknown");
	if (!legion.clean) throw new FixtureFailure("plugin-tree-unclean");
	if (trees.fork.control !== null || (control === "" && legion.control !== null))
		throw new FixtureFailure("control-commit-unexpected");
	if (control === "") return;
	if (legion.control?.name !== control) throw new FixtureFailure("control-commit-missing");
	if (legion.control.patch !== "verified") throw new FixtureFailure("control-patch-unverified");
}

/** A registered reducer as {@link sessionReducerIdentities} names it. */
type RegisteredIdentity = { id: string; owner: string | undefined; moduleHash: string | undefined };

/** Where the plugins' reducers depart from the head's less `removed`, by id. */
function declarationFaults(
	declared: ReadonlyMap<string, unknown>,
	registered: readonly RegisteredIdentity[],
	removed: readonly string[],
) {
	const expected = PLUGIN_REDUCERS.filter(id => !removed.includes(id));
	const stillRegistered = registered.map(item => item.id).filter(id => removed.includes(id));
	return {
		unexpected: [...new Set([...declared.keys(), ...stillRegistered])].filter(id => !expected.includes(id)),
		undeclared: expected.filter(id => !declared.has(id)),
		unregistered: expected.filter(
			id => declared.has(id) && !registered.some(item => item.id === id && item.owner && item.moduleHash),
		),
	};
}

/**
 * Whether `declared` are the head's plugin reducers less exactly `removed`, each registered with its owner and module
 * hash, and no reducer of `removed` registered.
 */
export function declaredAsHead(
	declared: ReadonlyMap<string, unknown>,
	registered: readonly RegisteredIdentity[],
	removed: readonly string[],
): boolean {
	return (
		removed.every(id => PLUGIN_REDUCERS.includes(id)) &&
		Object.values(declarationFaults(declared, registered, removed)).every(ids => ids.length === 0)
	);
}

/** What to change where {@link declaredAsHead} is false: the reducers each side has and the other lacks. */
export function declarationMismatch(
	declared: ReadonlyMap<string, unknown>,
	registered: readonly RegisteredIdentity[],
	removed: readonly string[],
): string {
	const { unexpected, undeclared, unregistered } = declarationFaults(declared, registered, removed);
	const list = (ids: readonly string[]) => (ids.length === 0 ? "none" : ids.join(", "));
	return [
		"The Legion checkout does not declare the plugin reducers that this harness expects.",
		`Declared by Legion, not expected by the harness: ${list(unexpected)}`,
		`Expected by the harness, not declared by Legion: ${list(undeclared)}`,
		...(unregistered.length === 0
			? []
			: [`Declared, but registered without an owner or a module hash: ${list(unregistered)}`]),
		...(removed.length === 0 ? [] : [`Removed by the control of this run: ${list(removed)}`]),
		"The harness expects PLUGIN_REDUCERS of test/session/resume-replay/plugin-size-fixture.ts, less what the control removes.",
	].join("\n");
}

async function declarations(
	plugins: readonly string[],
	cwd: string,
	removed: readonly string[],
): Promise<Map<string, AnySessionReducer>> {
	const loaded = await loadExtensions(plugins, cwd);
	if (loaded.errors.length !== 0 || loaded.extensions.length !== 2) throw new FixtureFailure("plugin-load");
	const iface: unknown = Reflect.get(globalThis, Symbol.for("legion.pi-shared.envoy-plugin-interface"));
	const shared: unknown =
		typeof iface === "object" && iface !== null ? Reflect.get(iface, "sessionReducers") : undefined;
	if (!(shared instanceof Map)) throw new FixtureFailure("canonical-reducers");
	const reducers = shared as Map<string, AnySessionReducer>;
	const registered = sessionReducerIdentities();
	if (!declaredAsHead(reducers, registered, removed))
		throw new FixtureFailure("plugin-declarations", declarationMismatch(reducers, registered, removed));
	for (const customType of ["advisor-gate", "advisor-gate-record"]) {
		const historical: SessionEntry = {
			type: "custom",
			customType,
			id: "rule-check",
			parentId: null,
			timestamp: new Date(START).toISOString(),
		};
		if (carryKindRuleOf(historical) !== "none") throw new FixtureFailure("legacy-gate-rule");
	}
	return reducers;
}

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-4-5",
		stopReason: "stop",
		timestamp: Date.now(),
		usage: {
			input: 10,
			output: 20,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 30,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
		},
	};
}

function measure(
	manager: SessionManager,
	reducers: Map<string, AnySessionReducer>,
	compaction: CompactionEntry,
	hour: number,
	expected: {
		topics: string[];
		follows: Record<string, number>;
		notice: string;
		phaseAt: number;
		exposures: VendorExposures;
		todo?: TodoPlan;
	},
): PluginSizeRow {
	const session = manager.getSessionId();
	const record = readResumeRecord(compaction, session);
	const row: PluginSizeRow = {
		hour,
		record: record !== undefined,
		idSet: record?.ids !== undefined,
		idSetCoversPrefix: false,
		resumeLeftOut: compaction.resumeLeftOut !== undefined,
		bytes: record === undefined ? undefined : Buffer.byteLength(stringifyDeepJson(compaction.resume) ?? "", "utf8"),
		cardStateBytes:
			record?.reducers.states["pi-envoy.card-times"] === undefined
				? undefined
				: Buffer.byteLength(record.reducers.states["pi-envoy.card-times"]!, "utf8"),
		differ: [],
		rawPluginCopies: 0,
		reducerCount:
			record === undefined ? 0 : [...reducers.keys()].filter(id => Object.hasOwn(record.reducers.states, id)).length,
	};
	if (!record) return row;
	const entries = manager.getEntries();
	const branch = manager.getBranch();
	const cut = compactionKeptStart(branch, compaction, branch.indexOf(compaction));
	const fileCut = entries.indexOf(branch[cut]!);
	if (fileCut < 0) throw new FixtureFailure("compaction-cut");
	if (record.ids) {
		const holds = readResumeIdSet(record.ids);
		row.idSetCoversPrefix = record.ids.count === fileCut && entries.slice(0, fileCut).every(entry => holds(entry.id));
	}
	const tail = entries.slice(fileCut);
	const tailPath = branch.slice(cut);
	row.rawPluginCopies = record.carried.filter(
		item =>
			(item.entry.type === "custom" || item.entry.type === "custom_message") &&
			/^(envoy-|legion-|dispatch-ask-reminder$|advisor-gate)/.test(item.entry.customType),
	).length;
	const reducer = <Answer, Query>(id: string): SessionReducer<unknown, Answer, Query> => {
		const found = reducers.get(id);
		if (!found) throw new FixtureFailure("missing-reader");
		return found as SessionReducer<unknown, Answer, Query>;
	};
	const full = <Answer, Query>(id: string, query: Query): Answer => {
		const declaration = reducer<Answer, Query>(id);
		return declaration.read(foldSessionReducer(declaration, entries, branch, undefined), Date.now(), query);
	};
	const partial = <Answer, Query>(id: string, query: Query): Answer =>
		readSessionReducer(reducer<Answer, Query>(id), tail, tailPath, Date.now(), query, session);
	// A control run lacks the reducer its commit removes, and with it that reducer's readers.
	const check = <Query>(id: string, query: Query, want?: unknown) => {
		if (!reducers.has(id)) return;
		const whole = full<unknown, Query>(id, query);
		const resumed = partial<unknown, Query>(id, query);
		try {
			assert.deepStrictEqual(resumed, whole);
			if (want !== undefined) assert.deepStrictEqual(whole, want);
		} catch {
			row.differ.push(id);
		}
	};
	check("pi-envoy.role-record", undefined, {
		role: "implementer",
		session_id: session,
		client_instance_id: "fixture-process",
	});
	check("pi-envoy.legion-managed", undefined, true);
	check("pi-envoy.branch-started", undefined, true);
	const from = Math.max(0, hour - 72);
	const messages = Array.from({ length: hour - from }, (_, n) => `person-${from + n}`);
	check(
		"pi-envoy.handled-attempts",
		{ attempts: messages.map(id => `${id}#1`), messages },
		{
			attempts: new Set(messages.map(id => `${id}#1`)),
			messages: new Set(messages),
		},
	);
	const keys = Array.from({ length: hour - from }, (_, n) => `command-${from + n}#1`);
	check(
		"pi-envoy.command-receipts",
		{ session, keys },
		new Map(
			keys.map((key, n) => [
				key,
				{
					session_id: session,
					message_id: `command-${from + n}`,
					attempt: 1,
					state: "spent",
				},
			]),
		),
	);
	check("pi-envoy.consumer-state", session, {
		resume: { stream_id: "fixture-stream", seq: hour * 12 },
		follows: expected.follows,
	});
	check("pi-envoy.stale-asks", session, staleAskLedger(hour - 1));
	check("pi-envoy.replay-ledger", "state", { state: { topics: expected.topics }, ledger: [] });
	check("pi-envoy.held-notices", undefined, [{ id: expected.notice, content: "envoy: the stream was recreated" }]);
	const events = Array.from({ length: 48 }, (_, n) => `event-${hour * 12 - 47 + n}`);
	check("pi-envoy.card-times", events, {
		recorded: new Map(
			events.map(event => {
				const card = Number(event.slice("event-".length)) - 1;
				return [
					event,
					{
						at: START + Math.floor(card / 12) * HOUR + (card % 12) * 5 * 60_000,
						clockOffset: undefined,
						lateOffset: false,
					},
				];
			}),
		),
		times: new Map(),
	});
	check("pi-legion.phase-stall", undefined, {
		state: "waiting",
		count: hour - 1,
		reported: false,
		lastMessage: WORDS.slice(0, 250),
	});
	check("pi-legion.vendor-base-record", expected.exposures.newest, true);
	check("pi-legion.vendor-base-record", expected.exposures.older, false);
	check("pi-legion.vendor-base-record", expected.exposures.arm, false);
	check("pi-envoy.todo-plan", undefined, expected.todo);
	check("pi-legion.first-task", undefined, true);
	const phase = branch.findLast(entry => entry.type === "custom" && entry.customType === "legion-phase-stall");
	if (!phase || Date.parse(phase.timestamp) !== expected.phaseAt) row.differ.push("phase-cadence");
	return row;
}

async function generate(
	hours: number,
	reducers: Map<string, AnySessionReducer>,
	run: { trees: PluginTrees; removed: string[] },
): Promise<PluginSizeFixtureResult> {
	const nativeDate = Date;
	let now = START;
	globalThis.Date = new Proxy(nativeDate, {
		construct(target, args, newTarget) {
			return Reflect.construct(target, args.length === 0 ? [now] : args, newTarget);
		},
		get(target, key, receiver) {
			return key === "now" ? () => now : Reflect.get(target, key, receiver);
		},
	});
	const result: PluginSizeFixtureResult = {
		hours,
		cards: 0,
		turns: 0,
		people: 0,
		commands: 0,
		writes: 0,
		phaseStalls: 0,
		legacyGateEntries: 0,
		legacyGateRecordEntries: 0,
		legacyGatePayloadBytes: 0,
		followChanges: 0,
		phaseReminders: 0,
		vendorExposures: 0,
		todoLists: 0,
		reducers: [...reducers.keys()].sort(),
		declarations: {
			reducers: sessionReducersDigest(),
			rules: carryRulesDigest(),
			plugins: new Bun.CryptoHasher("sha256")
				.update(JSON.stringify(sessionReducerIdentities().filter(item => reducers.has(item.id))))
				.digest("hex"),
			removed: run.removed,
		},
		trees: run.trees,
		rows: [],
	};
	const manager = SessionManager.inMemory();
	try {
		const session = manager.getSessionId();
		manager.appendModelChange("anthropic/claude-opus-4-5");
		manager.appendCustomEntry("legion-managed-session", { session_id: session });
		manager.appendCustomEntry("envoy-role-claim", {
			role: "implementer",
			session_id: session,
			client_instance_id: "fixture-process",
		});
		let topics: string[] = [];
		let follows: Record<string, number> = {};
		let notice = "";
		let exposures: VendorExposures = {};
		let todo: TodoPlan | undefined;
		for (let hour = 0; hour < hours; hour++) {
			let keep = "";
			// The list of each compaction's hour, in turn: before a turn before the cut, which the stored state then knows;
			// right before the turn at the cut, which only the entries after the record tell; and after the last turn.
			const listAt = hour % 4 === 3 ? [36, 50, 58][result.todoLists % 3]! : undefined;
			for (let minute = 0; minute < 60; minute++) {
				now = START + hour * HOUR + minute * 60_000;
				if (minute % 5 === 0) {
					const event = `event-${++result.cards}`;
					manager.appendCustomMessageEntry(
						MESSAGE,
						`envoy:\n  from: dispatch\n  at: ${new Date(now).toISOString()}\n  topic: notifications.issue.PROOF-${result.cards}\n${WORDS}\n${WORDS}`,
						true,
						{ event_id: event },
					);
					manager.appendCustomEntry("envoy-card-delivered", { event_id: event, at: now });
					manager.appendCustomEntry("envoy-replay-delivered", { event_id: event, at: now });
					manager.appendCustomEntry("envoy-consumer-state", {
						session_id: session,
						resume: { stream_id: "fixture-stream", seq: result.cards },
					});
				}
				if (minute % 15 === 7) {
					const turn = manager.appendMessage({
						role: "user",
						content: `turn ${hour}:${minute} ${WORDS.slice(0, 400)}`,
						timestamp: now,
					});
					if (minute === 52) keep = turn;
					manager.appendMessage(assistant(`reply ${hour}:${minute} ${WORDS.padEnd(800, "a")}`));
					// The first task's reflection, which pi-legion records once a session.
					if (result.turns === 0)
						manager.appendCustomMessageEntry(
							"legion-first-reflection",
							JSON.stringify({ memoryReflection: WORDS }),
							false,
							{ status: "ok" },
						);
					result.turns++;
				}
				if (minute === 25) {
					manager.appendMessage({
						role: "user",
						content: `person ${hour}: ${WORDS.slice(0, 200)}`,
						timestamp: now,
					});
					manager.appendCustomEntry("envoy-dispatch-handled-attempt", {
						attempt: 1,
						message_id: `person-${hour}`,
					});
					manager.appendCustomEntry("envoy-dispatch-message-taken", {
						session_id: session,
						message_id: `person-${hour}`,
						message_key: `user@${now}`,
					});
					const address = { session_id: session, message_id: `command-${hour}`, attempt: 1 };
					manager.appendCustomEntry("envoy-dispatch-command-receipt", {
						...address,
						state: "pending",
						mode: "steer",
						body: "/status",
						confirmed_at_ms: now,
					});
					manager.appendCustomEntry("envoy-dispatch-command-receipt", { ...address, state: "spent" });
					const call = `write-${hour}`;
					const question = WORDS.padEnd(2_500, "r");
					manager.appendMessage({
						...assistant("Record the current verification question."),
						stopReason: "toolUse",
						content: [
							{
								type: "toolCall",
								id: call,
								name: "bash",
								arguments: { command: `dispatch ask --issue PROOF-2 --question ${JSON.stringify(question)}` },
							},
						],
					});
					manager.appendMessage({
						role: "toolResult",
						toolCallId: call,
						toolName: "bash",
						content: [{ type: "text", text: JSON.stringify({ id: `ask-${hour}`, state: "open" }) }],
						isError: false,
						timestamp: now,
					});
					manager.appendCustomEntry("envoy-stale-asks-prompted", {
						session_id: session,
						prompted: staleAskLedger(hour),
					});
					// Historical verdict bodies remain a size input; current plugins only discard them.
					const gate = manager.appendCustomEntry("advisor-gate", {
						tool: "dispatch",
						toolCallId: `legacy-${hour}`,
						decision: "allow",
						reviewedText: question,
					});
					if (carryOf(manager.getEntry(gate)!).rule !== "none") throw new FixtureFailure("legacy-gate-rule");
					result.legacyGatePayloadBytes += Buffer.byteLength(question, "utf8");
					result.people++;
					result.commands++;
					result.writes++;
					result.legacyGateEntries++;
				}
				if (minute === 5 || minute === 35) {
					manager.appendCustomEntry("legion-phase-stall", {
						state: "waiting",
						count: hour,
						reported: false,
						lastMessage: WORDS.slice(0, 250),
					});
					result.phaseStalls++;
				}
				if (minute === 40 && hour % 6 === 1) {
					topics = Array.from({ length: 6 }, (_, n) => `notifications.issue.PROOF-${hour * 10 + n}.>`);
					follows = Object.fromEntries(topics.map(topic => [topic, now]));
					manager.appendCustomEntry("envoy-consumer-state", {
						session_id: session,
						resume: { stream_id: "fixture-stream", seq: result.cards },
						follows,
					});
					manager.appendCustomEntry("envoy-replay-state", { topics });
					notice = `notice-${hour}`;
					manager.appendCustomEntry("envoy-replay-notice", {
						id: notice,
						content: "envoy: the stream was recreated",
					});
					if (hour > 6)
						manager.appendCustomEntry("envoy-replay-notice", { id: `notice-${hour - 6}`, handed: true });
					manager.appendCustomMessageEntry(
						"legion-phase-reminder",
						`The current phase still owes work. ${WORDS}\n${WORDS}\n${WORDS}`,
						true,
					);
					result.followChanges++;
					result.phaseReminders++;
					const failed = result.vendorExposures % 2 === 1;
					exposures = {
						newest: vendorExposure(failed ? "failed" : "applied"),
						older: vendorExposure(failed ? "applied" : "failed"),
						arm: {
							v: 1,
							live: {
								experiment: `arms-${hour}`,
								arm: "new",
								issueKey: "PROOF-2",
								intendedText: WORDS.slice(0, 200),
								surface: "system_prompt",
							},
						},
					};
					manager.appendCustomEntry("experiments", exposures.newest);
					manager.appendCustomEntry("experiments", exposures.arm);
					result.vendorExposures++;
				}
				if (minute === listAt) {
					const finished = result.todoLists % 2 === 1;
					const phase = `Work of hour ${hour}`;
					const tasks = todoTasks(hour, finished);
					const call = `todo-${hour}`;
					manager.appendMessage({
						...assistant("Update the to-do list."),
						stopReason: "toolUse",
						content: [{ type: "toolCall", id: call, name: "todo", arguments: { op: "init" } }],
					});
					manager.appendMessage({
						role: "toolResult",
						toolCallId: call,
						toolName: "todo",
						content: [{ type: "text", text: "The list is updated." }],
						details: { op: "init", phases: [{ name: phase, tasks }] },
						isError: false,
						timestamp: now,
					});
					const kept = keptTodoTasks(tasks.map(task => ({ ...task, phase })));
					todo = {
						plan: { entries: kept, omitted: tasks.length - kept.length, finished },
						followed: minute < 52,
					};
					result.todoLists++;
				}
			}
			if (hour % 4 !== 3) continue;
			now = START + (hour + 1) * HOUR - 500;
			const compaction = manager.getEntry(manager.appendCompaction(`through ${hour}`, undefined, keep, 100_000));
			if (compaction?.type !== "compaction") throw new FixtureFailure("compaction-write");
			if (
				sessionReducersDigest() !== result.declarations.reducers ||
				carryRulesDigest() !== result.declarations.rules
			)
				throw new FixtureFailure("declaration-drift");
			result.rows.push(
				measure(manager, reducers, compaction, hour + 1, {
					topics,
					follows,
					notice,
					phaseAt: START + hour * HOUR + 35 * 60_000,
					exposures,
					todo,
				}),
			);
		}
		const entries = manager.getEntries();
		const custom = (kind: string) =>
			entries.filter(
				entry => (entry.type === "custom" || entry.type === "custom_message") && entry.customType === kind,
			);
		const roleKinds = [
			"legion-managed-session",
			"envoy-role-claim",
			"envoy-dispatch-handled-attempt",
			"envoy-dispatch-command-receipt",
			"envoy-dispatch-message-taken",
			"envoy-card-delivered",
			"envoy-replay-delivered",
			"envoy-consumer-state",
			"envoy-replay-state",
			"envoy-replay-notice",
			"envoy-message",
			"envoy-stale-asks-prompted",
			"legion-phase-stall",
			"legion-phase-reminder",
			"legion-first-reflection",
			"advisor-gate",
		];
		for (const kind of roleKinds) {
			const written = custom(kind);
			assert(written.length > 0);
			for (const entry of written) assert.equal(carryOf(entry).rule, "none");
		}
		assert.equal(custom(MESSAGE).length, hours * 12);
		assert.equal(custom("envoy-card-delivered").length, hours * 12);
		assert.equal(custom("envoy-replay-delivered").length, hours * 12);
		assert.equal(custom("envoy-dispatch-command-receipt").length, hours * 2);
		assert.equal(custom("legion-phase-stall").length, hours * 2);
		assert.equal(custom("envoy-stale-asks-prompted").length, hours);
		assert.equal(custom("envoy-dispatch-handled-attempt").length, hours);
		assert.equal(custom("envoy-dispatch-message-taken").length, hours);
		assert.equal(custom("envoy-replay-state").length, result.followChanges);
		assert.equal(custom("legion-phase-reminder").length, result.phaseReminders);
		// Not among `roleKinds`: pi-legion declares no carry rule for its journal, so each record copies these entries whole.
		assert.equal(custom("experiments").length, result.vendorExposures * 2);
		assert.equal(
			entries.filter(
				entry =>
					entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "bash",
			).length,
			hours,
		);
		assert.equal(entries.filter(entry => entry.type === "compaction").length, hours / 4);
		for (const kind of ["advisor-gate", "advisor-gate-record"]) {
			const written = custom(kind);
			assert.equal(written.length, kind === "advisor-gate" ? hours : 0);
			for (const entry of written) {
				assert(entry.type === "custom");
				const data: unknown = entry.data;
				assert(typeof data === "object" && data !== null && "reviewedText" in data);
				assert.equal(Buffer.byteLength(String(data.reviewedText), "utf8"), 2_500);
			}
		}
		return result;
	} finally {
		await manager.close();
		globalThis.Date = nativeDate;
	}
}

/** What keeps a row from showing its compaction's record whole and its readers answering as a full read does. */
export function rowFaults(row: PluginSizeRow, index: number, result: PluginSizeFixtureResult): string[] {
	const faults = Object.entries({
		hour: row.hour === (index + 1) * 4,
		record: row.record && row.idSet && row.idSetCoversPrefix,
		"resume-left-out": !row.resumeLeftOut,
		bytes: row.bytes !== undefined && row.bytes <= RESUME_RECORD_MAX_BYTES,
		"raw-plugin-copies": row.rawPluginCopies === 0,
		reducers: row.reducerCount === result.reducers.length,
	}).flatMap(([name, held]) => (held ? [] : [name]));
	return [...faults, ...row.differ.map(id => `differ:${id}`)];
}

/** The receipt of one run of the fixture, from what it wrote, the control it was given and its plugin entries. */
export function pluginSizeReceipt(
	stdout: string,
	control: string,
	pluginEntries: readonly string[],
): ReplayGeneratedSizeReceipt {
	let output: PluginSizeFixtureResult | { failure: string; trees?: PluginTrees };
	try {
		output = JSON.parse(stdout) as PluginSizeFixtureResult | { failure: string; trees?: PluginTrees };
	} catch {
		output = { failure: "fixture-output" };
	}
	const body: Omit<ReplayGeneratedSizeReceipt, "receiptDigest"> =
		"failure" in output
			? {
					version: 1,
					control,
					trees: output.trees ?? null,
					pluginEntries: [...pluginEntries],
					failure: output.failure,
					declarations: null,
					hours: 0,
					compactions: 0,
					held: 0,
					recordBytes: [],
					maxCardStateBytes: null,
				}
			: {
					version: 1,
					control,
					trees: output.trees,
					pluginEntries: [...pluginEntries],
					failure: null,
					declarations: {
						ids: output.reducers,
						removed: output.declarations.removed,
						plugins: output.declarations.plugins,
						rules: output.declarations.rules,
					},
					hours: output.hours,
					compactions: output.rows.length,
					held: output.rows.filter((row, index) => rowFaults(row, index, output).length === 0).length,
					recordBytes: output.rows.map(row => row.bytes ?? null),
					maxCardStateBytes: output.rows.reduce<number | null>(
						(most, row) => (row.cardStateBytes === undefined ? most : Math.max(most ?? 0, row.cardStateBytes)),
						null,
					),
				};
	return { ...body, receiptDigest: new Bun.CryptoHasher("sha256").update(JSON.stringify(body)).digest("hex") };
}

if (import.meta.main) {
	let trees: PluginTrees | undefined;
	try {
		const [mode, root, ...inputs] = process.argv.slice(2);
		const plugins = requirePlugins(inputs);
		if ((mode !== "source" && mode !== "five-day" && mode !== "declarations") || !root || !path.isAbsolute(root))
			throw new FixtureFailure("fixture-input");
		const control = fixtureControl(process.env.OMP_TEST_REPLAY_CONTROL ?? "");
		const removed = removedReducers(control);
		// TMPDIR is under the run's root, and a control's patch check builds its index there.
		await fs.mkdir(path.join(root, "tmp"), { recursive: true });
		if (mode !== "declarations") {
			// The generated session takes part in no control that leaves the plugins whole.
			if (control !== "" && removed.length === 0) throw new FixtureFailure("control-unsupported");
			trees = {
				fork: await replayTreeIdentity(import.meta.dir),
				legion: await replayTreeIdentity(path.dirname(plugins[0]!)),
			};
			checkTrees(plugins, trees, control);
		}
		await Settings.init({
			agentDir: path.join(root, "agent"),
			inMemory: true,
			overrides: { "memory.backend": "off" },
		});
		const reducers = await declarations(plugins, root, removed);
		if (trees) {
			// The synthetic smoke (rpc-smoke.test.ts) pads its session with entries under a carry rule of its own, which
			// its manifest's carry rules digest includes; its generated session is built under the same rules. A real run
			// (run.sh) never sets OMP_TEST_REPLAY_SMOKE.
			if (process.env.OMP_TEST_REPLAY_SMOKE === "1") registerCarryRule("test.memory-window-padding", "none");
			const result = await generate(mode === "source" ? 4 : 120, reducers, { trees, removed });
			process.stdout.write(`${JSON.stringify(result)}\n`);
		}
	} catch (error) {
		const failure = error instanceof FixtureFailure ? error.code : "fixture-error";
		process.stdout.write(`${JSON.stringify({ failure, ...(trees && { trees }) })}\n`);
		if (error instanceof FixtureFailure && error.explanation) process.stderr.write(`${error.explanation}\n`);
		process.exitCode = 1;
	}
}
