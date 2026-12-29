/**
 * Writes the session `record-size-busy.test.ts` measures, in a process of its own, since the packs' reducers and rules
 * stay registered in the process that loads them. Takes a directory of its own and a {@link BusySession} as JSON, and
 * prints one JSON line: a {@link BusySizeResult}, or `{ failure }` with exit code 1.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { stringifyDeepJson } from "@oh-my-pi/pi-utils";
import { $ } from "bun";
import { Settings } from "../../src/config/settings";
import { loadExtensions } from "../../src/extensibility/extensions/loader";
import { readResumeRecord } from "../../src/session/resume-record";
import type { ResumeRecord } from "../../src/session/session-entries";
import { SessionManager } from "../../src/session/session-manager";
import { sessionReducerIdentities } from "../../src/session/session-reducers";
import { FileSessionStorage } from "../../src/session/session-storage";

/** The session to write. */
export interface BusySession {
	hours: number;
	/** The Envoy messages in an hour. */
	rate: number;
	/** Whether people write to the session too, which feeds the plugin reducers that the mail alone leaves empty. */
	people: boolean;
	/** The plugin packs to load, as `.tgz` files. */
	packs: string[];
	/** A module whose default export is a {@link MessageEntries}. */
	entriesModule?: string;
}

/** One Envoy message the session receives. */
export interface BusyMessage {
	/** Its place among the session's messages, from 0. */
	index: number;
	/** When it came, in Unix ms: the session's clock. */
	at: number;
	eventId: string;
	dedupeKey: string;
	sender: string;
	sessionId: string;
}

/** An entry that comes with a message: a `custom` entry, or with `content` a `custom_message` whose details are `data`. */
export interface MessageEntry {
	customType: string;
	data: unknown;
	content?: string;
}

/** The entries that come with a message, from those the plugins write now (`usual`): an entries module's default export. */
export type MessageEntries = (message: BusyMessage, usual: readonly MessageEntry[]) => readonly MessageEntry[];

/** The record of one compaction, in bytes of JSON text. */
export interface BusySizeRow {
	hour: number;
	messages: number;
	entries: number;
	/** The whole record; undefined where the compaction holds none. */
	bytes?: number;
	/** Each reducer's encoded state, by reducer id. */
	states: Record<string, number>;
	/** The id set; undefined where the record was written without it, to stay under the cap. */
	idSet?: number;
	/** The copies of entries the carry rules keep. */
	copies: number;
	/** The reducers whose state is the one they have in a session without any message. */
	unfed: string[];
}

export interface BusySizeResult {
	/** The reducers the packs registered. */
	reducers: string[];
	rows: BusySizeRow[];
}

const HOUR = 3_600_000;
const START = Date.UTC(2026, 11, 20);
/** The hours between two compactions: the session this one is modeled on had 33 in 62 hours. */
const COMPACTION_HOURS = 2;
const REPOSITORY = path.join(import.meta.dir, "../../../..");

const bytesOf = (value: unknown) => Buffer.byteLength(stringifyDeepJson(value) ?? "", "utf8");

let seed = 7;
/** The next number of a fixed sequence, from 0 up to 1. */
function random(): number {
	seed = (seed + 0x6d2b79f5) | 0;
	let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
	return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
}
const below = (limit: number) => Math.floor(random() * limit);
const hex = (length: number) => Array.from({ length }, () => below(16).toString(16)).join("");
const uuid = () => `${hex(8)}-${hex(4)}-7${hex(3)}-a${hex(3)}-${hex(12)}`;

const PROSE = fs.readFileSync(path.join(REPOSITORY, "docs/session.md"), "utf8");
const prose = (length: number) => {
	const from = below(PROSE.length - length);
	return PROSE.slice(from, from + length);
};

/** The senders of a real controller's 20,145 messages in 62 hours, with their counts and the form of their dedupe keys. */
const SENDERS: readonly [name: string, messages: number, dedupeKey: (own: string) => string][] = [
	["slack", 8_817, () => `slack.Ev0${Array.from({ length: 9 }, () => below(36).toString(36).toUpperCase()).join("")}`],
	["agent", 9_564, own => `agent.${own}.${uuid()}`],
	["envoy", 749, () => `envoy.${uuid()}`],
	["github", 410, () => `github.${uuid()}`],
	["dispatch", 389, () => ""],
	["subagent", 175, own => `agent.${own}.${uuid()}`],
];
const SENT = SENDERS.reduce((sum, [, messages]) => sum + messages, 0);

