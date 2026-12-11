/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { register, type ScopeLike } from "../config/registry";
import { DEFAULT_LIVE_VOICE, LIVE_VOICE_OPTIONS } from "./voices";

export const cfgLiveProvider = register({
	id: "live.provider",
	type: "enum",
	values: ["codex", "openai"] as const,
	default: "codex",
	env: "OMP_LIVE_PROVIDER",
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Provider",
		description:
			"Where realtime voice calls go: Codex on the ChatGPT subscription (or the live.endpoint server), or GPT-Live on OpenAI's API, billed to the openai provider's key",
		options: [
			{ value: "codex", label: "Codex", description: "ChatGPT (Codex) subscription, or live.endpoint when set" },
			{ value: "openai", label: "OpenAI API", description: "GPT-Live with the openai provider's base URL and key" },
		],
	},
});

export const cfgLiveVoice = register({
	id: "live.voice",
	type: "string",
	default: DEFAULT_LIVE_VOICE,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Voice",
		description: "Voice of realtime voice sessions; a custom live endpoint may take other names (set in config)",
		options: LIVE_VOICE_OPTIONS,
	},
});

function validateLiveEndpoint(raw: unknown): void {
	if (typeof raw !== "string" || !raw.trim()) return;
	let protocol: string;
	try {
		protocol = new URL(raw.trim()).protocol;
	} catch {
		throw new Error(`live.endpoint must be an http(s) URL, got ${JSON.stringify(raw)}`);
	}
	if (protocol !== "http:" && protocol !== "https:") {
		throw new Error(`live.endpoint must be an http(s) URL, got ${JSON.stringify(raw)}`);
	}
}

export const cfgLiveEndpoint = register({
	id: "live.endpoint",
	type: "string",
	default: undefined,
	validate: validateLiveEndpoint,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Endpoint",
		description:
			"Base URL of an OpenAI Realtime WebRTC-compatible server (e.g. http://127.0.0.1:8080/v1) used for live voice instead of Codex; empty uses Codex",
	},
});

export const cfgLiveApiKey = register({
	id: "live.apiKey",
	type: "string",
	default: undefined,
	credential: true,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Endpoint API Key",
		description: "Bearer key sent only to the live endpoint: a literal, an environment variable name, or !command",
	},
});

export const cfgLiveSleepPrevention = register({
	id: "live.sleepPrevention",
	type: "enum",
	values: ["off", "idle", "display"] as const,
	default: "off",
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Sleep Prevention",
		description:
			"Keep the machine awake for the whole connected live call, including while listening and between turns; manual locking still works",
		options: [
			{ value: "off", label: "Off", description: "Hold nothing beyond power.sleepPrevention during agent turns" },
			{ value: "idle", label: "Prevent Idle Sleep", description: "Keep the system awake (macOS `caffeinate -i`)" },
			{
				value: "display",
				label: "Prevent Display Sleep",
				description: "Also keep the display from idle-sleeping (macOS `caffeinate -i -d`)",
			},
		],
	},
});

/**
 * The voice a live session sends: an explicit choice, else the `live.voice` setting, else the default.
 * None on GPT-Live's API (`live.provider: openai`), which gets no voice from omp and uses its own.
 */
export function resolveLiveVoice(scope: ScopeLike, voice?: string): string | undefined {
	if (cfgLiveProvider.get(scope) === "openai") return undefined;
	return voice?.trim() || cfgLiveVoice.get(scope).trim() || DEFAULT_LIVE_VOICE;
}

/**
 * Where a live call goes, as `/live status` names it: `openai` (GPT-Live, `live.provider: openai`), else the
 * `live.endpoint` server's base URL, else `codex`. The same order picks the route a call takes.
 */
export function liveCallRouteName(scope: ScopeLike): string {
	if (cfgLiveProvider.get(scope) === "openai") return "openai";
	return cfgLiveEndpoint.get(scope)?.trim() || "codex";
}
