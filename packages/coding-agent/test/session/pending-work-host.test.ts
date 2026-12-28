import { expect, it } from "bun:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { describeHostWork } from "@oh-my-pi/pi-utils/host-work";
import { starts } from "../fixtures/pending-work-host-starts";
import { LeanSessionKit } from "../helpers/sdk-lean-session";

const idle = { turnRunning: false, backgroundJobs: 0, earliestWakeup: null };

type Start = (typeof starts)[keyof typeof starts]["start"];
type Started = {
	ready?: Promise<unknown>;
	settled: Promise<unknown>;
	stop(): unknown;
};

for (const [name, { reading, start }] of Object.entries(starts)) {
	for (const source of ["module", "extension"] as const) {
		it(`counts ${name} started by a ${source} after the session disposes`, async () => {
			await using kit = new LeanSessionKit("@pi-host-work-", { keys: ["openai"] });
			let launched: Started | undefined;
			const launch = () => {
				launched = (start as Start)(kit.dir);
			};
			const session = await kit.startAfterModelDiscovery({
				// The fixture supplies its model and measures only the operation it starts.
				hydrateStartupModelCaches: async () => {},
				extensions: [
					pi =>
						pi.on("session_before_shutdown", () => {
							if (source === "extension") launch();
						}),
				],
			});
			const ctx = session.extensionRunner?.createContext();
			if (!ctx) throw new Error("Missing the owner extension context");
			if (source === "module") launch();
			else expect(await session.confirmClose(new AbortController().signal)).toBe(true);
			if (!launched) throw new Error("The fixture did not start an operation");
			const operation = launched;
			let ended = false;
			const settled = operation.settled.finally(() => {
				ended = true;
			});
			try {
				await operation.ready;
				await kit.disposeSessions();
				expect(ended).toBe(false);
				const observed = ctx.pendingWork();
				expect(observed).not.toEqual(idle);
				if (reading === "busy") expect(observed.turnRunning).toBe(true);
				else if (reading === "deadline") expect(Date.parse(observed.earliestWakeup ?? "")).toBeGreaterThan(0);
				else expect(observed.backgroundJobs).toBe(1);
			} finally {
				await operation.stop();
				await settled;
			}
			await nextTurn();
			expect({ reading: ctx.pendingWork(), host: describeHostWork() }).toEqual({ reading: idle, host: [] });
		}, 25_000);
	}
}
