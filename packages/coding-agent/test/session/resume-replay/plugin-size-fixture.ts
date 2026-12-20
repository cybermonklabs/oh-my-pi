import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { compactionKeptStart } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { stringifyDeepJson } from "@oh-my-pi/pi-utils";
import { Settings } from "../../../src/config/settings";
import { loadExtensions } from "../../../src/extensibility/extensions/loader";
import { carryKindRuleOf, carryOf, carryRulesDigest } from "../../../src/session/cold-entry-policy";
import { readResumeIdSet, readResumeRecord } from "../../../src/session/resume-record";
import type { CompactionEntry, SessionEntry } from "../../../src/session/session-entries";
import { SessionHistoryNotLoadedError } from "../../../src/session/session-history-error";
import { SessionManager } from "../../../src/session/session-manager";
import {
	foldSessionReducer,
	readSessionReducer,
	type AnySessionReducer,
	type SessionReducer,
	sessionReducerIdentities,
	sessionReducersDigest,
} from "../../../src/session/session-reducers";

const HOUR = 3_600_000;
const START = Date.parse("2026-12-01T00:00:00.000Z");
const MESSAGE = "envoy-message";
const ANSWERS = "envoy-answers-sent";
const ANSWER_MARKER =
	"[Dispatch: what people wrote to this session in the last 72 hours, newest first, word for word. Reference, not a new request.]";
const WORDS = [
	"Keep the current role, command receipts and original answer blocks when the session resumes.",
	"A transport acknowledgement does not authorize a command. Keep the addressed session and attempt together.",
	"The recorded delivery time belongs to the card, and replay does not replace it with the restart time.",
	"Only the newest answers list is current. Preserve the earlier list exactly where the request first sent it.",
	"A handed notice stays handed after restart. A held notice keeps its first text until it is handed.",
	"Use a disposable session store and count the encoded reducer states and the complete entry identifier set.",
].join(" ");
const PLUGIN_REDUCERS = [
	"pi-envoy.role-record",
	"pi-envoy.branch-started",
	"pi-envoy.legion-managed",
	"pi-envoy.handled-attempts",
	"pi-envoy.command-receipts",
	"pi-envoy.replay-ledger",
	"pi-envoy.held-notices",
	"pi-envoy.consumer-state",
	"pi-envoy.card-times",
	"pi-envoy.answers",
	"pi-envoy.live-context",
	"pi-envoy.card-reads",
	"pi-envoy.user-turn-origins",
	"pi-envoy.answers-takes",
	"pi-legion.phase-stall",
	"pi-legion.workspace-notices",
	"pi-legion.controller-records",
] as const;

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
	answerRecords: number;
	answerAnchorFenced: boolean;
}

export interface PluginSizeFixtureResult {
	hours: number;
	cards: number;
	turns: number;
	people: number;
	commands: number;
	answers: number;
	writes: number;
	phaseStalls: number;
	legacyGateEntries: number;
	legacyGateRecordEntries: number;
	legacyGatePayloadBytes: number;
	followChanges: number;
	phaseReminders: number;
	reducers: string[];
	declarations: { reducers: string; rules: string };
	rows: PluginSizeRow[];
}

