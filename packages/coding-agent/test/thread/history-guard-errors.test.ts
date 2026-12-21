/**
 * Contract: a history-guard failure thrown by a read of a session homed on a worker reaches the main thread as its own
 * class, so main's `isHistoryGuardFailure` checks report it instead of treating it as an ordinary error.
 */
import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { MessageChannel, type MessagePort } from "node:worker_threads";
import { TempDir } from "@oh-my-pi/pi-utils";
// Load the session layer first: it closes the services import cycle in the order the app uses.
import {
	HISTORY_FAILURE_KINDS,
	meetHistoryFailure,
	type OpenedFromCut,
	openFromCut,
	writeSessionReadFromItsCut,
} from "../helpers/history-failure";
import {
	HistoryGuardRevokedError,
	isHistoryGuardFailure,
	SessionHistoryNotLoadedError,
} from "../../src/session/session-history-error";
import { pastReducerBound } from "../../src/session/session-reducers";
import type { MainThreadLink, WorkerThreadLink } from "../../src/thread/protocol";
import { type RpcApi, type RpcEndpoint, type RpcFrame, RpcLink, type RpcMethod } from "../../src/thread/rpc";
import type { WorkerPeer } from "../../src/thread/services";
import { agentsThreadService } from "../../src/thread/services/agents";

function portEndpoint(port: MessagePort): RpcEndpoint {
	return {
		send: frame => port.postMessage(frame),
		listen: handler => {
			const listener = (frame: RpcFrame): void => handler(frame);
			port.on("message", listener);
			return () => port.off("message", listener);
		},
	};
}

/** No pool of a test process numbers a worker this high. */
const THREAD = "w90002";

let fixtureDir: TempDir;
let fixtureFile: string;
const cleanups: Array<() => unknown> = [];

beforeAll(async () => {
	fixtureDir = TempDir.createSync("@omp-thread-history-errors-");
	fixtureFile = await writeSessionReadFromItsCut(fixtureDir.path());
	return () => fixtureDir.remove();
});

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** The read a worker serves for main in these cases. */
type HomedSessionApi = { readHomedSession: RpcMethod<[], never> };

/**
 * Main's call of a read a worker serves, the agents service installed on a main and a worker link as at boot (its
 * install registers the session errors every link of the thread decodes).
 */
function linkWorker(serve: () => never): () => Promise<unknown> {
	const boot = new MessageChannel();
	const mainLink: MainThreadLink = new RpcLink(portEndpoint(boot.port1), { name: `main↔${THREAD}` });
	const workerLink: WorkerThreadLink = new RpcLink(portEndpoint(boot.port2), { name: `${THREAD}↔main` });
	const peer: WorkerPeer = { threadId: THREAD, link: mainLink, retain: () => () => {} };
	agentsThreadService.installMain?.(peer);
	agentsThreadService.installWorker?.(workerLink);
	const reads = new MessageChannel();
	const main = new RpcLink<RpcApi, HomedSessionApi>(portEndpoint(reads.port1), { name: `main↔${THREAD} reads` });
	const worker = new RpcLink<HomedSessionApi, RpcApi>(portEndpoint(reads.port2), { name: `${THREAD}↔main reads` });
	worker.handle("readHomedSession", serve);
	cleanups.push(() => {
		agentsThreadService.onWorkerExit?.(peer, "history error test over");
		for (const link of [mainLink, workerLink, main, worker]) link.close();
		boot.port1.close();
		reads.port1.close();
	});
	return () => main.call("readHomedSession");
}

async function rejection(call: () => Promise<unknown>): Promise<Error> {
	try {
		await call();
	} catch (error) {
		if (error instanceof Error) return error;
		throw new Error(`expected an Error, got ${String(error)}`);
	}
	throw new Error("expected the worker's call to reject");
}

describe("history-guard failures across the worker thread link", () => {
	let opened: OpenedFromCut;

	afterEach(async () => {
		await opened?.manager.close();
	});

	// If this regresses, a worker-homed session's guard failure arrives on main as a plain Error and is logged.
	it.each(HISTORY_FAILURE_KINDS)("rebuilds a %s thrown by a worker-homed read as its own class", async kind => {
		opened = await openFromCut(fixtureFile, fixtureDir.path());
		const thrown = meetHistoryFailure(kind, opened);
		opened.manager.flushHistoryFailures();
		const received = await rejection(
			linkWorker(() => {
				throw thrown;
			}),
		);

		expect(received).not.toBe(thrown);
		expect(isHistoryGuardFailure(received)).toBe(true);
		expect(received).toBeInstanceOf(kind === "fence" ? SessionHistoryNotLoadedError : HistoryGuardRevokedError);
		expect(received.message).toBe(thrown.message);
		expect(received.name).toBe(thrown.name);
	});

	// If this regresses, main reads a read past a reducer's bound as a disagreement, which a reader handles differently.
	it("keeps a fence's pastBound across the link", async () => {
		const thrown = pastReducerBound({ id: "test.reducer" }, "no usable resume record");
		const received = await rejection(
			linkWorker(() => {
				throw thrown;
			}),
		);

		expect(received).toBeInstanceOf(SessionHistoryNotLoadedError);
		if (!(received instanceof SessionHistoryNotLoadedError)) throw received;
		expect(received.pastBound).toBe(true);
		expect(received.message).toBe(thrown.message);
	});
});
