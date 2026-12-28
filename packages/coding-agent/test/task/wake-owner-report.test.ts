/**
 * The owner rule of a wake turn: its report goes to the owner conversation that asked, captured where it asked.
 * When that conversation has ended or cannot be identified, the report goes to the owner's name by one IRC message,
 * marked, naming the conversation it answered when that is known; never to another conversation as its result.
 */
import { afterEach, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager, NO_OWNER_CONVERSATION } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { AgentProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/agent-protocol";
import { IrcBus, type IrcSend } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { conversationOf, type OwnerConversation, sessionNameOf } from "@oh-my-pi/pi-coding-agent/irc/owner-report";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { attachIrcWakeTurnMonitor } from "@oh-my-pi/pi-coding-agent/task/executor";
import { YieldTool } from "@oh-my-pi/pi-coding-agent/tools/yield";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { useRouteRows } from "../helpers/model-route-rows";

const rows = useRouteRows({ name: "executor-irc-wake-recovery" });
const parent = "WakeParent";
const child = "WakeChild";
const marker = "REPORT-FOR-THE-ASKING-CONVERSATION-7641";
const unconfirmed = "It is not a task result of this conversation.";

afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

/** A parent conversation under the owner's name: a main session whose delivery sink takes its own instance only. */
function parentSession(manager: AsyncJobManager): AgentSession {
	const { live } = rows.session({
		model: rows.sol,
		extra: { agentId: parent, agentKind: "main", asyncJobManager: manager },
		answer: () => ({ content: ["parent acknowledges"] }),
	});
	AgentRegistry.global().register({ id: parent, kind: "main", displayName: parent, status: "idle", session: live });
	return live;
}

function holdStep() {
	const ready = Promise.withResolvers<void>();
	const go = Promise.withResolvers<void>();
	const step: AgentTool = {
		name: "hold_step",
		label: "hold",
		description: "hold until released",
		parameters: type({}),
		execute: async () => {
			ready.resolve();
			await go.promise;
			return { content: [{ type: "text", text: "done" }] };
		},
	};
	return { ready, go, step };
}

const called = (name: string, args: Record<string, unknown> = {}) => ({
	content: [{ type: "toolCall" as const, name, arguments: args }],
});

/**
 * A kept-alive child of `parent` whose first wake request holds in a tool call, then answers with the marker (or
 * as `reply` says, by call number). `spawner`: the parent conversation that spawned it.
 */
function heldChild(
	manager: AsyncJobManager,
	options: { tools?: AgentTool[]; reply?: (call: number) => MockResponse; spawner?: OwnerConversation } = {},
) {
	const held = holdStep();
	let calls = 0;
	const { live } = rows.session({
		model: rows.sol,
		tools: [held.step, ...(options.tools ?? [])],
		extra: { agentId: child, agentKind: "sub", asyncJobManager: manager },
		answer: () => {
			const call = ++calls;
			if (call === 1) return called(held.step.name);
			return options.reply?.(call) ?? { content: [marker] };
		},
	});
	AgentRegistry.global().register({
		id: child,
		displayName: child,
		kind: "sub",
		parentId: parent,
		session: live,
		status: "idle",
	});
	attachIrcWakeTurnMonitor(live, {
		id: child,
		agent: { name: "task", description: "test", systemPrompt: "test", source: "bundled" },
		structured: false,
		storeMaskCwd: rows.dir,
		...(options.spawner ? { spawner: options.spawner } : {}),
	});
	return { live, ...held };
}

interface Seen {
	/** Records that hold the marker as a marked report: a direct IRC message that says it is no task result here. */
	marked: string[];
	/** Every other message that holds the marker: a job result, or an unmarked message. */
	unmarked: number;
}

function seenBy(live: AgentSession): Seen {
	const seen: Seen = { marked: [], unmarked: 0 };
	for (const message of live.agent.state.messages) {
		const text = JSON.stringify(message);
		if (!text.includes(marker)) continue;
		const details =
			message.role === "custom" && message.details && typeof message.details === "object"
				? message.details
				: undefined;
		const body = details ? Reflect.get(details, "message") : undefined;
		if (typeof body === "string" && Reflect.get(details!, "wakeRelay") === true && body.includes(unconfirmed)) {
			seen.marked.push(body);
		} else {
			seen.unmarked++;
		}
	}
	return seen;
}

/** The sends of `from` to `to`, as they enter the bus. */
function sendsOf(from: string, to: string): IrcSend[] {
	const sends: IrcSend[] = [];
	const bus = IrcBus.global();
	const send = bus.send.bind(bus);
	vi.spyOn(bus, "send").mockImplementation((msg, signal) => {
		if (msg.from === from && msg.to === to) sends.push(msg);
		return send(msg, signal);
	});
	return sends;
}

async function settle(live: AgentSession, manager: AsyncJobManager, ...owners: AgentSession[]): Promise<void> {
	await withTimeout(live.waitForIdle(), 5_000, "the child did not finish");
	await withTimeout(live.waitForIrcReplies(), 5_000, "the child's relay did not settle");
	await manager.waitForAll();
	await manager.drainDeliveries({ filter: { ownerId: parent } });
	for (const owner of owners) await withTimeout(owner.waitForIdle(), 5_000, "a parent did not finish");
}

it.each(["mid-turn", "before-wake"] as const)(
	"reports to an ended asking conversation by one marked IRC message naming its session and title: %s",
	async when => {
		const manager = new AsyncJobManager({});
		const first = parentSession(manager);
		await first.sessionManager.setSessionName("Owner planning", "user");
		const asked = sessionNameOf(first);
		expect(asked).toEqual({
			sessionId: first.sessionManager.getSessionId(),
			title: "Owner planning",
			entryId: first.sessionManager.getLeafId() ?? undefined,
		});
		const { live, ready, go } = heldChild(manager);
		const toParent = sendsOf(child, parent);
		let second: AgentSession | undefined;
		try {
			if (when === "before-wake") second = parentSession(manager);
			const sent = await IrcBus.global().send({
				from: parent,
				to: child,
				body: "work for the first conversation",
				fromInstance: first.instanceId,
				fromSession: asked,
			});
			expect(sent.outcome).toBe("woken");
			await withTimeout(ready.promise, 3_000, "the wake did not start");
			// The owner's `/new`: another conversation takes the name while the turn runs.
			second ??= parentSession(manager);
			go.resolve();
			await settle(live, manager, first, second);
			const job = manager.getJob(child);
			// Mid-turn, the job is bound to the conversation that asked and refused to the one that took the name.
			// Before the wake, the name held no asker: no job is registered.
			expect(job?.ownerInstanceId).toBe(when === "mid-turn" ? first.instanceId : undefined);
			const atSecond = seenBy(second);
			expect(atSecond.unmarked).toBe(0);
			expect(atSecond.marked).toHaveLength(1);
			expect(atSecond.marked[0]).toContain(`session ${asked!.sessionId} ("Owner planning")`);
			expect(seenBy(first)).toEqual({ marked: [], unmarked: 0 });
			// One message to the owner's name, with no session instance: never a relay to the ended conversation.
			expect(toParent).toHaveLength(1);
			expect(toParent[0]!.toInstance).toBeUndefined();
		} finally {
			go.resolve();
			await manager.dispose({ timeoutMs: 1_000 });
		}
	},
);

it("reports once to the asking conversation that holds the name when an ended one asked too", async () => {
	const manager = new AsyncJobManager({});
	const first = parentSession(manager);
	const { live, ready, go } = heldChild(manager);
	live.yieldQueue.register<string>("peer-wake", {
		build: ([message]) => ({
			role: "custom",
			customType: "irc:incoming",
			content: message!,
			display: false,
			details: { id: "peer-request", from: "WakePeer", message },
			attribution: "agent",
			timestamp: Date.now(),
		}),
	});
	const toParent = sendsOf(child, parent);
	let second: AgentSession | undefined;
	try {
		await withTimeout(
			live.yieldQueue.enqueueWithReceipt("peer-wake", "peer asks"),
			5_000,
			"the wake was not delivered",
		);
		await withTimeout(ready.promise, 3_000, "the wake did not start");
		// Both conversations of the owner steer into the held turn; the first then ends.
		const fromFirst = await IrcBus.global().send({
			from: parent,
			to: child,
			body: "from the first conversation",
			fromInstance: first.instanceId,
		});
		expect(fromFirst.outcome).toBe("injected");
		second = parentSession(manager);
		const fromSecond = await IrcBus.global().send({
			from: parent,
			to: child,
			body: "from the second conversation",
			fromInstance: second.instanceId,
		});
		expect(fromSecond.outcome).toBe("injected");
		go.resolve();
		await settle(live, manager, first, second);
		// The holder gets the one report, as its job; the ended asker gets no message: a second, marked one would
		// land in the holder's conversation too and duplicate the report.
		const job = manager.getJob(child);
		expect(job?.ownerInstanceId).toBe(second.instanceId);
		expect(job?.status).toBe("completed");
		expect(toParent).toHaveLength(0);
		expect(seenBy(first)).toEqual({ marked: [], unmarked: 0 });
		expect(seenBy(second).marked).toHaveLength(0);
	} finally {
		go.resolve();
		await manager.dispose({ timeoutMs: 1_000 });
	}
});

/**
 * Astra's round-4 repro: the parent writes `agent://<child>`, then its name changes hands before the message is
 * delivered. The report never reaches another session as its task result: what reaches the name is the marked
 * report. An instance the bus read from the sender's name (`normal`, `reregister`) names no conversation that asked.
 */
it.each(["explicit", "optional", "reregister", "normal"] as const)(
	"never hands a report to a session that took the asking conversation's name: %s",
	async mode => {
		const manager = new AsyncJobManager({});
		const first = parentSession(manager);
		const registry = AgentRegistry.global();
		const { live, ready, go } = heldChild(manager);
		const seen: Array<{ instance: string | undefined; guessed: boolean }> = [];
		live.subscribe(event => {
			if (event.type !== "irc_message") return;
			const details = event.message.details as Record<string, unknown>;
			seen.push({
				instance: typeof details.fromInstance === "string" ? details.fromInstance : undefined,
				guessed: details.fromInstanceGuessed === true,
			});
			if (mode === "reregister")
				registry.register({ id: parent, kind: "main", displayName: parent, session: first, status: "idle" });
		});
		const session = {
			taskDepth: 1,
			agentRegistry: registry,
			getAgentId: () => parent,
			...(mode === "explicit" ? { getAgentSession: () => first } : {}),
			getSessionFile: () => null,
			settings: first.settings,
			asyncJobManager: manager,
		};
		try {
			const sending = new AgentProtocolHandler().write(new URL(`agent://${child}`) as never, "work for first", {
				session,
			} as never);
			if (mode !== "normal") expect(registry.unregister(parent)).toBe(true);
			const written = await sending;
			expect(written.isError).toBe(false);
			const messageJob = written.details?.message?.jobId;
			expect(messageJob).toBeString();
			await manager.getJob(messageJob!)!.promise;
			await withTimeout(ready.promise, 3_000, "the wake did not start");
			const next = mode === "normal" || mode === "reregister" ? first : parentSession(manager);
			go.resolve();
			await settle(live, manager, next);
			expect(seen).toEqual([
				mode === "explicit"
					? { instance: first.instanceId, guessed: false }
					: mode === "normal"
						? { instance: first.instanceId, guessed: true }
						: { instance: undefined, guessed: false },
			]);
			const atNext = seenBy(next);
			expect(atNext.unmarked).toBe(0);
			expect(atNext.marked).toHaveLength(1);
			if (mode === "explicit") expect(atNext.marked[0]).toContain(`session ${first.sessionManager.getSessionId()}`);
			else expect(atNext.marked[0]).toContain("could not be identified");
			if (next !== first) expect(seenBy(first)).toEqual({ marked: [], unmarked: 0 });
			// With no conversation under the name as the wake started, the job is bound to none.
			const job = manager.getJob(child);
			expect(job?.ownerInstanceId).toBe(
				mode === "explicit" || mode === "optional" ? NO_OWNER_CONVERSATION : undefined,
			);
		} finally {
			go.resolve();
			await manager.dispose({ timeoutMs: 1_000 });
		}
	},
);

/**
 * The round-4 unasked-yield probe: a broadcast wakes the child, which yields a report nobody asked for. Before the
 * yield the owner stays ("same"), runs `/new` ("new"), or runs `/branch` from the spawning conversation's first prompt
 * into a session file that never spawned the child ("branch"): a branch is another conversation, as a `/new` is.
 */
it.each(["same", "new", "branch"] as const)(
	"reports an unasked yield to the conversation that spawned the child, never to a later one: %s",
	async conversation => {
		const manager = new AsyncJobManager({});
		const main = parentSession(manager);
		if (conversation === "branch") {
			await main.prompt("First question of the spawning conversation");
			await withTimeout(main.waitForIdle(), 5_000, "the parent's first turn did not finish");
		}
		const spawner = conversationOf(main);
		const spawnedIn = main.sessionManager.getSessionId();
		const { live, ready, go } = heldChild(manager, {
			tools: [new YieldTool({} as never)],
			spawner,
			reply: call => (call === 2 ? called("yield", { data: { result: marker } }) : { content: ["stop"] }),
		});
		const toParent = sendsOf(child, parent);
		try {
			const sent = await IrcBus.global().send({
				from: parent,
				to: child,
				body: "progress for everyone",
				broadcast: true,
				fromInstance: main.instanceId,
			});
			expect(sent.outcome).toBe("woken");
			await withTimeout(ready.promise, 3_000, "the broadcast did not wake the child");
			expect(manager.getJob(child)).toBeUndefined();
			if (conversation === "new") expect(await main.newSession()).toBe(true);
			if (conversation === "branch") {
				const first = main.getUserMessagesForBranching()[0];
				if (!first) throw new Error("Expected the spawning conversation's first prompt");
				expect((await main.branch(first.entryId)).cancelled).toBe(false);
				expect(main.sessionManager.getSessionId()).not.toBe(spawnedIn);
			}
			go.resolve();
			await settle(live, manager, main);
			const job = manager.getJob(child);
			const atMain = seenBy(main);
			if (conversation === "same") {
				expect(job?.ownerInstanceId).toBe(spawner!.instanceId);
				expect(job?.status).toBe("completed");
				expect(toParent).toHaveLength(0);
				expect(atMain.marked).toHaveLength(0);
			} else {
				expect(job).toBeUndefined();
				expect(toParent).toHaveLength(1);
				expect(atMain.unmarked).toBe(0);
				expect(atMain.marked).toHaveLength(1);
				expect(atMain.marked[0]).toContain(`session ${spawnedIn}`);
			}
		} finally {
			go.resolve();
			await manager.dispose({ timeoutMs: 1_000 });
		}
	},
);

/**
 * Astra's round-4 steer probe: a peer wakes the child, and a parent steer joins the turn. A steer whose send named
 * its conversation reports to it; one the bus filled in from the parent's name names none.
 */
it.each(["stable", "named-switch", "unnamed-switch", "unnamed-stable"] as const)(
	"reports a turn a parent steer joined to the steering conversation only: %s",
	async mode => {
		const manager = new AsyncJobManager({});
		const main = parentSession(manager);
		const before = main.instanceId;
		const asked = sessionNameOf(main);
		const peer = "WakePeer";
		const { live: peerLive } = rows.session({
			model: rows.sol,
			extra: { agentKind: "sub", agentId: peer },
			answer: () => ({ content: ["peer done"] }),
		});
		AgentRegistry.global().register({
			id: peer,
			displayName: peer,
			kind: "sub",
			parentId: parent,
			session: peerLive,
			status: "idle",
		});
		const { live, ready, go } = heldChild(manager);
		const bus = IrcBus.global();
		const toParent = sendsOf(child, parent);
		try {
			const peerReply = bus.wait(peer, { from: child }, 2_500);
			const woke = await bus.send({ from: peer, to: child, body: "start", fromInstance: peerLive.instanceId });
			expect(woke.outcome).toBe("woken");
			await withTimeout(ready.promise, 3_000, "the peer's wake did not start");
			const named = mode === "stable" || mode === "named-switch";
			const steer = await bus.send({
				from: parent,
				to: child,
				body: "report to me",
				...(named ? { fromInstance: before, fromSession: asked } : {}),
			});
			expect(steer.outcome).toBe("injected");
			// The child takes the steer when its held tool call returns: after the switch, when the conversation the
			// steer named no longer holds the parent's name.
			if (mode.endsWith("switch")) expect(await main.newSession()).toBe(true);
			go.resolve();
			await settle(live, manager, main);
			expect((await peerReply)?.body).toContain(marker);
			const job = manager.getJob(child);
			const atMain = seenBy(main);
			if (mode === "stable") {
				expect(job?.ownerInstanceId).toBe(before);
				expect(job?.status).toBe("completed");
				expect(toParent).toHaveLength(0);
				expect(atMain.marked).toHaveLength(0);
			} else {
				expect(job).toBeUndefined();
				expect(toParent).toHaveLength(1);
				expect(atMain.unmarked).toBe(0);
				expect(atMain.marked).toHaveLength(1);
				expect(atMain.marked[0]).toContain(
					mode === "named-switch" ? `session ${asked!.sessionId}` : "could not be identified",
				);
			}
		} finally {
			go.resolve();
			await manager.dispose({ timeoutMs: 1_000 });
		}
	},
);

/** The source of every production file, for the publish-site census below. */
async function sources(): Promise<Array<{ file: string; text: string }>> {
	const root = path.join(import.meta.dir, "../../src");
	const files: Array<{ file: string; text: string }> = [];
	for await (const file of new Bun.Glob("**/*.ts").scan({ cwd: root })) {
		files.push({ file, text: await Bun.file(path.join(root, file)).text() });
	}
	return files;
}

/** The call starting at `start` (its opening parenthesis), up to its matching close. */
function callAt(text: string, start: number): string {
	let depth = 0;
	for (let i = start; i < text.length; i++) {
		if (text[i] === "(") depth++;
		else if (text[i] === ")" && --depth === 0) return text.slice(start, i + 1);
	}
	return text.slice(start);
}

it("routes every publish site of an owner's report through the owner rule, as found in the source", async () => {
	const files = await sources();
	expect(files.length).toBeGreaterThan(100);
	// Every call that publishes a completed result as a job. The wire forwarders pass their caller's options on.
	const published: string[] = [];
	for (const { file, text } of files) {
		for (const match of text.matchAll(/\.publishCompleted\(/g)) {
			const call = callAt(text, match.index! + match[0].length - 1);
			if (/^\(type, label, result, options\)$/.test(call)) continue;
			published.push(file);
			// A published report names the conversation it is for.
			expect({ file, bound: call.includes("ownerInstanceId") }).toEqual({ file, bound: true });
		}
	}
	expect(published).toEqual(["task/executor.ts"]);
	const executor = files.find(entry => entry.file === "task/executor.ts")!.text;
	// The wake job: every task job the wake monitor registers is bound by the owner rule.
	const monitor = executor.slice(executor.indexOf("export function attachIrcWakeTurnMonitor"));
	const registrations = [...monitor.matchAll(/manager\.register\(\s*"task"/g)];
	expect(registrations).toHaveLength(1);
	expect(callAt(monitor, registrations[0]!.index! + "manager.register".length)).toMatch(/\bownerInstanceId,/);
	expect(monitor).toContain("const binding = ownerBinding();");
	// Its settlement: the one place that settles the wake job's outcome takes the owner's one report.
	expect([...monitor.matchAll(/\.settle\(wakeJob\.outcome\)/g)]).toHaveLength(1);
	expect([...monitor.matchAll(/wakeJob\.outcome\.(resolve|reject)\(/g)]).toHaveLength(0);
	// The relay sends: the one wake-turn relay skips the owner, whose report has its own route.
	const sends = [...executor.matchAll(/\bbus\.send\(/g)];
	expect(sends).toHaveLength(1);
	expect(executor).toContain("if (source.from === args.ownerReportedId) continue;");
	// No other production file sends a wake relay of its own.
	for (const { file, text } of files) {
		if (file === "task/executor.ts" || file === "irc/owner-report.ts") continue;
		expect({ file, relays: /^\s*wakeRelay: true,$/m.test(text) }).toEqual({ file, relays: false });
	}
});

/** Whether `index` in `text` is on a comment line: a line comment, or a line of a block comment. */
function onCommentLine(text: string, index: number): boolean {
	const line = text.slice(text.lastIndexOf("\n", index) + 1, index).trimStart();
	return line.startsWith("//") || line.startsWith("*") || line.startsWith("/*");
}

interface Member {
	name: string;
	static: boolean;
	start: number;
	end: number;
	body: string;
}

/**
 * The members of the class `className` in `text`, each from its signature (one tab in, as the class body's members
 * are) to the next member's. A member written otherwise is not seen.
 */
function membersOf(text: string, className: string): Member[] {
	const open = new RegExp(`^export class ${className}\\b`, "m").exec(text);
	if (!open) throw new Error(`No class ${className} in the source`);
	const close = text.indexOf("\n}\n", open.index);
	const signature =
		/^\t((?:(?:public|private|protected|static|async|override|readonly|get|set)\s+)*)(#?[A-Za-z_$][\w$]*)\s*(?:<.*>)?\(/gm;
	signature.lastIndex = open.index;
	const members: Member[] = [];
	for (let match = signature.exec(text); match && match.index < close; match = signature.exec(text)) {
		const previous = members.at(-1);
		if (previous) previous.end = match.index;
		members.push({ name: match[2]!, static: /\bstatic\b/.test(match[1]!), start: match.index, end: close, body: "" });
	}
	for (const member of members) member.body = text.slice(member.start, member.end);
	return members;
}

/**
 * Each member of the session manager that assigns its session file, as found in the source. `undefined`: it moves the
 * session to another conversation's file, and each transition that reaches it is classified below. Text: it keeps the
 * conversation, and why.
 */
const MANAGER_FILE_CHANGES: Record<string, string | undefined> = {
	"#resetToNewSession": undefined,
	"#loadSessionFile": undefined,
	"#endDroppedSessionFile": undefined,
	createBranchedSession: undefined,
	fork: undefined,
	"#moveTo": "a move: the same transcript in another directory",
	"#moveOffSessionFile": "a move off a file another process writes: the same transcript in a file of its own",
	"#runParentMoveFollow": "follows the parent session's move: the same transcript in the moved directory",
	restoreState: "a transition's rollback: the state the transition left, whose id its instance change puts back",
};

/** The call sites of a session-file change that keep the conversation, by file (and member), with why. */
const KEEPS_THE_CONVERSATION: Record<string, string> = {
	"session/agent-session.ts #fork fork":
		"a whole-session fork copies every entry, and the conversation goes on in the copy",
	"slash-commands/builtin-session.ts dropSession":
		"/session delete ends the file, not the conversation: the session goes on in memory as the same instance",
	"task/executor.ts dropSession":
		"removes the file of a subagent session fork that never became ready: nothing ran in it",
	"main.ts claimOpenedSession": "claims the session startup opened, before any session runs on it",
};

it("gives a new instance to each change to another conversation's file unless it keeps the conversation", async () => {
	const files = await sources();
	expect(files.length).toBeGreaterThan(100);
	// The session manager's ways to change its file: every member that assigns it.
	const manager = new Map<string, { static: boolean; body: string }>();
	const managerSource = files.find(entry => entry.file === "session/session-manager.ts")!.text;
	for (const member of membersOf(managerSource, "SessionManager")) {
		const seen = manager.get(member.name);
		manager.set(member.name, {
			static: (seen?.static ?? false) || member.static,
			body: (seen?.body ?? "") + member.body,
		});
	}
	const assigning = [...manager].filter(([, member]) => /\b(?:this|manager)\.#sessionFile = /.test(member.body));
	expect(assigning.map(([name]) => name).sort()).toEqual(Object.keys(MANAGER_FILE_CHANGES).sort());
	// The members that reach a change to another conversation's file, through the manager's own calls.
	const leaving = new Set(Object.keys(MANAGER_FILE_CHANGES).filter(name => MANAGER_FILE_CHANGES[name] === undefined));
	const reaches = (name: string, seen = new Set([name])): boolean => {
		if (leaving.has(name)) return true;
		for (const call of manager.get(name)!.body.matchAll(/\b(?:this|manager)\.(#?[\w$]+)\(/g)) {
			const callee = call[1]!;
			if (!manager.has(callee) || seen.has(callee)) continue;
			seen.add(callee);
			if (reaches(callee, seen)) return true;
		}
		return false;
	};
	const reaching = [...manager].filter(([name]) => reaches(name));
	// A static member makes a manager of its own: no session runs on it yet.
	expect(
		reaching
			.filter(([, member]) => member.static)
			.map(([name]) => name)
			.sort(),
	).toEqual(["#open", "continueRecent", "create", "forkFrom", "inMemory"]);
	const entries = reaching.filter(([name, member]) => !member.static && !name.startsWith("#")).map(([name]) => name);
	expect(entries.length).toBeGreaterThan(0);
	// Every call of one on a session manager (a receiver named `…sessionManager` or `…manager`; one named otherwise
	// is not seen) moves a session to another conversation's file. In AgentSession the member making the call gives
	// the session a new instance, or the call keeps the conversation.
	const session = membersOf(files.find(entry => entry.file === "session/agent-session.ts")!.text, "AgentSession");
	const call = new RegExp(String.raw`(#?[\w$]+)\??\.(${entries.join("|")})\(`, "g");
	const begins: string[] = [];
	const kept = new Set<string>();
	const unclassified: string[] = [];
	for (const { file, text: source } of files) {
		if (file === "session/session-manager.ts") continue;
		for (const match of source.matchAll(call)) {
			const [, receiver, entry] = match;
			if (onCommentLine(source, match.index!) || !/(?:sessionManager|[mM]anager)$/.test(receiver!)) continue;
			if (receiver === "SessionManager") continue;
			const member =
				file === "session/agent-session.ts"
					? session.find(candidate => candidate.start <= match.index! && match.index! < candidate.end)
					: undefined;
			if (member?.body.includes("this.#beginInstanceChange()")) {
				begins.push(`${member.name} ${entry}`);
				continue;
			}
			const site = member ? `${file} ${member.name} ${entry}` : `${file} ${entry}`;
			if (KEEPS_THE_CONVERSATION[site]) kept.add(site);
			else unclassified.push(site);
		}
	}
	expect(unclassified).toEqual([]);
	// Each keep names a site still in the source.
	expect([...kept].sort()).toEqual(Object.keys(KEEPS_THE_CONVERSATION).sort());
	expect(begins).toEqual(
		expect.arrayContaining([
			"#newSession newSession",
			"#switchSession setSessionFile",
			"#branchIntoNewSession createBranchedSession",
			"#branchIntoNewSession newSession",
			"#branchFromBtw createBranchedSession",
		]),
	);
});

/** The transitions that end the owner's jobs and keep the instance, with why: none may go on as the conversation. */
const ENDS_JOBS_WITHOUT_ANOTHER_CONVERSATION: Record<string, string> = {
	"#disposeOwnedAsyncJobs": "disposal ends the session itself: no conversation goes on in it",
};

it("gives a new instance to each transition that ends the owner's jobs", async () => {
	const files = await sources();
	const session = membersOf(files.find(entry => entry.file === "session/agent-session.ts")!.text, "AgentSession");
	// A transition that cancels or retires the owner's jobs ends what its conversation asked for, so it is another
	// conversation: a session that kept the instance would lose the report its conversation still waits for.
	const ending = session.filter(member => /this\.#(?:cancelOwnAsyncJobs|retireOwnAsyncWork)\(/.test(member.body));
	expect(ending.map(member => member.name)).toEqual(
		expect.arrayContaining(["#newSession", "#switchSession", "#branchIntoNewSession", "#resetSessionContext"]),
	);
	const keeping = ending
		.filter(member => !member.body.includes("this.#beginInstanceChange()"))
		.map(member => member.name)
		.sort();
	expect(keeping).toEqual(Object.keys(ENDS_JOBS_WITHOUT_ANOTHER_CONVERSATION).sort());
});

/**
 * Every task job a production file registers with no conversation bound, by file, with why its result never reaches
 * another conversation as its task result: the job is owned by a session's agent id (its `ownerId`), and every
 * transition that gives a session another conversation cancels or retires that owner's jobs with their pending
 * deliveries (`AgentSession.#cancelOwnAsyncJobs`, `#retireOwnAsyncWork`), checked below. The wake monitor's job,
 * in `task/executor.ts`, is bound by the owner rule (checked above).
 */
const UNBOUND_TASK_JOBS: Record<string, { sites: number; why: string }> = {
	"task/index.ts": { sites: 1, why: "the task tool's subagent run, owned by the calling session" },
	"task/restore.ts": { sites: 1, why: "a restored subagent's run, owned by its parent, the session that resumed it" },
	"task/workpool.ts": { sites: 2, why: "a work pool and its batches, owned by the pool's session" },
	"vibe/runtime.ts": { sites: 1, why: "a vibe turn, owned by the session that started the vibe" },
	"eval/agent-bridge.ts": { sites: 1, why: "an eval cell's agent run, owned by the evaluating session" },
	"modes/controllers/tan-command-controller.ts": {
		sites: 1,
		why: "a /tan clone's run, owned by the session that forked it",
	},
	"security/coordinator.ts": { sites: 1, why: "a security scan, owned by the session that started it" },
};

it("names every task job a production file registers, and why an unbound one stays with its conversation", async () => {
	const files = await sources();
	expect(files.length).toBeGreaterThan(100);
	const found: Record<string, number> = {};
	const unowned: string[] = [];
	const typeFromCaller: string[] = [];
	for (const { file, text } of files) {
		for (const match of text.matchAll(/(#?[\w$]+)\.register\(\s*([^\s,)]+)/g)) {
			if (onCommentLine(text, match.index!)) continue;
			const [, receiver, type] = match;
			if (type === '"task"') {
				found[file] = (found[file] ?? 0) + 1;
				const registration = callAt(text, match.index! + match[0].indexOf("("));
				if (file !== "task/executor.ts" && !/\bownerId\b/.test(registration)) unowned.push(file);
			} else if (/manager$/i.test(receiver!) && !type!.startsWith('"')) {
				// A job manager's registration whose type its caller names: a task job registered there is not seen here.
				typeFromCaller.push(file);
			}
		}
	}
	expect(found).toEqual({
		"task/executor.ts": 1,
		...Object.fromEntries(Object.entries(UNBOUND_TASK_JOBS).map(([file, { sites }]) => [file, sites])),
	});
	expect(unowned).toEqual([]);
	// The worker side's wire forwarder registers the type its worker's call named: that call is one of the sites above.
	expect(typeFromCaller).toEqual(["thread/services/async-jobs.ts"]);
	// Why an owned job stays with its conversation: each transition that gives the session another conversation (its
	// instance change) cancels or retires the owner's jobs.
	const session = membersOf(files.find(entry => entry.file === "session/agent-session.ts")!.text, "AgentSession");
	const changing = session.filter(member => member.body.includes("this.#beginInstanceChange()"));
	expect(changing.map(member => member.name)).toEqual(expect.arrayContaining(["#newSession", "#switchSession"]));
	for (const member of changing) {
		expect({
			member: member.name,
			retires: /this\.#(?:cancelOwnAsyncJobs|retireOwnAsyncWork)\(/.test(member.body),
		}).toEqual({ member: member.name, retires: true });
	}
});