class FixtureFailure extends Error {
	constructor(readonly code: string) {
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

async function declarations(plugins: readonly string[], cwd: string): Promise<Map<string, AnySessionReducer>> {
	const loaded = await loadExtensions(plugins, cwd);
	if (loaded.errors.length !== 0 || loaded.extensions.length !== 2) throw new FixtureFailure("plugin-load");
	const iface: unknown = Reflect.get(globalThis, Symbol.for("legion.pi-shared.envoy-plugin-interface"));
	const shared: unknown =
		typeof iface === "object" && iface !== null ? Reflect.get(iface, "sessionReducers") : undefined;
	if (!(shared instanceof Map)) throw new FixtureFailure("canonical-reducers");
	const reducers = shared as Map<string, AnySessionReducer>;
	const registered = sessionReducerIdentities();
	for (const id of PLUGIN_REDUCERS) {
		if (!reducers.has(id) || !registered.some(item => item.id === id && item.owner && item.moduleHash)) {
			throw new FixtureFailure("plugin-declarations");
		}
	}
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

interface AnswerRead {
	records: { after: string; blocks: readonly string[] }[];
}

interface AnswerQuery {
	messages: readonly unknown[];
	position: boolean;
}

function measure(
	manager: SessionManager,
	reducers: Map<string, AnySessionReducer>,
	compaction: CompactionEntry,
	hour: number,
	expected: { topics: string[]; follows: Record<string, number>; notice: string; answerAt: number; phaseAt: number },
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
		answerRecords: 0,
		answerAnchorFenced: false,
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
	const check = <Query>(id: string, query: Query, want?: unknown) => {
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
	const taken = Array.from({ length: hour }, (_, n) => `person-${n}`);
	check(
		"pi-envoy.answers-takes",
		{ session, ids: taken, messages: [] },
		{
			taken: new Set(taken),
			byMessage: new Map(taken.map((id, n) => [`user@${START + n * HOUR + 25 * 60_000}`, new Set([id])])),
		},
	);
	const answerQuery: AnswerQuery = { messages: [{ role: "user", timestamp: expected.answerAt }], position: true };
	const answers = full<AnswerRead, AnswerQuery>("pi-envoy.answers", answerQuery);
	row.answerRecords = answers.records.length;
	try {
		assert.deepStrictEqual(
			answers.records.map(answer => answer.blocks),
			[[`${ANSWER_MARKER}\n\n${WORDS}\n\n${WORDS}\n\n${WORDS}`]],
		);
	} catch {
		row.differ.push("pi-envoy.answers.body");
	}
	try {
		partial<AnswerRead, AnswerQuery>("pi-envoy.answers", answerQuery);
	} catch (error) {
		if (!(error instanceof SessionHistoryNotLoadedError) || !error.pastBound) throw error;
		row.answerAnchorFenced = true;
	}
	const currentMessages = tailPath.flatMap(entry => (entry.type === "message" ? [entry.message] : []));
	check("pi-envoy.answers", { messages: currentMessages, position: true });
	const phase = branch.findLast(entry => entry.type === "custom" && entry.customType === "legion-phase-stall");
	if (!phase || Date.parse(phase.timestamp) !== expected.phaseAt) row.differ.push("phase-cadence");
	return row;
}

async function generate(hours: number, reducers: Map<string, AnySessionReducer>): Promise<PluginSizeFixtureResult> {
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
		answers: 0,
		writes: 0,
		phaseStalls: 0,
		legacyGateEntries: 0,
		legacyGateRecordEntries: 0,
		legacyGatePayloadBytes: 0,
		followChanges: 0,
		phaseReminders: 0,
		reducers: [...reducers.keys()].sort(),
		declarations: { reducers: sessionReducersDigest(), rules: carryRulesDigest() },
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
		for (let hour = 0; hour < hours; hour++) {
			let keep = "";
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
					manager.appendCustomEntry(ANSWERS, {
						after: `user@${now}`,
						blocks: [`${ANSWER_MARKER}\n\n${WORDS}\n\n${WORDS}\n\n${WORDS}`],
						taken_rule: true,
					});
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
					result.answers++;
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
					answerAt: START + hour * HOUR + 25 * 60_000,
					phaseAt: START + hour * HOUR + 35 * 60_000,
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
			"envoy-answers-sent",
			"envoy-message",
			"legion-phase-stall",
			"legion-phase-reminder",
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
		assert.equal(custom(ANSWERS).length, hours);
		assert.equal(custom("legion-phase-stall").length, hours * 2);
		assert.equal(custom("envoy-dispatch-handled-attempt").length, hours);
		assert.equal(custom("envoy-dispatch-message-taken").length, hours);
		assert.equal(custom("envoy-replay-state").length, result.followChanges);
		assert.equal(custom("legion-phase-reminder").length, result.phaseReminders);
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

if (import.meta.main) {
	try {
		const [mode, root, ...inputs] = process.argv.slice(2);
		const plugins = requirePlugins(inputs);
		if ((mode !== "source" && mode !== "five-day") || !root || !path.isAbsolute(root))
			throw new FixtureFailure("fixture-input");
		await fs.mkdir(path.join(root, "tmp"), { recursive: true });
		await Settings.init({
			agentDir: path.join(root, "agent"),
			inMemory: true,
			overrides: { "memory.backend": "off" },
		});
		const reducers = await declarations(plugins, root);
		process.stdout.write(`${JSON.stringify(await generate(mode === "source" ? 4 : 120, reducers))}\n`);
	} catch (error) {
		process.stdout.write(
			`${JSON.stringify({ failure: error instanceof FixtureFailure ? error.code : "fixture-error" })}\n`,
		);
		process.exitCode = 1;
	}
}
