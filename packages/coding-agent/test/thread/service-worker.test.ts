import { expect, spyOn, test } from "bun:test";
import { MessagePort } from "node:worker_threads";
import type { MainThreadLink } from "../../src/thread/protocol";
import { startServiceWorker } from "../helpers/service-worker";

const fixtureUrl = new URL("../fixtures/service-worker-death.ts", import.meta.url);
const cases = [
	{
		stage: "ready",
		death: /(?:^|\n)(?:[Ee]rror: )?fixture crashed before ready/,
		message: /waiting for ready:[\s\S]*fixture crashed before ready/,
	},
	{ stage: "boot", death: 27, message: /waiting for boot:.*code 27/ },
	{ stage: "probe", death: 28, message: /waiting for probe:.*code 28/ },
] as const;

for (const { stage, death, message } of cases) {
	test(`rejects and cleans up when the worker dies while waiting for ${stage}`, async () => {
		const NativeWorker = Worker;
		const closePort = spyOn(MessagePort.prototype, "close");
		const ended = Promise.withResolvers<string | number>();
		let worker: Worker | undefined;
		let link: MainThreadLink | undefined;
		let terminateCalls = 0;
		let exitHooks = 0;
		let bootAcknowledged = false;
		globalThis.Worker = class extends NativeWorker {
			constructor(...args: ConstructorParameters<typeof NativeWorker>) {
				super(...args);
				worker = this;
				this.addEventListener("error", event => {
					event.preventDefault();
					ended.resolve(event.message);
				});
				this.addEventListener("close", event => ended.resolve(event.code));
				this.addEventListener("message", event => {
					if (stage === "probe" && event.data?.t === "ok") {
						// The worker can exit only after the main thread receives the boot acknowledgment.
						bootAcknowledged = true;
						this.postMessage("exit");
					}
				});
				this.postMessage(stage);
			}

			override terminate(): void {
				terminateCalls++;
				super.terminate();
			}
		};
		const deadline = Promise.withResolvers<string>();
		// Bound a hung startup without delaying a rejection from the real worker.
		const timer = setTimeout(() => deadline.resolve("startup still pending after 2 seconds"), 2_000);
		try {
			const startup = startServiceWorker(fixtureUrl, [
				{
					name: "test-exit-hook",
					installMain(peer) {
						link = peer.link;
					},
					onWorkerExit() {
						exitHooks++;
					},
				},
			]).then(
				async fixture => {
					await fixture.stop();
					return "startup succeeded";
				},
				error => String(error),
			);
			const observedDeath = await Promise.race([ended.promise, deadline.promise]);
			const outcome = await Promise.race([startup, deadline.promise]);
			expect({
				observedDeath,
				outcome,
				terminateCalls,
				exitHooks,
				bootAcknowledged,
				linkClosed: link?.closed,
				portsClosed: closePort.mock.calls.length,
			}).toEqual({
				observedDeath: typeof death === "number" ? death : expect.stringMatching(death),
				outcome: expect.stringMatching(message),
				terminateCalls: 1,
				exitHooks: stage === "ready" ? 0 : 1,
				bootAcknowledged: stage === "probe",
				linkClosed: stage === "ready" ? undefined : true,
				portsClosed: 2,
			});
		} finally {
			clearTimeout(timer);
			globalThis.Worker = NativeWorker;
			closePort.mockRestore();
			if (!terminateCalls) worker?.terminate();
		}
	});
}
