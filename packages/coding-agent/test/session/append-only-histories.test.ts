import { expect, it } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { gatewaySessionOptions } from "../helpers/anthropic-gateway";
import {
	appendOnlyGatewayModelsYml,
	firstResponsesDifference,
	mockOpenAIGatewayFetch,
	type GatewayRequest,
} from "../helpers/openai-gateway";
type S = Awaited<ReturnType<typeof createAgentSession>> & { sessionManager: SessionManager };
/** Random histories of one gpt-6.2 session: messages, tools, effort, rules, a strict refusal, a passing failure, another model, compactions, restarts. Until a compaction each request only adds to the one before; the newest tools, effort and rules reach the model. */
const MAIN = "gpt-6.2-sol",
	OTHER = "gpt-6.2-astra",
	ALL = ["read", "write", "bash", "grep", "glob", "edit"],
	LEVELS = ["low", "medium", "high"] as const;
const rng = (seed: number) => () => {
	seed = (seed + 0x6d2b79f5) | 0;
	let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const noStrict = (q: GatewayRequest): GatewayRequest => ({
	...q,
	tools: (q.tools as any[] | undefined)?.map(({ strict: _s, ...t }) => t),
});
async function history(seed: number, steps: number, fixed?: string[]): Promise<string[]> {
	const r = rng(seed),
		pick = <T>(a: readonly T[]) => a[Math.floor(r() * a.length)]!,
		dir = TempDir.createSync("@omp-gsim-");
	await Bun.write(dir.join("models.yml"), appendOnlyGatewayModelsYml());
	let fail: "strict" | "named" | "503" | undefined;
	const failed = new Set<number>(),
		log: string[] = [],
		bad: string[] = [];
	const { requests, restore } = mockOpenAIGatewayFetch("openai-responses", (q, n) => {
		const f = fail;
		if (f && f !== "503" && !(q.tools as any[] | undefined)?.some(t => t.strict === true)) {
			fail = undefined;
			return undefined;
		}
		if (!f || q.model !== MAIN || JSON.stringify(q).includes("<conversation>")) return undefined;
		fail = undefined;
		failed.add(n - 1);
		return f === "503"
			? Response.json({ error: { message: "overloaded" } }, { status: 503 })
			: Response.json(
					{
						error: {
							type: "invalid_request_error",
							message:
								f === "strict"
									? "mixed values for 'strict'"
									: `Invalid schema for function '${(q.tools as any[]).find(t => t.type === "function")?.name}': strict mode unsupported`,
						},
					},
					{ status: 400 },
				);
	});
	const authStorage = createInMemoryAuthStorage(),
		modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml")),
		model = (id: string) => modelRegistry.find("openai", id)!;
	let file: string | undefined,
		ruleNo = 1,
		tools = ALL.filter(() => r() < 0.6),
		level: (typeof LEVELS)[number] = pick(LEVELS),
		n = 0,
		last: GatewayRequest | undefined,
		lostStrict = false,
		cut = false;
	if (!tools.length) tools = ["read"];
	const settings = () =>
		Settings.isolated({
			"compaction.enabled": false,
			"compaction.keepRecentTokens": 1,
			"compaction.methodOrder": ["soft"],
			"retry.baseDelayMs": 5,
		} as never);
	const start = async (): Promise<S> => {
		const sessionManager = file
			? await SessionManager.open(file)
			: SessionManager.create(dir.path(), dir.join("sessions"));
		const made = {
			...(await createAgentSession({
				...gatewaySessionOptions(dir),
				skills: [],
				contextFiles: [{ path: dir.join("AGENTS.md"), content: `RULE-${ruleNo}: be brief.` }],
				sessionManager,
				authStorage,
				modelRegistry,
				model: model(MAIN),
				toolNames: tools,
				thinkingLevel: level,
				settings: settings(),
			} as never)),
			sessionManager,
		} as S;
		made.session.setThinkingLevel(level as never);
		return made;
	};
	const stop = async (s: S) => {
		await s.session.waitForIdle();
		await s.sessionManager.ensureOnDisk();
		await s.sessionManager.flush();
		file = s.sessionManager.getSessionFile()!;
		await s.session.dispose();
		await s.sessionManager.close().catch(() => {});
	};
	let s = await start();
	const note = (t: string) => bad.push(`${t} @${n} after ${log.slice(-6).join(" ")}`);
	const turn = async (id = MAIN) => {
		const from = requests.length,
			text = `message ${++n}`;
		try {
			await s.session.prompt(text);
			await s.session.waitForIdle();
		} catch (e) {
			note(`THREW ${(e as Error).message.slice(0, 80)}`);
			return;
		}
		if (id !== MAIN) return;
		const mine = requests
			.map((q, i) => [q, i] as const)
			.slice(from)
			.filter(([q]) => q.model === MAIN && JSON.stringify(q.input).includes(text));
		if (!mine.length) {
			note("NO REQUEST");
			return;
		}
		if (!mine.some(([, i]) => !failed.has(i))) note("NO ANSWER");
		for (const [q, i] of mine) {
			if (last && !cut) {
				let d = firstResponsesDifference(last, q);
				if (d && lostStrict) d = firstResponsesDifference(noStrict(last), noStrict(q));
				if (d) {
					note(`PREFIX ${d}`);
					if (/block \d+/.test(d)) {
						const b = Number(/block (\d+)/.exec(d)?.[1]),
							k = /in (\w+) block/.exec(d)?.[1] as "input" | "tools";
						const cutAt = (x: any) => JSON.stringify(x?.[b]) ?? "-";
						const A = cutAt((last as any)[k]),
							B = cutAt((q as any)[k]);
						let j = 0;
						while (j < A.length && A[j] === B[j]) j++;
						if (Array.isArray((q as any)[k]))
							console.log(
								"DETAIL",
								seed,
								n,
								k,
								b,
								"WAS",
								A.slice(Math.max(0, j - 160), j + 200),
								"NOW",
								B.slice(Math.max(0, j - 160), j + 200),
							);
					}
				}
			}
			lostStrict = failed.has(i) && log.at(-1)?.startsWith("refuse") === true;
			cut = false;
			last = q;
		}
		const q = mine.at(-1)![0],
			input = q.input ?? [],
			effort =
				(input.filter(x => x.type === "configuration_update").at(-1)?.reasoning as any)?.effort ??
				(q.reasoning as any)?.effort;
		if (effort !== level) note(`EFFORT ${effort} for ${level}`);
		const offered = new Set(
			[
				...((q.tools as any[]) ?? []),
				...input.flatMap(x => (x.type === "additional_tools" ? (x.tools as any[]) : [])),
			].map(t => t.name ?? t.type),
		);
		for (const t of s.session.getActiveToolNames())
			if (!offered.has(t)) {
				note(`TOOL ${t} not offered`);
				console.log(
					"DETAIL",
					seed,
					n,
					"offered",
					[...offered].join(),
					"live",
					s.session.getActiveToolNames().join(),
					"declared",
					(q.tools as any[]).map(x => x.name ?? x.type).join(),
					"tail",
					input
						.slice(-4)
						.map(x =>
							x.type === "additional_tools"
								? "MORE:" + (x.tools as any[]).map(y => y.name)
								: JSON.stringify(x).slice(0, 300),
						)
						.join(" | "),
				);
			}
		if (!JSON.stringify(q).includes(`RULE-${ruleNo}`)) note(`RULE ${ruleNo} not told`);
	};
	try {
		await turn();
		if (fixed) {
			tools = ["write", "bash"];
			level = "low";
			await stop(s);
			file = undefined;
			last = undefined;
			s = await start();
			n = 0;
			await turn();
			steps = fixed.length;
		}
		for (let i = 0; i < steps; i++) {
			const op = fixed
				? (fixed[i]!.split(":")[0]! as "say" as any)
				: pick([
						"say",
						"say",
						"tools",
						"tools",
						"effort",
						"effort",
						"rules",
						"restart",
						"restart",
						"refuse",
						"named",
						"503",
						"other",
						"compact",
					] as const);
			log.push(op);
			if (op === "tools") {
				const t = fixed ? fixed[i]!.split(":")[1]! : pick(ALL);
				tools = tools.includes(t) && tools.length > 1 ? tools.filter(x => x !== t) : [...new Set([...tools, t])];
				log[log.length - 1] += `:${tools.join("+")}`;
				await s.session.setActiveToolsByName(tools);
				await (s.session as any).proposeHeadRefresh?.();
			} else if ((op as string) === "rmore") {
				tools = [...tools, fixed![i]!.split(":")[1]!];
				await stop(s);
				s = await start();
			} else if ((op as string) === "late") {
				await stop(s);
				const t = fixed![i]!.split(":")[1]!,
					all = tools;
				tools = all.filter(x => x !== t);
				s = await start();
				tools = all;
				await s.session.setActiveToolsByName(all);
				await (s.session as any).proposeHeadRefresh?.();
			} else if (op === "effort") {
				level = fixed ? (fixed[i]!.split(":")[1] as any) : pick(LEVELS);
				log[log.length - 1] += `:${level}`;
				s.session.setThinkingLevel(level as never);
				if (!fixed && r() < 0.4) continue;
			} else if (op === "rules") {
				ruleNo++;
				await stop(s);
				s = await start();
			} else if (op === "restart") {
				await stop(s);
				s = await start();
				if (!fixed && r() < 0.3) continue;
			} else if (op === "refuse") fail = "strict";
			else if (op === "named") {
				fail = "named";
				log[log.length - 1] = "refuse:named";
			} else if (op === "503") fail = "503";
			else if (op === "other") {
				await s.session.setModel(model(OTHER));
				await turn(OTHER);
				await s.session.setModel(model(MAIN));
				s.session.setThinkingLevel(level as never);
			} else if (op === "compact") {
				await s.session.compact().then(
					() => {
						cut = true;
					},
					(e: Error) => log.push(`(${e.message.slice(0, 40)})`),
				);
			}
			await turn();
		}
	} catch (e) {
		note(`STOPPED ${(e as Error).message.slice(0, 160)}`);
	} finally {
		await s.session.dispose().catch(() => {});
		await s.sessionManager.close().catch(() => {});
		restore();
		authStorage.close();
		dir.removeSync();
	}
	if (process.env.HISTORIES_LOG) console.log("LOG", seed, log.join(" "));
	return bad;
}
// HISTORIES_RANGE="<first seed>-<last seed>-<steps>" widens the random run (default 1-10-14).
// HISTORIES_RANGE="ops=<op>,<op>:<arg>/..." replays fixed operation lists instead, one test each; it also enables
// the "rmore" and "late" operations, which add or restore a tool across a restart.
const [lo, hi, steps] = (process.env.HISTORIES_RANGE || "1-10-14").split("-").map(Number);
if ((process.env.HISTORIES_RANGE ?? "").startsWith("ops="))
	for (const row of process.env.HISTORIES_RANGE!.slice(4).split("/"))
		it(
			row,
			async () => {
				const bad = await history(1, 0, row.split(","));
				console.log("OPS", row, "=>", bad.length ? bad.map(b => b.split(" after ")[0]).join("; ") : "right");
				expect(bad).toEqual([]);
			},
			120_000,
		);
else
	it("random gpt-6.2 histories", async () => {
		const kinds: Record<string, number> = {};
		let wrong = 0;
		for (let seed = lo!; seed <= hi!; seed++) {
			const bad = await history(seed, steps ?? 14);
			if (bad.length) {
				wrong++;
				console.log("GSIM", seed, bad[0]);
				for (const b of new Set(bad.map(x => x.split(" ").slice(0, 1)[0]!))) kinds[b] = (kinds[b] ?? 0) + 1;
			}
		}
		console.log("GSIMSUM", JSON.stringify({ histories: hi! - lo! + 1, wrong, kinds }));
		expect(wrong).toBe(0);
	}, 900_000);
