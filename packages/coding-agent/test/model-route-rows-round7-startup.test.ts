/**
 * The rows of LINUX-2309's `c-member-tests` for findings 1, 2, 4, 5 and 6 of the seventh review of the member
 * (e23d9142, comment f447384e), each named after its finding (`round 7, finding N (...)`): which candidates a
 * consult, a startup, a session switch and a headless resume give the model a session requests. A is the requested
 * model, B the candidate it is given, C a model the session was not given. Each row runs through a production entry
 * point (`createAgentSession`, `AgentSession.switchSession`, `runSubprocess` with a consult's prepared fork) and
 * fails at e23d9142 for the reason its finding gives.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	HOUR_MS,
	OPUS_ROUTE,
	reply,
	routesOf,
	SOL_ROUTE,
	settle,
	turn,
	useRouteRows,
} from "./helpers/model-route-rows";
import { openReviveEnv, SPAWN_MODEL, taskSpawn } from "./task/revive-harness";

const ROWS_SOURCE = "model-route-rows-round7-startup";
const rows = useRouteRows({ name: ROWS_SOURCE });

const MINI_ROUTE = "openai/gpt-4o-mini";
const GLM_ROUTE = "openrouter/z-ai/glm-4.7";
const GLM_CEREBRAS_ROUTE = `${GLM_ROUTE}@cerebras`;
/** The custom entry a list's candidates are saved in (`MODEL_CANDIDATES_ENTRY_TYPE` at the member). */
const CANDIDATES_ENTRY = "model-candidates";

/** A file-backed session manager in `dir`, whose working directory is `dir` (every transcript of a row shares it). */
function fileSession(dir: TempDir): SessionManager {
	return SessionManager.create(dir.path(), dir.path());
}

/** A directory removed after the test. */
function rowDir(name: string): TempDir {
	const dir = TempDir.createSync(`@pi-model-route-rows-r7-${name}-`);
	rows.onCleanup(() => dir.removeSync());
	return dir;
}

/** The file `sessionManager` writes, once its entries are on disk. */
async function savedFile(sessionManager: SessionManager): Promise<string> {
	await sessionManager.flush();
	const file = sessionManager.getSessionFile();
	if (!file) throw new Error("Expected a session file");
	return file;
}

/** The requested model of each list-candidates entry `file` holds, in file order (none before the member). */
async function savedListPrimaries(file: string): Promise<unknown[]> {
	const records: unknown[] = Bun.JSONL.parse(await Bun.file(file).text());
	return records.flatMap(record =>
		record &&
		typeof record === "object" &&
		"type" in record &&
		record.type === "custom" &&
		"customType" in record &&
		record.customType === CANDIDATES_ENTRY &&
		"data" in record &&
		record.data &&
		typeof record.data === "object" &&
		"primary" in record.data
			? [record.data.primary]
			: [],
	);
}

/** Keeps A in cooldown for an hour: keyed, but no run may send to it. */
function coolForAnHour(route: string): void {
	rows.registry.suppressSelector(route, Date.now() + HOUR_MS, "error: 503 Service Unavailable");
}

/**
 * Y: a session started on the list [A, B], and one turn of it while A cools; then, in its file, a newer sibling
 * branch that records the list [A, C] (as a resume that records a list would), and one more exchange on Y's first
 * branch, which stays the branch a reopening selects. Returns Y's file and the routes Y's own turn reached.
 */
