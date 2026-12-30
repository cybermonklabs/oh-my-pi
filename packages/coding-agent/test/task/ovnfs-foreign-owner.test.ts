/**
 * An isolation slot is named for the repository and the agent id, so two omp processes can want the same one.
 * These rows open the first workspace in a process of its own, against a fake ovnfs daemon that makes and removes
 * real directories, and then open the second here: while the first process runs, nothing of its workspace may go,
 * and once it has exited or was killed, or when the id is another, the second open proceeds as before.
 */
import { afterEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { PROTOCOL_VERSION } from "../../src/ovnfs/client";
import { ISOLATION_OWNER_FILE } from "../../src/task/isolation-ownership";
import { OVNFS_CHECKOUT_FILE, ovnfsWorkspace } from "../../src/task/ovnfs";
import { taskIsolationBaseDir } from "../../src/task/worktree";
import { markerText } from "../helpers/isolation-marker";

afterEach(() => {
	vi.restoreAllMocks();
});

function send(socket: net.Socket, record: object): void {
	const text = Buffer.from(JSON.stringify(record));
	const length = Buffer.alloc(4);
	length.writeUInt32LE(text.length);
	socket.write(Buffer.concat([length, text]));
}

/** A fake ovnfs daemon on `sock` whose checkouts are real dirs under `root`. */
interface FakeDaemon {
	/** The ovnfs command that names the daemon's socket at once. */
	command: string;
	/** What the daemon was asked to do, in order. */
	operations: Array<{ op: string; name: string }>;
	close(): void;
}

async function startFakeDaemon(root: string): Promise<FakeDaemon> {
	const sock = path.join(root, "admin.sock");
	const command = path.join(root, "ovnfs");
	await Bun.write(command, `#!/bin/sh\nprintf '%s\\n' '${daemonInfo(root)}'\n`);
	await fs.chmod(command, 0o700);
	const sockets = new Set<net.Socket>();
	const operations: Array<{ op: string; name: string }> = [];
	const server = net.createServer(socket => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		let buffer = Buffer.alloc(0);
		socket.on("data", (chunk: Buffer) => {
			buffer = Buffer.concat([buffer, chunk]);
			while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32LE()) {
				const length = buffer.readUInt32LE();
				const req = JSON.parse(buffer.subarray(4, 4 + length).toString());
				buffer = buffer.subarray(4 + length);
				if (req.hello) {
					send(socket, { welcome: { version: PROTOCOL_VERSION, ops: ["new", "rm"] } });
				} else if (req.new) {
					const name = String(req.new.name);
					if (!/^omp-[a-z0-9-]+$/.test(name)) throw new Error(`Unexpected fixture name ${name}`);
					const dir = path.join(root, name);
					operations.push({ op: "new", name });
					void fs.mkdir(dir).then(() => send(socket, { id: req.id, ok: { checkout: { name, path: dir } } }));
				} else if (req.rm) {
					const name = String(req.rm.checkout);
					if (!operations.some(op => op.op === "new" && op.name === name)) {
						throw new Error(`Unknown fixture name ${name}`);
					}
					operations.push({ op: "rm", name });
					void fs
						.rm(path.join(root, name), { force: true, recursive: true })
						.then(() => send(socket, { id: req.id, ok: {} }));
				}
			}
		});
	});
	const bound = Promise.withResolvers<void>();
	server.once("error", bound.reject);
	server.listen(sock, bound.resolve);
	await bound.promise;
	return {
		command,
		operations,
		close: () => {
			for (const socket of sockets) socket.destroy();
			server.close();
		},
	};
}

/** What the fake daemon's command prints: the protocol, its socket, and where its checkouts are. */
function daemonInfo(root: string): string {
	return JSON.stringify({ version: PROTOCOL_VERSION, socket: path.join(root, "admin.sock"), mount: root });
}