function receive(index: number, at: number, sessionId: string): BusyMessage {
	let place = below(SENT);
	const [sender, , dedupeKey] = SENDERS.find(([, messages]) => (place -= messages) < 0)!;
	// Dispatch's messages have one short id for both.
	const eventId = sender === "dispatch" ? `dispatch-${10_000_000 + below(90_000_000)}` : hex(32);
	return { index, at, eventId, dedupeKey: dedupeKey(sessionId) || eventId, sender, sessionId };
}

/** What pi-envoy writes for a message, but for its card. */
function usualEntries({ index, at, eventId, dedupeKey, sessionId }: BusyMessage): MessageEntry[] {
	return [
		{ customType: "envoy-replay-delivered", data: { event_id: eventId, dedupe_key: dedupeKey, at } },
		{
			customType: "envoy-card-delivered",
			data: { event_id: eventId, at: at - below(4_000), clock_offset: below(400) - 200 },
		},
		{
			customType: "envoy-consumer-state",
			data: { session_id: sessionId, resume: { stream_id: "2026-12-01T00:00:00Z", seq: 80_000_000 + index * 7 } },
		},
	];
}

/**
 * What people and the daemon add: each hour a direct message from a person, a command and a new ask, with every ask of the
 * last 72 hours still open; every six hours other topics and a notice, handed six hours later; every 30 hours a
 * recreated workspace and an exposure of a trial.
 */
function peopleEntries(rate: number): (message: BusyMessage) => MessageEntry[] {
	const asks: [id: string, openedAt: string][] = [];
	let notice: string | undefined;
	return ({ index, at, sessionId: session_id }) => {
		const entries: MessageEntry[] = [];
		const add = (customType: string, data: unknown, content?: string) => entries.push({ customType, data, content });
		if (index === 0) {
			add("legion-managed-session", { session_id });
			add("envoy-role-claim", { role: "implementer", session_id, client_instance_id: uuid() });
		}
		if (index % rate !== Math.floor(rate / 2)) return entries;
		const hour = Math.floor(index / rate);
		const person = { message_id: uuid() };
		add("envoy-dispatch-handled-attempt", { ...person, attempt: 1 });
		add("envoy-dispatch-message-taken", { ...person, session_id, message_key: `user@${at}` });
		const command = { session_id, message_id: uuid(), attempt: 1 };
		add("envoy-dispatch-command-receipt", {
			...command,
			state: "pending",
			mode: "steer",
			body: "/status",
			confirmed_at_ms: at,
		});
		add("envoy-dispatch-command-receipt", { ...command, state: "spent" });
		asks.push([uuid(), new Date(at).toISOString()]);
		if (asks.length > 72) asks.shift();
		add("envoy-stale-asks-prompted", { session_id, prompted: Object.fromEntries(asks) });
		if (hour % 6 === 1) {
			const topics = Array.from({ length: 6 }, (_, n) => `notifications.issue.PROOF-${hour * 10 + n}.>`);
			add("envoy-consumer-state", { session_id, follows: Object.fromEntries(topics.map(topic => [topic, at])) });
			add("envoy-replay-state", { topics });
			if (notice !== undefined) add("envoy-replay-notice", { id: notice, handed: true });
			notice = uuid();
			add("envoy-replay-notice", { id: notice, content: "envoy: the stream was recreated" });
		}
		if (hour % 30 === 1) {
			add("legion-workspace-recreated", { id: uuid() }, "The workspace was made again.");
			add("experiments", {
				v: 1,
				live: {
					experiment: "vendor-base",
					arm: "vendor",
					issueKey: "PROOF-2",
					status: hour % 60 === 1 ? "applied" : "failed",
					surface: "system_prompt",
					transform: "vendor-base",
				},
			});
		}
		return entries;
	};
}

