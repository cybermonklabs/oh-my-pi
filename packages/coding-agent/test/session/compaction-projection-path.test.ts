/**
 * A compaction's token projections count the model branch as it stands. The session manager hands it over as the
 * path itself, root to leaf, with its shakes applied, so the projections build it with `buildBranchContext`. Built
 * through `buildSessionContext` instead, it is indexed by id and walked back from the leaf along every parent link
 * once more: on a long session that was most of the main thread's block after `/compact`.
 */
import { describe, expect, it, vi } from "bun:test";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as sessionContext from "@oh-my-pi/pi-coding-agent/session/session-context";
import type { CompactionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { assistantMessage, compactionResult, sonnet, useSessionHarness } from "../helpers/agent-session-8";

/** Ends a turn whose usage fills the window, and waits for the automatic compaction it starts. */
async function fillWindow(session: AgentSession, appendTurn: boolean): Promise<void> {
	const ended = Promise.withResolvers<void>();
	session.subscribe(event => {
		if (event.type === "auto_compaction_end") ended.resolve();
	});
	const window = sonnet().contextWindow!;
	const turn = assistantMessage("near the window", {
		usage: { ...assistantMessage().usage, input: window, totalTokens: window + 1 },
	});
	// Without `message_end` the turn is not appended, so the leaf stays where it is.
	if (appendTurn) session.agent.emitExternalEvent({ type: "message_end", message: turn });
	session.agent.emitExternalEvent({ type: "agent_end", messages: [turn] });
	await ended.promise;
	await session.waitForIdle();
}

/** Runs a `/compact`, or a turn whose usage fills the window and the automatic compaction it starts. */
const COMPACTIONS: Record<string, (session: AgentSession) => Promise<void>> = {
	"a /compact": async session => {
		await session.compact();
	},
	"an automatic compaction": session => fillWindow(session, true),
};

const SETTINGS = {
	"compaction.enabled": true,
	"compaction.methodOrder": ["soft"],
	"compaction.keepRecentTokens": 1,
};

describe("compaction token projections", () => {
	const harness = useSessionHarness();

	it.each(Object.keys(COMPACTIONS))(
		"build the model branch as it stands in %s, with no index of its entries and no walk of their parent links",
		async name => {
			vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => compactionResult(preparation));
			const build = sessionContext.buildSessionContext;
			const rebuilds: string[] = [];
			vi.spyOn(sessionContext, "buildSessionContext").mockImplementation((...args) => {
				const caller = new Error().stack?.split("\n").find(line => line.includes("session-maintenance"));
				if (caller) rebuilds.push(caller.trim().replace(/\(.*\//, "("));
				return build(...args);
			});
			const { session, sessionManager } = harness.create({
				mock: { handler: { content: ["done"] } },
				settings: SETTINGS,
			});
			await session.prompt("first request");
			await session.prompt("second request");

			await COMPACTIONS[name]!(session);

			const compaction = sessionManager
				.getBranch()
				.findLast((entry): entry is CompactionEntry => entry.type === "compaction");
			expect(compaction?.tokensAfter).toBeGreaterThan(0);
			expect(rebuilds).toEqual([]);
		},
	);

	// A message appended beside the leaf records that leaf as its `activeLeafId`. Once it is chosen as the leaf, the
	// context the model is sent holds it, and so must the count of the context before a compaction. Without it, the
	// compaction's projection (which holds it) looks larger than the context before, and the compaction is refused.
	it("count a leaf message that carries activeLeafId, as the context that is sent holds it", async () => {
		vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => compactionResult(preparation));
		const { session, sessionManager } = harness.create({
			mock: { handler: { content: ["done"] } },
			settings: SETTINGS,
		});
		await session.prompt(`first request ${"words ".repeat(400)}`);
		await session.prompt("second request");
		const parent = sessionManager.getLeafId();
		const side = sessionManager.appendMessageToBranch(
			{ role: "user", content: `side request ${"words ".repeat(3000)}`, timestamp: Date.now() },
			parent,
		);
		sessionManager.branch(side);
		expect(sessionManager.getBranch().at(-1)?.activeLeafId).toBe(parent);
		// No asymmetric matcher here: bun's `toMatchObject` writes it into the received message, which is the stored one.
		const sent = sessionManager.buildSessionContext().messages.at(-1);
		expect(sent?.role === "user" && sent.content).toStartWith("side request");

		await fillWindow(session, false);

		const compaction = sessionManager
			.getBranch()
			.findLast((entry): entry is CompactionEntry => entry.type === "compaction");
		expect(compaction?.parentId).toBe(side);
	});
});
