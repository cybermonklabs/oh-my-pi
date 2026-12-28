import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { IrcDeliveryReceipt, IrcMessage } from "@oh-my-pi/pi-tui/tools/irc";
import type { CoordinationDetails } from "@oh-my-pi/pi-tui/tools/wait";
import type { AsyncJobManagerApi } from "../async/job-manager";
import type { Settings } from "../config/settings";
import { type AgentRef, agentAncestors, type AgentRegistryApi, isLive } from "../registry/agent-registry";
import {
	ensurePersistedRoster,
	lookOnceMore,
	RosterLoadingError,
	refTranscriptInStore,
	resolveRosterRoot,
	rosterCallBound,
	rosterRestorePending,
	sessionFileBelongsToRoot,
} from "../registry/persisted-agents";
import { FileSessionStorage, type SessionStorage } from "../session/session-storage";
import { canSpawnAtDepth } from "../task/types";
import { IrcBus } from "./bus";

import { cfgTaskMaxRecursionDepth } from "../task/settings";

function coordinationErrorResult(text: string, details: CoordinationDetails): AgentToolResult<CoordinationDetails> {
	return { content: [{ type: "text", text }], details, isError: true };
}

/** Messaging is available to subagents and to top-level sessions able to spawn peers. */
export function isIrcEnabled(settings: Settings, taskDepth: number): boolean {
	if (taskDepth > 0) return true;
	const maxDepth = cfgTaskMaxRecursionDepth.get(settings);
	return canSpawnAtDepth(maxDepth, taskDepth);
}

export function formatIncoming(msg: IrcMessage): string {
	const replyTag = msg.replyTo ? ` (reply to ${msg.replyTo})` : "";
	const progressTag = msg.progress ? " (progress; reply follows)" : "";
	return `[${msg.id}] ${msg.from}${replyTag}${progressTag}: ${msg.body}`;
}

/** Takes every message buffered in `senderId`'s session inbox before automatic injection; with `ifAny`, none unless one satisfies it. */
export function drainPendingInbox(
	registry: AgentRegistryApi,
	senderId: string,
	ifAny?: (msg: IrcMessage) => boolean,
): IrcMessage[] {
	const session = registry.get(senderId)?.session;
	return typeof session?.drainPendingIrcInboxMessages === "function"
		? session.drainPendingIrcInboxMessages(senderId, ifAny ? { ifAny } : undefined)
		: [];
}

/** `wait` result carrying the consumed messages, oldest first. */
export function messageResult(senderId: string, waited: IrcMessage[]): AgentToolResult<CoordinationDetails> {
	return {
		content: [{ type: "text", text: waited.map(formatIncoming).join("\n\n") }],
		details: { op: "wait", from: senderId, waited },
	};
}

interface SendContext {
	registry: AgentRegistryApi;
	senderId: string;
	sessionFileHint?: string | null;
	storage?: SessionStorage;
}

interface SendParams {
	to: string;
	message: string;
	progress?: boolean;
}

interface SendOrder {
	sequence: number;
	targets: string[];
	signal: AbortSignal;
}

/** Reserve routing order before a remote manager can start the job body. */
export function enqueueSend(
	manager: AsyncJobManagerApi | undefined,
	deps: SendContext,
	params: SendParams,
): AgentToolResult<CoordinationDetails> {
	const invalid = validateSend(deps, params);
	if (invalid) return invalid;
	const { registry, senderId: from, sessionFileHint, storage } = deps;
	const to = params.to.trim();
	const details: CoordinationDetails = { op: "send", from, to };
	if (!manager) return coordinationErrorResult("Peer messaging requires a background job manager.", details);

	const settled = Promise.withResolvers<void>();
	let jobId: string;
	const broadcast = to === "all";
	try {
		const targets = broadcast ? registry.listVisibleTo(from).map(ref => ref.id) : [to];
		const lookupRoot =
			!broadcast && sessionFileHint && storage && !(storage instanceof FileSessionStorage) && !registry.get(to)
				? () => resolveRosterRoot(registry, sessionFileHint, storage)
				: undefined;
		const sequence = IrcBus.global().trackQueuedSend(from, targets, settled.promise, {
			broadcast,
			sessionFileHint: broadcast ? undefined : sessionFileHint,
			lookupRoot,
		});
		jobId = manager.register(
			"message",
			broadcast ? "Broadcast message" : `Message to ${to}`,
			async ({ signal }) => {
				try {
					const result = await deliverSend(deps, params, { sequence, targets, signal });
					const text = result.content.find(part => part.type === "text")?.text ?? "Message delivery failed.";
					if (result.isError || result.details?.receipts?.some(receipt => receipt.outcome === "failed")) {
						throw new Error(text);
					}
					return { text, silent: true };
				} finally {
					settled.resolve();
				}
			},
			{ ownerId: from, queued: true, messageFailureOwners: agentAncestors(registry, registry.get(from)) },
		);
	} catch (error) {
		settled.resolve();
		return coordinationErrorResult(error instanceof Error ? error.message : String(error), details);
	}
	return {
		content: [{ type: "text", text: `Queued message to ${to} (${jobId}).` }],
		details: { ...details, jobId },
		isError: false,
	};
}

