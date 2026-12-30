import { describe, expect, it, spyOn } from "bun:test";
import { type AgentMessage, ASIDE_MESSAGE_DISCARD } from "@oh-my-pi/pi-agent-core";
import { YieldQueue } from "@oh-my-pi/pi-coding-agent/session/yield-queue";
import { logger } from "@oh-my-pi/pi-utils";

type FailureSite = "streaming injection" | "idle injection" | "stale check" | "entry build";

function revokedValue(): object {
	const { proxy, revoke } = Proxy.revocable({}, {});
	revoke();
	return proxy;
}

function receiptStub() {
	const error = new Error("private message");
	Object.defineProperty(error, "message", {
		get() {
			throw new Error("read of hostile message accessor");
		},
	});
	return error;
}

function message(content: string): AgentMessage {
	return { role: "user", content, timestamp: 1 };
}

async function exerciseCatch(site: FailureSite, thrown: unknown) {
	const delivered: AgentMessage[] = [];
	const entered: FailureSite[] = [];
	let discardedIdleMessage: AgentMessage | undefined;
	let armed = true;
	const warning = spyOn(logger, "warn");
	function failAt(candidate: FailureSite): void {
		if (armed && candidate === site) {
			entered.push(candidate);
			throw thrown;
		}
	}
	const queue = new YieldQueue({
		isStreaming: () => site !== "idle injection",
		injectStreaming: built => {
			failAt("streaming injection");
			delivered.push(built);
		},
		injectIdle: async built => {
			if (armed) discardedIdleMessage = built[0];
			failAt("idle injection");
			delivered.push(...built);
		},
		scheduleIdleFlush: () => {},
	});
	queue.register<string>("fault probe", {
		isStale: () => {
			failAt("stale check");
			return false;
		},
		build: ([text]) => {
			failAt("entry build");
			return text === undefined ? null : message(text);
		},
	});
	const mode = site === "idle injection" ? "idle" : "streaming";
	const text = "result waiting for its receipt";
	let initialReceipt: "pending" | "committed" | "rejected" = "pending";
	let rejection: unknown;
	const receipt = queue.enqueueWithReceipt("fault probe", text).then(
		() => {
			initialReceipt = "committed";
		},
		error => {
			initialReceipt = "rejected";
			rejection = error;
			armed = false;
		},
	);
	try {
		const flush = await queue.flush(mode).then(
			() => "completed",
			() => "threw",
		);
		expect(entered).toEqual([site]);
		expect(delivered).toEqual([]);
		// A blocked receipt is observable when flush returns. Avoid awaiting that receipt on the broken baseline.
		expect(String(initialReceipt)).toBe("rejected");
		await receipt;
		expect(rejection).toBeInstanceOf(Error);
		if (discardedIdleMessage) expect(Reflect.has(discardedIdleMessage, ASIDE_MESSAGE_DISCARD)).toBe(false);
		expect(flush).toBe("completed");
		expect(warning.mock.calls).toContainEqual([
			expect.stringMatching(/yield queue/i),
			expect.objectContaining({ error: expect.stringMatching(/\S/) }),
		]);

		const retry = queue.enqueueWithReceipt("fault probe", text);
		await queue.flush(mode);
		await retry;
		expect(delivered).toEqual([message(text)]);
	} finally {
		warning.mockRestore();
		queue.clear();
	}
}

const sites: FailureSite[] = ["streaming injection", "idle injection", "stale check", "entry build"];
describe("yield queue hostile delivery failures", () => {
	for (const site of sites) {
		it(`${site} rejects its receipt when the thrown value has no prototype`, async () => {
			await exerciseCatch(site, Object.create(null));
		});
		it(`${site} rejects its receipt when the thrown value is a revoked proxy`, async () => {
			await exerciseCatch(site, revokedValue());
		});
	}

	it("rejects before logging and completes when a native Error has a throwing message accessor", async () => {
		await exerciseCatch("streaming injection", receiptStub());
	});
});
