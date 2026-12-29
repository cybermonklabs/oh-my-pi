// ext_b3.ts: the extension of probe_b3.py (scratch branch, INFRA-8609), loaded with `-e`.
// It registers provider `tpgw` whose fetchDynamicModels lists the probe's gateway (list A, the `v1`
// registration), or a fixed list B (the `v2` registration) once the state file says `v2`. When the
// trigger file appears it does TP_B3_ACTION: `replace` (register v2 with the same address and key, so
// the same cache row), `remove` (unregisterProvider), or `none` (the control); then it writes the ack.
import * as fs from "node:fs";

interface ProviderApi {
	registerProvider(name: string, config: object): void;
	unregisterProvider(name: string): void;
}

function listedIds(body: unknown): string[] {
	if (!body || typeof body !== "object" || !("data" in body) || !Array.isArray(body.data)) return [];
	return body.data.flatMap((m: unknown) =>
		m && typeof m === "object" && "id" in m && typeof m.id === "string" ? [m.id] : [],
	);
}

export default function (pi: ProviderApi) {
	const env = process.env;
	const url = env.TP_GW_URL ?? "";
	const trigger = env.TP_B3_TRIGGER ?? "";
	const ack = env.TP_B3_ACK ?? "";
	const state = env.TP_B3_STATE ?? "";
	const action = env.TP_B3_ACTION ?? "none";
	const logFile = env.TP_B3_LOG ?? "";
	const log = (text: string) => {
		try {
			fs.appendFileSync(logFile, `${(Date.now() / 1000).toFixed(3)} ${text}\n`);
		} catch {}
	};
	const row = (id: string) => ({
		id,
		name: id,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 100000,
		maxTokens: 4096,
	});
	const v1 = {
		baseUrl: url,
		apiKey: "TP_GW_KEY",
		api: "openai-responses",
		fetchDynamicModels: async () => {
			log("v1 fetch start");
			const response = await fetch(`${url}/models`, { headers: { "x-tp-fetch": "v1" } });
			if (!response.ok) {
				log(`v1 fetch status ${response.status}`);
				throw new Error(`gateway answered ${response.status}`);
			}
			const rows = listedIds(await response.json()).map(row);
			log(`v1 fetch rows ${rows.length}`);
			return rows;
		},
	};
	const v2 = {
		baseUrl: url,
		apiKey: "TP_GW_KEY",
		api: "openai-responses",
		fetchDynamicModels: async () => {
			log("v2 fetch");
			return ["tp-b-1", "tp-b-2"].map(row);
		},
	};
	const current = state && fs.existsSync(state) && fs.readFileSync(state, "utf8").trim() === "v2" ? "v2" : "v1";
	pi.registerProvider("tpgw", current === "v2" ? v2 : v1);
	log(`registered ${current} action=${action}`);
	if (!trigger) return;
	const timer = setInterval(() => {
		if (!fs.existsSync(trigger)) return;
		clearInterval(timer);
		const started = Date.now();
		let error: string | undefined;
		try {
			if (action === "replace") {
				pi.registerProvider("tpgw", v2);
				fs.writeFileSync(state, "v2");
			} else if (action === "remove") {
				pi.unregisterProvider("tpgw");
			}
		} catch (e) {
			error = e instanceof Error ? e.message : String(e);
		}
		fs.writeFileSync(ack, JSON.stringify({ action, at: Date.now() / 1000, took_ms: Date.now() - started, error }));
		log(`acted ${action} error=${error ?? ""}`);
	}, 3);
	timer.unref?.();
}
