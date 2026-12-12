import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { BinaryProbeConfig } from "./binary-host";

/** These providers belong to the actual binary, not the source SDK running the driver. */
export function registerBinaryProbeProviders(pi: ExtensionAPI, config: BinaryProbeConfig): void {
	pi.registerProvider("startup-proof", {
		baseUrl: `${config.endpoint}/v1`,
		apiKey: "startup-probe-not-a-secret",
		api: "openai-completions",
		models: [
			{
				id: config.modelId ?? "probe",
				name: "Startup proof endpoint",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 1_000_000,
				maxTokens: 128,
			},
		],
	});
	pi.registerProvider("typesafe", {
		baseUrl: config.endpoint,
		apiKey: "startup-probe-judge-not-a-secret",
		api: "typesafe",
		models: [
			{
				id: "startup-probe-judge",
				name: "Startup setup sentinel",
				kind: "judge",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 1_000_000,
				maxTokens: 128,
			},
		],
	});
}
