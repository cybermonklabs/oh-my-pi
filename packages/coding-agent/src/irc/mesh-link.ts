/**
 * Instance side of the agent mesh (see `mesh-protocol.ts`): joins the
 * daemon's global room, mirrors its roster, sends messages to agents of other
 * omp instances (any project) and hands theirs to the local {@link IrcBus}.
 *
 * Bound to the interactive or RPC main session's settings by {@link bindAgentMesh};
 * without a daemon (or one lacking the `agents` module) the mesh stays empty
 * and every remote send fails with a clear receipt.
 */
import type { IrcDeliveryReceipt } from "./irc-types";
import { isRecord, logger, toError } from "@oh-my-pi/pi-utils";
import type { AgentSession } from "../session/agent-session";
import { canonicalProjectDir, daemonClient } from "../daemon/client";
import { type DaemonClient, type DaemonTunnel, GLOBAL_SCOPE } from "../daemon/protocol";
import { AgentRegistry, MAIN_AGENT_ID } from "../registry/agent-registry";
import { sessionFileBelongsToRoot } from "../registry/persisted-agents";
import { IrcBus, type IrcSend } from "./bus";
import {
	AGENT_MESH_KIND,
	AGENT_MESH_ROOM_KEY,
	AGENT_MESH_VERSION,
	formatPeerAddress,
	lineReader,
	type MeshDown,
	type MeshMessage,
	type MeshPeer,
	type MeshSubagent,
	type MeshUp,
	meshMessage,
	type PeerAddress,
} from "./mesh-protocol";

/** What {@link AgentMesh.send} carries besides the sender, the recipient, the text and the progress mark. */
export type MeshMessageFields = Omit<MeshMessage, "from" | "to" | "body" | "progress" | "fromInstance">;

/**
 * Wakes one remote instance may cause here per {@link WAKE_WINDOW_MS}; beyond it, sends are refused. A progress note
 * asks nothing, and an automatic answer (`wakeRelay`) to a question an agent here sent that peer draws no answer, so
 * they spend none of it: an agent here that asked gets its answer however many messages the peer sent. Any other
 * message spends it, a `wakeRelay` that answers no such question included.
 */
const WAKE_BUDGET = 20;
const WAKE_WINDOW_MS = 10 * 60_000;

/**
 * This process's token on the mesh, random (not the pid or the time): a later process can have this pid and give its
 * agents the addresses this one gave, so an answer for an agent here names this token too (`toInstance`).
 */
const INSTANCE_TOKEN = crypto.randomUUID();

/** A question an agent of this process sent over the mesh: its automatic answer spends no wake budget. */
interface MeshQuestion {
	/** The instance asked, and its agent. */
	pid: number;
	to: string;
	/** The agent that asked, and its address when it did. */
	from: string;
	fromAddress: number | undefined;
}

/** Questions kept for their answers; past it the oldest go first, and an answer to one spends the budget. */
const QUESTIONS_KEPT = 1_000;

/**
 * Per-peer wake budget. Bounds how long two instances can keep waking each
 * other unattended: ping-pong between models stops at the budget instead of
 * running forever. A person typing here attends the conversations this
 * instance took part in, so those peers' budgets start over.
 */
export class WakeBudget {
	readonly #wakes = new Map<number, number[]>();
	/** When this instance last messaged each peer. */
	readonly #sentTo = new Map<number, number>();

	/** Count one message from `pid`; false once its budget for the window is spent. */
	spend(pid: number, now = Date.now()): boolean {
		const recent = (this.#wakes.get(pid) ?? []).filter(at => now - at < WAKE_WINDOW_MS);
		if (recent.length >= WAKE_BUDGET) {
			this.#wakes.set(pid, recent);
			return false;
		}
		recent.push(now);
		this.#wakes.set(pid, recent);
		return true;
	}

	/** Record a message from this instance to `pid`. */
	sent(pid: number, now = Date.now()): void {
		this.#sentTo.set(pid, now);
	}

	/**
	 * User input arrived here: reset the budgets of peers this instance messaged
	 * within the window. A peer it never answered keeps its count.
	 */
	attended(now = Date.now()): void {
		for (const [pid, at] of this.#sentTo) {
			if (now - at < WAKE_WINDOW_MS) this.#wakes.delete(pid);
			else this.#sentTo.delete(pid);
		}
	}
}

const RECEIPT_TIMEOUT_MS = 40_000;
const REJOIN_DELAY_MS = 1_000;

/** The mesh link of this process. */
export class AgentMesh {
	readonly #projectDir: string;
	/** Canonical {@link #projectDir}, resolved on the first join. */
	#project: string | undefined;
	readonly #session: AgentSession;
	readonly #unsubscribeSession: (() => void)[];
	readonly #lifetime = new AbortController();
	#unsubscribeReconnect?: () => void;
	#unsubscribeRegistry?: () => void;
	#client: DaemonClient | undefined;
	#tunnel: DaemonTunnel | undefined;
	#lease: string | undefined;
	#joining: Promise<void> | undefined;
	#peers = new Map<number, MeshPeer>();
	readonly #pending = new Map<string, { resolve: (receipt: IrcDeliveryReceipt) => void; timer: NodeJS.Timeout }>();
	readonly #wakes = new WakeBudget();
	/** Questions agents of this process sent over the mesh, by message id; see {@link #answersQuestion}. */
	readonly #questions = new Map<string, MeshQuestion>();
	#publishQueued = false;

