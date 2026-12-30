/**
 * Under `OMP_SESSION_EXCLUSIVE=1` a session another process holds stops the
 * process instead of moving it to another id, and the stop names the holder
 * when the storage can say who it is. That lookup is bounded: a storage that
 * never answers it (a database that stopped answering) still lets the
 * process end, without the holder's name, instead of leaving it running with
 * its session sealed.
 */
import { describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { restoreEnvValue } from "../helpers/settings-test-state";
import { transcript, until, userTurn } from "./sql-session-lease-fixture";

const SESSION_MANAGER = path.join(import.meta.dir, "../../src/session/session-manager.ts");
const SESSION_STORAGE = path.join(import.meta.dir, "../../src/session/session-storage.ts");

/** A process whose storage says another process holds every session, and whose holder lookup never answers. */
const STOPPED_PROCESS = `
	import { SessionManager } from ${JSON.stringify(SESSION_MANAGER)};
	import { MemorySessionStorage } from ${JSON.stringify(SESSION_STORAGE)};
	const storage = new MemorySessionStorage();
	storage.claimSession = () => null;
	storage.sessionClaimHolder = () => new Promise(() => {});
	const manager = SessionManager.create("/project", "/sessions", storage);
	await manager.ensureOnDisk().catch(() => {});
	await Bun.sleep(30_000);
	process.exit(0);
`;

describe("OMP_SESSION_EXCLUSIVE=1 on a session another process holds", () => {
	it("ends the process non-zero within the holder lookup's bound when the lookup never answers", async () => {
		const started = performance.now();
		const child = Bun.spawn([process.execPath, "--eval", STOPPED_PROCESS], {
			env: { ...process.env, OMP_SESSION_EXCLUSIVE: "1" },
			stdout: "pipe",
			stderr: "pipe",
			signal: AbortSignal.timeout(15_000),
		});
		const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
		const elapsedMs = performance.now() - started;
		expect({
			exitCode,
			stopped: stderr.includes("stops (open-elsewhere): another omp process holds it."),
			withinBound: elapsedMs < 8000,
		}).toEqual({ exitCode: 1, stopped: true, withinBound: true });
	}, 20_000);

	it("ends the process, and moves nothing, when a subagent's write is the first refused", async () => {
		const id = Bun.randomUUIDv7();
		const file = `/sessions/2026-11-17T00-00-00-000Z_${Bun.randomUUIDv7()}/Worker.jsonl`;
		const storage: SessionStorage = new MemorySessionStorage();
		await storage.writeText(file, transcript(id, "before"));
		storage.claimSession = () => null;
		const variable = process.env.OMP_SESSION_EXCLUSIVE;
		process.env.OMP_SESSION_EXCLUSIVE = "1";
		using exit = spyOn(process, "exit").mockImplementation((() => undefined) as unknown as typeof process.exit);
		using _stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			const subagent = await SessionManager.open(file, undefined, storage, { suppressBreadcrumb: true });
			subagent.appendMessage(userTurn("mine"));
			await subagent.flush().catch(() => undefined);
			await until(() => exit.mock.calls.length > 0, 10_000, { what: "the stop to end the process" });
			expect({ id: subagent.getSessionId(), file: subagent.getSessionFile(), code: exit.mock.calls[0] }).toEqual({
				id,
				file,
				code: [1],
			});
		} finally {
			restoreEnvValue("OMP_SESSION_EXCLUSIVE", variable);
		}
	}, 20_000);
});
