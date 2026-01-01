/**
 * An isolation slot is named for the repository and the agent id, so two omp processes can want the same one.
 * These rows open the first workspace in a process of its own, against a fake ovnfs daemon that makes and removes
 * real directories, and then open the second here: while the first process runs, nothing of its workspace may go,
 * and once it has exited, or when the id is another, the second open proceeds as before.
 */
import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { PROTOCOL_VERSION } from "../../src/ovnfs/client";
import { ISOLATION_OWNER_FILE } from "../../src/task/isolation-ownership";
import { OVNFS_CHECKOUT_FILE, ovnfsWorkspace } from "../../src/task/ovnfs";
import { taskIsolationBaseDir } from "../../src/task/worktree";

function send(socket: net.Socket, record: object): void {
	const text = Buffer.from(JSON.stringify(record));
	const length = Buffer.alloc(4);
	length.writeUInt32LE(text.length);
	socket.write(Buffer.concat([length, text]));
}

async function check(mode: "live" | "exited" | "different-id"): Promise<void> {
	using temp = TempDir.createSync("@omp-ovnfs-foreign-owner-");
	const root = temp.path();
	const sock = path.join(root, "admin.sock");
	const command = path.join(root, "ovnfs");
	const info = JSON.stringify({ version: PROTOCOL_VERSION, socket: sock, mount: root });
	await Bun.write(command, `#!/bin/sh\nprintf '%s\\n' '${info}'\n`);
	await fs.chmod(command, 0o700);
	const sockets = new Set<net.Socket>();
	/** What the daemon was asked to do, in order; a checkout it made is a real dir under `root`. */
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
	try {
		const stream = first.stdout.getReader();
		let ready = "";
		const decoder = new TextDecoder();
		while (!ready.endsWith("\n")) {
			const chunk = await stream.read();
			if (chunk.done) throw new Error(`First open did not reach ready: ${await new Response(first.stderr).text()}`);
			ready += decoder.decode(chunk.value, { stream: true });
		}
		const { dir: firstDir, slot: firstSlot } = JSON.parse(ready.trim());
		const ownerSlot = taskIsolationBaseDir(root, ownerId);
		expect(firstSlot).toBe(ownerSlot);
		const marker = await Bun.file(path.join(ownerSlot, ISOLATION_OWNER_FILE)).text();
		const record = await Bun.file(path.join(ownerSlot, OVNFS_CHECKOUT_FILE)).text();
		const stored = JSON.parse(record);
		expect(JSON.parse(marker)).toMatchObject({ pid: first.pid, id: ownerId, startToken: expect.any(String) });
		expect(stored).toMatchObject({ checkout: path.basename(firstDir), token: expect.any(String) });
		expect(first.exitCode).toBeNull();
		expect(await Bun.file(path.join(firstDir, "uncommitted.txt")).text()).toBe(
			"the first process's uncommitted work\n",
		);
		if (mode === "exited") {
			first.stdin.end();
			expect(await first.exited).toBe(0);
		}

		const result = await ovnfsWorkspace(command)(root, mode === "different-id" ? "OtherId" : ownerId).then(
			workspace => ({ opened: true, dir: workspace.dir, error: "" }),
			(error: unknown) => ({ opened: false, dir: "", error: String(error) }),
		);

		const witness = {
			opened: result.opened,
			firstLive: first.exitCode === null,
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
		} else if (mode === "exited") {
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
		if (first.exitCode === null) first.kill();
		await first.exited;
		if (previous === undefined) delete process.env.OMP_WORKTREE_DIR;
		else process.env.OMP_WORKTREE_DIR = previous;
		for (const socket of sockets) socket.destroy();
		server.close();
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
	"opens another id while the first process owns its checkout",
	() => check("different-id"),
	20_000,
);