async function transcriptWithSiblingList(dir: TempDir): Promise<{ file: string; ownRoutes: string[] }> {
	const y = await rows.start({ modelPattern: `${OPUS_ROUTE},${SOL_ROUTE}`, sessionManager: fileSession(dir) });
	await settle(turn(y.live, "Y's turn while A cools"));
	const sm = y.sessionManager;
	const activeLeaf = sm.getLeafId();
	const firstPrompt = sm.getBranch().find(entry => entry.type === "message" && entry.message.role === "user");
	if (!activeLeaf || !firstPrompt?.parentId) throw new Error("Expected Y's first prompt and its leaf");
	// The sibling: from the entry before Y's first prompt, a list [A, C] and one exchange C answered.
	sm.branch(firstPrompt.parentId);
	sm.appendModelChange(OPUS_ROUTE);
	sm.appendModelChange(OPUS_ROUTE, "session:list");
	sm.appendCustomEntry(CANDIDATES_ENTRY, { role: "session:list", primary: OPUS_ROUTE, chain: [MINI_ROUTE], tail: [] });
	sm.appendMessage({ role: "user", content: "The sibling branch's turn", timestamp: Date.now() });
	sm.appendMessage(reply(rows.model("openai", "gpt-4o-mini"), "The sibling branch's answer", 10));
	// Back on Y's first branch: its next exchange is the newest entry, so a reopening selects this branch.
	sm.branch(activeLeaf);
	sm.appendMessage({ role: "user", content: "Y's second turn on its first branch", timestamp: Date.now() });
	sm.appendMessage(reply(rows.sol, "Y's second answer on its first branch", 10));
	const file = await savedFile(sm);
	const reopened = await SessionManager.open(file);
	rows.onCleanup(() => reopened.close());
	const selected = JSON.stringify(reopened.buildSessionContext().messages);
	expect({
		first: selected.includes("Y's second turn on its first branch"),
		sibling: selected.includes("The sibling branch's turn"),
	}).toEqual({ first: true, sibling: false });
	return { file, ownRoutes: routesOf(y.requests) };
}

