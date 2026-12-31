/**
 * A move in the session tree keeps the session's model. The branch the session goes on with records that choice, so a
 * resume restores it, and replies from an earlier model on that branch do not read as a fallback's.
 */
import { describe, expect, it, spyOn } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { BashRunner, type BashSessionTransition } from "@oh-my-pi/pi-coding-agent/session/bash-runner";
import { TEMPORARY_MODEL_CHANGE_ROLE } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	bundled,
	HAIKU,
	type Responder,
	SONNET,
	textStream,
	turn,
	useRetryFallbackHarness,
} from "./helpers/retry-fallback-harness";

const h = useRetryFallbackHarness();
/** Each reply names the model that answered, as a provider's reply does. */
const answer: Responder = model => textStream(model, "ok");

/** Whether this tree holds a session on its fallback until a compaction: before that hold, its setting is unknown. */
const holdsFallback = (() => {
	try {
		Settings.isolated({ "retry.fallbackReturn": "compaction" });
		return true;
	} catch {
		return false;
	}
})();

/** A session on Sonnet that answered two prompts, then switched to Haiku for itself only. */
async function switchedAfterTwoTurns(settings: Readonly<Record<string, unknown>> = {}) {
	const run = h.fallback({ model: SONNET, chains: { [HAIKU]: [SONNET] }, settings, respond: answer });
	await turn(run.session, "one");
	await turn(run.session, "two");
	await run.session.setModelTemporary(bundled(HAIKU));
	return run;
}

function transcript(session: AgentSession, role: "user" | "assistant") {
	return session.sessionManager.getEntries().filter(entry => entry.type === "message" && entry.message.role === role);
}

const modelChanges = (session: AgentSession) =>
	session.sessionManager.getEntries().filter(entry => entry.type === "model_change");

describe("the model choice across a tree move", () => {
	it("a rewind past a switch records the switch where the branch goes on, and the next request uses it", async () => {
		const { session, requested } = await switchedAfterTwoTurns();
		const [first] = transcript(session, "assistant");

		await session.navigateTree(first!.id, { summarize: false });

		expect(session.sessionManager.getLastModelChange()).toMatchObject({
			model: HAIKU,
			role: TEMPORARY_MODEL_CHANGE_ROLE,
		});
		await turn(session, "three");
		expect(requested).toEqual([SONNET, SONNET, HAIKU]);
	});

	it("a rewind past a switch whose shell writers' hand-over fails still records the switch where the branch goes on", async () => {
		const { session, requested } = await switchedAfterTwoTurns();
		const [first] = transcript(session, "assistant");
		const finish = BashRunner.prototype.finishSessionTransition;
		spyOn(BashRunner.prototype, "finishSessionTransition").mockImplementation(function (
			this: BashRunner,
			transition: BashSessionTransition,
			success: boolean,
		) {
			finish.call(this, transition, success);
			if (success) throw new Error("HAND-OVER-FAILED");
		});

		// The leaf moved before the hand-over failed: the navigation rejects, and the session goes on from the branch.
		await expect(session.navigateTree(first!.id, { summarize: false })).rejects.toThrow("HAND-OVER-FAILED");

		// Without the record, the branch holds no switch to Haiku, and a resume of it would not restore Haiku.
		expect(session.sessionManager.getLastModelChange()).toMatchObject({
			model: HAIKU,
			role: TEMPORARY_MODEL_CHANGE_ROLE,
		});
		await turn(session, "three");
		expect(requested).toEqual([SONNET, SONNET, HAIKU]);
	});

	it.skipIf(!holdsFallback)(
		"with retry.fallbackReturn: compaction, Sonnet's replies before the rewound switch do not hold the session on Sonnet",
		async () => {
			const { session, requested } = await switchedAfterTwoTurns({
				"retry.modelFallback": true,
				"retry.fallbackReturn": "compaction",
				"compaction.enabled": true,
			});
			const [first] = transcript(session, "assistant");

			await session.navigateTree(first!.id, { summarize: false });
			await turn(session, "three");

			expect(requested).toEqual([SONNET, SONNET, HAIKU]);
			expect(session.model?.id).toBe(bundled(HAIKU).id);
		},
	);

	it("a branch into a new session records the live model choice", async () => {
		const { session } = await switchedAfterTwoTurns();
		const [, second] = transcript(session, "user");

		await session.branch(second!.id);

		expect(session.sessionManager.getLastModelChange()).toMatchObject({
			model: HAIKU,
			role: TEMPORARY_MODEL_CHANGE_ROLE,
		});
	});

	it("control: a rewind with no switch records nothing", async () => {
		const { session } = h.fallback({ model: SONNET, respond: answer });
		await turn(session, "one");
		await turn(session, "two");
		const entries = session.sessionManager.getEntries().length;
		const [first] = transcript(session, "assistant");

		await session.navigateTree(first!.id, { summarize: false });

		expect(session.sessionManager.getEntries()).toHaveLength(entries);
		expect(session.sessionManager.getLastModelChange()).toBeUndefined();
	});

	it("control: a move to a branch that still holds the switch records it no second time", async () => {
		const run = h.fallback({ model: SONNET, respond: answer });
		await turn(run.session, "one");
		await run.session.setModelTemporary(bundled(HAIKU));
		await turn(run.session, "two");
		await turn(run.session, "three");
		const [, onHaiku] = transcript(run.session, "assistant");
		const changes = modelChanges(run.session).length;

		await run.session.navigateTree(onHaiku!.id, { summarize: false });

		expect(modelChanges(run.session)).toHaveLength(changes);
		expect(run.session.sessionManager.getLastModelChange()?.model).toBe(HAIKU);
	});
});
