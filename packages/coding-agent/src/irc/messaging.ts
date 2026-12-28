import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { IrcDeliveryReceipt, IrcMessage, IrcSessionName } from "@oh-my-pi/pi-tui/tools/irc";
import type { CoordinationDetails } from "@oh-my-pi/pi-tui/tools/wait";
import type { AsyncJobManagerApi } from "../async/job-manager";
import type { Settings } from "../config/settings";
import {
	type AgentRef,
	type AgentRegistryApi,
	refInstanceId,
	sessionFileBelongsToRoot,
	type RecordedAncestor,
} from "../registry/agent-registry";
import {
	addressedRecord,
	ensurePersistedRoster,
	lookOnceMore,
	resolveRosterRoot,
	type RestoredRecord,
	restoredRosterRecord,
	rosterRestorePending,
} from "../registry/persisted-agents";
import type { AgentSessionHandle } from "../session/agent-session-handle";
import { FileSessionStorage, type SessionStorage } from "../session/session-storage";
import { canSpawnAtDepth } from "../task/types";
import { IrcBus, type IrcSend } from "./bus";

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

/**
 * Takes every message buffered in the caller's own session inbox before automatic injection; with `ifAny`, none
 * unless one satisfies it. `self` is the calling session's handle: its inbox is drained, never whichever session
 * holds `senderId`'s name now, so a replacement that took the name is neither read out nor emptied. Falls back to
 * the name only when no handle is given.
 */