/** A to-do list no plugin or tool keeps more of: 100 tasks of 280 characters of real sentences. */
function fullTodoList() {
	const sentences = ["AGENTS.md", "docs/session.md", "docs/extensions.md"]
		.flatMap(file =>
			fs
				.readFileSync(path.join(REPOSITORY, file), "utf8")
				.replace(/\s+/g, " ")
				.split(/(?<=[.:;]) /),
		)
		.filter(sentence => sentence.length > 60 && !sentence.includes("|"));
	const pick = (from: number, length: number) => {
		let picked = "";
		for (let at = from * 37; picked.length < length; at++) picked += `${sentences[at % sentences.length]} `;
		return picked.slice(0, length);
	};
	return Array.from({ length: 10 }, (_, phase) => ({
		name: `${phase + 1}. ${pick(phase + 900, 30)}`,
		tasks: Array.from({ length: 10 }, (_, task) => ({
			content: pick(phase * 10 + task, 280),
			status: (phase * 7 + task) % 3 === 0 ? "pending" : "completed",
		})),
	}));
}

function assistant(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-4-5",
		stopReason,
		timestamp: Date.now(),
		usage: {
			input: 3,
			output: 200 + below(900),
			cacheRead: 90_000 + below(200_000),
			cacheWrite: below(9_000),
			totalTokens: 200_000 + below(9_000),
			cost: { input: 0, output: 0.02, cacheRead: 0.1, cacheWrite: 0.03, total: 0.15 },
		},
	};
}

/** Loads each pack's extensions as an installed plugin's, from the files its `package.json` names. */
async function loadPacks(packs: readonly string[], root: string): Promise<string[]> {
	const files: string[] = [];
	for (const [index, pack] of packs.entries()) {
		const dir = path.join(root, "packs", String(index));
		fs.mkdirSync(dir, { recursive: true });
		await $`tar -xzf ${pack} -C ${dir} --strip-components=1`.quiet();
		const manifest = (await Bun.file(path.join(dir, "package.json")).json()) as { omp?: { extensions?: string[] } };
		files.push(...(manifest.omp?.extensions ?? []).map(file => path.join(dir, file)));
	}
	const loaded = await loadExtensions(files, root);
	if (loaded.errors.length > 0) throw new Error(`A pack did not load: ${JSON.stringify(loaded.errors)}`);
	const reducers = sessionReducerIdentities()
		.filter(({ moduleHash }) => moduleHash !== undefined)
		.map(({ id }) => id);
	if (reducers.length === 0) throw new Error("The packs registered no session reducer");
	return reducers;
}

function recordOf(manager: SessionManager, compactionId: string | undefined): ResumeRecord | undefined {
	const compaction = compactionId === undefined ? undefined : manager.getEntry(compactionId);
	if (compaction?.type !== "compaction") throw new Error("A compaction was not written");
	return readResumeRecord(compaction, manager.getSessionId());
}

/** The states of a session that received nothing. */
async function emptyStates(): Promise<Record<string, string>> {
	const manager = SessionManager.inMemory();
	try {
		const kept = manager.appendMessage({ role: "user", content: "Start.", timestamp: Date.now() });
		return recordOf(manager, manager.appendCompaction("empty", undefined, kept, 1))?.reducers.states ?? {};
	} finally {
		await manager.close();
	}
}

