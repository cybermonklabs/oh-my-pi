import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { CoordinationDetails } from "../tools/details/wait";
import type { Settings } from "../config/settings";
import { IrcBus } from "./bus";
import { type AgentRegistryApi, agentTranscriptStorage } from "../registry/agent-registry";
import type { ToolSession } from "../tools/registry";
import { broadcastAudience, resolveMessageRecipient } from "../registry/message-recipient";
import type { SessionStorage } from "../session/session-storage";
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

/** The refusal of a message whose sender moved to another transcript while the message was being resolved. */
export function senderMovedError(senderId: string): string {
	return `${senderId} moved to another transcript before the message was sent; nothing was sent. Send it again.`;
}

/**
 * Send a direct message or, from a top-level agent only, a broadcast; delivery never waits for a reply. With
 * `sessionFileHint`, the sender's own transcript (in `sessionStorage`, else the sender's store), `to` is a name the
 * sender's session tree resolves (see {@link resolveMessageRecipient}). With `toAddress`, the caller resolved it
 * already: the message goes to the agent of that address or fails. A broadcast goes to the agents of the sender's tree
 * (see {@link broadcastAudience}), each bound to its address. Every message carries the sender's address as the send
 * starts (`fromAddress`, else the registry's), and none is sent once the sender has another.
 */
export async function executeSend(
	deps: {
		registry: AgentRegistryApi;
		senderId: string;
		sessionFileHint?: string | null;
		sessionStorage?: SessionStorage;
		toAddress?: number;
		fromAddress?: number;
	},
	params: { to: string; message: string; progress?: boolean; remote?: boolean },
): Promise<AgentToolResult<CoordinationDetails>> {
	const { registry, senderId, sessionFileHint } = deps;
	let to = params.to.trim();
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
	const sender = registry.get(senderId);
	// The sender as it asks: an agent that moves to another transcript takes a new address, and an answer to its
	// message would reach that transcript.
	const fromAddress = deps.fromAddress ?? sender?.address;
	const caller = {
		registry,
		senderId,
		callerFile: sessionFileHint,
		callerStorage: deps.sessionStorage ?? (sender && agentTranscriptStorage(sender)),
	};
	let toAddress = deps.toAddress;
	if (!isBroadcast && sessionFileHint && !params.remote && toAddress === undefined) {
		const recipient = await resolveMessageRecipient({ ...caller, named: to });
		if (recipient.kind === "refused") {
			return coordinationErrorResult(recipient.reason, { op: "send", from: senderId, to });
		}
		to = recipient.id;
		if (recipient.kind !== "name") toAddress = recipient.address;
		if (to === senderId)
			return coordinationErrorResult("Cannot send a message to yourself.", { op: "send", from: senderId, to });
	}

	let targets: { id: string; address?: number }[] = [{ id: to, address: toAddress }];
	if (isBroadcast) {
		const audience = await broadcastAudience(caller, () => registry.listVisibleTo(senderId));
		if ("reason" in audience) return coordinationErrorResult(audience.reason, { op: "send", from: senderId, to });
		targets = audience.targets;
	}
	if (registry.get(senderId)?.address !== fromAddress) {
		return coordinationErrorResult(senderMovedError(senderId), { op: "send", from: senderId, to });
	}
	const bus = IrcBus.global();
	// Each leg carries the address checked above: a delivery can move the sender before the next leg goes out.
	const receipts = await Promise.all(
		targets.map(target =>
			bus.send({
				from: senderId,
				to: target.id,
				body: message,
				localOnly: !params.remote,
				...(fromAddress === undefined ? {} : { fromAddress }),
				...(target.address === undefined ? {} : { toAddress: target.address }),
				...(isBroadcast ? { broadcast: true } : {}),
				...(params.progress ? { progress: true } : {}),
			}),
		),
	);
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
