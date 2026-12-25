import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { AsyncJob, AsyncJobManagerApi } from "../async/job-manager";
import type { IrcDeliveryReceipt } from "./irc-types";
import type { CoordinationDetails } from "../tools/details/wait";
import type { Settings } from "../config/settings";
import { IrcBus } from "./bus";
import { type AgentRef, agentAncestors, type AgentRegistryApi, refInstanceId } from "../registry/agent-registry";
import type { ToolSession } from "../tools/registry";
import {
	addressedRecord,
	ensurePersistedRoster,
	resolveRootSessionFile,
	type RestoredRecord,
	restoredRosterRecord,
	sessionFileBelongsToRoot,
} from "../registry/persisted-agents";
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

interface SendContext {
	registry: AgentRegistryApi;
	senderId: string;
	/** Session-instance id of the sending session, read from that session itself (`AgentSession.instanceId`). */
	senderInstanceId?: string;
	sessionFileHint?: string | null;
	storage?: SessionStorage;
}

interface SendParams {
	to: string;
	message: string;
	progress?: boolean;
	remote?: boolean;
	/**
	 * What the caller's own lookup of `to` returned where the send started (`null`: no holder), read right after
	 * that lookup ({@link resolvedRecipient}); the send's address takes it as it is: the name is looked up once.
	 * Omitted, the address looks it up itself.
	 */
	resolved?: ResolvedRecipient | null;
}

interface SendOrder {
	sequence: number;
	manager: AsyncJobManagerApi;
	signal: AbortSignal;
}

/**
 * Where a send is addressed, recorded once where it starts (on the sender's thread, before any await): its
 * legs, the sender's session-instance id, and the instance each leg's name resolved to. A leg missing from
 * `toInstances` was not addressed then: no holder, or a parked transcript of another session tree.
 */
interface SendAddress {
	targets: string[];
	fromInstance?: string;
	toInstances: ReadonlyMap<string, string>;
}

/** The root transcript of the sender's session tree, which the message job's discovery scans; none when it runs none. */
function senderRoot({ registry, sessionFileHint, storage }: SendContext): string | undefined {
	if (!sessionFileHint) return undefined;
	try {
		return resolveRootSessionFile(registry, storage, sessionFileHint);
	} catch {
		return undefined;
	}
}

/**
 * A record as one lookup returned it, with what a send's address needs, read in that same step: a later read could
 * see another conversation (a worker's copy of a record is refreshed in place by any later lookup of it, and a
 * session handle's id is live).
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

/**
 * The session instance `resolved` addresses for a send from the session tree of `root`: none without a record, and
 * none for a record with no live session (parked or killed) whose transcript is outside that tree: the send must
 * not reopen or revive another tree's agent, and the discovery of the sender's own tree may replace a parked one.
 * A live agent of another tree that holds the name is addressed: it is the holder the sender sees, and admission
 * binds the message to that exact session instance.
 */
function addressOf(registry: AgentRegistryApi, name: string, resolved: ResolvedRecipient | undefined, root?: string) {
	if (!resolved) return undefined;
	const { ref, live, sessionFile } = resolved;
	if (root && !live && sessionFile && !sessionFileBelongsToRoot(sessionFile, root)) return undefined;
	// A parked record whose journal a session here runs names that session (the origin's own repair).
	const repaired = live ? ref : addressedRecord(registry, name, ref);
	return repaired === ref ? resolved.instanceId : refInstanceId(repaired);
}

/** What `params.to` names for its address: the caller's own lookup when it made one, else one lookup here. */
function namedRecord(registry: AgentRegistryApi, params: SendParams): ResolvedRecipient | undefined {
	if (params.resolved !== undefined) return params.resolved ?? undefined;
	return resolvedRecipient(registry.get(params.to.trim()));
}

/**
 * The launch job of a spawn named `name` that has no session yet: the job registered under that id, or one whose
 * agent is `name` (a launch whose job id differs from its agent's).
 */
function startingLaunch(manager: AsyncJobManagerApi | undefined, name: string): AsyncJob | undefined {
	const byId = manager?.getJob(name);
	if (byId?.agentId === name && byId.status === "running") return byId;
	return manager?.getRunningJobs().find(job => job.agentId === name && job.agentInstanceId !== undefined);
}

