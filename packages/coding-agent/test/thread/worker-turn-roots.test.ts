/**
 * A worker-hosted run's reads of its extension roots on each turn (E9 639ab076's turn roots,
 * `AgentSession.turnExtensionRoots`).
 *
 * A run on a subagent worker inherits main's provider of its roots: each call of it is a synchronous call to main,
 * which parks the whole worker while main's loop is busy. The task tool reads the roots on every turn, for the key
 * its description lists the discovered agents under (the roster key). That read takes the roots the session's last
 * full read returned; a full read (a discovery, a reload, a spawn) brings them up to date.
 *
 * Row: after the session's first full read, roster reads and a turn make no call to main. Controls, in this file:
 * that full read is one call to main (main counts the calls that reach it), and with a provider of the worker's own,
 * which no remembered read stands in for, each roster read calls it (the reads reach the provider).
 *
 * Row: on an append-only model (`isAppendOnlyModel`), turns and head refreshes make no call to main after the first
 * full read either. Where the session tools read the roots too (the series form: the task agent notice each prompt
 * of an append-only model takes, and the prompt surface a head refresh renders), those reads take the remembered
 * roots as well. Control: on that model, a turn calls a provider of the worker's own (the turn reaches a reader of
 * the roots), and the fetch mock answered each turn (the turns reached the model).
 */
import { afterEach, describe, expect, it } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { EffectiveExtensionRoots } from "../../src/capability/types";
import { rpcSync } from "../../src/thread/rpc";
import type { ThreadService } from "../../src/thread/services";
import { identityThreadService } from "../../src/thread/services/identity";
import { SubagentWorker } from "../../src/thread/subagent-worker";
import type { TurnRootsProbe, TurnRootsProbeGlobals } from "../fixtures/worker-turn-roots-worker";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) {
		try {
			await cleanup();
		} catch {}
	}
});

async function startWorker(): Promise<TurnRootsProbe> {
	const probe = Promise.withResolvers<TurnRootsProbe>();
	const probeService: ThreadService = {
		name: "turn-roots-probe",
		globals: (): TurnRootsProbeGlobals => ({ ready: received => probe.resolve(received) }),
	};
	const worker = new SubagentWorker({
		entry: new URL("../fixtures/worker-turn-roots-worker.ts", import.meta.url),
		services: [identityThreadService, probeService],
		initTimeoutMs: 60_000,
	});
	cleanups.push(async () => {
		worker.terminate("test end");
		await worker.ended;
	});
	await worker.ready;
	const ready = await probe.promise;
	cleanups.push(() => ready.close());
	return ready;
}

const ROOTS: EffectiveExtensionRoots = { explicit: [], mode: "explicit-only", configured: [], configuredLevel: "user" };

describe("a worker-hosted run's reads of its extension roots on each turn", () => {
	it("make no call to main after the session's first full read", async () => {
		using cwd = TempDir.createSync("@omp-turn-roots-");
		const probe = await startWorker();
		let calls = 0;
		await probe.open(
			cwd.path(),
			rpcSync(() => {
				calls++;
				return ROOTS;
			}),
		);
		const opened = calls;
		expect(await probe.readRoots()).toEqual(ROOTS);
		const read = calls;
		expect(await probe.readRoster(5)).toBeGreaterThan(0);
		await probe.turn("a turn");
		await probe.readRoster(5);
		expect({ fullRead: read - opened, turns: calls - read }).toEqual({ fullRead: 1, turns: 0 });
	}, 120_000);

	it("call a provider of the worker's own on every roster read (control)", async () => {
		using cwd = TempDir.createSync("@omp-turn-roots-");
		const probe = await startWorker();
		await probe.open(cwd.path());
		await probe.readRoots();
		const before = await probe.ownCalls();
		await probe.readRoster(5);
		expect((await probe.ownCalls()) - before).toBeGreaterThanOrEqual(5);
	}, 120_000);

	it("make no call to main on an append-only model's turns and head refreshes after the first full read", async () => {
		using cwd = TempDir.createSync("@omp-turn-roots-");
		const probe = await startWorker();
		let calls = 0;
		const appendOnly = await probe.open(
			cwd.path(),
			rpcSync(() => {
				calls++;
				return ROOTS;
			}),
			true,
		);
		expect(appendOnly).toBe(true);
		expect(await probe.readRoots()).toEqual(ROOTS);
		const read = calls;
		await probe.refreshHead();
		await probe.turn("a turn");
		await probe.turn("another turn");
		await probe.refreshHead();
		expect({ calls: calls - read, responses: await probe.responses() }).toEqual({ calls: 0, responses: 2 });
	}, 120_000);

	it("call a provider of the worker's own on an append-only model's turn (control)", async () => {
		using cwd = TempDir.createSync("@omp-turn-roots-");
		const probe = await startWorker();
		expect(await probe.open(cwd.path(), undefined, true)).toBe(true);
		await probe.readRoots();
		const before = await probe.ownCalls();
		await probe.turn("a turn");
		expect({ reads: (await probe.ownCalls()) - before > 0, responses: await probe.responses() }).toEqual({
			reads: true,
			responses: 1,
		});
	}, 120_000);
});
