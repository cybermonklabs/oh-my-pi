/**
 * Drives a user-prompted wake turn of a subagent that yields and then ends on a guard failure of the kind argv names,
 * whose job manager publishes the turn's result and answers its delivery receipt with a rejection, as a worker's link
 * call does once the link closes. With `relaying` as the second argument, a peer's message woke the turn too, the turn
 * relays its output to that peer, and the receipt rejects while that relay is still on its way. Prints as JSON what the
 * process sink took and the rejections the process saw unhandled. It runs in a process of its own: Bun's test runner
 * fails a test on any unhandled rejection, so in a test a receipt rejection the turn drops would hide whether the
 * failure was lost.
 */
import { spyOn } from "bun:test";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import {
	HistoryGuardRevokedError,
	SessionHistoryNotLoadedError,
} from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { attachIrcWakeTurnMonitor } from "@oh-my-pi/pi-coding-agent/task/executor";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { captureHistoryFailureSink, type HistoryFailureKind, macrotask } from "../helpers/history-failure";
import { createSessionDefaults } from "../helpers/session-defaults";

const FAILURES = { fence: SessionHistoryNotLoadedError, revoked: HistoryGuardRevokedError } as const;
const kind = process.argv[2] as HistoryFailureKind;
const relaying = process.argv[3] === "relaying";
if (!(kind in FAILURES) || (process.argv[3] !== undefined && !relaying)) {
	throw new Error("usage: wake-receipt-rejection-probe <fence|revoked> [relaying]");
}

const unhandled: string[] = [];
process.on("unhandledRejection", reason => {
	unhandled.push(reason instanceof Error ? reason.message : String(reason));
});

const id = "WakeReceiptLost";
const failure = new FAILURES[kind]("finish the wake turn");
const listeners: Array<(event: AgentSessionEvent) => void> = [];
const messages: unknown[] = [];
let observer: ((records: CustomMessage[]) => ((error?: unknown) => void | Promise<void>) | undefined) | undefined;
let receipts = 0;
const session = {
	...createSessionDefaults(),
	settings: Settings.isolated(),
	subscribe: (listener: (event: AgentSessionEvent) => void) => {
		listeners.push(listener);
		return () => listeners.splice(listeners.indexOf(listener), 1);
	},
	getLastAssistantMessage: () => messages.at(-1),
	setIrcWakeTurnObserver: (next: typeof observer) => {
		observer = next;
	},
	trackIrcReply: () => {},
	asyncJobManager: {
		publishCompleted: () => id,
		awaitDelivery: () => {
			receipts++;
			const lost = new Error("the worker link closed");
			if (!relaying) return Promise.reject(lost);
			const { promise, reject } = Promise.withResolvers<boolean>();
			setTimeout(() => reject(lost), 0);
			return promise;
		},
	},
} as unknown as AgentSession;
const emit = (event: unknown) => {
	// A listener may unsubscribe while the event is dispatched.
	for (const listener of listeners.slice()) listener(event as AgentSessionEvent);
};

const dir = TempDir.createSync("@omp-wake-receipt-");
AgentRegistry.global().register({
	id: "OwnerAgent",
	displayName: "OwnerAgent",
	kind: "sub",
	session: null,
	status: "idle",
});
AgentRegistry.global().register({
	id,
	displayName: id,
	kind: "sub",
	session,
	sessionFile: null,
	status: "running",
	parentId: "OwnerAgent",
});
attachIrcWakeTurnMonitor(session, {
	id,
	agent: { name: "scout", description: "test", systemPrompt: "test", source: "bundled" },
	eventBus: new EventBus(),
	storeMaskCwd: "/tmp",
	structured: false,
	artifactsDir: dir.path(),
});
const relayed = Promise.withResolvers<void>();
if (relaying) {
	// The relay to the peer outlasts the link: its receipt comes back after the delivery receipt was lost.
	spyOn(IrcBus.prototype, "send").mockImplementation(async message => {
		await Bun.sleep(20);
		relayed.resolve();
		return { outcome: "injected", to: message.to } as never;
	});
}
const finishTurn = observer?.([
	{ role: "user", content: "status?", attribution: "user", timestamp: Date.now() } as unknown as CustomMessage,
	...(relaying
		? [
				{
					role: "custom",
					customType: "irc",
					content: "status?",
					display: true,
					details: { from: "PeerAgent", id: "irc-status" },
					timestamp: Date.now(),
				} as unknown as CustomMessage,
			]
		: []),
]);
if (!finishTurn) throw new Error("the wake observer did not watch the turn");
const yieldMessage = {
	role: "assistant",
	content: [{ type: "toolCall", id: "tool-wake-yield", name: "yield", arguments: { data: "status" } }],
	stopReason: "toolUse",
};
messages.push(yieldMessage);
emit({ type: "message_end", message: yieldMessage });
emit({
	type: "tool_execution_end",
	toolCallId: "tool-wake-yield",
	toolName: "yield",
	result: { content: [{ type: "text", text: "Result submitted." }], details: { status: "success", data: "status" } },
	isError: false,
});
const sink = captureHistoryFailureSink();
try {
	await finishTurn(failure);
	if (relaying) await relayed.promise;
	await macrotask();
	console.log(
		JSON.stringify({
			receipts,
			reports: sink.reports.map(report => ({ work: report.work, failure: report.error === failure })),
			unhandled,
		}),
	);
} finally {
	sink.restore();
	dir.remove();
}
