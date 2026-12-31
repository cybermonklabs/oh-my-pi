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
async function world() {
	const dir = TempDir.createSync("@omp-gpt-");
	await Bun.write(dir.join("models.yml"), appendOnlyGatewayModelsYml());
	const { requests, restore } = mockOpenAIGatewayFetch("openai-responses");
	const authStorage = createInMemoryAuthStorage(),
		modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
	const model = (id: string) => {
		const m = modelRegistry.find("openai", id);
		if (!m) throw Error(`no ${id}`);
		return m;
	};
	let file: string | undefined,
		rules = "Rule one: be brief.";
	const start = async (id: string, more: Record<string, unknown> = {}): Promise<S> => {
		const sessionManager = file
			? await SessionManager.open(file)
			: SessionManager.create(dir.path(), dir.join("sessions"));
		return {
			...(await createAgentSession({
				...gatewaySessionOptions(dir),
				skills: [],
				contextFiles: [{ path: dir.join("AGENTS.md"), content: rules }],
				sessionManager,
				authStorage,
				modelRegistry,
				model: model(id),
				settings: Settings.isolated({
					"compaction.enabled": false,
					"compaction.keepRecentTokens": 1,
					"compaction.methodOrder": ["soft"],
				} as never),
				...more,
			} as never)),
			sessionManager,
		} as S;
	};
	const stop = async (s: S) => {
		await s.session.waitForIdle();
		await s.sessionManager.ensureOnDisk();
		await s.sessionManager.flush();
		file = s.sessionManager.getSessionFile()!;
		await s.session.dispose();
		await s.sessionManager.close().catch(() => {});
	};
	return {
		requests,
		model,
		start,
		stop,
		rules: (t: string) => {
			rules = t;
		},
		async [Symbol.asyncDispose]() {
			restore();
			authStorage.close();
			dir.removeSync();
		},
	};
}
const say = async (s: S, t: string) => {
	await s.session.prompt(t);
	await s.session.waitForIdle();
};
interface Row {
	what: string;
	same: boolean;
	told: boolean;
	items: string[];
}
const row = (id: string, what: string, a: GatewayRequest, b: GatewayRequest): Row => {
	const difference = firstResponsesDifference(a, b),
		told = JSON.stringify(b).includes("name your source");
	const items = (b.input ?? []).slice((a.input ?? []).length).map(i => `${i.type ?? "message"}/${i.role ?? "-"}`);
	console.log("GPTWIRE", JSON.stringify({ id, what, same: difference === undefined, difference, told, items }));
	return { what, same: difference === undefined, told, items };
};
/** gpt-6.2: the front stays the same bytes, and the model hears of the new rules from the first request that can carry them. */
const ruled = (id: string, rows: Row[], told: boolean[]) => {
	if (id === "gpt-6.2-sol")
		expect(rows.map(r => [r.what, r.same, r.told])).toEqual(
			rows.map((r, i) => [r.what, r.what !== "after a compaction", told[i]!]),
		);
};
const names = (q: any) => ({
	tools: (q.tools ?? []).map((t: any) => t.name ?? t.type),
	more: (q.input ?? [])
		.filter((x: any) => x.type === "additional_tools")
		.map((x: any) => x.tools.map((t: any) => t.name)),
});
for (const [title, first, then] of [
	["a tool fewer since the restart", ["read", "write", "bash"], ["read", "write"]],
	["the same tools", ["read", "write", "bash"], ["read", "write", "bash"]],
	["a tool more since the restart", ["read", "write"], ["read", "write", "bash"]],
] as const)
	it(`gpt-6.2-sol, ${title}: to another model and back`, async () => {
		await using w = await world();
		let s = await w.start("gpt-6.2-sol", { toolNames: [...first] });
		await say(s, "one");
		await say(s, "two");
		await w.stop(s);
		s = await w.start("gpt-6.2-sol", { toolNames: [...then] });
		await say(s, "three");
		await s.session.setModel(w.model("gpt-6.2-astra"));
		await say(s, "four");
		await s.session.setModel(w.model("gpt-6.2-sol"));
		await say(s, "five");
		await w.stop(s);
		const r = w.requests,
			before = names(r[2]),
			back = names(r[4]);
		console.log("BACK", JSON.stringify({ title, first: names(r[1]), restart: before, other: names(r[3]), back }));
		expect(back.tools).toEqual(before.tools);
	}, 90_000);
