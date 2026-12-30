import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { AsyncJobManagerApi } from "../async/job-manager";
import type { IrcDeliveryReceipt } from "./irc-types";
import type { CoordinationDetails } from "../tools/details/wait";
import type { Settings } from "../config/settings";
import { IrcBus, resolveLocalIrcRecipient } from "./bus";
import { agentAncestors, type AgentRegistryApi, agentTranscriptStorage } from "../registry/agent-registry";
import type { ToolSession } from "../tools/registry";
import {
	ensurePersistedRoster,
	lookOnceMore,
	resolveRosterRoot,
	rosterRestorePending,
} from "../registry/persisted-agents";
import { defaultSessionStorage, FileSessionStorage, type SessionStorage } from "../session/session-storage";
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

interface SendContext {
	registry: AgentRegistryApi;
	senderId: string;
	sessionFileHint?: string | null;
	storage?: SessionStorage;
	resolveLocalNames?: boolean;
}

/** The storage of the sender's session tree: the caller's, else the one the sender's own transcript is in. */
function sendStorage({ registry, senderId, storage }: SendContext): SessionStorage | undefined {
	if (storage) return storage;
	const sender = registry.get(senderId);
	return sender && agentTranscriptStorage(sender);
}

interface SendParams {
	to: string;
	message: string;
	progress?: boolean;
	remote?: boolean;
}

interface SendOrder {
	sequence: number;
	targets: string[];
	manager: AsyncJobManagerApi;
	signal: AbortSignal;
}

interface PendingSend {
	at: number;
	settled: Promise<void>;
}

const outboxes = new WeakMap<AgentRegistryApi, Map<string, Set<PendingSend>>>();

/** Settlements a wake turn must let its peers' reply waits observe: every message it queued, whoever it is for. */
export function pendingMessageDeliveries(registry: AgentRegistryApi, from: string, since: number): Promise<void>[] {
	const deliveries: Promise<void>[] = [];
	for (const send of outboxes.get(registry)?.get(from) ?? []) {
		if (send.at >= since) deliveries.push(send.settled);
	}
	return deliveries;
}