async function generate(
	root: string,
	{ hours, rate, people }: BusySession,
	entriesOf: MessageEntries,
): Promise<BusySizeRow[]> {
	const nativeDate = Date;
	let now = START;
	globalThis.Date = new Proxy(nativeDate, {
		construct: (target, args, newTarget) => Reflect.construct(target, args.length === 0 ? [now] : args, newTarget),
		get: (target, key, receiver) => (key === "now" ? () => now : Reflect.get(target, key, receiver)),
	});
	const empty = await emptyStates();
	const manager = SessionManager.create(root, path.join(root, "sessions"), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	try {
		await manager.ensureOnDisk();
		const sessionId = manager.getSessionId();
		const byPeople = people ? peopleEntries(rate) : () => [];
		/** The newest 40 entries of the branch: a compaction keeps from the first of them on. */
		const newest: string[] = [];
		let entries = 0;
		const keep = (id: string) => {
			entries++;
			newest.push(id);
			if (newest.length > 40) newest.shift();
		};
		const call = (name: string, text: string, args: Record<string, unknown>, result: string, details: unknown) => {
			const id = `toolu_${hex(24)}`;
			keep(
				manager.appendMessage(
					assistant(
						[
							{ type: "text", text },
							{ type: "toolCall", id, name, arguments: args },
						],
						"toolUse",
					),
				),
			);
			if (name === "bash")
				keep(
					manager.appendCustomEntry("tool_execution_start", {
						toolCallId: id,
						toolName: name,
						startedAt: new Date().toISOString(),
						args: { command: result.slice(0, 100) },
					}),
				);
			keep(
				manager.appendMessage({
					role: "toolResult",
					toolCallId: id,
					toolName: name,
					content: [{ type: "text", text: result }],
					details,
					isError: false,
					timestamp: Date.now(),
				}),
			);
		};
		keep(manager.appendMessage({ role: "user", content: "Start.", timestamp: Date.now() }));
		call("todo", "The list.", {}, "The list is updated.", { op: "init", phases: fullTodoList() });
		const rows: BusySizeRow[] = [];
		for (let hour = COMPACTION_HOURS, index = 0; hour <= hours; hour += COMPACTION_HOURS) {
			const from = START + (hour - COMPACTION_HOURS) * HOUR;
			for (let n = 0; n < rate * COMPACTION_HOURS; n++, index++) {
				now = from + Math.floor(((n + random()) * HOUR) / rate);
				const message = receive(index, now, sessionId);
				for (const { customType, data, content } of entriesOf(message, [
					...usualEntries(message),
					...byPeople(message),
				]))
					keep(
						content === undefined
							? manager.appendCustomEntry(customType, data)
							: manager.appendCustomMessageEntry(customType, content, true, data),
					);
				keep(
					manager.appendCustomMessageEntry(
						"envoy-message",
						`envoy:\n  from: ${message.sender}\n  id: ${message.eventId}\n${prose(150)}`,
						true,
						{
							event_id: message.eventId,
							dedupe_key: message.dedupeKey,
							envoyCard: uuid(),
							handOver: "fold",
							wake: "fold",
						},
					),
				);
				// The other entries of that session, for each message it had.
				if (random() < 0.46) call("bash", prose(100), { command: prose(200 + below(2_600)) }, prose(200), {});
				if (random() < 0.9)
					keep(
						manager.appendCustomEntry("legion-phase-stall", {
							state: "waiting",
							count: below(5),
							reported: false,
							lastMessage: prose(300),
						}),
					);
				if (random() < 0.4) {
					const { api, provider, model, usage, stopReason } = assistant([], "stop");
					manager.appendModelUsage(
						{ purpose: "title", api, provider, model, usage, stopReason },
						{ sessionId, parentId: manager.getLeafId() },
					);
					entries++;
				}
				if (random() < 0.075) keep(manager.appendCustomMessageEntry("async-result", prose(200), true, {}));
			}
			now = START + hour * HOUR;
			const record = recordOf(
				manager,
				await manager.appendCompactionBuilt(prose(3_000), "short", newest[0]!, 900_000),
			);
			entries++;
			const states = record?.reducers.states ?? {};
			rows.push({
				hour,
				messages: index,
				entries,
				...(record && { bytes: bytesOf(record) }),
				states: Object.fromEntries(Object.entries(states).map(([id, state]) => [id, bytesOf(state)])),
				...(record?.ids && { idSet: bytesOf(record.ids) }),
				copies: bytesOf(record?.carried ?? []),
				unfed: Object.keys(states).filter(id => states[id] === empty[id]),
			});
		}
		return rows;
	} finally {
		await manager.close();
		globalThis.Date = nativeDate;
	}
}

if (import.meta.main) {
	try {
		const [root, input] = process.argv.slice(2);
		if (!root || !input) throw new Error("The fixture needs a directory and a session");
		const session = JSON.parse(input) as BusySession;
		await Settings.init({
			agentDir: path.join(root, "agent"),
			inMemory: true,
			overrides: { "memory.backend": "off" },
		});
		const reducers = await loadPacks(session.packs, root);
		const entriesOf = session.entriesModule
			? ((await import(session.entriesModule)) as { default: MessageEntries }).default
			: (_message: BusyMessage, usual: readonly MessageEntry[]) => usual;
		const result: BusySizeResult = { reducers, rows: await generate(root, session, entriesOf) };
		process.stdout.write(`${JSON.stringify(result)}\n`);
	} catch (error) {
		process.stdout.write(`${JSON.stringify({ failure: String(error) })}\n`);
		process.exitCode = 1;
	}
}
