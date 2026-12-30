import { expect, it } from "bun:test";
import {
	invalidateMessageCache,
	messageEstimateVersion,
	registerMessageCacheInvalidator,
} from "@oh-my-pi/pi-agent-core/compaction/message-cache";
import { logger } from "@oh-my-pi/pi-utils";

for (const [label, failure] of [
	["an uncoercible value", Object.create(null)],
	["an Error", new Error("first invalidator failed")],
	["undefined", undefined],
] as const) {
	it(`delivers to later cache invalidators before rethrowing ${label} unchanged`, () => {
		const message = { role: "user" as const, content: "fixture", timestamp: 1 };
		const version = messageEstimateVersion(message);
		const deliveredVersions: number[] = [];
		const unsubscribe = [
			registerMessageCacheInvalidator(received => {
				if (received === message) throw failure;
			}),
			registerMessageCacheInvalidator(received => {
				if (received === message) deliveredVersions.push(messageEstimateVersion(received));
			}),
		];
		try {
			let thrown: { value: unknown } | undefined;
			try {
				invalidateMessageCache(message);
			} catch (value) {
				thrown = { value };
			}
			expect(thrown).toBeDefined();
			expect(thrown?.value).toBe(failure);
			expect(deliveredVersions).toEqual([version + 1]);
		} finally {
			for (const dispose of unsubscribe) dispose();
		}
	});
}

it("warns for later cache invalidator failures and preserves the first thrown value", () => {
	const message = { role: "user" as const, content: "fixture", timestamp: 1 };
	const firstFailure = new Error("first invalidator failed");
	const warnings: unknown[] = [];
	let laterDeliveries = 0;
	const unsubscribe = [
		logger.registerLogSink(event => {
			if (event.level === "warn" && event.message === "Session message cache observer failed") {
				warnings.push(event.context?.error);
			}
		}),
		registerMessageCacheInvalidator(received => {
			if (received === message) throw firstFailure;
		}),
		registerMessageCacheInvalidator(received => {
			if (received === message) throw Object.create(null);
		}),
		registerMessageCacheInvalidator(received => {
			if (received === message) laterDeliveries++;
		}),
	];
	try {
		let thrown: unknown;
		try {
			invalidateMessageCache(message);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBe(firstFailure);
		expect(laterDeliveries).toBe(1);
		expect(warnings).toEqual(["Unprintable thrown value"]);
	} finally {
		for (const dispose of unsubscribe) dispose();
	}
});
