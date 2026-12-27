/**
 * Every path that moves a journal into place publishes it without replacing what is there, and leaves no lock of its
 * own behind at the destination. Three readings of that rule: the subagent transcript tree's move and its restore,
 * and a journal move that meets the empty marker of a publication in flight.
 */
import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { moveTranscriptTree, restoreTranscripts } from "@oh-my-pi/pi-coding-agent/session/session-transcript-tree";

it("leaves no publish gate at either transcript destination", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-transcript-gate-"));
	try {
		const fromDir = path.join(root, "from");
		const toDir = path.join(root, "to");
		const from = path.join(fromDir, "worker.jsonl");
		const to = path.join(toDir, "worker.jsonl");
		fs.mkdirSync(fromDir);
		fs.writeFileSync(from, "source transcript\n");
		const storage = new FileSessionStorage();
		const placements = await moveTranscriptTree(storage, fromDir, toDir);
		expect(placements).toMatchObject([{ from, to }]);
		expect(fs.readdirSync(toDir).sort()).toEqual(["worker.jsonl"]);
		await restoreTranscripts(storage, placements);
		expect(fs.readdirSync(fromDir).sort()).toEqual(["worker.jsonl"]);
		expect(fs.readdirSync(toDir)).toEqual([]);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

it("carries a moved journal's spend summary to the path it lands at, and back", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-move-spend-"));
	try {
		const fromDir = path.join(root, "from");
		const toDir = path.join(root, "to");
		const from = path.join(fromDir, "worker.jsonl");
		const to = path.join(toDir, "worker.jsonl");
		const storage = new FileSessionStorage();
		await storage.writeTextAtomic(from, '{"type":"session","id":"worker"}\n', { spendCost: 2.5 });
		expect((await storage.readSpend([from])).get(from)).toBe(2.5);
		const placements = await moveTranscriptTree(storage, fromDir, toDir);
		expect((await storage.readSpend([to])).get(to)).toBe(2.5);
		await restoreTranscripts(storage, placements);
		expect((await storage.readSpend([from])).get(from)).toBe(2.5);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

it("does not overwrite a peer transcript published after the artifact move's last absence check", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-transcript-race-"));
	try {
		const fromDir = path.join(root, "from");
		const toDir = path.join(root, "to");
		const from = path.join(fromDir, "worker.jsonl");
		const to = path.join(toDir, "worker.jsonl");
		fs.mkdirSync(fromDir);
		fs.writeFileSync(from, "source transcript\n");
		const storage = new FileSessionStorage();
		const peer = new FileSessionStorage();
		const link = fs.promises.link.bind(fs.promises);
		const rename = storage.rename.bind(storage);
		let landed = false;
		// The peer takes the destination between the move's absence check and its publication, through whichever
		// primitive the move publishes with.
		const peerPublishes = async (destination: string): Promise<void> => {
			if (landed || destination !== to) return;
			expect(fs.existsSync(to)).toBe(false);
			await peer.writeTextAtomic(to, "peer transcript\n", { expectedSize: null });
			expect(fs.readFileSync(to, "utf8")).toBe("peer transcript\n");
			landed = true;
		};
		const linkHook = spyOn(fs.promises, "link").mockImplementation(async (source, destination) => {
			await peerPublishes(String(destination));
			await link(source, destination);
		});
		const renameHook = spyOn(storage, "rename").mockImplementation(async (source, destination) => {
			await peerPublishes(destination);
			await rename(source, destination);
		});
		try {
			await moveTranscriptTree(storage, fromDir, toDir);
		} finally {
			linkHook.mockRestore();
			renameHook.mockRestore();
		}
		expect(landed).toBe(true);
		expect(fs.readFileSync(to, "utf8")).toBe("peer transcript\n");
		expect(fs.readFileSync(from, "utf8")).toBe("source transcript\n");
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

it("refuses a journal move onto the empty marker of a publication in flight, and keeps the moved journal", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-marker-move-retry-"));
	try {
		const source = path.join(root, "source.jsonl");
		const moveFrom = path.join(root, "move.jsonl");
		const target = path.join(root, "target.jsonl");
		const moved = `${JSON.stringify({ type: "session", id: crypto.randomUUID(), cwd: root, version: 3 })}\n`;
		const recovery = '{"type":"message","id":"recovery"}\n';
		const storage = new FileSessionStorage();
		await storage.writeTextAtomic(source, recovery);
		await storage.writeTextAtomic(moveFrom, moved, { spendCost: 7 });
		await storage.writeTextAtomic(target, "");
		const module = new URL("../../src/session/session-storage.ts", import.meta.url).href;
		const mover = `
			import { FileSessionStorage, SessionLockError } from ${JSON.stringify(module)};
			const [from, to, id] = process.argv.slice(-3);
			const storage = new FileSessionStorage();
			const release = storage.claimSession(id, from, { writer: true });
			if (!release) throw new Error("mover could not claim its session");
			try {
				if (storage.moveJournalNoReplace) await storage.moveJournalNoReplace(from, to);
				else if (storage.moveClaimedJournal) await storage.moveClaimedJournal(from, to);
				else await storage.rename(from, to);
				console.log("published");
			} catch (error) {
				if (error?.code !== "EEXIST" && !(error instanceof SessionLockError)) throw error;
				console.log("blocked");
			} finally {
				release();
			}
		`;
		let outcome: string | undefined;
		const rename = storage.renameSync.bind(storage);
		const hook = spyOn(storage, "renameSync").mockImplementation((from, to) => {
			if (to === target) {
				expect(fs.existsSync(path.join(root, ".target.jsonl.lock"))).toBe(true);
				expect(fs.readFileSync(target, "utf8")).toBe("");
				const child = Bun.spawnSync({
					cmd: [process.execPath, "-e", mover, moveFrom, target, JSON.parse(moved).id],
					timeout: 10_000,
				});
				if (child.exitCode !== 0) throw new Error(child.stderr.toString());
				outcome = child.stdout.toString().trim();
				if (outcome === "published") expect(fs.readFileSync(target, "utf8")).toBe(moved);
			}
			rename(from, to);
		});
		try {
			expect(await storage.copyIntoEmptyJournal(source, target)).toBe(true);
		} finally {
			hook.mockRestore();
		}
		expect({
			outcome,
			moverJournalSurvives: fs.existsSync(moveFrom) || fs.readFileSync(target, "utf8") === moved,
		}).toEqual({ outcome: "blocked", moverJournalSurvives: true });
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}, 30_000);