	constructor(projectDir: string, session: AgentSession) {
		this.#projectDir = projectDir;
		this.#session = session;
		// A rename, a switch to another session or a `/move` changes what peers see of this instance.
		this.#unsubscribeSession = [
			session.sessionManager.onSessionNameChanged(() => this.#schedulePublish()),
			session.sessionManager.onLocationChanged(() => this.#schedulePublish()),
			session.registerSessionChangeCallback(() => this.#schedulePublish()),
		];
		this.#rejoin();
	}

	/** Canonical project directory this instance advertises; undefined until it first joins. */
	get project(): string | undefined {
		return this.#project;
	}

	/** Live instances in this project, or in every project with `allProjects`; this one excluded. */
	peers(options?: { allProjects?: boolean }): MeshPeer[] {
		return [...this.#peers.values()].filter(
			peer => peer.pid !== process.pid && (options?.allProjects || peer.project === this.#project),
		);
	}

	/** A live instance by pid, whatever its project. */
	peer(pid: number): MeshPeer | undefined {
		return pid === process.pid ? undefined : this.#peers.get(pid);
	}

	/**
	 * Display name of a remote agent: its instance's session title in place of
	 * the pid (`<title>/<id>` for a subagent). Undefined while that instance has
	 * no title; messages still address {@link formatPeerAddress}.
	 */
	label(address: PeerAddress): string | undefined {
		const title = this.peer(address.pid)?.title;
		if (!title) return undefined;
		return address.id ? `${title}/${address.id}` : title;
	}

	/**
	 * Deliver `body` from local agent `from` to a remote agent; resolves with the recipient's receipt. `fields` carry
	 * the addresses and answer marks the recipient's instance needs (see {@link MeshMessage}); the message also names
	 * this instance's token, which an answer to it names back.
	 */
	send(
		to: PeerAddress,
		from: string,
		body: string,
		progress?: boolean,
		fields: MeshMessageFields = {},
	): Promise<IrcDeliveryReceipt> {
		const address = formatPeerAddress(to);
		const tunnel = this.#tunnel;
		if (!tunnel)
			return Promise.resolve({ to: address, outcome: "failed", error: "Not connected to the agent mesh." });
		if (!this.#peers.has(to.pid)) {
			return Promise.resolve({
				to: address,
				outcome: "failed",
				error: `No live omp instance with pid ${to.pid}.`,
			});
		}
		this.#wakes.sent(to.pid);
		// A question: its automatic answer is let through however many messages that peer sent here.
		if (!progress && !fields.wakeRelay && fields.messageId !== undefined) {
			this.#questions.delete(fields.messageId);
			this.#questions.set(fields.messageId, {
				pid: to.pid,
				to: to.id ?? MAIN_AGENT_ID,
				from,
				fromAddress: fields.fromAddress,
			});
			for (const old of this.#questions.keys()) {
				if (this.#questions.size <= QUESTIONS_KEPT) break;
				this.#questions.delete(old);
			}
		}
		const id = crypto.randomUUID();
		const { promise, resolve } = Promise.withResolvers<IrcDeliveryReceipt>();
		const timer = setTimeout(() => {
			if (this.#pending.delete(id))
				resolve({ to: address, outcome: "failed", error: "Delivery unconfirmed (timed out)." });
		}, RECEIPT_TIMEOUT_MS);
		timer.unref();
		this.#pending.set(id, {
			resolve: receipt => resolve({ ...receipt, to: address }),
			timer,
		});
		this.#emit({
			t: "send",
			id,
			toPid: to.pid,
			...meshMessage({ ...fields, from, to: to.id ?? MAIN_AGENT_ID, body, progress, fromInstance: INSTANCE_TOKEN }),
		});
		return promise;
	}

