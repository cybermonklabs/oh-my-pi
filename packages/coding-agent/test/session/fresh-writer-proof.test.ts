/**
 * A fresh session's writer lease, where the owners directory cannot answer, is bound to the session id this process
 * minted for this attempt and to that attempt alone: it stops being a lease the moment the owners directory answers
 * again or any other claim for that id succeeds, and the writer then refuses, naming what it could not prove.
 */
import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SessionManager } from "../../src/session/session-manager";
import { FileSessionStorage } from "../../src/session/session-storage";
import { journalWrite, WriterLease } from "../../src/session/writer-lease";

const ownersEnv = "PI_TEST_SESSION_OWNERS_DIR";
const worker = path.join(import.meta.dir, "fresh-writer-proof-worker.ts");

/** The owners directory `owners` as a symlink (unusable: not a private directory this user owns). */
async function breakOwners(root: TempDir, owners: string): Promise<void> {
	await fs.mkdir(root.join("outside-owners"), { recursive: true, mode: 0o700 });
	await fs.symlink(root.join("outside-owners"), owners);
}

/** Make `owners` answer again: a private directory this user owns. */
async function repairOwners(owners: string): Promise<void> {
	await fs.unlink(owners);
	await fs.mkdir(owners, { mode: 0o700 });
}

/**
 * Run `work` with the session owners directory of this process (and of any process it spawns) under `root`, broken
 * when `broken`, on a manager of a session whose id this process minted itself.
 */
async function underOwners(
	broken: boolean,
	work: (root: TempDir, manager: SessionManager, owners: string) => Promise<void>,
): Promise<void> {
	using root = TempDir.createSync("@fresh-writer-");
	const owners = root.join("owners");
	const previous = process.env[ownersEnv];
	process.env[ownersEnv] = owners;
	if (broken) await breakOwners(root, owners);
	else await fs.mkdir(owners, { mode: 0o700 });
	const manager = SessionManager.create(root.path(), root.join("first"), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	try {
		await work(root, manager, owners);
	} finally {
		try {
			await manager.close();
		} catch {
			// A refused writer gives nothing back here; the assertions above have the verdict.
		}
		if (previous === undefined) delete process.env[ownersEnv];
		else process.env[ownersEnv] = previous;
	}
}

/** What a `create` worker answers on its first line: the lease it got, or the refusal it met. */
interface CreateAnswer {
	readonly wrote: boolean;
	readonly basis?: string;
	readonly file?: string;
	readonly refusal?: string;
}

/** The first line a spawned worker writes, parsed. */
async function firstAnswer(process_: Bun.Subprocess<"pipe", "pipe", "pipe">): Promise<CreateAnswer> {
	const reader = process_.stdout.getReader();
	const decoder = new TextDecoder();
	let text = "";
	try {
		while (!text.includes("\n")) {
			const next = await reader.read();
			if (next.done) break;
			text += decoder.decode(next.value, { stream: true });
		}
	} finally {
		reader.releaseLock();
	}
	const line = text.split("\n", 1)[0] ?? "";
	return JSON.parse(line) as CreateAnswer;
}

/** The second process holding this process's writer claim on session `id` at `file`, and how the store gave it. */
async function holder(root: TempDir, owners: string, id: string, file: string) {
	const process_ = Bun.spawn([process.execPath, worker, "hold", root.path(), id, file], {
		cwd: root.path(),
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		env: { ...process.env, [ownersEnv]: owners },
	});
	const reader = process_.stdout.getReader();
	const first = await reader.read();
	const answer = new TextDecoder().decode(first.value).trim();
	return {
		answer,
		async stop() {
			reader.releaseLock();
			process_.stdin.end();
			await process_.exited;
		},
	};
}

it("refuses the next write once another process holds the ownership lease of a fresh session's id", async () => {
	await underOwners(true, async (root, manager, owners) => {
		const lease = await manager.confirmWriterLease();
		expect(lease).toBeInstanceOf(WriterLease);
		if (!(lease instanceof WriterLease)) throw new Error("no writer lease for a fresh session");
		const file = manager.getSessionFile() as string;
		await journalWrite(lease, lease.sessionId, file, { kind: "text", content: "before-other-claim\n" });
		await repairOwners(owners);
		const other = await holder(root, owners, lease.sessionId, file);
		try {
			expect(other.answer).toBe("held");
			const refusal = await journalWrite(lease, lease.sessionId, file, {
				kind: "text",
				content: "after-other-claim\n",
			}).then(
				() => undefined,
				(error: unknown) => error as Error,
			);
			expect(String(refusal?.message)).toContain(lease.sessionId);
			expect(await fs.readFile(file, "utf8")).toBe("before-other-claim\n");
		} finally {
			await other.stop();
		}
	});
}, 45_000);

it("gives the session to one of two processes under the same caller-supplied id, and refuses the other", async () => {
	await underOwners(true, async (root, _manager, owners) => {
		const id = Bun.randomUUIDv7();
		const shared = root.join("shared");
		await fs.mkdir(shared, { recursive: true });
		const create = () =>
			Bun.spawn([process.execPath, worker, "create", shared, id], {
				cwd: root.path(),
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
				env: { ...process.env, [ownersEnv]: owners },
			});
		const processes = [create(), create()];
		try {
			const answers = await Promise.all(processes.map(each => firstAnswer(each)));
			const published = (await fs.readdir(shared)).filter(name => name.endsWith(".jsonl"));
			console.log({ answers, published });
			const wrote = answers.filter(answer => answer.wrote === true);
			const refused = answers.filter(answer => answer.wrote === false);
			expect({ wrote: wrote.length, refused: refused.length, journals: published.length }).toEqual({
				wrote: 1,
				refused: 1,
				journals: 1,
			});
			// The one refused names the session it could not prove it alone writes, and wrote nothing.
			expect(String(refused[0]?.refusal)).toContain(id);
			expect(wrote[0]?.basis).not.toBe("confirmed");
		} finally {
			for (const each of processes) each.stdin.end();
			await Promise.all(processes.map(each => each.exited));
		}
	});
}, 45_000);

it("holds a confirmed claim once the owners directory answers again", async () => {
	await underOwners(true, async (_root, manager, owners) => {
		const lease = await manager.confirmWriterLease();
		if (!(lease instanceof WriterLease)) throw new Error("no writer lease for a fresh session");
		const file = manager.getSessionFile() as string;
		expect(lease.basis).not.toBe("confirmed");
		await repairOwners(owners);
		await journalWrite(lease, lease.sessionId, file, { kind: "text", content: "after-repair\n" });
		expect(lease.basis).toBe("confirmed");
		expect(await fs.readFile(file, "utf8")).toBe("after-repair\n");
		expect(() => lease.assertConfirmed(lease.sessionId, file)).not.toThrow();
	});
}, 45_000);

it("control: a private owners directory confirms the first writer and blocks the second process", async () => {
	await underOwners(false, async (root, manager, owners) => {
		const lease = await manager.confirmWriterLease();
		if (!(lease instanceof WriterLease)) throw new Error("no writer lease for a fresh session");
		expect(lease.basis).toBe("confirmed");
		const file = manager.getSessionFile() as string;
		await journalWrite(lease, lease.sessionId, file, { kind: "text", content: "confirmed\n" });
		const other = await holder(root, owners, lease.sessionId, file);
		try {
			expect(other.answer).toBe("blocked");
		} finally {
			await other.stop();
		}
		expect(await fs.readFile(file, "utf8")).toBe("confirmed\n");
	});
}, 45_000);