/**
 * The live agent `name` is bound to as the journal that agent runs, when that journal is in the session tree of
 * `root`. Only the roster scan and the journal repair bind a name to another agent's journal; a record registered
 * under the name itself (a replacement) is no binding.
 */
function journalBinding(registry: AgentRegistryApi, name: string, root: string): RestoredRecord | undefined {
	const bound = registry.get(name);
	if (!bound?.session || bound.id === name || !bound.sessionFile) return undefined;
	if (!sessionFileBelongsToRoot(bound.sessionFile, root)) return undefined;
	return { ref: bound, instanceId: refInstanceId(bound) };
}

/** Record a send's address: see {@link SendAddress}. Each name is looked up once, or taken as the caller resolved it. */
function captureAddress(deps: SendContext, params: SendParams, manager: AsyncJobManagerApi | undefined): SendAddress {
	const { registry, senderId, senderInstanceId } = deps;
	const to = params.to.trim();
	const toInstances = new Map<string, string>();
	// Another omp process's agent is addressed through its own process's bus.
	if (params.remote) return { targets: [to], fromInstance: senderInstanceId, toInstances };
	// Each leg is read right after its lookup, before any other registry call (the root below makes some).
	const legs: Array<[string, ResolvedRecipient | undefined]> =
		to === "all"
			? registry.listVisibleTo(senderId).map(ref => [ref.id, resolvedRecipient(ref)])
			: [[to, namedRecord(registry, params)]];
	const root = senderRoot(deps);
	for (const [target, resolved] of legs) {
		// A spawn still waiting for a slot has no record yet: its launch fixed the id its session will have.
		const instance = addressOf(registry, target, resolved, root) ?? startingLaunch(manager, target)?.agentInstanceId;
		if (instance !== undefined) toInstances.set(target, instance);
	}
	return { targets: legs.map(([target]) => target), fromInstance: senderInstanceId, toInstances };
}

/** The receipt of a leg the send could not address: nothing was delivered. */
function unaddressedReceipt(to: string): IrcDeliveryReceipt {
	return {
		to,
		outcome: "failed",
		error: `${to} is not running: no agent had that name for this session when the message was sent, and none of this session's own agents has it now; nothing was delivered.`,
	};
}

interface PendingSend {
	to: string;
	at: number;
	settled: Promise<void>;
}

const outboxes = new WeakMap<AgentRegistryApi, Map<string, Set<PendingSend>>>();

/** Whether this turn has an accepted explicit reply whose receipt is still pending. */
export function queuedSendSince(registry: AgentRegistryApi, from: string, to: string, since: number): boolean {
	return pendingMessageDeliveries(registry, from, since, to).length > 0;
}

/** Settlements a wake turn must let its peer's reply wait observe. */
export function pendingMessageDeliveries(
	registry: AgentRegistryApi,
	from: string,
	since: number,
	to?: string,
): Promise<void>[] {
	const deliveries: Promise<void>[] = [];
	for (const send of outboxes.get(registry)?.get(from) ?? []) {
		if (send.at < since) continue;
		if (to !== undefined && (send.to === "all" || (registry.get(send.to)?.id ?? send.to) !== to)) continue;
		deliveries.push(send.settled);
	}
	return deliveries;
}

