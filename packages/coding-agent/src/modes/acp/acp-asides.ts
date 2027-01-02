/**
 * Side questions over ACP. `session/fork` with `_meta.omp.aside` opens an aside: a conversation beside an agent's
 * session, answered by the `/btw` machinery from the same model and the same conversation. It lives in memory only:
 * no message of it is saved, no list has it, and it ends with the agent's session. Its model calls are billed to the
 * session as those of `/btw` are.
 */
import type { ImageContent, Message } from "@oh-my-pi/pi-ai";
import { stripRawHttpRequestDiagnostics } from "@oh-my-pi/pi-ai/utils/http-inspector";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import { type PromptResponse, RequestError, type SessionNotification } from "@oh-my-pi/pi-utils/acp";
import type { AgentSession } from "../../session/agent-session";
import { EphemeralTurnError, type EphemeralTurnResult } from "../../session/agent-session-types";
import { btwHistoryMessages, btwPromptMessage, runBtwTurn } from "../../session/btw-turn";
import { replyOutcome, thrownReply } from "./acp-reply-outcome";

/** The open ACP session that an aside stands beside. */
interface AsideOwner {
	readonly session: Pick<AgentSession, "model" | "releaseSideConversation" | "runEphemeralTurn">;
}

interface Aside {
	readonly owner: AsideOwner;
	/** The questions and answers so far, as they ran: the next question's request holds them. */
	readonly replay: Message[];
	/** Provider lineage of the next question; a question that did not end well starts a new one. */
	epoch: number;
	/** Ends the running question as cancelled; undefined while none runs. */
	stop: (() => void) | undefined;
}

/** Whether the `_meta` of a `session/fork` asks for an aside instead of a session of its own. */
export function asksForAside(meta: unknown): boolean {
	return isRecord(meta) && isRecord(meta.omp) && meta.omp.aside === true;
}

/** The `conversationKey` of the aside's next question. */
function lineageOf(id: string, aside: Aside): string {
	return `aside:${id}:${aside.epoch}`;
}

export class AcpAsides {
	readonly #asides = new Map<string, Aside>();
	readonly #send: (notification: SessionNotification) => Promise<void>;

	constructor(send: (notification: SessionNotification) => Promise<void>) {
		this.#send = send;
	}

	/** Opens an aside beside `owner`'s session and returns its ID. */
	open(owner: AsideOwner): string {
		const id = crypto.randomUUID();
		this.#asides.set(id, { owner, replay: [], epoch: 0, stop: undefined });
		return id;
	}

	has(id: string): boolean {
		return this.#asides.has(id);
	}

	/** Ends the aside's running question, if any, as cancelled. False when no aside has this ID. */
	cancel(id: string): boolean {
		const aside = this.#asides.get(id);
		aside?.stop?.();
		return aside !== undefined;
	}

	/** Cancels the aside's running question and forgets the aside. False when no aside has this ID. */
	end(id: string): boolean {
		const aside = this.#asides.get(id);
		if (!aside) return false;
		aside.stop?.();
		aside.owner.session.releaseSideConversation(lineageOf(id, aside));
		return this.#asides.delete(id);
	}

	/** Ends every aside beside `owner`'s session. */
	endAllOf(owner: AsideOwner): void {
		for (const [id, aside] of this.#asides) {
			if (aside.owner === owner) this.end(id);
		}
	}

	/** Answers one question in the aside `id`: the text goes out as the aside's `agent_message_chunk` updates. */
	async prompt(id: string, question: string, images: ImageContent[]): Promise<PromptResponse> {
		const aside = this.#asides.get(id);
		if (!aside) throw RequestError.resourceNotFound(id);
		if (aside.stop) {
			throw RequestError.sessionBusy("This side question is still being answered; wait for it or cancel it.", {
				reason: "session_busy",
				hint: "wait",
			});
		}
		if (!question && images.length === 0) {
			throw RequestError.invalidParams(undefined, "a side question needs text or an image");
		}
		const { session } = aside.owner;
		const { model } = session;
		if (!model) throw new Error("No model is selected to answer a side question.");

		const createdAt = Date.now();
		const say = (text: string, messageId: string) =>
			this.#send({
				sessionId: id,
				update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text }, messageId },
			});
		const messageId = crypto.randomUUID();
		const abort = new AbortController();
		const stopped = Promise.withResolvers<undefined>();
		const lineage = lineageOf(id, aside);
		let turn: Promise<EphemeralTurnResult> | undefined;
		const leaveLineage = () => {
			aside.epoch++;
			// Only after its last call, which would otherwise leave state behind again.
			const release = () => session.releaseSideConversation(lineage);
			void turn?.then(release, release);
		};
		let answer = "";
		// Everything at once, not when the provider has unwound: a question sent right behind the cancel runs,
		// and sees this one with the part of its answer that the client has.
		const stop = () => {
			aside.stop = undefined;
			leaveLineage();
			const asked = { question, images, answer, status: "cancelled" as const, createdAt, updatedAt: Date.now() };
			aside.replay.push(...btwHistoryMessages(model, [asked], {}));
			stopped.resolve(undefined);
			abort.abort();
		};
		aside.stop = stop;
		let outcome: PromptResponse["stopReason"] | RequestError;
		let refusal: string | undefined;
		try {
			turn = runBtwTurn(session, {
				question,
				images,
				replay: aside.replay,
				conversationKey: lineage,
				onTextDelta: async delta => {
					if (aside.stop !== stop) return;
					answer += delta;
					await say(delta, messageId);
				},
				signal: abort.signal,
			});
			const result = await Promise.race([turn, stopped.promise]);
			if (!result || aside.stop !== stop) return { stopReason: "cancelled" };
			aside.replay.push(btwPromptMessage(question, images, {}, createdAt), ...result.messages);
			outcome = replyOutcome(result.assistantMessage);
		} catch (error) {
			if (aside.stop !== stop) return { stopReason: "cancelled" };
			// The question stays out of the aside: one that the provider refuses would fail each later one too.
			leaveLineage();
			const reply = error instanceof EphemeralTurnError ? error.reply : thrownReply(model, error);
			if (reply.errorInternal) {
				logger.warn("ACP side question threw", { provider: model.provider, model: model.id, error });
			}
			outcome = replyOutcome(reply);
			if (outcome === "refusal") refusal = reply.errorMessage;
		}
		aside.stop = undefined;
		// The stop reason has no place for the words that a refusal came with.
		if (refusal) await say(stripRawHttpRequestDiagnostics(refusal), crypto.randomUUID());
		if (outcome instanceof RequestError) throw outcome;
		return { stopReason: outcome };
	}
}
