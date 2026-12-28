import { expect, it } from "bun:test";
import { describeHostWork } from "@oh-my-pi/pi-utils/host-work";
import { LeanSessionKit } from "../helpers/sdk-lean-session";
import { finiteStarts } from "../fixtures/pending-work-finite-starts";

const idle = { turnRunning: false, backgroundJobs: 0, earliestWakeup: null };

for (const [name, start] of Object.entries(finiteStarts)) {
	for (const source of ["module", "extension"] as const) {
		it(`counts ${name} as soon as it is started by a ${source}`, async () => {
			await using kit = new LeanSessionKit("@pi-bun-work-", { keys: ["openai"] });
			let fromExtension: (() => unknown) | undefined;
			const session = await kit.startAfterModelDiscovery({
				// The fixture supplies its model and measures only the operation it starts.
				hydrateStartupModelCaches: async () => {},
				extensions: [
					() => {
						fromExtension = () => start();
					},
				],
			});
			const ctx = session.extensionRunner?.createContext();
			if (!ctx || !fromExtension) throw new Error("Missing the owner extension context");
			await kit.disposeSessions();
			expect(ctx.pendingWork(), Bun.inspect(describeHostWork())).toEqual(idle);

			const operation = (source === "extension" ? fromExtension : start)();
			if (!(operation instanceof Promise)) throw new Error(`${name} did not return a pending operation`);
			let ended = false;
			const settled = operation.finally(() => {
				ended = true;
			});
			try {
				expect(ended).toBe(false);
				expect(ctx.pendingWork()).toMatchObject({ turnRunning: true });
			} finally {
				await settled;
			}
			expect(ctx.pendingWork(), Bun.inspect(describeHostWork())).toEqual(idle);
		}, 25_000);
	}
}
