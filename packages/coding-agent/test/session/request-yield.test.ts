import { afterEach, describe, expect, it, vi } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { DateCwdReminderInjector } from "@oh-my-pi/pi-coding-agent/session/date-cwd-reminder";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { textContent } from "@oh-my-pi/pi-coding-agent/session/transcript/transcript-entry";
import { EVENT_LOOP_SLICE_MS } from "@oh-my-pi/pi-utils/event-loop-slice";
import { captureFetchBodies, LeanSessionKit } from "../helpers/sdk-lean-session";

const MODEL = buildModel({
	id: "gpt-4o-mini",
	name: "gpt-4o-mini",
	api: "openai-completions",
	provider: "openai",
	baseUrl: "http://127.0.0.1:9/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4096,
});

type Moment = "context built" | "credential awaited";
type Act = (session: AgentSession, manager: SessionManager) => Promise<unknown>;

/** How a turn ended: what happened in which order, what became of the action, the branch, and the texts each request sent. */
interface Ended {
	order: string[];
	acted: string | undefined;
	branch: string[];
	sent: string[][];
}

/** Holds the thread as the walk of a long session does. */
function holdThread(): void {
	const until = performance.now() + 2 * EVENT_LOOP_SLICE_MS;
	while (performance.now() < until);
}

/** Sends a second prompt, does `act` at `moment` of its request, and returns how the turn ended. */
async function turnWith(moment: Moment, act: Act): Promise<Ended> {
	await using kit = new LeanSessionKit("@omp-request-yield-", { keys: ["openai"] });
	const manager = SessionManager.create(kit.dir.path(), kit.dir.path());
	const order: string[] = [];
	const requests = captureFetchBodies(() => order.push("request"));
	let armed = false;
	let action: Promise<string> | undefined;
	let session!: AgentSession;
	const actSoon = (done?: () => void) => {
		armed = false;
		setTimeout(() => {
			order.push("action");
			action = act(session, manager).then(
				() => "done",
				(error: Error) => error.name,
			);
			done?.();
		}, 0);
	};
	const inject = DateCwdReminderInjector.prototype.transform;
	vi.spyOn(DateCwdReminderInjector.prototype, "transform").mockImplementation(function (
		this: DateCwdReminderInjector,
		...args
	) {
		if (armed && moment === "context built") {
			actSoon();
			holdThread();
		}
		return inject.apply(this, args);
	});
	try {
		session = await kit.start({
			sessionManager: manager,
			model: MODEL,
			getApiKey: async () => {
				if (armed && moment === "credential awaited") await new Promise<void>(actSoon);
				return "test-key";
			},
		});
		await session.prompt("first");
		await session.waitForIdle();
		requests.length = 0;
		order.length = 0;
		armed = true;
		await session.prompt("second");
		const acted = await action;
		await session.waitForIdle();
		const branch = manager.getBranch().flatMap(entry => {
			if (entry.type !== "message") return [];
			const { message } = entry;
			if (message.role === "assistant") return [`assistant: ${message.stopReason}`];
			return message.role === "user" ? [`user: ${textContent(message.content)}`] : [message.role];
		});
		const texts = ["second", "steered"];
		return { order, acted, branch, sent: requests.map(body => texts.filter(text => body.includes(text))) };
	} finally {
		vi.restoreAllMocks();
		await kit.disposeSessions();
		await manager.close();
	}
}

/** A `/tree` move back to the first prompt. */
const moveBack = (session: AgentSession, manager: SessionManager, requireIdle = false) =>
	session.navigateTree(manager.getEntries().find(entry => entry.type === "message")!.id, { requireIdle });

// If this regresses, a long session's first turn holds its keys, timers and sockets for the walk of its entries and
// the building of its request in one piece, or an input that arrives between the two is lost.
describe("the moment between a request's context and its body", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	const before = ["user: first", "assistant: stop", "user: second"];
	it.each<[string, Act, Ended]>([
		[
			"an abort sends nothing",
			session => session.abort(),
			{ order: ["action"], acted: "done", sent: [], branch: [...before, "assistant: aborted"] },
		],
		[
			"a steering message goes out in the next request",
			session => session.steer("steered"),
			{
				order: ["action", "request", "request"],
				acted: "done",
				sent: [["second"], ["second", "steered"]],
				branch: [...before, "assistant: stop", "user: steered", "assistant: stop"],
			},
		],
		[
			"a tree move takes the reply along",
			(session, manager) => moveBack(session, manager),
			{
				order: ["action", "request"],
				acted: "done",
				sent: [["second"]],
				branch: ["user: second", "assistant: stop"],
			},
		],
		[
			"a tree move that needs an idle session is refused",
			(session, manager) => moveBack(session, manager, true),
			{
				order: ["action", "request"],
				acted: "SessionBusyError",
				sent: [["second"]],
				branch: [...before, "assistant: stop"],
			},
		],
	])("%s, as while the request waits for its credential", async (_name, act, ended) => {
		expect(await turnWith("credential awaited", act)).toEqual(ended);
		expect(await turnWith("context built", act)).toEqual(ended);
	});

	// If this regresses, a settings change in the middle of a side request sends half of it in another tool dialect.
	it("builds a side request's context without a turn of the event loop", async () => {
		await using kit = new LeanSessionKit("@omp-side-request-", { keys: ["openai"] });
		const session = await kit.start({ model: MODEL });
		const inject = DateCwdReminderInjector.prototype.transform;
		let timerRan = false;
		vi.spyOn(DateCwdReminderInjector.prototype, "transform").mockImplementation(function (
			this: DateCwdReminderInjector,
			...args
		) {
			setTimeout(() => (timerRan = true), 0);
			holdThread();
			return inject.apply(this, args);
		});
		await session.agent.buildSideRequestContext([{ role: "user", content: "aside", timestamp: 1 }]);
		expect(timerRan).toBe(false);
	});
});