	/** A person submitted input to this instance; see {@link WakeBudget.attended}. */
	noteUserInput(): void {
		this.#wakes.attended();
	}

	/** Leave the room and dispose subscriptions and pending deliveries. */
	stop(): void {
		this.#lifetime.abort();
		for (const unsubscribe of this.#unsubscribeSession) unsubscribe();
		this.#unsubscribeReconnect?.();
		this.#unsubscribeRegistry?.();
		this.#tunnel?.close();
		this.#clearConnection();
	}

	#clearConnection(): void {
		this.#tunnel = undefined;
		this.#peers.clear();
		const lease = this.#lease;
		this.#lease = undefined;
		if (lease) void this.#client?.release(lease).catch(() => {});
		for (const pending of this.#pending.values()) {
			clearTimeout(pending.timer);
			pending.resolve({ to: "", outcome: "failed", error: "Agent mesh connection closed." });
		}
		this.#pending.clear();
	}

	#rejoin(): void {
		if (this.#lifetime.signal.aborted || this.#joining || this.#tunnel) return;
		this.#joining = this.#connect()
			.catch(error => {
				logger.debug("agent mesh unavailable", { error: toError(error).message });
			})
			.finally(() => {
				this.#joining = undefined;
			});
	}

	async #connect(): Promise<void> {
		const signal = this.#lifetime.signal;
		this.#project ??= await canonicalProjectDir(this.#projectDir);
		if (signal.aborted) return;
		const client = await daemonClient();
		if (signal.aborted || client.welcome.caps[AGENT_MESH_KIND] !== AGENT_MESH_VERSION) return;
		if (!this.#client) {
			this.#client = client;
			// Leases and tunnels die with the daemon connection.
			this.#unsubscribeReconnect = client.onReconnect(() => {
				this.#tunnel?.close();
				this.#clearConnection();
				this.#rejoin();
			});
			this.#unsubscribeRegistry = AgentRegistry.global().onChange(event => {
				if (event.type !== "metadata_changed" && event.ref.kind !== "advisor") this.#schedulePublish();
			});
		}
		const opened = await client.open({
			kind: AGENT_MESH_KIND,
			scope: GLOBAL_SCOPE,
			key: AGENT_MESH_ROOM_KEY,
			label: "agent mesh",
		});
		this.#lease = opened.lease;
		if (signal.aborted) {
			this.#clearConnection();
			return;
		}
		let tunnel: DaemonTunnel;
		try {
			tunnel = await client.attach(opened.unit.id, undefined, signal);
		} catch (error) {
			this.#clearConnection();
			throw error;
		}
		if (signal.aborted) {
			tunnel.close();
			return;
		}
		this.#tunnel = tunnel;
		tunnel.start(
			lineReader(message => {
				if (this.#tunnel === tunnel && isRecord(message)) this.#onMessage(message as unknown as MeshDown);
			}),
			() => {
				if (this.#tunnel !== tunnel) return;
				this.#clearConnection();
				if (!signal.aborted) setTimeout(() => this.#rejoin(), REJOIN_DELAY_MS).unref();
			},
		);
		this.#publishState();
	}

	/** Publish state once per microtask, however many changes land in it. */
	#schedulePublish(): void {
		if (this.#publishQueued) return;
		this.#publishQueued = true;
		queueMicrotask(() => {
			this.#publishQueued = false;
			this.#publishState();
		});
	}

	#publishState(): void {
		const project = this.#project;
		if (!this.#tunnel || project === undefined) return;
		const registry = AgentRegistry.global();
		const main = registry.get(MAIN_AGENT_ID);
		const sessionManager = this.#session.sessionManager;
		// The live session, not the registry ref: `/resume`, `/new` and `/move` repoint it without re-registering.
		const sessionFile = sessionManager.getSessionFile() ?? null;
		const agents: MeshSubagent[] = [];
		if (sessionFile) {
			for (const ref of registry.list()) {
				if (ref.kind === "sub" && ref.sessionFile && sessionFileBelongsToRoot(ref.sessionFile, sessionFile)) {
					agents.push({ id: ref.id, status: ref.status, sessionFile: ref.sessionFile });
				}
			}
		}
		this.#emit({
			t: "state",
			state: {
				project,
				sessionFile,
				sessionId: sessionManager.getSessionId(),
				cwd: sessionManager.getCwd(),
				status: main?.status ?? "unknown",
				lastActivity: main?.lastActivity,
				agents,
				title: sessionManager.getSessionName(),
			},
		});
	}

	#emit(message: MeshUp): void {
		this.#tunnel?.send(`${JSON.stringify(message)}\n`);
	}

	#onMessage(message: MeshDown): void {
		switch (message.t) {
			case "roster":
				this.#peers = new Map(message.peers.map(peer => [peer.pid, peer]));
				return;
			case "peer":
				this.#peers.set(message.peer.pid, message.peer);
				return;
			case "receipt": {
				const pending = this.#pending.get(message.id);
				if (!pending) return;
				this.#pending.delete(message.id);
				clearTimeout(pending.timer);
				pending.resolve(message.receipt);
				return;
			}
			case "deliver":
				void this.#deliver(message);
				return;
		}
	}

	async #deliver(message: Extract<MeshDown, { t: "deliver" }>): Promise<void> {
		let receipt: IrcDeliveryReceipt;
		if (!isForThisInstance(message)) {
			receipt = {
				to: message.to,
				outcome: "failed",
				error: `Refused: this answer is for an agent of another instance that had pid ${process.pid}; it was not delivered.`,
			};
		} else if (!message.progress && !this.#answersQuestion(message) && !this.#wakes.spend(message.fromPid)) {
			receipt = {
				to: message.to,
				outcome: "failed",
				error: `Refused: instance ${process.pid} accepts at most ${WAKE_BUDGET} messages per ${WAKE_WINDOW_MS / 60_000} minutes from one peer until its user types.`,
			};
		} else {
			const sender: PeerAddress = {
				pid: message.fromPid,
				...(message.from === MAIN_AGENT_ID ? {} : { id: message.from }),
			};
			try {
				receipt = await IrcBus.global().send(peerMessage(sender, this.label(sender), message));
			} catch (error) {
				receipt = { to: message.to, outcome: "failed", error: toError(error).message };
			}
		}
		this.#emit({ t: "receipt", id: message.id, receipt });
	}

	/**
	 * Whether `message` is the automatic answer (`wakeRelay`) to a question an agent of this process sent: it names the
	 * question (`replyTo`), comes from the instance and the agent asked, and goes to the agent that asked, bound to the
	 * address it had. A question draws one such answer; a later one spends the budget.
	 */
	#answersQuestion(message: Extract<MeshDown, { t: "deliver" }>): boolean {
		if (!message.wakeRelay || message.replyTo === undefined) return false;
		const question = this.#questions.get(message.replyTo);
		if (
			!question ||
			question.pid !== message.fromPid ||
			question.to !== message.from ||
			question.from !== message.to ||
			question.fromAddress !== message.toAddress
		)
			return false;
		this.#questions.delete(message.replyTo);
		return true;
	}
}

