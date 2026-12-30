import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import {
	createStage,
	isRefusal,
	JournalNsUsageError,
	NS_DIR,
	type NsRefusal,
	proofOfBytes,
	publishAbsent,
	reapAbandonedStages,
	releaseStage,
	resolveDirectory,
	resolveFamily,
	type SealedStage,
	type StageHandle,
	sealStage,
	sealStageSync,
	tryWithGates,
} from "../../../src/session/journal-ns";
import { __setJournalNsHooksForTests } from "../../../src/session/journal-ns/hooks";
import { __setJournalNsNativeForTests, defaultJournalNsNative } from "../../../src/session/journal-ns/native";
import { renameNeedsClosedTarget, renameOverSealed, sealedMode } from "../../../src/session/journal-ns/domain";
import { stagePathOf } from "../../../src/session/journal-ns/stage";
import {
	failGatePrimitive,
	mutableFamily,
	reserved,
	sessionHeader,
	spawnNsChild,
	type TmpDomain,
	tmpDomain,
} from "../../helpers/journal-ns";

function stageIn(dir: string): StageHandle {
	const stage = createStage({ dir });
	if (isRefusal(stage)) throw new Error(`no stage in ${dir}: ${JSON.stringify(stage)}`);
	return stage;
}

function sealed(result: SealedStage | NsRefusal): SealedStage {
	if (isRefusal(result)) throw new Error(`not sealed: ${JSON.stringify(result)}`);
	return result;
}

function modeOf(file: string): number {
	return fs.statSync(file).mode & 0o777;
}

/**
 * The mode a host keeps for the POSIX mode `posix`. Windows has one read-only attribute in place of POSIX modes, which
 * Node reports as 0o444 where the owner cannot write and 0o666 where it can.
 */
function hostMode(posix: number): number {
	if (process.platform !== "win32") return posix;
	return (posix & 0o200) === 0 ? 0o444 : 0o666;
}

/** Bytes that span several proof blocks. */
function body(length: number): Uint8Array {
	const bytes = new Uint8Array(length);
	for (let index = 0; index < length; index++) bytes[index] = (index * 31 + 7) % 251;
	return bytes;
}

/** A child that creates a stage in `dir`, prints its path and keeps it until a stdin line arrives. */
const HOLD_STAGE = (dir: string) => `
const stage = nsStage.createStage({ dir: ${JSON.stringify(dir)} });
if (ns.isRefusal(stage)) { say(stage); process.exit(1); }
fs.writeSync(stage.fd, "partial bytes");
say(nsStage.stagePathOf(stage));
await waitLine();
nsStage.releaseStage(stage);`;