/** Reserve routing order before a remote manager can start the job body. */
export function enqueueSend(
	manager: AsyncJobManagerApi,
	deps: SendContext,
	params: SendParams,
): AgentToolResult<CoordinationDetails> {
	const invalid = validateSend(deps, params);
	if (invalid) return invalid;
	const { registry, senderId: from } = deps;
	const storage = sendStorage(deps) ?? defaultSessionStorage();
	const to = params.to.trim();
	const details: CoordinationDetails = { op: "send", from, to };

	let senders = outboxes.get(registry);
	if (!senders) outboxes.set(registry, (senders = new Map()));
	let pending = senders.get(from);
	if (!pending) senders.set(from, (pending = new Set()));
	const settled = Promise.withResolvers<void>();
	const send: PendingSend = { at: Date.now(), settled: settled.promise };
	pending.add(send);
	const finish = () => {
		pending.delete(send);
		if (pending.size === 0) senders.delete(from);
		settled.resolve();
	};
	let jobId: string;
	const broadcast = to === "all";
	try {
		const targets = broadcast ? registry.listVisibleTo(from).map(ref => ref.id) : [to];
		// Delivery looks a name up in the sender's tree only for a direct local message.
		const sessionFileHint = broadcast || params.remote ? undefined : deps.sessionFileHint;
		const lookupRoot =
			sessionFileHint && !(storage instanceof FileSessionStorage) && !registry.get(to)
				? () => resolveRosterRoot(registry, sessionFileHint, storage)
				: undefined;
		const sequence = IrcBus.global().trackQueuedSend(from, targets, settled.promise, {
			broadcast,
			sessionFileHint,
			lookupRoot,
			resolveLocalNames: deps.resolveLocalNames === true && Boolean(sessionFileHint),
		});
		jobId = manager.register(
			"message",
			to === "all" ? "Broadcast message" : `Message to ${to}`,
			async ({ signal }) => {
				try {
					const result = await deliverSend(deps, params, { sequence, targets, manager, signal });
					const text = result.content.find(part => part.type === "text")?.text ?? "Message delivery failed.";
					if (result.isError || result.details?.receipts?.some(receipt => receipt.outcome === "failed")) {
						throw new Error(text);
					}
					return { text, silent: true };
				} finally {
					finish();
				}
			},
			{ ownerId: from, queued: true, messageFailureOwners: agentAncestors(registry, registry.get(from)) },
		);
	} catch (error) {
		finish();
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
 * recipient's transcript is found; omitted, the storage of the sender's own transcript.
 */
export async function executeSend(
	deps: SendContext,
	params: SendParams,
): Promise<AgentToolResult<CoordinationDetails>> {
	return validateSend(deps, params) ?? (await deliverSend(deps, params));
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
	deps: SendContext,
	params: SendParams,
	order?: SendOrder,
): Promise<AgentToolResult<CoordinationDetails>> {
	const { registry, senderId, sessionFileHint, resolveLocalNames } = deps;
	const storage = sendStorage(deps);
	const requestedTo = params.to.trim();
	let to = requestedTo;
	const isBroadcast = requestedTo === "all";
	order?.signal.throwIfAborted();
	const recipient = !isBroadcast && !params.remote ? registry.get(to) : undefined;
	// A task still opening its session takes this message from the mailbox when it starts. An agent that runs
	// elsewhere (an extension's, served by an IrcBus receiver) has no session and is not parked.
	const startingJob =
		!isBroadcast &&
		!params.remote &&
		!recipient?.session &&
		(!recipient || recipient.status === "running") &&
		!IrcBus.global().hasReceiver(to)
			? order?.manager.getJob(to)
			: undefined;
	const parkIfStarting = startingJob?.agentId === to && startingJob.status === "running";
	if (!parkIfStarting && !isBroadcast && sessionFileHint && !params.remote) {
		if (!recipient || recipient.status === "parked") {
			const root = await ensurePersistedRoster(registry, sessionFileHint, storage);
			const findRecipient = () => {
				if (resolveLocalNames) to = resolveLocalIrcRecipient(registry, senderId, requestedTo);
				return registry.get(to);
			};
			await lookOnceMore(registry, findRecipient, { sessionFile: sessionFileHint, storage });
			if (root !== undefined && !registry.get(to) && rosterRestorePending(registry, root, to)) {
				return coordinationErrorResult(
					`No agent "${to}" is in the roster yet, and a roster re-scan that may add it is pending; send again in a moment.`,
					{ op: "send", from: senderId, to },
				);
			}
		}
	}
	order?.signal.throwIfAborted();
	const targets = order?.targets ?? (isBroadcast ? registry.listVisibleTo(senderId).map(ref => ref.id) : [to]);
	const bus = IrcBus.global();
	const deliveries = targets.map(async (target): Promise<IrcDeliveryReceipt> => {
		try {
			return await bus.send(
				{
					from: senderId,
					to: target,
					body: params.message,
					localOnly: !params.remote,
					sequence: order?.sequence,
					...(to !== requestedTo ? { resolvedTo: to } : {}),
					...(parkIfStarting ? { parkIfStarting } : {}),
					...(isBroadcast ? { broadcast: true } : {}),
					...(params.progress ? { progress: true } : {}),
				},
				order?.signal,
			);
		} catch (error) {
			return { to: target, outcome: "failed", error: error instanceof Error ? error.message : String(error) };
		}
	});
	const receipts = await Promise.all(deliveries);
	const delivered = receipts.filter(receipt => receipt.outcome !== "failed");
	let text: string;
	if (isBroadcast) {
		text =
			receipts.length === 0
				? "No live peers to broadcast to."
				: `Broadcast delivered to ${delivered.length} of ${receipts.length} peer(s).`;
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
		switch (receipt.outcome) {
			case "failed":
				text =
					`Failed: ${to} ${unavailable ? "is not running" : "could not receive the message"}. ${receipt.error ?? ""}`.trimEnd();
				break;
			case "queued":
				text = `Queued for ${to} (not started yet; delivered when it starts).`;
				break;
			case "revived":
				text = `Queued for ${to} (was parked; revived).`;
				break;
			default:
				text = `Delivered to ${to}.`;
		}
	}
	return {
		content: [{ type: "text", text }],
		details: { op: "send", from: senderId, to, receipts },
		isError: delivered.length === 0 && receipts.length > 0,
	};
}