export function drainPendingInbox(
	registry: AgentRegistryApi,
	senderId: string,
	self?: AgentSessionHandle,
	ifAny?: (msg: IrcMessage) => boolean,
): IrcMessage[] {
	const session = self ?? registry.get(senderId)?.session;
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

/**
 * Who sends, and from where. The sender's conversation (`senderInstanceId`, `senderSession`, `senderRun`) is read
 * from the calling session where the call started (`CallingConversation`, `irc/calling-conversation.ts`), never
 * from whatever holds the sender's name: undefined, the sender is unknown, its message draws no automatic answer,
 * and it counts for every caller of the name.
 */
interface SendContext {
	registry: AgentRegistryApi;
	senderId: string;
	/** Session-instance id of the sending conversation (`CallingConversation.instanceId`). */
	senderInstanceId?: string;
	/** The sending conversation's session id and title (`CallingConversation.session`). */
	senderSession?: IrcSessionName;
	/** The run of the sending session that made the call (`CallingConversation.run`). */
	senderRun?: IrcSend["run"];
	/** The sending session's ancestors, as the call's origin captured them (`CallingConversation.ancestors`). */
	senderAncestors?: readonly RecordedAncestor[];
	sessionFileHint?: string | null;
	storage?: SessionStorage;
}

interface SendParams {
	to: string;
	message: string;
	progress?: boolean;
	/**
	 * What the caller's own lookup of `to` returned where the send started (`null`: no holder), read right after
	 * that lookup ({@link resolvedRecipient}); the send's address takes it as it is: the name is looked up once.
	 * Omitted, the address looks it up itself.
	 */
	resolved?: ResolvedRecipient | null;
}

interface SendOrder {
	sequence: number;
	signal: AbortSignal;
}

/**
 * Where a send is addressed, recorded once where it starts (on the sender's thread, before any await): its
 * legs, the sender's conversation as the call's origin read it, and the instance each leg's name resolved to. A
 * leg missing from `toInstances` was not addressed then: no holder, or a parked transcript of another session tree.
 */
interface SendAddress {
	targets: string[];
	fromInstance?: string;
	fromSession?: IrcSessionName;
	toInstances: ReadonlyMap<string, string>;
}

/**
 * A record as one lookup returned it, with what a send's address needs, read in that same step: a later read
 * could see another conversation (a worker's copy of a record is refreshed in place by any later lookup of it,
 * and a session handle's id is live).
 */
export interface ResolvedRecipient {
	ref: AgentRef;
	instanceId: string | undefined;
	live: boolean;
	sessionFile: string | null;
}

/** {@link ResolvedRecipient} of `ref`, read now: call it right after the lookup that returned `ref`. */
export function resolvedRecipient(ref: AgentRef | undefined): ResolvedRecipient | undefined {
	if (!ref) return undefined;
	return { ref, instanceId: refInstanceId(ref), live: ref.session !== null, sessionFile: ref.sessionFile };
}

/** The root transcript of the sender's session tree, which the message job's discovery scans; none when it runs none. */
async function senderRoot({ registry, sessionFileHint, storage }: SendContext): Promise<string | undefined> {
	if (!sessionFileHint) return undefined;
	try {
		return await resolveRosterRoot(registry, sessionFileHint, storage);
	} catch {
		return undefined;
	}
}

/**
 * The session instance `resolved` addresses for a send from the session tree of `root`: none without a record,
 * and none for a record with no live session (parked or killed) whose transcript is outside that tree: the send
 * must not reopen or revive another tree's agent, and the discovery of the sender's own tree may replace a
 * parked one. A live agent of another tree that holds the name is addressed: it is the holder the sender sees,
 * and admission binds the message to that exact session instance.
 */
function addressOf(registry: AgentRegistryApi, name: string, resolved: ResolvedRecipient | undefined, root?: string) {
	if (!resolved) return undefined;
	const { ref, live, sessionFile } = resolved;
	if (root && !live && sessionFile && !sessionFileBelongsToRoot(sessionFile, root)) return undefined;
	// A parked record whose journal a session here runs names that session (the origin's own repair).
	const repaired = live ? ref : addressedRecord(registry, name, ref);
	return repaired === ref ? resolved.instanceId : refInstanceId(repaired);
}

/**
 * The live agent `name` is bound to as the journal that agent runs, when that journal is in the session tree of
 * `root`. Only the roster scan and the journal repair bind a name to another agent's journal; a record
 * registered under the name itself (a replacement) is no binding.
 */
function journalBinding(registry: AgentRegistryApi, name: string, root: string): RestoredRecord | undefined {
	const bound = registry.get(name);
	if (!bound?.session || bound.id === name || !bound.sessionFile) return undefined;
	if (!sessionFileBelongsToRoot(bound.sessionFile, root)) return undefined;
	return { ref: bound, instanceId: refInstanceId(bound) };
}

/** A send's address as the send starts ({@link captureAddress}). */
interface CapturedAddress {
	/**
	 * The instance of each leg decided as the send starts, with no roster call: the same value `address` records
	 * for that leg, from the same lookup. A leg left out is decided later (a record whose tree the sender has to
	 * check), or was not addressed (no holder).
	 */
	atStart: Record<string, string>;
	/**
	 * What the queue entry carries for each leg: `atStart`, and for a record with no live session (a parked one,
	 * whose tree the address still checks) the instance that same lookup read. The queue counts a reply still
	 * queued for that instance; once the delivery starts, the leg takes the address the delivery carries, which
	 * may readdress it or drop it (another tree's record).
	 */
	queued: Record<string, string>;
	address: Promise<SendAddress>;
}

/**
 * Record a send's address: see {@link SendAddress}. Each name is looked up once, or taken as the caller resolved
 * it, and each leg's instance is read from that lookup once. Only a leg whose record has no live session but a
 * journal waits for the sender's tree; every other leg is decided before this returns. The sender's conversation
 * is the one the call's origin read (`deps`), carried as it is: unknown stays unknown.
 */
function captureAddress(deps: SendContext, params: SendParams): CapturedAddress {
	const { registry, senderId, senderInstanceId, senderSession } = deps;
	const to = params.to.trim();
	// Each leg is read right after its lookup, before any other registry call (the root below makes some).
	const legs: Array<[string, ResolvedRecipient | undefined]> =
		to === "all"
			? registry.listVisibleTo(senderId).map(ref => [ref.id, resolvedRecipient(ref)])
			: [[to, params.resolved !== undefined ? (params.resolved ?? undefined) : resolvedRecipient(registry.get(to))]];
	const atStart: Record<string, string> = {};
	const queued: Record<string, string> = {};
	// Only a record with no live session is tested against the sender's tree, so the root (a roster call of its
	// own) is resolved only when one of the legs is such a record: a send to a live peer waits for nothing.
	const later: Array<[string, ResolvedRecipient]> = [];
	for (const [target, resolved] of legs) {
		if (resolved && !resolved.live && resolved.sessionFile) {
			later.push([target, resolved]);
			if (resolved.instanceId !== undefined) queued[target] = resolved.instanceId;
			continue;
		}
		const instance = addressOf(registry, target, resolved);
		if (instance !== undefined) {
			atStart[target] = instance;
			queued[target] = instance;
		}
	}
	const address = (async (): Promise<SendAddress> => {
		const toInstances = new Map(Object.entries(atStart));
		if (later.length > 0) {
			const root = await senderRoot(deps);
			for (const [target, resolved] of later) {
				const instance = addressOf(registry, target, resolved, root);
				if (instance !== undefined) toInstances.set(target, instance);
			}
		}
		return {
			targets: legs.map(([target]) => target),
			fromInstance: senderInstanceId,
			...(senderSession ? { fromSession: senderSession } : {}),
			toInstances,
		};
	})();
	return { atStart, queued, address };
}

/**
 * The receipt of a leg the send could not address: nothing was delivered. A name no record holds at all keeps
 * the wording a lookup of it gives ("Unknown agent"), so a caller still learns which of the two it is.
 */
function unaddressedReceipt(registry: AgentRegistryApi, to: string): IrcDeliveryReceipt {
	const error = registry.get(to)
		? `${to} is not running: no agent had that name for this session when the message was sent, and none of this session's own agents has it now; nothing was delivered.`
		: `Unknown agent "${to}" — no agent had that name for this session when the message was sent, and none of this session's own agents has it now; nothing was delivered. If a transcript exists, read history://${to}.`;
	return { to, outcome: "failed", error };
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
		// The address is recorded here, on the sender's thread: its legs and their instances are read before the
		// first await inside, so nothing that takes a name after this call can become the recipient.
		const { queued, address } = captureAddress(deps, params);
		const targets = broadcast ? registry.listVisibleTo(from).map(ref => ref.id) : [to];
		const lookupRoot =
			!broadcast && sessionFileHint && storage && !(storage instanceof FileSessionStorage) && !registry.get(to)
				? () => resolveRosterRoot(registry, sessionFileHint, storage)
				: undefined;
		// The queue entry carries the run its delivered message will, and the address this send captured: a wake
		// turn counts a reply still queued as its answer only when one of its own runs queued it, for the
		// conversation that answer was addressed to.
		const sequence = IrcBus.global().trackQueuedSend(from, targets, settled.promise, {
			broadcast,
			sessionFileHint: broadcast ? undefined : sessionFileHint,
			lookupRoot,
			run: deps.senderRun,
			toInstances: queued,
			// The reservation's asker is the one the call's origin read, never whoever holds `from`'s name now.
			...(deps.senderInstanceId !== undefined ? { fromInstance: deps.senderInstanceId } : {}),
		});
		jobId = manager.register(
			"message",
			broadcast ? "Broadcast message" : `Message to ${to}`,
			async ({ signal }) => {
				try {
					const result = await deliverSend(deps, params, await address, { sequence, signal });
					const text = result.content.find(part => part.type === "text")?.text ?? "Message delivery failed.";
					if (result.isError || result.details?.receipts?.some(receipt => receipt.outcome === "failed")) {
						throw new Error(text);
					}
					return { text, silent: true };
				} finally {
					settled.resolve();
				}
			},
			{
				ownerId: from,
				// The failure notice is for the conversation that sent the message, not one that took its name before
				// the job registered (on a worker, the registration is a later call to the main thread).
				...(deps.senderInstanceId !== undefined ? { ownerInstanceId: deps.senderInstanceId } : {}),
				queued: true,
				// The sender's ancestors as the origin captured them, never those of whoever holds its name now; an
				// unknown sender's notice goes to no ancestor.
				messageFailureOwners: deps.senderAncestors ?? [],
			},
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
 */
export async function executeSend(
	deps: SendContext,
	params: SendParams,
): Promise<AgentToolResult<CoordinationDetails>> {
	const invalid = validateSend(deps, params);
	if (invalid) return invalid;
	// The sender's conversation and run came from the call's origin (`deps`); the address is read here, before the
	// first await.
	return await deliverSend(deps, params, await captureAddress(deps, params).address);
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
	{ registry, senderId, senderRun, sessionFileHint, storage }: SendContext,
	params: SendParams,
	address: SendAddress,
	order?: SendOrder,
): Promise<AgentToolResult<CoordinationDetails>> {
	const to = params.to.trim();
	const isBroadcast = to === "all";
	order?.signal.throwIfAborted();
	// Restore parked recipients only when needed; never delay delivery to a live peer.
	// A send its origin could not address asks the discovery of its own tree even when the name now routes to a
	// live agent: another caller's scan may have bound it meanwhile, and only that scan's result may address it.
	const unaddressed = !isBroadcast && !address.toInstances.has(to);
	let discoveredRoot: string | undefined;
	if (!isBroadcast && sessionFileHint) {
		const recipient = registry.get(to);
		if (unaddressed || !recipient || recipient.status === "parked") {
			const root = (discoveredRoot = await ensurePersistedRoster(registry, sessionFileHint, storage));
			// The recipient's ref is what delivery needs: a miss waits until the
			// roster covers every writer change from before this send, so an
			// agent that just ended is offered as parked.
			await lookOnceMore(registry, () => registry.get(to), { sessionFile: sessionFileHint, storage });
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

	order?.signal.throwIfAborted();
	const { targets, fromInstance, fromSession } = address;
	const toInstances = new Map(address.toInstances);
	// A name the send could not address where it started (no holder, or a record of another tree without a live
	// session) is addressed now only to what the discovery of the sender's own tree put under it: the record that
	// root's roster scan registered or bound the name to, with the instance read when the scan did so, or a
	// binding of the name to a running journal of that tree. Never a record that took the name meanwhile (a
	// replacement on the same journal included) or one of another tree. One the send already addressed keeps that
	// instance, also if the discovery replaced its record.
	if (!isBroadcast && !toInstances.has(to) && discoveredRoot) {
		const found = restoredRosterRecord(registry, discoveredRoot, to) ?? journalBinding(registry, to, discoveredRoot);
		if (found) {
			// A parked record whose journal a session here now runs names that session (the lifecycle's repair).
			const repaired = found.ref.session ? found.ref : addressedRecord(registry, to, found.ref);
			const instance = repaired === found.ref ? found.instanceId : refInstanceId(repaired);
			if (instance !== undefined) toInstances.set(to, instance);
		}
	}
	const bus = IrcBus.global();
	const receipts = await Promise.all(
		targets.map(async (target): Promise<IrcDeliveryReceipt> => {
			const toInstance = toInstances.get(target);
			if (toInstance === undefined) return unaddressedReceipt(registry, target);
			try {
				return await bus.send(
					{
						from: senderId,
						to: target,
						body: params.message,
						sequence: order?.sequence,
						run: senderRun,
						...(fromInstance !== undefined ? { fromInstance } : {}),
						...(fromSession ? { fromSession } : {}),
						...(toInstance !== undefined ? { toInstance } : {}),
						...(isBroadcast ? { broadcast: true } : {}),
						...(params.progress ? { progress: true } : {}),
					},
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
