// ext_b3.ts: the extension of probe_b3.py (scratch branch, INFRA-8609), loaded with `-e`.
// It registers provider `tpgw` whose fetchDynamicModels lists the probe's gateway (list A, the `v1`
// registration), or a fixed list B (the `v2` registration) once the state file says `v2`. When the
// trigger file appears it does TP_B3_ACTION: `replace` (register v2 with the same address and key, so
// the same cache row), `remove` (unregisterProvider), or `none` (the control); then it writes the ack,
// with the time it saw the trigger (`started`) and the time it was done (`at`).
// TP_B3_V2_DELAY_MS holds back v2's list in this run, so a v2 write cannot supersede v1's in the run.
// TP_B3_SQLTRACE=1 logs each bun:sqlite statement that takes TP_B3_SQLTRACE_MS or more, with its stack:
// it names a statement that holds the event loop while another connection holds the write lock.
import { Database } from "bun:sqlite";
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

function oneLine(text: string): string {
	return text.replace(/\s+/g, " ").trim().slice(0, 200);
}

function traceSlowSql(log: (text: string) => void, minMs: number): void {
	const probe = new Database(":memory:");
	const statementProto: unknown = Object.getPrototypeOf(probe.query("select 1"));
	probe.close();
	const wrapped: string[] = [];
	const wrap = (proto: unknown, owner: string, name: string, describe: (self: unknown, args: unknown[]) => string) => {
		if (!proto || typeof proto !== "object") return;
		const original: unknown = Reflect.get(proto, name);
		if (typeof original !== "function") return;
		const replacement = function (this: unknown, ...args: unknown[]): unknown {
			const t0 = performance.now();
			const startedAt = Date.now();
			try {
				return Reflect.apply(original, this, args);
			} finally {
				const ms = performance.now() - t0;
				if (ms >= minMs) {
					const stack = (new Error().stack ?? "")
						.split("\n")
						.slice(2, 12)
						.map(s => s.trim())
						.join(" | ");
					log(`slow-sql ${ms.toFixed(0)}ms from ${(startedAt / 1000).toFixed(3)} ${owner}.${name} ${describe(this, args)} @ ${stack}`);
				}
			}
		};
		if (Reflect.set(proto, name, replacement)) wrapped.push(`${owner}.${name}`);
	};
	for (const name of ["run", "exec"]) {
		wrap(Database.prototype, "db", name, (_self, args) => (typeof args[0] === "string" ? oneLine(args[0]) : "?"));
	}
	for (const name of ["run", "get", "all", "values"]) {
		wrap(statementProto, "stmt", name, self => {
			try {
				return oneLine(String(self));
			} catch {
				return "?";
			}
		});
	}
	log(`sqltrace wrapped ${wrapped.join(",")} min=${minMs}ms`);
}

export default function (pi: ProviderApi) {
	const env = process.env;
	const url = env.TP_GW_URL ?? "";
	const trigger = env.TP_B3_TRIGGER ?? "";
	const ack = env.TP_B3_ACK ?? "";
	const state = env.TP_B3_STATE ?? "";
	const action = env.TP_B3_ACTION ?? "none";
	const logFile = env.TP_B3_LOG ?? "";
	const v2DelayMs = Number(env.TP_B3_V2_DELAY_MS ?? "0") || 0;
	const log = (text: string) => {
		try {
			fs.appendFileSync(logFile, `${(Date.now() / 1000).toFixed(3)} ${text}\n`);
		} catch {}
	};
	if (env.TP_B3_SQLTRACE === "1") {
		try {
			traceSlowSql(log, Number(env.TP_B3_SQLTRACE_MS ?? "40") || 40);
		} catch (e) {
			log(`sqltrace failed ${e instanceof Error ? e.message : String(e)}`);
		}
	}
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
			log(`v2 fetch delay=${v2DelayMs}`);
			if (v2DelayMs > 0) {
				// An unref'd timer: the held-back list does not keep the omp alive at its end.
				const { promise, resolve } = Promise.withResolvers<void>();
				setTimeout(resolve, v2DelayMs).unref();
				await promise;
			}
			log("v2 fetch rows 2");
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
		const done = Date.now();
		fs.writeFileSync(ack, JSON.stringify({ action, started: started / 1000, at: done / 1000, took_ms: done - started, error }));
		log(`acted ${action} error=${error ?? ""}`);
	}, 2);
	timer.unref?.();
}
