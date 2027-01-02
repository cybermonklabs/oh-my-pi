import { afterEach, describe, expect, it, vi } from "bun:test";
import { trackLateCleanup } from "@oh-my-pi/pi-coding-agent/utils/late-cleanup";
import { logger } from "@oh-my-pi/pi-utils";

afterEach(() => {
	vi.restoreAllMocks();
});

describe("a tracked late cleanup that fails", () => {
	it.each([
		{
			name: "an unprintable value",
			thrown: () => Object.create(null) as unknown,
			logged: "[unprintable thrown value]",
		},
		{ name: "an Error", thrown: () => new Error("disposal failed") as unknown, logged: "disposal failed" },
	])("is logged with its context when it rejects with $name", async ({ thrown, logged }) => {
		const warn = vi.spyOn(logger, "warn");
		const work = Promise.reject(thrown());

		trackLateCleanup(work, { id: "Worker", resource: "subagent" });
		// The tracker's handler was attached first, so it has run once this one has.
		await Promise.allSettled([work]);

		expect(warn.mock.calls.filter(([message]) => message === "Deferred cleanup failed")).toEqual([
			["Deferred cleanup failed", { id: "Worker", resource: "subagent", error: logged }],
		]);
	});
});
