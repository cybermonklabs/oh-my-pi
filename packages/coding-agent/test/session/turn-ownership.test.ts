/**
 * SessionTurnOwner names the run that owns each turn the session starts. These rows hold its rule for
 * turns that bring no new input: a turn with no records is the session going on with the turn before
 * it — a retry, a reminder, a rescue — and keeps that turn's owner, while a turn that only delivers
 * finished work goes to the run holding the continuations.
 */
import { expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { ASYNC_RESULT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/async-job-delivery";
import { SessionTurnOwner } from "@oh-my-pi/pi-coding-agent/session/turn-ownership";

const jobResult: AgentMessage = {
	role: "custom",
	customType: ASYNC_RESULT_MESSAGE_TYPE,
	content: "the job's result",
	display: false,
	attribution: "agent",
	timestamp: 0,
};

// The holder's job result is the holder's turn; a continuation of the wake's turn is the wake's. The
// `true` arm is the control: the same session given a delivery goes to the holder.
it.each([false, true])(
	"keeps the owner of the turn before for a turn with no records while another run holds the continuations (delivery: %s)",
	delivery => {
		const turns = new SessionTurnOwner(() => false);
		const holder = {};
		const wake = {};
		turns.holdContinuations(holder, () => false);
		turns.bind([], wake);

		const bound = turns.bind(delivery ? [jobResult] : []);

		expect(bound).toBe(delivery ? holder : wake);
		expect(turns.live()).toBe(bound);
	},
);

// The same rule when an observer takes the turn: a turn with no records continues the one before it,
// and the observer is told so. The `true` arm is the control: a delivery continues the holder's work.
it.each([false, true])(
	"tells an observer that a turn with no records continues the turn before it (delivery: %s)",
	delivery => {
		const turns = new SessionTurnOwner(() => false);
		const holder = {};
		const wake = {};
		turns.holdContinuations(holder, () => false);
		turns.bind([], wake);

		const observed = turns.observe(delivery ? [jobResult] : []);

		expect(observed.continues).toBe(true);
		expect(observed.owner).toBe(delivery ? holder : wake);
	},
);