/** The first line `proc` prints, parsed; rejects with its stderr when it ends first. */
async function firstLine<T>(proc: Bun.Subprocess<"pipe", "pipe", "pipe">): Promise<T> {
	const stream = proc.stdout.getReader();
	let ready = "";
	const decoder = new TextDecoder();
	while (!ready.endsWith("\n")) {
		const chunk = await stream.read();
		if (chunk.done) throw new Error(`The other process ended first: ${await new Response(proc.stderr).text()}`);
		ready += decoder.decode(chunk.value, { stream: true });
	}
	stream.releaseLock();
	return JSON.parse(ready.trim());
}

async function check(mode: "live" | "exited" | "killed" | "different-id"): Promise<void> {
	using temp = TempDir.createSync("@omp-ovnfs-foreign-owner-");
	const root = temp.path();
	const daemon = await startFakeDaemon(root);
	const command = daemon.command;
	const operations = daemon.operations;
	const previous = process.env.OMP_WORKTREE_DIR;
	process.env.OMP_WORKTREE_DIR = path.join(root, "wt");
	const ownerId = "ForeignOwner";
	// The first workspace belongs to a process of its own, which keeps it open until this row lets it go.
	const script = `
		import { ovnfsWorkspace } from ${JSON.stringify(new URL("../../src/task/ovnfs.ts", import.meta.url).pathname)};
		import { taskIsolationBaseDir } from ${JSON.stringify(new URL("../../src/task/worktree.ts", import.meta.url).pathname)};
		const w = await ovnfsWorkspace(${JSON.stringify(command)})(${JSON.stringify(root)}, ${JSON.stringify(ownerId)});
		await Bun.write(w.dir + "/uncommitted.txt", "the first process's uncommitted work\\n");
		console.log(JSON.stringify({ dir: w.dir, slot: taskIsolationBaseDir(${JSON.stringify(root)}, ${JSON.stringify(ownerId)}) }));
		await new Response(Bun.stdin.stream()).text();
	`;
	const first = Bun.spawn([process.execPath, "-e", script], {
		env: { ...process.env, OMP_WORKTREE_DIR: path.join(root, "wt") },
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	const ended = () => first.exitCode !== null || first.signalCode !== null;
	try {
		const { dir: firstDir, slot: firstSlot } = await firstLine<{ dir: string; slot: string }>(first);
		const ownerSlot = taskIsolationBaseDir(root, ownerId);
		expect(firstSlot).toBe(ownerSlot);
		const marker = await Bun.file(path.join(ownerSlot, ISOLATION_OWNER_FILE)).text();
		const record = await Bun.file(path.join(ownerSlot, OVNFS_CHECKOUT_FILE)).text();
		const stored = JSON.parse(record);
		expect(JSON.parse(marker)).toMatchObject({ pid: first.pid, id: ownerId, startToken: expect.any(String) });
		expect(stored).toMatchObject({ checkout: path.basename(firstDir), token: expect.any(String) });
		expect(ended()).toBe(false);
		expect(await Bun.file(path.join(firstDir, "uncommitted.txt")).text()).toBe(
			"the first process's uncommitted work\n",
		);
		if (mode === "exited") {
			first.stdin.end();
			expect(await first.exited).toBe(0);
		} else if (mode === "killed") {
			// The kernel drops the slot's lease with the process; nothing of the first run gives the slot back.
			first.kill("SIGKILL");
			await first.exited;
			expect(first.signalCode).toBe("SIGKILL");
		}

		const result = await ovnfsWorkspace(command)(root, mode === "different-id" ? "OtherId" : ownerId).then(
			workspace => ({ opened: true, dir: workspace.dir, error: "" }),
			(error: unknown) => ({ opened: false, dir: "", error: String(error) }),
		);

		const witness = {
			opened: result.opened,
			firstLive: !ended(),
			ownerUnchanged: (await Bun.file(path.join(ownerSlot, ISOLATION_OWNER_FILE)).text()) === marker,
			recordUnchanged: (await Bun.file(path.join(ownerSlot, OVNFS_CHECKOUT_FILE)).text()) === record,
			firstWork: await Bun.file(path.join(firstDir, "uncommitted.txt")).exists(),
			removed: operations.filter(op => op.op === "rm").map(op => op.name),
		};
		if (mode === "live") {
			expect(witness).toEqual({
				opened: false,
				firstLive: true,
				ownerUnchanged: true,
				recordUnchanged: true,
				firstWork: true,
				removed: [],
			});
			expect(result.error).toMatch(/another omp process/);
		} else if (mode === "exited" || mode === "killed") {
			// The owner is gone, so its slot is this run's to reclaim and its checkout to remove.
			expect(witness).toEqual({
				opened: true,
				firstLive: false,
				ownerUnchanged: false,
				recordUnchanged: false,
				firstWork: false,
				removed: [stored.checkout],
			});
		} else {
			// Another id is another slot: the live owner's is untouched.
			expect(witness).toEqual({
				opened: true,
				firstLive: true,
				ownerUnchanged: true,
				recordUnchanged: true,
				firstWork: true,
				removed: [],
			});
		}
	} finally {
		if (!ended()) first.kill();
		await first.exited;
		if (previous === undefined) delete process.env.OMP_WORKTREE_DIR;
		else process.env.OMP_WORKTREE_DIR = previous;
		daemon.close();
	}
}

/** A pid that has been spawned and reaped, as a run that is gone left in its marker. */
async function deadPid(): Promise<number> {
	const proc = Bun.spawn(["true"], { stdout: "ignore", stderr: "ignore" });
	await proc.exited;
	return proc.pid;
}

// If this regresses, a run of another process that reclaims a leftover slot while this run removes what it found there
// opens a checkout this run's slot then records, and this run's cleanup removes that checkout with the work in it.
async function reclaimRace(): Promise<void> {
	using temp = TempDir.createSync("@omp-ovnfs-reclaim-race-");
	const root = temp.path();
	const daemon = await startFakeDaemon(root);
	// The other process's ovnfs command asks this row first and answers once the row says go, as a daemon start can
	// take a while: once it asks, that process has taken the slot and written its marker.
	const signalSock = path.join(root, "signal.sock");
	const asked = Promise.withResolvers<void>();
	const waiting = new Set<net.Socket>();
	let go = false;
	const signals = net.createServer(socket => {
		socket.on("error", () => {});
		asked.resolve();
		if (go) socket.end("go\n");
		else waiting.add(socket);
	});
	const bound = Promise.withResolvers<void>();
	signals.once("error", bound.reject);
	signals.listen(signalSock, bound.resolve);
	await bound.promise;
	const slowCommand = path.join(root, "ovnfs-slow");
	await Bun.write(
		slowCommand,
		`#!${process.execPath}
import * as net from "node:net";
const socket = net.connect(${JSON.stringify(signalSock)});
await new Promise(resolve => socket.once("data", resolve));
socket.destroy();
console.log(${JSON.stringify(daemonInfo(root))});
`,
	);
	await fs.chmod(slowCommand, 0o700);
	const previous = process.env.OMP_WORKTREE_DIR;
	process.env.OMP_WORKTREE_DIR = path.join(root, "wt");
	const id = "RaceOwner";
	const slot = taskIsolationBaseDir(root, id);
	// A leftover slot of a run that is gone: its marker names a dead pid and it records no checkout.
	await fs.mkdir(slot, { recursive: true });
	await Bun.write(path.join(slot, ISOLATION_OWNER_FILE), await markerText({ pid: await deadPid(), id }));
	const script = `
		import { ovnfsWorkspace } from ${JSON.stringify(new URL("../../src/task/ovnfs.ts", import.meta.url).pathname)};
		const line = await ovnfsWorkspace(${JSON.stringify(slowCommand)})(${JSON.stringify(root)}, ${JSON.stringify(id)}).then(
			async w => {
				await Bun.write(w.dir + "/uncommitted.txt", "the other process's uncommitted work\\n");
				return { dir: w.dir };
			},
			error => ({ error: String(error) }),
		);
		console.log(JSON.stringify(line));
		await new Response(Bun.stdin.stream()).text();
	`;
	// This run stops at its removal of the leftover slot, after it read the slot and before it acts on it.
	const removalHeld = Promise.withResolvers<void>();
	const releaseRemoval = Promise.withResolvers<void>();
	const remove = fs.rm;
	let held = false;
	vi.spyOn(fs, "rm").mockImplementation(async (dir, options) => {
		if (dir === slot && !held) {
			held = true;
			removalHeld.resolve();
			await releaseRemoval.promise;
		}
		await remove(dir, options);
	});
	let first: Bun.Subprocess<"pipe", "pipe", "pipe"> | undefined;
	try {
		const second = ovnfsWorkspace(daemon.command)(root, id).then(
			workspace => ({ workspace, error: "" }),
			(error: unknown) => ({ workspace: undefined, error: String(error) }),
		);
		await removalHeld.promise;
		first = Bun.spawn([process.execPath, "-e", script], {
			env: { ...process.env, OMP_WORKTREE_DIR: path.join(root, "wt") },
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		const firstResult = firstLine<{ dir?: string; error?: string }>(first);
		// The other process is refused at once, or takes the slot and asks for its daemon while this run is held.
		const firstAsked = await Promise.race([firstResult.then(() => false), asked.promise.then(() => true)]);
		releaseRemoval.resolve();
		const opened = await second;
		go = true;
		for (const socket of waiting) socket.end("go\n");
		const { dir: firstDir, error: firstError } = await firstResult;
		const secondDir = opened.workspace?.dir ?? "";
		if (secondDir) await Bun.write(path.join(secondDir, "own.txt"), "this run's work\n");
		await opened.workspace?.cleanup();
		const firstCheckout = firstDir === undefined ? undefined : path.basename(firstDir);
		expect({
			firstAsked,
			secondOpened: opened.workspace !== undefined,
			firstOpened: firstDir !== undefined,
			firstWorkKept: firstDir === undefined || (await Bun.file(path.join(firstDir, "uncommitted.txt")).exists()),
			firstRefusal: firstError ?? "",
			removed: daemon.operations.filter(op => op.op === "rm").map(op => op.name),
		}).toEqual({
			firstAsked: false,
			secondOpened: true,
			firstOpened: false,
			firstWorkKept: true,
			firstRefusal: expect.stringContaining(`the slot ${slot} is held by another omp process`),
			removed: [path.basename(secondDir)],
		});
		expect(firstCheckout).toBeUndefined();
		expect(opened.error).toBe("");
	} finally {
		releaseRemoval.resolve();
		go = true;
		for (const socket of waiting) socket.end("go\n");
		if (first && first.exitCode === null && first.signalCode === null) first.kill();
		await first?.exited;
		if (previous === undefined) delete process.env.OMP_WORKTREE_DIR;
		else process.env.OMP_WORKTREE_DIR = previous;
		signals.close();
		daemon.close();
	}
}

// The rows read the owner's start token from `/proc`, which only Linux reports as this fixture expects.
it.skipIf(process.platform !== "linux")(
	"does not remove a live foreign process's checkout on a same-id open",
	() => check("live"),
	20_000,
);
it.skipIf(process.platform !== "linux")(
	"replaces a checkout whose owning process exited",
	() => check("exited"),
	20_000,
);
it.skipIf(process.platform !== "linux")(
	"replaces a checkout whose owning process was killed",
	() => check("killed"),
	20_000,
);
it.skipIf(process.platform !== "linux")(
	"opens another id while the first process owns its checkout",
	() => check("different-id"),
	20_000,
);
it.skipIf(process.platform !== "linux")(
	"keeps the checkout of the run reclaiming a slot when another process's run of the id asks meanwhile",
	() => reclaimRace(),
	30_000,
);
