/**
 * The slowest LEGITIMATE close and flush under load, and the margin each leaves to its bound.
 *
 * The bounds this measures (`SESSION_CLOSE_DRAIN_BOUND_MS` 30 s, `SESSION_FLUSH_DRAIN_BOUND_MS` 30 s,
 * `SESSION_SWITCH_DRAIN_BOUND_MS` 5 s) are only as good as the slowest honest wait they must not cut off: a bound
 * under that number turns a busy store into a refusal, and a bound far above it is a hold nobody sees. Nothing is
 * held here: every write lands, so what the row measures is the store's own pace with many sessions writing at
 * once, which is the load the pod carried on 2026-12-29 (between 150 and 350 agent sessions on one box).
 *
 * The numbers are printed with the load that produced them, and the row fails when a margin is thin: a measured
 * close or flush above a quarter of its bound is the signal to raise the bound, not to trim the measurement.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import {
	SESSION_CLOSE_DRAIN_BOUND_MS,
	SESSION_FLUSH_DRAIN_BOUND_MS,
	SessionManager,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { openLeaseDb, ROW_LEASE_BACKENDS } from "./sql-session-lease-fixture";

/** The share of a bound a legitimate wait may take before the bound is too thin to trust. */
const THIN_SHARE = 0.25;

/** What one load measurement reports. */
interface Measured {
	sessions: number;
	slowestFlushMs: number;
	slowestCloseMs: number;
}

/**
 * `sessions` managers on `storage`, each appending and flushing while the others do, then closing while the
 * others do: the slowest of each, in milliseconds.
 */
async function measure(
	storage: SessionStorage,
	project: string,
	sessionDir: string,
	sessions: number,
	subagentsEach: number,
): Promise<Measured> {
	const managers: SessionManager[] = [];
	for (let index = 0; index < sessions; index++) {
		const manager = SessionManager.create(project, sessionDir, storage, { suppressBreadcrumb: true });
		await manager.ensureOnDisk();
		managers.push(manager);
	}
	let slowestFlushMs = 0;
	let slowestCloseMs = 0;
	await Promise.all(
		managers.map(async (manager, index) => {
			manager.appendMessage({ role: "user", content: `a question in session ${index}`, timestamp: Date.now() });
			manager.appendMessage(createAssistantMessage(`an answer in session ${index}`.repeat(32)));
			const file = manager.getSessionFile();
			// A subagent of this session writes beside it, as a work pool's children do: those paths are in the
			// close's scan, so they are part of what a close legitimately waits for.
			for (let worker = 0; worker < subagentsEach && file; worker++) {
				void storage
					.writeText(`${file.slice(0, -".jsonl".length)}/Worker${worker}.jsonl`, `a worker line ${worker}\n`)
					.catch(() => undefined);
			}
			const flushStarted = Date.now();
			await manager.flush();
			slowestFlushMs = Math.max(slowestFlushMs, Date.now() - flushStarted);
		}),
	);
	await Promise.all(
		managers.map(async manager => {
			const closeStarted = Date.now();
			await manager.close();
			slowestCloseMs = Math.max(slowestCloseMs, Date.now() - closeStarted);
		}),
	);
	return { sessions, slowestFlushMs, slowestCloseMs };
}

/** Say what was measured, with the load that produced it, so a reader of the log has both. */
function report(where: string, measured: Measured): void {
	const flushShare = measured.slowestFlushMs / SESSION_FLUSH_DRAIN_BOUND_MS;
	const closeShare = measured.slowestCloseMs / SESSION_CLOSE_DRAIN_BOUND_MS;
	console.log(
		`[load] ${where}: ${measured.sessions} sessions writing at once; slowest flush ${measured.slowestFlushMs} ms ` +
			`(${(flushShare * 100).toFixed(1)}% of the ${SESSION_FLUSH_DRAIN_BOUND_MS} ms flush bound), slowest close ` +
			`${measured.slowestCloseMs} ms (${(closeShare * 100).toFixed(1)}% of the ${SESSION_CLOSE_DRAIN_BOUND_MS} ms close bound)`,
	);
}

describe("the slowest legitimate close and flush under load", () => {
	let dir: string;

	beforeEach(async () => {
		AgentRegistry.resetGlobalForTests();
		dir = await mkdtemp(path.join(tmpdir(), "close-flush-load-"));
	});

	afterEach(async () => {
		AgentRegistry.resetGlobalForTests();
		AsyncJobManager.resetForTests();
		await rm(dir, { recursive: true, force: true });
	});

	for (const sessions of [150, 350]) {
		it(`leaves a margin to the bounds with ${sessions} sessions writing at once, on the file store`, async () => {
			const storage = new FileSessionStorage();
			const measured = await measure(storage, path.join(dir, "project"), path.join(dir, "sessions"), sessions, 2);
			report("file store", measured);
			expect({
				flushMargin: measured.slowestFlushMs < SESSION_FLUSH_DRAIN_BOUND_MS * THIN_SHARE,
				closeMargin: measured.slowestCloseMs < SESSION_CLOSE_DRAIN_BOUND_MS * THIN_SHARE,
			}).toEqual({ flushMargin: true, closeMargin: true });
		}, 600_000);
	}
});

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`the slowest legitimate close and flush under load (${adapter})`, () => {
		it("leaves a margin to the bounds with 150 sessions writing at once", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({});
			const measured = await measure(storage, db.dir.join("project"), db.dir.join("sessions"), 150, 1);
			report(adapter, measured);
			expect({
				flushMargin: measured.slowestFlushMs < SESSION_FLUSH_DRAIN_BOUND_MS * THIN_SHARE,
				closeMargin: measured.slowestCloseMs < SESSION_CLOSE_DRAIN_BOUND_MS * THIN_SHARE,
			}).toEqual({ flushMargin: true, closeMargin: true });
		}, 900_000);
	});
}
