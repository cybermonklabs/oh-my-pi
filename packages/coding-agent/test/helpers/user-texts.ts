import type { AgentMessage } from "@oh-my-pi/pi-agent-core";

/** The text of each user message, in order, with non-text parts omitted. */
export function userTexts(messages: readonly AgentMessage[]): string[] {
	const texts: string[] = [];
	for (const message of messages) {
		if (message.role !== "user") continue;
		const { content } = message;
		texts.push(
			typeof content === "string" ? content : content.map(part => (part.type === "text" ? part.text : "")).join(""),
		);
	}
	return texts;
}
