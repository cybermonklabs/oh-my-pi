import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { CoordinationDetails } from "../tools/details/wait";
import type { Settings } from "../config/settings";
import { IrcBus } from "./bus";
import type { BroadcastStopReason, IrcDeliveryReceipt } from "./irc-types";
import { type AgentRef, type AgentRegistryApi, agentTranscriptStorage } from "../registry/agent-registry";
import type { ToolSession } from "../tools/registry";
import { ensurePersistedRoster } from "../registry/persisted-agents";
import { canSpawnAtDepth } from "../task/types";

import { cfgTaskMaxRecursionDepth, cfgTaskPeerMessaging } from "../task/settings";

function coordinationErrorResult(text: string, details: CoordinationDetails): AgentToolResult<CoordinationDetails> {
	return { content: [{ type: "text", text }], details, isError: true };
}

/** The peers an `agent://all` broadcast goes to, and the visible ones it leaves out, from one roster read. */
interface BroadcastRecipients {
	/** The visible peers that run a turn when the broadcast is sent, as the registry knew them then. */
	running: AgentRef[];
	/** The visible peers left out because they run no turn (idle). */
	idle: string[];
}

/**
 * The peers an `agent://all` broadcast from `senderId` goes to, from one {@link AgentRegistryApi.listVisibleTo} read:
 * each listed peer that {@link AgentRegistryApi.isRunning} finds running a turn. That is the live session's own run
 * state, not only the registry status, which turns idle when the session's idle notice arrives. A broadcast starts no
 * agent: it wakes no idle one (an agent that finished, or whose run a kill stopped and left resumable), and that list
 * already leaves out parked and killed ones. A direct message still resumes an idle agent.
 */
function broadcastRecipients(registry: AgentRegistryApi, senderId: string): BroadcastRecipients {
	const recipients: BroadcastRecipients = { running: [], idle: [] };
	for (const ref of registry.listVisibleTo(senderId)) {
		if (registry.isRunning(ref)) recipients.running.push(ref);
		else recipients.idle.push(ref.id);
	}
	return recipients;
}

/**
 * Why a broadcast left a visible peer out: it ran no turn when the broadcast was sent (`idle`), or it stopped running
 * before its leg reached it ({@link BroadcastStopReason}).
 */
type BroadcastSkipReason = "idle" | BroadcastStopReason;

/** Each {@link BroadcastSkipReason}, in report order, with the cause its line gives. */
const SKIP_CAUSES: Readonly<Record<BroadcastSkipReason, string>> = {
	idle: "because a broadcast starts no agent",
	parked: "because they parked before the broadcast reached them",
	stopped: "because they were stopped before the broadcast reached them",
	removed: "because their records were removed before the broadcast reached them",
};

/**
 * The lines of a broadcast's report that name the peers it left out, one line per reason; empty when it left out
 * none. Only the idle line hints to message a peer directly, which resumes it: a peer that parked, was stopped or
 * was removed after the broadcast chose it gets no hint to bring it back.
 */
function skippedNote(skipped: ReadonlyArray<readonly [string, BroadcastSkipReason]>): string {
	let note = "";
	for (const reason of Object.keys(SKIP_CAUSES) as BroadcastSkipReason[]) {
		const names = skipped.filter(([, why]) => why === reason).map(([name]) => name);
		if (names.length === 0) continue;
		note += `\nNot sent to ${names.length} ${reason} peer(s), ${SKIP_CAUSES[reason]}: ${names.join(", ")}.`;
		if (reason === "idle") note += " To resume one, message it directly.";
	}
	return note;
}

/** A receipt's line in a broadcast's report. A leg whose recipient stopped running is a skip, not a failure. */
function broadcastReceiptLine(receipt: IrcDeliveryReceipt): string {
	if (receipt.stopReason) return `- ${receipt.to}: not sent (${receipt.stopReason})`;
	if (receipt.outcome === "failed") return `- ${receipt.to}: failed — ${receipt.error ?? "not running"}`;
	return `- ${receipt.to}: ${receipt.outcome}`;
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
 * Send a direct message or, from a top-level agent only, a broadcast; delivery never waits for a reply. A broadcast
 * goes only to the peers that run a turn when it is sent, and its report names each visible peer it left out.
 */
export async function executeSend(
	deps: { registry: AgentRegistryApi; senderId: string; sessionFileHint?: string | null },
	params: { to: string; message: string; progress?: boolean; remote?: boolean },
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
	// A subagent's broadcast reaches every running peer for news that is almost
	// never theirs; it messages the one agent that can answer instead.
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

	// A broadcast reads the roster once: its legs go to the running peers, and the idle ones are named as skipped. Each
	// leg names the registration it chose, so another agent registered under the id meanwhile does not get it.
	const recipients = isBroadcast ? broadcastRecipients(registry, senderId) : undefined;
	const targets = recipients
		? recipients.running.map(ref => ({ to: ref.id, generation: ref.generation }))
		: [{ to, generation: undefined }];
	const bus = IrcBus.global();
	const receipts = await Promise.all(
		targets.map(target =>
			bus.send({
				from: senderId,
				to: target.to,
				body: message,
				localOnly: !params.remote,
				...(isBroadcast ? { broadcast: true, recipientGeneration: target.generation } : {}),
				...(params.progress ? { progress: true } : {}),
			}),
		),
	);
	const delivered = receipts.filter(receipt => receipt.outcome !== "failed");
	// A broadcast leg whose recipient stopped running after the roster read is a peer the broadcast left out, not a
	// failed leg: the other legs still deliver, and the send does not fail.
	const failed = receipts.some(receipt => receipt.outcome === "failed" && receipt.stopReason === undefined);
	let text: string;
	if (recipients) {
		const skipped: Array<readonly [string, BroadcastSkipReason]> = recipients.idle.map(
			name => [name, "idle"] as const,
		);
		for (const receipt of receipts) {
			if (receipt.stopReason) skipped.push([receipt.to, receipt.stopReason]);
		}
		text =
			targets.length > 0
				? `Broadcast delivered to ${delivered.length} of ${targets.length} peer(s).`
				: skipped.length > 0
					? "No running peers to broadcast to."
					: "No live peers to broadcast to.";
		if (receipts.length) text += `\n${receipts.map(broadcastReceiptLine).join("\n")}`;
		text += skippedNote(skipped);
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
		isError: delivered.length === 0 && failed,
	};
}
