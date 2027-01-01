import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { logger } from "@oh-my-pi/pi-utils";
import type { CoordinationDetails } from "../tools/details/wait";
import type { Settings } from "../config/settings";
import { IrcBus } from "./bus";
import type { IrcDeliveryReceipt } from "./irc-types";
import { type AgentRegistryApi, agentTranscriptStorage } from "../registry/agent-registry";
import type { ToolSession } from "../tools/registry";
import { ensurePersistedRoster } from "../registry/persisted-agents";
import { canSpawnAtDepth } from "../task/types";

import { cfgTaskMaxRecursionDepth, cfgTaskPeerMessaging } from "../task/settings";

function coordinationErrorResult(text: string, details: CoordinationDetails): AgentToolResult<CoordinationDetails> {
	return { content: [{ type: "text", text }], details, isError: true };
}

/**
 * Messaging is available to subagents (unless `task.peerMessaging` is off) and to top-level sessions able
 * to spawn peers. `subagent` marks a subagent at depth 0 (a `/tan` clone), which depth alone misses.
 */
export function isIrcEnabled(settings: Settings, taskDepth: number, subagent?: boolean): boolean {
	if (taskDepth > 0 || subagent) return cfgTaskPeerMessaging.get(settings);
	const maxDepth = cfgTaskMaxRecursionDepth.get(settings);
	return canSpawnAtDepth(maxDepth, taskDepth);
}

type SessionIdentity = Pick<ToolSession, "taskDepth" | "tanFork" | "advisor">;

/** Whether a tool session acts as a subagent: nested, a `/tan` clone, or an advisor of the primary. */
export function isSubagentToolSession(session: SessionIdentity): boolean {
	return (session.taskDepth ?? 0) > 0 || session.tanFork === true || session.advisor === true;
}

/** {@link isIrcEnabled} for a tool session, recognizing every kind of subagent it may be. */
export function isSessionIrcEnabled(session: SessionIdentity & Pick<ToolSession, "settings">): boolean {
	return isIrcEnabled(session.settings, session.taskDepth ?? 0, isSubagentToolSession(session));
}

/**
 * How long a send waits for its deliveries before it answers the sender. A delivery that takes longer is a parked
 * recipient's revive (or another instance's): the sender learns the message is on its way, and later any failure.
 */
export const SEND_ANSWER_MS = 1_000;

/**
 * Send a direct message or, from a top-level agent only, a broadcast; delivery never waits for a reply. The answer
 * says how each message reached its recipient. When the deliveries take longer than `answerWithinMs` (a parked
 * recipient is revived first), it says the message is on its way instead, and the deliveries go on: a recipient
 * whose delivery then fails tells the sender in a relay ({@link reportLateFailure}).
 */