/** Reserve routing order before a remote manager can start the job body. */
export function enqueueSend(
	manager: AsyncJobManagerApi | undefined,
	deps: SendContext,
	params: SendParams,
): AgentToolResult<CoordinationDetails> {
	const invalid = validateSend(deps, params);
	if (invalid) return invalid;
	const { registry, senderId: from } = deps;
	const to = params.to.trim();
	const details: CoordinationDetails = { op: "send", from, to };
	if (!manager) return coordinationErrorResult("Peer messaging requires a background job manager.", details);

	let senders = outboxes.get(registry);
	if (!senders) outboxes.set(registry, (senders = new Map()));
	let pending = senders.get(from);
	if (!pending) senders.set(from, (pending = new Set()));
	const settled = Promise.withResolvers<void>();
	const send = { to, at: Date.now(), settled: settled.promise };
	pending.add(send);
	const finish = () => {
		pending.delete(send);
		if (pending.size === 0) senders.delete(from);
		settled.resolve();
	};
	let jobId: string;
	const broadcast = to === "all";
	try {
		const address = captureAddress(deps, params, manager);
		const targets = address.targets;
		const lookupRoot =
			!broadcast && !params.remote && deps.sessionFileHint && !registry.get(to)
				? () => resolveRootSessionFile(registry, deps.storage, deps.sessionFileHint)
				: undefined;
		const sequence = IrcBus.global().trackQueuedSend(from, targets, settled.promise, broadcast, lookupRoot);
		jobId = manager.register(
			"message",
			to === "all" ? "Broadcast message" : `Message to ${to}`,
			async ({ signal }) => {
				try {
					const result = await deliverSend(deps, params, address, { sequence, manager, signal });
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
 * recipient's transcript is found; omitted, the default session storage.
 */
export async function executeSend(
	deps: SendContext,
	params: SendParams,
): Promise<AgentToolResult<CoordinationDetails>> {
	return validateSend(deps, params) ?? (await deliverSend(deps, params, captureAddress(deps, params, undefined)));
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
	address: SendAddress,
	order?: SendOrder,
): Promise<AgentToolResult<CoordinationDetails>> {
	const to = params.to.trim();
	const isBroadcast = to === "all";
	order?.signal.throwIfAborted();
	const recipient = !isBroadcast && !params.remote ? registry.get(to) : undefined;
	// A task still opening its session takes this message from the mailbox when it starts.
	const startingJob =
		!isBroadcast && !params.remote && !recipient?.session && (!recipient || recipient.status === "running")
			? startingLaunch(order?.manager, to)
			: undefined;
	const parkIfStarting = startingJob !== undefined;
	let discoveredRoot: string | undefined;
	// A send its origin could not address asks the discovery of its own tree even when the name now routes to a live
	// agent: another caller's scan may have bound it meanwhile, and only that scan's result may address the send.
	const unaddressed = !isBroadcast && !params.remote && !address.toInstances.has(to);
	if (!parkIfStarting && !isBroadcast && sessionFileHint && !params.remote) {
		if (unaddressed || !recipient || recipient.status === "parked") {
			discoveredRoot = await ensurePersistedRoster(registry, sessionFileHint, storage);
		}
	}
	order?.signal.throwIfAborted();
	const { targets, fromInstance } = address;
	const toInstances = new Map(address.toInstances);
	// A name the send could not address where it started (no holder, or a record of another tree without a live
	// session) is addressed now only to what the discovery of the sender's own tree put under it: the record that
	// root's roster scan registered or bound the name to (the scan walks only that root's transcripts), with the
	// instance read when the scan did so, or a binding of the name to a running journal of that tree. Never a record
	// that took the name meanwhile (a replacement on the same journal included) or one of another tree. One the send
	// already addressed keeps that instance, also if the discovery replaced its record.
	if (!isBroadcast && !params.remote && !toInstances.has(to) && discoveredRoot) {
		const found = restoredRosterRecord(registry, discoveredRoot, to) ?? journalBinding(registry, to, discoveredRoot);
		if (found) {
			// A parked record whose journal a session here now runs names that session (the lifecycle's repair).
			const repaired = found.ref.session ? found.ref : addressedRecord(registry, to, found.ref);
			const instance = repaired === found.ref ? found.instanceId : refInstanceId(repaired);
			if (instance !== undefined) toInstances.set(to, instance);
		}
	}
	const bus = IrcBus.global();
	const deliveries = targets.map(async (target): Promise<IrcDeliveryReceipt> => {
		const toInstance = toInstances.get(target);
		if (toInstance === undefined && !params.remote) return unaddressedReceipt(target);
		try {
			return await bus.send(
				{
					from: senderId,
					to: target,
					body: params.message,
					localOnly: !params.remote,
					sequence: order?.sequence,
					...(fromInstance !== undefined ? { fromInstance } : {}),
					...(toInstance !== undefined ? { toInstance } : {}),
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
		const unavailable = !recipient || recipient.status === "aborted" || !recipient.session;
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
