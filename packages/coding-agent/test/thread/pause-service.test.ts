/** `/pause` on the main thread holds what a subagent on a worker thread sends. */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { agentPauseGate } from "@oh-my-pi/pi-agent-core";
import { pauseThreadService } from "../../src/thread/services/pause";
import type { PauseWorkerProbe } from "../fixtures/pause-service-worker";
import { type ServiceWorker, startServiceWorker } from "../helpers/service-worker";

const FIXTURE = new URL("../fixtures/pause-service-worker.ts", import.meta.url);

describe("pause thread service", () => {
	let server: Bun.Server<undefined>;
	/** The main gate's state as each of the worker's requests arrived. */
	let sent: boolean[];
	let fixture: ServiceWorker<PauseWorkerProbe> | undefined;

	beforeEach(() => {
		sent = [];
		server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => {
				sent.push(agentPauseGate.paused);
				return new Response("ok");
			},
		});
	});

	afterEach(async () => {
		agentPauseGate.resume();
		await fixture?.stop();
		fixture = undefined;
		server.stop(true);
	});

	const start = async (): Promise<PauseWorkerProbe> => {
		fixture = await startServiceWorker<PauseWorkerProbe>(FIXTURE, [pauseThreadService]);
		return fixture.probe;
	};

	it("holds a worker's request until main resumes", async () => {
		const probe = await start();
		agentPauseGate.pause();
		const sending = probe.send(server.url.href);
		// A round trip through the worker: a request it did not hold has left it.
		expect(await probe.paused()).toBe(true);
		expect(await probe.paused()).toBe(true);
		expect(sent).toEqual([]);

		agentPauseGate.resume();
		expect(await sending).toBe(200);
		expect(sent).toEqual([false]);
		expect(await probe.paused()).toBe(false);
	});

	it("starts a worker paused when main is", async () => {
		agentPauseGate.pause();
		const probe = await start();
		expect(await probe.paused()).toBe(true);
		agentPauseGate.resume();
		expect(await probe.paused()).toBe(false);
	});

	// A project move waits for the main thread's sessions while it holds the gate; a subagent it waits for may run here.
	it("leaves a worker running while only a host holds main's gate, and still tells it of the user's pause", async () => {
		const probe = await start();
		const release = agentPauseGate.hold();
		try {
			expect(await probe.paused()).toBe(false);
			agentPauseGate.pause();
			expect(await probe.paused()).toBe(true);
			agentPauseGate.resume();
			expect(await probe.paused()).toBe(false);
		} finally {
			release();
		}
	});
});
