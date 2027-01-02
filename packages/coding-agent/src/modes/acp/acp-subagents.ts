/**
 * The subagents of an ACP session, for a client that sets `clientCapabilities.subagents` in `initialize`. Each agent
 * of the session's spawn tree is a session of its own on the wire, which the client can only read. `subagent_update`
 * on the client's session names it and says whether it runs. Its task, its words and its tool calls are
 * `session/update` notifications with the ID of the subagent.
 */
import type { SessionNotification } from "@oh-my-pi/pi-utils/acp";
import {
	type SubagentEventPayload,
	type SubagentLifecyclePayload,
	type SubagentProgressPayload,
	TASK_SUBAGENT_EVENT_CHANNEL,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "../../task/types";
import type { EventBus } from "../../utils/event-bus";
import { type AcpEventMapperOptions, mapAgentSessionEventToAcpSessionUpdates } from "./acp-event-mapper";

type SubagentUpdate = Extract<SessionNotification["update"], { sessionUpdate: "subagent_update" }>;

/** Longest title made of a task's first line; an agent's own label is shorter. */
const MAX_TITLE_CHARS = 80;

/** What ACP calls the end of a run. */
const STOP_REASONS = { completed: "end_turn", aborted: "cancelled", failed: "error" } as const;

interface Subagent {
	/** The ID on the wire: the agent's own, as the details of the `task` call name it. */
	readonly sessionId: string;
	running: boolean;
	title: string | undefined;
	agent: string;
	toolCallId: string | undefined;
	toolCount: number;
	/** What the agent was asked to do since it last went idle, as the client has it. */
	readonly tasks: Set<string>;
	/** The last `subagent_update`, to send only changes. */
	sent: SubagentUpdate | undefined;
	/** The reply that streams: its ID, and what the client has of it. */
	reply: { id: string; progress: { textEmitted: boolean; thoughtEmitted: boolean } } | undefined;
	readonly toolArgs: Map<string, unknown>;
}

interface AcpSubagentsOptions {
	/** The client's ID of the session whose agents these are. */
	sessionId: string;
	/** The IDs that subagents of this connection have had: two sessions can each name an agent `Reviewer`. */
	usedIds: Set<string>;
	send: (notification: SessionNotification) => void;
	mapping: () => Pick<AcpEventMapperOptions, "agentMessageCalls" | "cwd" | "resolveImageData">;
}

function titleOf(task: string): string | undefined {
	const line = task.trim().split("\n", 1)[0].trim();
	return (line.length > MAX_TITLE_CHARS ? `${line.slice(0, MAX_TITLE_CHARS - 1)}…` : line) || undefined;
}

export class AcpSubagents {
	readonly #subagents = new Map<string, Subagent>();
	readonly #options: AcpSubagentsOptions;
	readonly #unsubscribers: Array<() => void>;

	/** @param bus The bus with the `task:subagent:*` frames of the session's spawn tree. */
	constructor(bus: EventBus, options: AcpSubagentsOptions) {
		this.#options = options;
		this.#unsubscribers = [
			bus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, frame => this.#lifecycle(frame as SubagentLifecyclePayload)),
			bus.on(TASK_SUBAGENT_PROGRESS_CHANNEL, frame => this.#progress(frame as SubagentProgressPayload)),
			bus.on(TASK_SUBAGENT_EVENT_CHANNEL, frame => this.#event(frame as SubagentEventPayload)),
		];
	}

	dispose(): void {
		for (const unsubscribe of this.#unsubscribers.splice(0)) unsubscribe();
	}

	#lifecycle(frame: SubagentLifecyclePayload): void {
		const known = this.#subagents.get(frame.id);
		if (frame.status !== "started") {
			if (!known?.running) return;
			known.title = frame.description ?? known.title;
			known.running = false;
			known.tasks.clear();
			known.reply = undefined;
			known.toolArgs.clear();
			this.#announce(known, { state: "idle", stopReason: STOP_REASONS[frame.status] });
			return;
		}
		const subagent = known ?? this.#add(frame.id, frame.agent);
		if (!subagent.running) subagent.toolCount = 0;
		subagent.running = true;
		subagent.title = frame.description ?? subagent.title;
		subagent.toolCallId = frame.parentToolCallId ?? subagent.toolCallId;
		this.#announce(subagent, { state: "running" });
	}

	#add(id: string, agent: string): Subagent {
		const { usedIds } = this.#options;
		const sessionId = usedIds.has(id) ? `${id}:${crypto.randomUUID()}` : id;
		usedIds.add(sessionId);
		const subagent: Subagent = {
			sessionId,
			running: false,
			title: undefined,
			agent,
			toolCallId: undefined,
			toolCount: 0,
			tasks: new Set(),
			sent: undefined,
			reply: undefined,
			toolArgs: new Map(),
		};
		this.#subagents.set(id, subagent);
		return subagent;
	}

	#progress({ assignment, progress, task }: SubagentProgressPayload): void {
		const subagent = this.#subagents.get(progress.id);
		if (!subagent?.running) return;
		const words = assignment?.trim() || task.trim();
		subagent.title = progress.description ?? subagent.title ?? titleOf(words);
		subagent.toolCount = progress.toolCount;
		this.#announce(subagent, { state: "running" });
		if (!words || subagent.tasks.has(words)) return;
		subagent.tasks.add(words);
		this.#options.send({
			sessionId: subagent.sessionId,
			update: {
				sessionUpdate: "session_message",
				messageId: crypto.randomUUID(),
				senderSessionId: this.#options.sessionId,
				recipientSessionId: subagent.sessionId,
				content: [{ type: "text", text: words }],
			},
		});
	}

	#announce(subagent: Subagent, state: SubagentUpdate["state"]): void {
		const update: SubagentUpdate = {
			sessionUpdate: "subagent_update",
			sessionId: subagent.sessionId,
			...(subagent.title ? { title: subagent.title } : {}),
			description: subagent.agent,
			state,
			// A client replaces `_meta` whole, so each update has all of it.
			_meta: {
				omp: {
					...(subagent.toolCallId ? { toolCallId: subagent.toolCallId } : {}),
					toolCount: subagent.toolCount,
				},
			},
		};
		if (Bun.deepEquals(update, subagent.sent)) return;
		subagent.sent = update;
		this.#options.send({ sessionId: this.#options.sessionId, update });
	}

	#event({ id, event }: SubagentEventPayload): void {
		const subagent = this.#subagents.get(id);
		if (!subagent?.running) return;
		const ofReply =
			(event.type === "message_start" || event.type === "message_update" || event.type === "message_end") &&
			event.message.role === "assistant";
		if (ofReply && (event.type === "message_start" || !subagent.reply)) {
			subagent.reply = { id: crypto.randomUUID(), progress: { textEmitted: false, thoughtEmitted: false } };
		}
		if (event.type === "tool_execution_start" || event.type === "tool_execution_update") {
			subagent.toolArgs.set(event.toolCallId, event.args);
		}
		for (const notification of mapAgentSessionEventToAcpSessionUpdates(event, subagent.sessionId, {
			...this.#options.mapping(),
			getMessageId: () => subagent.reply?.id,
			getMessageProgress: () => subagent.reply?.progress,
			getToolArgs: toolCallId => subagent.toolArgs.get(toolCallId),
		})) {
			this.#options.send(notification);
		}
		if (event.type === "tool_execution_end") subagent.toolArgs.delete(event.toolCallId);
		if (ofReply && event.type === "message_end") subagent.reply = undefined;
	}
}
