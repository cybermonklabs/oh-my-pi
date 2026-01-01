import * as ai from "@oh-my-pi/pi-ai";
import core from "@oh-my-pi/pi-agent-core";
import legacy = require("@oh-my-pi/pi-ai/stream");

export * from "@oh-my-pi/pi-ai/judgment";
export * from "@oh-my-pi/pi-ai";
export { completeSimple } from "@oh-my-pi/pi-ai";

export async function load() {
	const loaded = await import("@oh-my-pi/pi-ai");
	const { streamSimple: send } = await import("@oh-my-pi/pi-ai");
	const answer = (await import("@oh-my-pi/pi-ai")).completeSimple;
	const required = require("@oh-my-pi/pi-ai/providers/openai-completions");
	return [ai, core, legacy, loaded, send, answer, required];
}