export async function executeSend(
	deps: { registry: AgentRegistryApi; senderId: string; sessionFileHint?: string | null },
	params: { to: string; message: string; progress?: boolean; remote?: boolean },
	answerWithinMs = SEND_ANSWER_MS,
): Promise<AgentToolResult<CoordinationDetails>> {
	const { registry, senderId, sessionFileHint } = deps;
	const to = params.to.trim();
	const message = params.message;
	if (!to) return coordinationErrorResult("A recipient is required.", { op: "send", from: senderId });
	if (!message.trim())
		return coordinationErrorResult("A non-empty message is required.", { op: "send", from: senderId });
	if (to === senderId)
		return coordinationErrorResult("Cannot send a message to yourself.", { op: "send", from: senderId, to });
	const isBroadcast = to === "all";
	// A subagent's broadcast wakes every live peer for news that is almost never
	// theirs; it messages the one agent that can answer instead.
	if (isBroadcast && registry.get(senderId)?.kind !== "main")
		return coordinationErrorResult(
			"Only the main agent can broadcast. Message the one agent that can answer via `agent://<id>`.",
			{ op: "send", from: senderId, to },
		);
	// Restore parked recipients only when needed; never delay delivery to a live peer.
	if (!isBroadcast && sessionFileHint && !params.remote) {
		const recipient = registry.get(to);
		if (!recipient || recipient.status === "parked") {
			const sender = registry.get(senderId);
			await ensurePersistedRoster(registry, sessionFileHint, sender && agentTranscriptStorage(sender));
		}
	}

	const targets = isBroadcast ? registry.listVisibleTo(senderId).map(ref => ref.id) : [to];
	const parked = !isBroadcast && registry.get(to)?.status === "parked";
	const bus = IrcBus.global();
	const sends = targets.map(target =>
		bus.send({
			from: senderId,
			to: target,
			body: message,
			localOnly: !params.remote,
			...(isBroadcast ? { broadcast: true } : {}),
			...(params.progress ? { progress: true } : {}),
		}),
	);
	const receipts = await settledWithin(Promise.all(sends), answerWithinMs);
	if (!receipts) {
		sends.forEach((sending, index) => {
			void sending.then(
				receipt => reportLateFailure(senderId, message, receipt),
				(error: unknown) =>
					reportLateFailure(senderId, message, {
						to: targets[index]!,
						outcome: "failed",
						error: error instanceof Error ? error.message : String(error),
					}),
			);
		});
		const text = isBroadcast
			? `Broadcast on its way to ${targets.length} peer(s): some deliveries are still in progress. Each recipient whose delivery fails tells you so in a message.`
			: `On its way to ${to}: ${parked ? `${to} was parked and is being revived to receive it` : "its delivery is still in progress"}. If the delivery fails, a message from ${to} tells you so.`;
		return { content: [{ type: "text", text }], details: { op: "send", from: senderId, to }, isError: false };
	}
	const delivered = receipts.filter(receipt => receipt.outcome !== "failed");
	let text: string;
	if (isBroadcast) {
		text =
			targets.length === 0
				? "No live peers to broadcast to."
				: `Broadcast delivered to ${delivered.length} of ${targets.length} peer(s).`;
		if (receipts.length) {
			text += `\n${receipts
				.map(receipt =>
					receipt.outcome === "failed"
						? `- ${receipt.to}: failed — ${receipt.error ?? "not running"}`
						: `- ${receipt.to}: ${receipt.outcome}`,
				)
				.join("\n")}`;
		}
	} else {
		const receipt = receipts[0]!;
		const recipient = registry.get(to);
		const unavailable =
			!recipient || recipient.status === "aborted" || (!recipient.session && !IrcBus.global().hasReceiver(to));
		text =
			receipt.outcome === "failed"
				? `Failed: ${to} ${unavailable ? "is not running" : "could not receive the message"}. ${receipt.error ?? ""}`.trimEnd()
				: receipt.outcome === "revived"
					? `Queued for ${to} (was parked; revived).`
					: `Delivered to ${to}.`;
	}
	return {
		content: [{ type: "text", text }],
		details: { op: "send", from: senderId, to, receipts },
		isError: delivered.length === 0 && targets.length > 0,
	};
}

/** `pending`'s value if it settles within `ms`, else undefined; a rejection within `ms` rejects. */
async function settledWithin<T>(pending: Promise<T>, ms: number): Promise<T | undefined> {
	const late = Promise.withResolvers<undefined>();
	const timer = setTimeout(late.resolve, ms, undefined);
	try {
		return await Promise.race([pending, late.promise]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Tell `senderId` when `receipt` failed after its send answered that the message was on its way: a wake relay in the
 * recipient's name, which ends a wait for a message from it and asks for no reply. It goes as a bus notice
 * ({@link IrcBus.sendNotice}), so it settles no other message to the recipient.
 */
async function reportLateFailure(senderId: string, message: string, receipt: IrcDeliveryReceipt): Promise<void> {
	if (receipt.outcome !== "failed") return;
	const excerpt = message.replace(/\s+/g, " ").trim().slice(0, 200);
	const body =
		`Your message to \`${receipt.to}\` did not arrive: ${receipt.error ?? "its delivery failed"}. ` +
		`\`${receipt.to}\` has not seen it. The message began: "${excerpt}"`;
	let error: string | undefined;
	try {
		// A notice: it neither answers an earlier message to the recipient nor counts as the recipient's own reply.
		const relay = await IrcBus.global().sendNotice({
			from: receipt.to,
			to: senderId,
			body,
			wakeRelay: true,
			localOnly: true,
		});
		if (relay.outcome === "failed") error = relay.error ?? "failed";
	} catch (thrown) {
		error = thrown instanceof Error ? thrown.message : String(thrown);
	}
	if (error !== undefined) {
		logger.warn("IRC: could not tell a sender that its message did not arrive", {
			from: senderId,
			to: receipt.to,
			error,
		});
	}
}
