/**
 * A session move publishes its journal at a path another live process may take between the move's checks and its
 * publication. The mover holds the lease of its own id, which says nothing about a peer that claimed a different
 * session at the destination: only the publication itself can keep that peer's journal, by refusing a name that is
 * taken. Both directions are tested, because a rollback publishes at the old path the same way.
 *
 * The peer runs in another process and keeps its claim while the move publishes, so nothing here depends on this
 * process's own bookkeeping. The hooks wrap both primitives a move may publish with — the hard link it uses now and
 * the rename a storage without one would use — so the row measures the guarantee, not the syscall.
 */
import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";

const storageModule = new URL("../../src/session/session-storage.ts", import.meta.url).href;
const publish = `
import { FileSessionStorage, tryAcquireSessionLease } from ${JSON.stringify(storageModule)};
const [mover, destination, body] = process.argv.slice(-3);
const moverLease = tryAcquireSessionLease(mover);
if (moverLease) { moverLease.release(); throw new Error("mover did not hold its ID lease"); }
const storage = new FileSessionStorage();
const release = storage.claimSession(JSON.parse(body).id, destination, { writer: true });
if (!release) throw new Error("different session could not claim the vacant destination");
await storage.writeTextAtomic(destination, body, { expectedSize: null, spendCost: 7 });
console.log("published and still holding lease");
await new Response(Bun.stdin.stream()).text();
release();
`;

it.each(["forward move", "internal rollback"] as const)(
	"preserves a peer's leased journal published at the same-device %s target after the checks",
	async mode => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-move-no-replace-"));
		let stopPeer: (() => Promise<number>) | undefined;
		const storage = new FileSessionStorage();
		const session = SessionManager.create(root, path.join(root, "source"), storage, { suppressBreadcrumb: true });
		try {
			await session.ensureOnDisk();
			const source = session.getSessionFile()!;
			const dir = path.join(root, "destination");
			const destination = path.join(dir, path.basename(source));
			const rollback = mode === "internal rollback";
			const fromPath = rollback ? destination : source;
			const toPath = rollback ? source : destination;
			const header = JSON.parse(
				fs
					.readFileSync(source, "utf8")
					.split("\n")
					.find(line => line.includes('"type":"session"'))!,
			);
			const body = `${JSON.stringify({ ...header, id: crypto.randomUUID() })}\n`;
			const artifacts = source.slice(0, -6);
			if (rollback) fs.mkdirSync(artifacts);
			const rename = fs.promises.rename.bind(fs.promises);
			const link = fs.promises.link.bind(fs.promises);
			let landed = false;
			// The peer takes the destination between the move's last check and its publication.
			const peerPublishes = async (from: fs.PathLike, to: fs.PathLike): Promise<void> => {
				if (landed || String(from) !== fromPath || String(to) !== toPath) return;
				const peer = Bun.spawn([process.execPath, "-e", publish, session.getSessionId(), toPath, body], {
					stdin: "pipe",
					stdout: "pipe",
					stderr: "inherit",
				});
				stopPeer = () => {
					peer.stdin.end();
					return peer.exited;
				};
				const reader = peer.stdout.getReader();
				try {
					const result = await reader.read();
					expect(new TextDecoder().decode(result.value).trim()).toBe("published and still holding lease");
				} finally {
					reader.releaseLock();
				}
				expect(fs.readFileSync(toPath, "utf8")).toBe(body);
				expect((await storage.readSpend([toPath])).get(toPath)).toBe(7);
				landed = true;
			};
			const renameHook = spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
				if (rollback && String(from) === artifacts) {
					throw Object.assign(new Error("trigger rollback"), { code: "EACCES" });
				}
				await peerPublishes(from, to);
				await rename(from, to);
			});
			const linkHook = spyOn(fs.promises, "link").mockImplementation(async (from, to) => {
				await peerPublishes(from, to);
				await link(from, to);
			});
			let outcome = "accepted";
			try {
				await session.moveTo(path.join(root, "cwd-b"), dir);
			} catch (error) {
				outcome = String(error);
			} finally {
				renameHook.mockRestore();
				linkHook.mockRestore();
			}
			expect(landed).toBe(true);
			const saved = fs.readFileSync(toPath, "utf8");
			expect({
				peerBytesKept: saved === body,
				originalPathKept: fs.existsSync(fromPath),
				moveRejected: outcome !== "accepted",
			}).toEqual({ peerBytesKept: true, originalPathKept: true, moveRejected: true });
		} finally {
			await stopPeer?.();
			await session.close();
			fs.rmSync(root, { recursive: true, force: true });
		}
	},
	30_000,
);