describe("journal-ns private stages", () => {
	let scratch: TmpDomain;

	beforeEach(() => {
		scratch = tmpDomain();
	});

	afterEach(() => {
		__setJournalNsHooksForTests(undefined);
		scratch.remove();
	});

	it("a stage is private, exclusive and never a writer target", () => {
		const stage = stageIn(scratch.dir);
		const file = stagePathOf(stage);
		const stageRoot = path.join(scratch.dir, NS_DIR, "stage");
		expect(path.dirname(path.dirname(file))).toBe(stageRoot);
		expect(modeOf(path.dirname(file))).toBe(hostMode(0o700));
		expect(modeOf(file)).toBe(hostMode(0o600));
		// Neither the stage file nor its private directory resolves as a mutable family or container.
		expect(resolveFamily(file, "mutate")).toEqual({ kind: "protected", path: file, entry: "ns-metadata" });
		expect(resolveDirectory(path.dirname(file), "mutate")).toEqual({
			kind: "protected",
			path: path.dirname(file),
			entry: "ns-metadata",
		});
		// A second stage gets its own private directory; the destination directory lists no stage name.
		const other = stageIn(scratch.dir);
		expect(path.dirname(stagePathOf(other))).not.toBe(path.dirname(file));
		expect(fs.readdirSync(scratch.dir)).toEqual([NS_DIR]);
		releaseStage(stage);
		releaseStage(other);
		expect(fs.readdirSync(stageRoot)).toEqual([]);
	});

	it("a stage collision never opens or removes the occupied name", () => {
		const journal = path.join(scratch.dir, "live.jsonl");
		fs.writeFileSync(journal, '{"type":"session","id":"live"}\n');
		const before = fs.readFileSync(journal);
		const stageRoot = path.join(scratch.dir, NS_DIR, "stage");
		// The owner record's name, and then the private directory's name, already hold a link to the live journal.
		const ownerName = path.join(stageRoot, "taken-owner.owner");
		fs.linkSync(journal, ownerName);
		const dirName = path.join(stageRoot, "taken-dir");
		fs.mkdirSync(dirName);
		fs.linkSync(journal, path.join(dirName, "data"));
		const opened: { file: string; exclusive: boolean }[] = [];
		const openSync = fs.openSync;
		const spy = spyOn(fs, "openSync").mockImplementation(((file: fs.PathLike, ...rest: unknown[]) => {
			const flags = rest[0];
			const exclusive = typeof flags === "number" && (flags & fs.constants.O_EXCL) !== 0;
			opened.push({ file: String(file), exclusive });
			return Reflect.apply(openSync, fs, [file, ...rest]);
		}) as typeof fs.openSync);
		try {
			__setJournalNsHooksForTests({ stageId: () => "taken-owner" });
			expect(createStage({ dir: scratch.dir })).toEqual({ kind: "occupied", path: ownerName });
			__setJournalNsHooksForTests({ stageId: () => "taken-dir" });
			expect(createStage({ dir: scratch.dir })).toEqual({ kind: "occupied", path: dirName });
		} finally {
			spy.mockRestore();
		}
		// The only open of an occupied name was the exclusive creation that failed.
		const occupied = [ownerName, path.join(dirName, "data"), journal];
		expect(opened.filter(entry => occupied.includes(entry.file) && !entry.exclusive)).toEqual([]);
		expect(fs.readFileSync(journal)).toEqual(before);
		expect(fs.statSync(journal).nlink).toBe(3);
		expect(fs.existsSync(ownerName)).toBe(true);
		expect(fs.existsSync(path.join(dirName, "data"))).toBe(true);
		// The owner record the second attempt created exclusively was its own, and it is gone.
		expect(fs.existsSync(path.join(stageRoot, "taken-dir.owner"))).toBe(false);
	});

	it("releaseStage takes the handle, not a path", () => {
		const stage = stageIn(scratch.dir);
		const file = stagePathOf(stage);
		expect(() => releaseStage(file as never)).toThrow(JournalNsUsageError);
		expect(() => releaseStage({ ...stage })).toThrow(JournalNsUsageError);
		expect(fs.existsSync(file)).toBe(true);
		releaseStage(stage);
		expect(fs.existsSync(path.dirname(file))).toBe(false);
		expect(fs.existsSync(`${path.dirname(file)}.owner`)).toBe(false);
		releaseStage(stage);
	});

	it("a killed owner's stage is reaped and a live owner's stage is kept", async () => {
		const killed = spawnNsChild(HOLD_STAGE(scratch.dir));
		const alive = spawnNsChild(HOLD_STAGE(scratch.dir));
		const killedStage = (await killed.next()) as string;
		const aliveStage = (await alive.next()) as string;
		await killed.kill();
		const report = await reapAbandonedStages(scratch.dir);
		expect(report).toEqual({
			reaped: [path.dirname(killedStage)],
			kept: [{ path: path.dirname(aliveStage), reason: "its owner is alive" }],
		});
		expect(fs.existsSync(path.dirname(killedStage))).toBe(false);
		expect(fs.existsSync(`${path.dirname(killedStage)}.owner`)).toBe(false);
		expect(fs.readFileSync(aliveStage, "utf8")).toBe("partial bytes");
		alive.send("release");
		expect(await alive.finish()).toBe(0);
	});

	it("an old stage with an unknown owner is kept", async () => {
		const stage = stageIn(scratch.dir);
		const file = stagePathOf(stage);
		const stageDir = path.dirname(file);
		fs.unlinkSync(`${stageDir}.owner`);
		const old = new Date(Date.now() - 365 * 24 * 3600 * 1000);
		fs.utimesSync(file, old, old);
		fs.utimesSync(stageDir, old, old);
		const report = await reapAbandonedStages(scratch.dir);
		expect(report).toEqual({
			reaped: [],
			kept: [{ path: stageDir, reason: "unknown owner: its owner lease record is missing" }],
		});
		expect(fs.existsSync(file)).toBe(true);
		releaseStage(stage);
	});

	it("a directory that cannot be opened for its reap is kept with the open's error", async () => {
		const dir = path.resolve(scratch.dir);
		let faults = 0;
		__setJournalNsNativeForTests({
			openDirectory: target => {
				if (faults === 0 && path.resolve(target) === dir) {
					faults++;
					throw Object.assign(new Error("the fixture's directory open failed"), { code: "EIO" });
				}
				return defaultJournalNsNative.openDirectory(target);
			},
		});
		let report: Awaited<ReturnType<typeof reapAbandonedStages>>;
		try {
			report = await reapAbandonedStages(dir);
		} finally {
			__setJournalNsNativeForTests(undefined);
		}
		expect({ faults, report }).toEqual({
			faults: 1,
			report: {
				reaped: [],
				kept: [
					{ path: dir, reason: `the directory refused: io at ${dir}: EIO the fixture's directory open failed` },
				],
			},
		});
	});

	it("a directory whose gate cannot be taken for its reap is kept with the gate's refusal", async () => {
		const dir = path.resolve(scratch.dir);
		const seam = failGatePrimitive("ENOLCK");
		let report: Awaited<ReturnType<typeof reapAbandonedStages>>;
		try {
			report = await reapAbandonedStages(dir);
		} finally {
			seam.restore();
		}
		expect(report).toEqual({
			reaped: [],
			kept: [{ path: dir, reason: expect.stringMatching(/^the directory refused: unsupported at .*: .*ENOLCK/) }],
		});
	});

	it("mkdir uses the requested mode and no chmod follows", () => {
		const previous = process.umask(0o022);
		const chmodSync = spyOn(fs, "chmodSync");
		const chmod = spyOn(fs, "chmod");
		const chmodAsync = spyOn(fs.promises, "chmod");
		try {
			const stage = stageIn(scratch.dir);
			expect(modeOf(path.dirname(stagePathOf(stage)))).toBe(hostMode(0o700));
			expect(chmodSync).not.toHaveBeenCalled();
			expect(chmod).not.toHaveBeenCalled();
			expect(chmodAsync).not.toHaveBeenCalled();
			releaseStage(stage);
		} finally {
			process.umask(previous);
			chmodSync.mockRestore();
			chmod.mockRestore();
			chmodAsync.mockRestore();
		}
	});

	it("sealStageSync returns the same proof as sealStage for the same bytes", async () => {
		const bytes = body(200_000);
		const viaAsync = stageIn(scratch.dir);
		const viaSync = stageIn(scratch.dir);
		fs.writeSync(viaAsync.fd, bytes);
		fs.writeSync(viaSync.fd, bytes);
		const asyncSeal = sealed(await sealStage(viaAsync));
		const syncSeal = sealed(sealStageSync(viaSync));
		expect(syncSeal.proof).toEqual(asyncSeal.proof);
		expect(syncSeal.proof).toEqual(proofOfBytes(bytes));
		expect(modeOf(stagePathOf(syncSeal))).toBe(hostMode(0o400));
		expect(modeOf(stagePathOf(asyncSeal))).toBe(hostMode(0o400));
		releaseStage(viaAsync);
		releaseStage(viaSync);
	});

	for (const valid of [true, false]) {
		it(
			valid
				? "control: a stage of valid gzip seals with its decoded proof"
				: "a stage that cannot be decoded as gzip is changed naming the decoder's error",
			async () => {
				const plain = Buffer.from(sessionHeader("gz"));
				const stage = stageIn(scratch.dir);
				const file = stagePathOf(stage);
				fs.writeSync(stage.fd, valid ? gzipSync(plain) : plain);
				let result: SealedStage | NsRefusal;
				try {
					result = await sealStage(stage, { decode: "gzip" });
				} finally {
					releaseStage(stage);
				}
				if (valid) {
					expect(sealed(result).decodedProof).toEqual(proofOfBytes(plain));
					return;
				}
				expect(result).toEqual({
					kind: "changed",
					path: file,
					reason: expect.stringMatching(/^the stage could not be decoded as gzip \(io at .*: Z_[A-Z_]+ .+\)$/),
				});
			},
		);
	}

	it("reads the sealed mode its host keeps, and a writable one as changed", () => {
		// A publication checks the sealed stage is still read-only. POSIX hosts keep the exact mode sealing set.
		expect(sealedMode(0o400, "linux")).toBe(true);
		expect(sealedMode(0o444, "linux")).toBe(false);
		expect(sealedMode(0o600, "linux")).toBe(false);
		// Windows has one read-only attribute, so a sealed file reads back 0o444 and a writable one 0o666.
		expect(sealedMode(0o444, "win32")).toBe(true);
		expect(sealedMode(0o400, "win32")).toBe(true);
		expect(sealedMode(0o666, "win32")).toBe(false);
		expect(sealedMode(0o644, "win32")).toBe(false);
		// The stage this host sealed answers to its own rule.
		const stage = stageIn(scratch.dir);
		fs.writeSync(stage.fd, Buffer.from("{}\n"));
		const seal = sealed(sealStageSync(stage));
		expect(sealedMode(modeOf(stagePathOf(seal)))).toBe(true);
		releaseStage(seal);
	});

	it("replaces a sealed name, clearing its seal where the host keeps a read-only attribute", () => {
		const to = path.join(scratch.root, "sealed");
		const fresh = (text: string): string => {
			const from = path.join(scratch.root, `fresh-${randomUUID()}`);
			fs.writeFileSync(from, text);
			return from;
		};
		fs.writeFileSync(to, "first\n");
		fs.chmodSync(to, 0o400);
		const chmodSync = spyOn(fs, "chmodSync");
		try {
			// A POSIX host renames over a read-only name: the directory's own rights govern the rename. The subcase
			// runs the host's own rename, so it runs only where the host keeps POSIX modes; Windows refuses that
			// rename with EPERM, which is the rule the next subcase states.
			if (process.platform !== "win32") {
				renameOverSealed(fresh("second\n"), to, "linux");
				expect(chmodSync).not.toHaveBeenCalled();
				expect(fs.readFileSync(to, "utf8")).toBe("second\n");
			}
			// Windows refuses that rename, so the destination's seal is cleared first.
			fs.chmodSync(to, 0o400);
			chmodSync.mockClear();
			renameOverSealed(fresh("third\n"), to, "win32");
			expect(chmodSync.mock.calls).toEqual([[to, 0o600]]);
			expect(fs.readFileSync(to, "utf8")).toBe("third\n");
			// A rename that does not happen leaves the destination sealed.
			fs.chmodSync(to, 0o400);
			chmodSync.mockClear();
			expect(() => renameOverSealed(path.join(scratch.root, "absent"), to, "win32")).toThrow();
			expect(modeOf(to)).toBe(hostMode(0o400));
		} finally {
			chmodSync.mockRestore();
			fs.chmodSync(to, 0o600);
			fs.rmSync(to, { force: true });
		}
	});

	it("knows which host refuses a rename onto a name a process still holds open", () => {
		// Windows keeps a name claimed by every open descriptor, so a replacement closes its own first; a POSIX host
		// replaces the name and leaves each open descriptor on the file it was opened at.
		expect(renameNeedsClosedTarget("win32")).toBe(true);
		expect(renameNeedsClosedTarget("linux")).toBe(false);
		expect(renameNeedsClosedTarget("darwin")).toBe(false);
		// This host answers its own rule: a rename onto a name this process holds open.
		const held = path.join(scratch.root, "held");
		fs.writeFileSync(held, "first\n");
		const fd = fs.openSync(held, "r+");
		try {
			const from = path.join(scratch.root, `fresh-${randomUUID()}`);
			fs.writeFileSync(from, "second\n");
			let refused: string | undefined;
			try {
				fs.renameSync(from, held);
			} catch (error) {
				refused = (error as NodeJS.ErrnoException).code;
			}
			expect(refused !== undefined).toBe(renameNeedsClosedTarget());
			expect(fs.readFileSync(held, "utf8")).toBe(renameNeedsClosedTarget() ? "first\n" : "second\n");
		} finally {
			fs.closeSync(fd);
			fs.rmSync(held, { force: true });
		}
	});

	it("sealStageSync reads its proof from the descriptor", () => {
		const stage = stageIn(scratch.dir);
		const head = Buffer.from('{"type":"session","id":"s"}\n');
		fs.writeSync(stage.fd, head);
		// Bytes another descriptor of the same stage file wrote after the caller's buffer are in the proof.
		const tail = Buffer.from('{"type":"message"}\n');
		const second = fs.openSync(stagePathOf(stage), "r+");
		fs.writeSync(second, tail, 0, tail.length, head.length);
		fs.closeSync(second);
		const result = sealed(sealStageSync(stage));
		expect(result.proof).toEqual(proofOfBytes(Buffer.concat([head, tail])));
		releaseStage(stage);
	});

	it("sealStageSync never awaits", () => {
		const stage = stageIn(scratch.dir);
		fs.writeSync(stage.fd, body(300_000));
		let turned = false;
		// The timer is due before sealing starts (the spin below holds the thread past it): it can fire only if the
		// event loop turns, so it stays unfired exactly when sealing completes inside this one synchronous call.
		setTimeout(() => {
			turned = true;
		}, 0);
		const spinUntil = Bun.nanoseconds() + 20_000_000;
		while (Bun.nanoseconds() < spinUntil) {
			// Spin barrier: block the event loop.
		}
		const result = sealStageSync(stage);
		expect(turned).toBe(false);
		expect(result).not.toBeInstanceOf(Promise);
		expect(sealed(result).proof.length).toBe(300_000);
		expect(modeOf(stagePathOf(stage))).toBe(hostMode(0o400));
		releaseStage(stage);
	});

	it("a stage sealed synchronously publishes through publishAbsent inside tryWithGates in the same synchronous call", () => {
		let turned = false;
		queueMicrotask(() => {
			turned = true;
		});
		const id = randomUUID();
		const bytes = sessionHeader(id);
		const family = mutableFamily(path.join(scratch.dir, "sync.jsonl"));
		const reservation = reserved(id);
		const stage = createStage(family);
		if (isRefusal(stage)) throw new Error(JSON.stringify(stage));
		fs.writeSync(stage.fd, bytes);
		const seal = sealed(sealStageSync(stage));
		const receipt = tryWithGates([family], gates =>
			publishAbsent(gates, family, seal, { kind: "journal", sessionId: id, reservation, reason: "create" }),
		);
		expect(turned).toBe(false);
		expect(receipt).not.toBeInstanceOf(Promise);
		expect(receipt).toMatchObject({ path: family.path, proof: proofOfBytes(Buffer.from(bytes)) });
		releaseStage(seal);
		reservation.release();
		expect(fs.readFileSync(family.path, "utf8")).toBe(bytes);
	});
});