/**
 * Whether `message` may reach an agent of this process: a message bound to no agent here, or an answer bound to an
 * agent of this instance by its token. An answer bound to an address without this instance's token is for an agent
 * of another process that had this pid, whatever agent here has that address now.
 */
function isForThisInstance(message: Pick<MeshMessage, "toAddress" | "toInstance">): boolean {
	if (message.toInstance === undefined && message.toAddress === undefined) return true;
	return message.toInstance === INSTANCE_TOKEN;
}

/**
 * The bus message for what another instance's agent `sender` sent over the mesh: for an agent of this process, and
 * marked as from that instance (`viaMesh`), so an automatic answer goes back over the mesh alone, to the agent at the
 * sender's address in its instance (`peerFromAddress`) and that instance's token (`peerFromInstance`), naming the
 * sender's id of the message (`peerMessageId`). An answer to an agent of this process is bound to its address
 * (`toAddress`) and keeps its answer marks.
 */
export function peerMessage(
	sender: PeerAddress,
	fromLabel: string | undefined,
	message: Omit<MeshMessage, "from">,
): IrcSend {
	return {
		from: formatPeerAddress(sender),
		...(fromLabel ? { fromLabel } : {}),
		to: message.to,
		body: message.body,
		localOnly: true,
		viaMesh: true,
		...(message.progress ? { progress: true } : {}),
		...(message.fromAddress !== undefined ? { peerFromAddress: message.fromAddress } : {}),
		...(message.fromInstance !== undefined ? { peerFromInstance: message.fromInstance } : {}),
		...(message.messageId !== undefined ? { peerMessageId: message.messageId } : {}),
		...(message.toAddress !== undefined ? { toAddress: message.toAddress } : {}),
		...(message.replyTo !== undefined ? { replyTo: message.replyTo } : {}),
		...(message.wakeRelay ? { wakeRelay: true } : {}),
	};
}
