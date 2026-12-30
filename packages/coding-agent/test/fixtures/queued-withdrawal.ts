import { expect, spyOn } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import type { ExtensionContext, WithdrawnQueuedInput } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { contentText as extractContentText } from "@oh-my-pi/pi-coding-agent/extensibility/legacy-pi-transcript";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { IrcBridge } from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
import { type CustomMessage, SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { queuedInputTag as tagOf } from "@oh-my-pi/pi-coding-agent/session/queued-messages";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

export const TAG = "bridge-msg-1";
export const OTHER_TAG = "bridge-msg-2";
export const TARGET = "withdraw this input";
export const TYPED = "keep this typed input";
export const OTHER = "keep this tagged input";
export const NOTICE = "hidden notice for the withdrawn input";

export type Delivery = "steer" | "followUp" | "aside";
export type WithdrawQueued = NonNullable<ExtensionContext["withdrawQueued"]>;
export type Queue = WithdrawnQueuedInput["queue"];

export { tagOf };

export function contentText(message: AgentMessage | { content: unknown }): string {
	return "content" in message ? extractContentText(message.content, "") : "";
}

export function pendingInput(session: AgentSession): AgentMessage[] {
	return [
		...session.agent.peekSteeringQueue(),
		...session.agent.peekFollowUpQueue(),
		...session.agent.peekUndeliveredQueuedMessages(),
		...session.heldQueuedMessages,
	];
}

export function assertTagGone(session: AgentSession, companions: readonly AgentMessage[] = []): void {
	const pending = pendingInput(session);
	expect(pending.map(tagOf)).not.toContain(TAG);
	for (const companion of companions) expect(pending).not.toContain(companion);
}

export function hiddenCompanion(): CustomMessage {
	return {
		role: "custom",
		customType: "ultrathink-notice",
		content: NOTICE,
		display: false,
		attribution: "user",
		timestamp: Date.now(),
	};
}

export async function queueInput(
	session: AgentSession,
	delivery: Delivery,
	text: string,
	tag?: string,
	skill = false,
): Promise<void> {
	if (skill) {
		await session.promptCustomMessage(
			{ customType: SKILL_PROMPT_MESSAGE_TYPE, content: text, display: true, attribution: "user", tag },
			{ streamingBehavior: delivery, queueChipText: "/skill:sample" },
		);
	} else {
		await session.prompt(text, { streamingBehavior: delivery, tag });
	}
}

/** Sends the card an extension bridge puts in front of the agent with `pi.sendMessage`. */
export async function sendCard(
	session: AgentSession,
	delivery: Delivery | "nextTurn",
	text: string,
	tag?: string,
): Promise<void> {
	await session.sendCustomMessage(
		{ customType: "bridge-card", content: text, display: true, tag },
		{ deliverAs: delivery, triggerTurn: true },
	);
}

export async function queueTarget(
	session: AgentSession,
	delivery: Delivery,
	{ skill = false, companion = false, card = false }: { skill?: boolean; companion?: boolean; card?: boolean } = {},
): Promise<{ message: AgentMessage; companions: AgentMessage[] }> {
	// Observe inserts into the private aside queue, but never replace the queue or its behavior.
	const asideInserts = delivery === "aside" ? spyOn(IrcBridge.prototype, "queueAside") : undefined;
	try {
		const notice = companion ? hiddenCompanion() : undefined;
		if (notice) {
			if (delivery === "aside") await session.sendCustomMessage(notice, { deliverAs: "aside" });
			else if (delivery === "steer") session.agent.steer(notice);
			else session.agent.followUp(notice);
		}
		if (card) await sendCard(session, delivery, TARGET, TAG);
		else await queueInput(session, delivery, TARGET, TAG, skill);
		const contents = asideInserts
			? asideInserts.mock.calls.flatMap(([records]) => records)
			: delivery === "steer"
				? session.agent.peekSteeringQueue()
				: session.agent.peekFollowUpQueue();
		const index = contents.findIndex(message => tagOf(message) === TAG);
		const message = contents[index]!;
		expect(message).toMatchObject({ role: skill || card ? "custom" : "user", tag: TAG });
		expect(contentText(message)).toContain(TARGET);
		const companions = notice ? contents.slice(index - 1, index) : [];
		if (notice)
			expect(companions).toEqual([expect.objectContaining({ customType: notice.customType, content: NOTICE })]);
		return { message, companions };
	} finally {
		asideInserts?.mockRestore();
	}
}

export function persistedTranscript(manager: SessionManager): Array<{ text: string; tag: string | undefined }> {
	return manager.getBranch().flatMap(entry => {
		if (entry.type === "message") return [{ text: contentText(entry.message), tag: tagOf(entry.message) }];
		if (entry.type === "custom_message") return [{ text: contentText(entry), tag: entry.tag }];
		return [];
	});
}

export function assertDelivery(
	session: AgentSession,
	manager: SessionManager,
	mock: MockModel,
	callsBeforeWithdrawal: number,
): void {
	const inMemory = session.agent.state.messages.map(message => ({ text: contentText(message), tag: tagOf(message) }));
	for (const messages of [inMemory, persistedTranscript(manager)]) {
		expect(messages.map(message => message.tag)).not.toContain(TAG);
		const contents = messages.map(message => message.text);
		expect(contents).not.toContain(TARGET);
		expect(contents).not.toContain(NOTICE);
		expect(contents.filter(text => text === TYPED || text === OTHER)).toEqual([TYPED, OTHER]);
		expect(messages.filter(message => message.tag === OTHER_TAG)).toHaveLength(1);
	}
	const laterRequests = mock.calls.slice(callsBeforeWithdrawal).map(call => JSON.stringify(call.context.messages));
	expect(laterRequests.length).toBeGreaterThan(0);
	for (const request of laterRequests) {
		expect(request).not.toContain(TAG);
		expect(request).not.toContain(TARGET);
		expect(request).not.toContain(NOTICE);
	}
	expect(
		laterRequests.some(request => request.includes(TYPED) && request.indexOf(TYPED) < request.indexOf(OTHER)),
	).toBe(true);
}