describe("c-member-tests rows: review round 7 of the member (e23d9142, f447384e), startup and candidates", () => {
	it("round 7, finding 2 (keep the startup model scope at run admission): with enabledModels [A, B], a default A without a key whose chain names keyed C, outside that scope, then keyed B, sends the first prompt to B and nothing to C", async () => {
		rows.authStorage.keys.removeRuntime("anthropic");
		const { live, requests } = await rows.start(
			{},
			{
				enabledModels: [OPUS_ROUTE, SOL_ROUTE],
				modelRoles: { default: OPUS_ROUTE },
				"retry.modelFallback": true,
				"retry.fallbackChains": { default: [MINI_ROUTE, SOL_ROUTE] },
			},
		);

		await settle(turn(live, "A has no key; only A and B are in scope"));

		expect(routesOf(requests)).toEqual([SOL_ROUTE]);
	});

	it("round 7, finding 6 (reopen a keyless default without requiring an explicit model list): a session that started on a default A without a key, whose settings chain names keyed B, closed and reopened headless while A still has no key, resumes and serves its next turn on B", async () => {
		rows.authStorage.keys.removeRuntime("anthropic");
		const settings = {
			modelRoles: { default: OPUS_ROUTE },
			"retry.modelFallback": true,
			"retry.fallbackChains": { default: [SOL_ROUTE] },
		};
		const first = await rows.start({ sessionManager: fileSession(rowDir("f6")) }, settings);
		await turn(first.live, "A has no key");
		expect(routesOf(first.requests)).toEqual([SOL_ROUTE]);
		const file = await savedFile(first.sessionManager);
		// Closing the session, as an exit does.
		await first.live.dispose();

		const resumed = await settle(rows.start({ sessionManager: await SessionManager.open(file) }, settings));
		expect(resumed.error).toBeUndefined();
		await settle(turn(resumed.value!.live, "After the restart, A still has no key"));

		expect(routesOf(resumed.value!.requests)).toEqual([SOL_ROUTE]);
	});

	describe("round 7, finding 4 (read the destination branch, not the last list anywhere in its file)", () => {
		it("a process started on X that switches into Y, whose selected branch saved the list [A, B] and whose newer sibling branch saved [A, C], serves Y's next turn on B while A cools", async () => {
			const dir = rowDir("f4a");
			coolForAnHour(OPUS_ROUTE);
			const y = await transcriptWithSiblingList(dir);
			const x = await rows.start({
				model: rows.model("openrouter", "z-ai/glm-4.7"),
				sessionManager: fileSession(dir),
			});

			const switched = await settle(x.live.switchSession(y.file));
			expect(switched.error).toBeUndefined();
			await settle(turn(x.live, "Y's turn in the process started on X, while A cools"));

			// Y's own process served its turn on B; the process that switched into Y does too.
			expect({ ownProcess: y.ownRoutes, afterSwitch: routesOf(x.requests) }).toEqual({
				ownProcess: [SOL_ROUTE],
				afterSwitch: [SOL_ROUTE],
			});
		});

		it("a process started on X that switches into Y, whose selected branch saved the list [A, B] and whose newer sibling branch saved [A, C], sends nothing to C, which only the sibling branch lists", async () => {
			const dir = rowDir("f4b");
			coolForAnHour(OPUS_ROUTE);
			const { file: yFile } = await transcriptWithSiblingList(dir);
			const x = await rows.start({
				model: rows.model("openrouter", "z-ai/glm-4.7"),
				sessionManager: fileSession(dir),
			});

			const switched = await settle(x.live.switchSession(yFile));
			expect(switched.error).toBeUndefined();
			await settle(turn(x.live, "Y's turn in the process started on X, while A cools"));

			expect(routesOf(x.requests).filter(route => route === MINI_ROUTE)).toEqual([]);
		});
	});

	it("round 7, finding 5 (distinguish effort suffixes from model identity on restore): a process started on X that switches into Y, saved on the list [A@cerebras:max, B], serves Y's next turn on B while A@cerebras cools", async () => {
		const dir = rowDir("f5");
		coolForAnHour(GLM_CEREBRAS_ROUTE);
		const y = await rows.start({
			modelPattern: `${GLM_CEREBRAS_ROUTE}:max,${SOL_ROUTE}`,
			sessionManager: fileSession(dir),
		});
		await settle(turn(y.live, "Y's turn while A cools"));
		const yFile = await savedFile(y.sessionManager);
		const x = await rows.start({ model: rows.model("openai", "gpt-4o-mini"), sessionManager: fileSession(dir) });

		const switched = await settle(x.live.switchSession(yFile));
		expect(switched.error).toBeUndefined();
		await settle(turn(x.live, "Y's turn in the process started on X, while A cools"));

		// Y's own process served its turn on B, from the list it saved; the process that switched into Y does too.
		expect({
			ownProcess: routesOf(y.requests),
			saved: await savedListPrimaries(yFile),
			afterSwitch: routesOf(x.requests),
		}).toEqual({
			ownProcess: [SOL_ROUTE],
			saved: [`${GLM_CEREBRAS_ROUTE}:max`],
			afterSwitch: [SOL_ROUTE],
		});
	});

	// Last in the file: the revive harness registers the mock API under its own source and removes it on close.
	it("round 7, finding 1 (keep a consult inside its own model list): a consult held to A that opens a copy of a task's transcript, whose task asked for keyless A and served on its parent's B, sends none of the copied conversation to B while A, keyed again, cools", async () => {
		const routeA = "keyless-a/route-a";
		const parentB = "mock/route-b";
		const env = await openReviveEnv({ "task.namedModelFallback": true, "retry.modelFallback": true });
		try {
			env.addModel("route-a", { provider: "keyless-a" });
			env.addModel("route-b");
			env.authStorage.keys.removeRuntime("keyless-a");
			const root = env.createLiveParent();
			const source = await runSubprocess(
				taskSpawn(env, root.toolSession, "Source", { modelOverride: routeA, parentActiveModelPattern: parentB }),
			);
			expect({
				exitCode: source.exitCode,
				error: source.error,
				models: [...new Set(env.requests.map(request => request.model))],
			}).toEqual({ exitCode: 0, error: undefined, models: [parentB] });
			await env.park("Source");
			const sourceFile = path.join(env.artifactsDir, "Source.jsonl");
			// A has a key again, and cools for an hour.
			env.authStorage.keys.setRuntime("keyless-a", "test-key");
			env.modelRegistry.suppressSelector(routeA, Date.now() + HOUR_MS, "error: 503 Service Unavailable");
			// The consult answers at once with its result.
			env.respond = request =>
				request.messages.at(-1)?.role === "toolResult"
					? { content: ["done"] }
					: { content: [{ type: "toolCall", name: "yield", arguments: { type: "result", data: "consulted" } }] };
			const before = env.requests.length;

			await runSubprocess(
				taskSpawn(env, root.toolSession, "Consult", {
					modelOverride: [routeA],
					parentActiveModelPattern: SPAWN_MODEL,
					// `task.namedModelFallback` off: the consult walks only its own list, [A].
					settings: env.createSettings({ "task.namedModelFallback": false, "retry.modelFallback": true }),
					preparedSession: {
						fork: { sourceFile },
						promptSuffix: () => "Consult the source task's transcript.",
					},
				}),
			);

			// The models the consult sent the copied conversation to.
			const consultModels = [...new Set(env.requests.slice(before).map(request => request.model))];
			expect({ outsideItsList: consultModels.filter(model => model !== routeA) }).toEqual({ outsideItsList: [] });
		} finally {
			await env.close();
			registerMockApi(`test/${ROWS_SOURCE}`);
		}
	}, 60_000);
});