/**
 * Send a direct message or, from a top-level agent only, a broadcast; delivery never waits for a reply.
 * `deps.storage` is the sender's session tree storage, where a parked
 * recipient's transcript is found; omitted, the default session storage.
 * `signal` ends a wait for the roster and stops a delivery that has not started.
 */
export async function executeSend(
	deps: SendContext,
	params: SendParams,
	signal?: AbortSignal,
): Promise<AgentToolResult<CoordinationDetails>> {
	return validateSend(deps, params) ?? (await deliverSend(deps, params, undefined, signal));
}

function validateSend(deps: SendContext, params: SendParams): AgentToolResult<CoordinationDetails> | undefined {
	const { registry, senderId } = deps;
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
}

async function deliverSend(
	{ registry, senderId, sessionFileHint, storage }: SendContext,
	params: SendParams,
	order?: SendOrder,
	signal: AbortSignal | undefined = order?.signal,
): Promise<AgentToolResult<CoordinationDetails>> {
	const to = params.to.trim();
	const isBroadcast = to === "all";
	signal?.throwIfAborted();
	// The recipient a roster wait past its bound let through: the one the send is for, read once (a worker's reads
	// each cross to main, and the name can change between two of them).
	let admitted: AgentRef | undefined;
	// Restore parked recipients only when needed; never delay delivery to a live peer.
	if (!isBroadcast && sessionFileHint) {
		const recipient = registry.get(to);
		if (!recipient || recipient.status === "parked") {
			// One bound for the whole wait: the roster call, then the look that may wait for a re-scan.
			const bound = rosterCallBound(signal);
			let root: string | undefined;
			try {
				root = await ensurePersistedRoster(registry, sessionFileHint, storage, false, bound);
				// The recipient's ref is what delivery needs: a miss waits until the
				// roster covers every writer change from before this send, so an
				// agent that just ended is offered as parked.
				await lookOnceMore(registry, () => registry.get(to), { sessionFile: sessionFileHint, storage, bound });
			} catch (error) {
				if (!(error instanceof RosterLoadingError)) throw error;
				// The roster's scan outlasted the bound. A stopped ref of this name may be another
				// tree's or another store's, which this tree's scan has yet to replace: only a live ref,
				// or a stopped one whose transcript is in the caller's tree and store, takes it now.
				const ref = registry.get(to);
				const callerRoot = root ?? error.rootSessionFile;
				const callers =
					ref !== undefined &&
					(isLive(ref) ||
						(callerRoot !== undefined &&
							ref.sessionFile !== null &&
							sessionFileBelongsToRoot(ref.sessionFile, callerRoot) &&
							refTranscriptInStore(ref, storage)));
				if (callers) admitted = ref;
				else
					return coordinationErrorResult(
						`No agent "${to}" is in the roster yet: the session's parked agents are still loading. Send again in a moment.`,
						{ op: "send", from: senderId, to },
					);
			}
			// A re-scan of this root that may add it outlasted the lookup's
			// bound: say that, and neither that no such agent exists nor that
			// the re-scan will add it.
			if (root !== undefined && !registry.get(to) && rosterRestorePending(registry, root, to))
				return coordinationErrorResult(
					`No agent "${to}" is in the roster yet, and a roster re-scan that may add it is pending; send again in a moment.`,
					{ op: "send", from: senderId, to },
				);
		}
	}

	signal?.throwIfAborted();
	const targets = order?.targets ?? (isBroadcast ? registry.listVisibleTo(senderId).map(ref => ref.id) : [to]);
	// The recipient chosen now: a send that waits (behind earlier ones, or for the agent to park) goes to it, or to
	// a later generation of its transcript.
	const chosen = isBroadcast ? undefined : (admitted ?? registry.get(to))?.generation;
	const bus = IrcBus.global();
	const receipts = await Promise.all(
		targets.map(async (target): Promise<IrcDeliveryReceipt> => {
			try {
				return await bus.send(
					{
						from: senderId,
						to: target,
						body: params.message,
						sequence: order?.sequence,
						...(target === to && chosen !== undefined ? { expectGeneration: chosen } : {}),
						...(isBroadcast ? { broadcast: true } : {}),
						...(params.progress ? { progress: true } : {}),
					},
					// A queued send's signal orders its legs too; a direct send hands off at once.
					order?.signal,
				);
			} catch (error) {
				if (!order) throw error;
				return { to: target, outcome: "failed", error: error instanceof Error ? error.message : String(error) };
			}
		}),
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
		const unavailable = !recipient || recipient.status === "aborted" || !recipient.session;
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
