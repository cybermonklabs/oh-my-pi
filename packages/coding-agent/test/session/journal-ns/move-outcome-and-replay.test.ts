/**
 * The move's outcome after its commit point, the intent a refused preparation leaves, and what a replayed receipt
 * proves (design M.3, D.9, G).
 *
 * - A decision write renames the complete record and then flushes the directory. After the rename the outcome is the
 *   record on disk, read back, whatever the flush reported: the phases are never put back, and no path ends with no
 *   writable binding and nothing said. A read-back that fails names the outcome unknown, stops the old writer and
 *   leaves the record for the next open.
 * - A refusal once the source's prepared record may be installed clears the intent, so the directory reads idle: also
 *   when the record renamed and the flush after it failed.
 * - Evidence of one incarnation, or of one move, authenticates nothing in a later one at the same name, and evidence
 *   of a move answers only for its committed destination: a cancelled move's snapshot is refused by name.
 * - The move's diagnostics keep an I/O error's code and message.
 */
import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	appendOwned,
	bindWriter,
	type IdReservation,
	isRefusal,
	type MoveSettlement,
	moveOwnedNoReplace,
	probeLiveEntries,
	publishAbsent,
	recoverPublishReceipt,
	releaseStage,
	releaseWriter,
	resolveBinding,
	resolveDirectory,
	retireOwned,
	selectForDelete,
	tryWithGates,
	type WriterBinding,
} from "../../../src/session/journal-ns";
import * as domainModule from "../../../src/session/journal-ns/domain";
import { __setJournalNsHooksForTests } from "../../../src/session/journal-ns/hooks";
import {
	decisionRecordOf,
	mutableFamily,
	publishJournal,
	reserved,
	sealedStage,
	sessionHeader,
	tmpDomain,
} from "../../helpers/journal-ns";

/** A result the row needs: a refusal fails the row where it happens. */
function ok<T>(value: T): Exclude<T, { kind: string }> {
	if (
		isRefusal(value) ||
		(typeof value === "object" && value !== null && "kind" in value && value.kind === "unknown")
	) {
		throw new Error(`the fixture step refused: ${JSON.stringify(value)}`);
	}
	return value as Exclude<T, { kind: string }>;
}

function line(n: number) {
	return Buffer.from(`${JSON.stringify({ type: "message", n })}\n`);
}

/** The error a fault injection raises, as the file system raises one. Its message does not name its code. */
function eio() {
	return Object.assign(new Error("the fixture's write failed"), { code: "EIO" });
}

/** How a diagnostic names `eio()`: its code, then its message. */
const EIO_SAID = ": EIO the fixture's write failed";

/** A published journal at `a.jsonl` with an owner binding, and a second domain to move it into. */
async function moveFixture(
	run: (value: {
		source: string;
		destination: string;
		id: string;
		initial: string;
		held: IdReservation;
		writer: WriterBinding;
	}) => Promise<void>,
) {
	const scratch = tmpDomain();
	const other = scratch.domain("other");
	const source = path.join(scratch.dir, "a.jsonl");
	const destination = path.join(other.dir, "b.jsonl");
	const id = crypto.randomUUID();
	const initial = sessionHeader(id) + line(1).toString();
	publishJournal(source, id, initial);
	const held = reserved(id);
	const writer = ok(await bindWriter({ path: source, sessionId: id, reservation: held, mode: "owner" }));
	try {
		await run({ source, destination, id, initial, held, writer });
	} finally {
		releaseWriter(writer);
		held.release();
		scratch.remove();
	}
}

for (const phase of ["before-rename", "after-rename"] as const) {
	it(
		phase === "before-rename"
			? "a source decision that never renamed leaves the source writable (control)"
			: "a source decision installed before a failed flush finishes the move, with its durability named",
		async () => {
			await moveFixture(async ({ source, destination, writer, held, initial }) => {
				const sourceDecision = decisionRecordOf(path.dirname(source), mutableFamily(source).slotKey).file;
				const sourceDecisions = path.resolve(path.dirname(sourceDecision));
				const realRename = fs.renameSync.bind(fs);
				const realFlush = domainModule.fsyncDirectory;
				let armed = false;
				let renamed = false;
				let faults = 0;
				// The commit point alone: the source's decision rename, and the flush of its directory that follows it.
				// The flush fails at the module's own seam, which every platform calls (Windows has no directory fsync,
				// so a fault at the OS call would never fire there).
				const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => {
					if (armed && faults === 0 && to.toString() === sourceDecision) {
						if (phase === "before-rename") {
							faults++;
							throw eio();
						}
						realRename(from, to);
						renamed = true;
						return;
					}
					return realRename(from, to);
				});
				const sync = spyOn(domainModule, "fsyncDirectory").mockImplementation(dir => {
					if (renamed && faults === 0 && path.resolve(dir) === sourceDecisions) {
						faults++;
						throw eio();
					}
					realFlush(dir);
				});
				let moved: MoveSettlement;
				try {
					moved = await moveOwnedNoReplace({
						writer,
						reservation: held,
						destination,
						drainAtSource: async () => {},
						hooks: {
							beforeActivate: () => {
								armed = true;
							},
						},
					});
				} finally {
					sync.mockRestore();
					rename.mockRestore();
				}
				try {
					expect({ faults, renamed }).toEqual({ faults: 1, renamed: phase === "after-rename" });
					const left = await resolveBinding(mutableFamily(source));
					const right = await resolveBinding(mutableFamily(destination));
					const writable = Number(left.kind === "active") + Number(right.kind === "active");
					const where = left.kind === "active" ? source : destination;
					const wrote =
						moved.binding === "unresolved"
							? "unresolved"
							: isRefusal(appendOwned(moved.binding, line(2)))
								? "refused"
								: "appended";
					expect({ writable, wrote }).toEqual({ writable: 1, wrote: "appended" });
					expect(fs.readFileSync(where, "utf8")).toBe(initial + line(2).toString());
					if (phase === "before-rename") {
						// Nothing was installed, so the source keeps the authority and the move refuses.
						expect({ at: left.kind, disposition: moved.disposition }).toEqual({
							at: "active",
							disposition: "published-read-only",
						});
					} else {
						// The record on disk is this move's commit point: the move is committed, and the flush that
						// did not confirm it is reported, not hidden and not undone.
						expect({ at: right.kind, disposition: moved.disposition }).toEqual({
							at: "active",
							disposition: "moved",
						});
						expect(moved.diagnostics.join(" | ")).toContain("durability is not confirmed");
						// The diagnostic keeps the failed flush's code and message, not only its kind and path.
						expect(moved.diagnostics.join(" | ")).toContain(EIO_SAID);
					}
				} finally {
					if (moved.binding !== "unresolved" && moved.binding !== writer) releaseWriter(moved.binding);
				}
			});
		},
	);
}

it("a source decision that cannot be read back after a failed flush names the outcome unknown and leaves it to the next open", async () => {
	await moveFixture(async ({ source, destination, id, writer, held, initial }) => {
		const sourceDecision = decisionRecordOf(path.dirname(source), mutableFamily(source).slotKey).file;
		const sourceDecisions = path.resolve(path.dirname(sourceDecision));
		const realFlush = domainModule.fsyncDirectory;
		const realRead = fs.readFileSync.bind(fs);
		let armed = false;
		let flushFaults = 0;
		let readFaults = 0;
		const sync = spyOn(domainModule, "fsyncDirectory").mockImplementation(dir => {
			if (armed && flushFaults === 0 && path.resolve(dir) === sourceDecisions) {
				flushFaults++;
				throw eio();
			}
			realFlush(dir);
		});
		// The read-back that decides the outcome fails once, after the failed flush.
		const read = spyOn(fs, "readFileSync").mockImplementation(((file: fs.PathOrFileDescriptor, options?: unknown) => {
			if (flushFaults === 1 && readFaults === 0 && file.toString() === sourceDecision) {
				readFaults++;
				throw eio();
			}
			return realRead(file, options as BufferEncoding);
		}) as typeof fs.readFileSync);
		let moved: MoveSettlement;
		try {
			moved = await moveOwnedNoReplace({
				writer,
				reservation: held,
				destination,
				drainAtSource: async () => {},
				hooks: {
					beforeActivate: () => {
						armed = true;
					},
				},
			});
		} finally {
			read.mockRestore();
			sync.mockRestore();
		}
		const onDisk = JSON.parse(fs.readFileSync(sourceDecision, "utf8")) as { move?: { phase?: string } };
		const facts = {
			faults: [flushFaults, readFaults],
			disposition: moved.disposition,
			binding: moved.binding === "unresolved" ? "unresolved" : "a binding",
			named: moved.diagnostics.some(said => said.includes("outcome unknown")),
			// Both causes, with their codes: the failed flush and the failed read-back.
			causes: [EIO_SAID, "unreadable (EIO)"].map(cause => moved.diagnostics.join(" | ").includes(cause)),
			oldWriter: writer.state,
			oldAppend: isRefusal(appendOwned(writer, line(2))) ? "refused" : "appended",
			onDisk: onDisk.move?.phase,
		};
		// The next open settles the committed move from the record on disk: it binds the destination and writes there.
		const next = await bindWriter({ path: destination, sessionId: id, reservation: held, mode: "owner" });
		const reopened = isRefusal(next)
			? `refused ${next.kind}`
			: isRefusal(appendOwned(next, line(2)))
				? "refused"
				: "appended";
		if (!isRefusal(next)) releaseWriter(next);
		expect({ ...facts, reopened }).toEqual({
			faults: [1, 1],
			disposition: "needs-recovery",
			binding: "unresolved",
			named: true,
			causes: [true, true],
			oldWriter: "revoked",
			oldAppend: "refused",
			onDisk: "destination-active",
			reopened: "appended",
		});
		expect(fs.readFileSync(destination, "utf8")).toBe(initial + line(2).toString());
	});
});

for (const reservationFails of [false, true]) {
	it(
		reservationFails
			? "a refused destination reservation leaves no move intent on the source directory"
			: "a refused drain leaves no move intent on the source directory (control)",
		async () => {
			await moveFixture(async ({ source, destination, writer, held }) => {
				const decisions = path.join(path.dirname(destination), ".omp-ns", "decisions");
				const realRename = fs.renameSync.bind(fs);
				let refusals = 0;
				const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => {
					if (reservationFails && path.dirname(to.toString()) === decisions) {
						const record = JSON.parse(fs.readFileSync(from, "utf8")) as { move?: { phase?: string } };
						if (record.move?.phase === "prepared") {
							refusals++;
							throw eio();
						}
					}
					return realRename(from, to);
				});
				try {
					const moved = await moveOwnedNoReplace({
						writer,
						destination,
						reservation: held,
						drainAtSource: async () => {
							refusals++;
							throw eio();
						},
					});
					expect({ disposition: moved.disposition, refusals, destination: fs.existsSync(destination) }).toEqual({
						disposition: "refused",
						refusals: 1,
						destination: false,
					});
					// The source is writable again, and its directory holds no intent a later operation waits on.
					ok(appendOwned(writer, line(2)));
					releaseWriter(writer);
					const directory = ok(resolveDirectory(path.dirname(source), "read"));
					expect(tryWithGates([directory], gates => probeLiveEntries(gates, directory.path))).toEqual({
						kind: "idle",
					});
				} finally {
					rename.mockRestore();
				}
			});
		},
	);
}

/** `dir` as `probeLiveEntries` reads it: `idle`, or each live entry's name and why. */
function liveness(dir: string): string {
	const directory = ok(resolveDirectory(dir, "read"));
	const probed = tryWithGates([directory], gates => probeLiveEntries(gates, directory.path));
	if (isRefusal(probed)) return `UNKNOWN ${probed.kind}`;
	if (probed.kind === "idle") return "idle";
	return `live ${probed.entries.map(entry => `${path.basename(entry.path)}:${entry.why}`).join(",")}`;
}

/** A decision record's disposition and move phase, read from disk. */
function phaseOf(file: string): string {
	const record = JSON.parse(fs.readFileSync(file, "utf8")) as { disposition?: string; move?: { phase?: string } };
	return `${record.disposition}/${record.move?.phase ?? "no move"}`;
}

for (const renamed of [false, true]) {
	it(
		renamed
			? "a prepared record that renamed before its flush failed is cleared: the source directory reads idle"
			: "a prepared record whose rename failed leaves nothing to clear (control)",
		async () => {
			await moveFixture(async ({ source, destination, writer, held, initial }) => {
				const sourceDecision = decisionRecordOf(path.dirname(source), mutableFamily(source).slotKey).file;
				const sourceDecisions = path.resolve(path.dirname(sourceDecision));
				const realRename = fs.renameSync.bind(fs);
				const realFlush = domainModule.fsyncDirectory;
				let faults = 0;
				let installed = false;
				// The source's prepared record, the move's first write in the source directory: its rename fails, or it
				// renames and the flush of its directory fails.
				const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => {
					if (faults === 0 && to.toString() === sourceDecision) {
						const staged = JSON.parse(fs.readFileSync(from, "utf8")) as { move?: { phase?: string } };
						if (staged.move?.phase === "prepared") {
							if (!renamed) {
								faults++;
								throw eio();
							}
							realRename(from, to);
							installed = true;
							return;
						}
					}
					return realRename(from, to);
				});
				const sync = spyOn(domainModule, "fsyncDirectory").mockImplementation(dir => {
					if (installed && faults === 0 && path.resolve(dir) === sourceDecisions) {
						faults++;
						throw eio();
					}
					realFlush(dir);
				});
				let moved: MoveSettlement;
				try {
					moved = await moveOwnedNoReplace({
						writer,
						reservation: held,
						destination,
						drainAtSource: async () => {},
					});
				} finally {
					sync.mockRestore();
					rename.mockRestore();
				}
				const appended = isRefusal(appendOwned(writer, line(2))) ? "refused" : "appended";
				releaseWriter(writer);
				expect({
					faults,
					installed,
					disposition: moved.disposition,
					said: moved.diagnostics.map(said => said.startsWith("io at ")),
					appended,
					sourceRecord: phaseOf(sourceDecision),
					destination: fs.existsSync(destination),
					sourceDir: liveness(path.dirname(source)),
					destinationDir: liveness(path.dirname(destination)),
				}).toEqual({
					faults: 1,
					installed: renamed,
					disposition: "refused",
					said: [true],
					appended: "appended",
					sourceRecord: "active/no move",
					destination: false,
					sourceDir: "idle",
					destinationDir: "idle",
				});
				expect(fs.readFileSync(source, "utf8")).toBe(initial + line(2).toString());
				// The refusal keeps the failed flush's code and message.
				if (renamed) expect(moved.diagnostics.join(" | ")).toContain(EIO_SAID);
			});
		},
	);
}

for (const reinstalled of [false, true]) {
	it(
		reinstalled
			? "a move receipt replayed at a later incarnation of the same name is refused"
			: "a move receipt replayed while its own incarnation owns the name is returned (control)",
		async () => {
			await moveFixture(async ({ source, destination, id, held, writer, initial }) => {
				const moved = await moveOwnedNoReplace({
					writer,
					destination,
					reservation: held,
					drainAtSource: async () => {},
				});
				expect(moved.disposition).toBe("moved");
				if (moved.binding === "unresolved" || !moved.destinationReceipt?.incarnation) {
					throw new Error("UNKNOWN: the move reported no destination receipt");
				}
				const first = moved.destinationReceipt;
				releaseWriter(moved.binding);
				const target = mutableFamily(destination);
				if (reinstalled) {
					// The same name, the same bytes, a later incarnation: retire this publication and publish again.
					const selection = ok(await selectForDelete(destination, id));
					const maintenance = ok(
						await bindWriter({ path: destination, sessionId: id, reservation: held, mode: "maintenance" }),
					);
					try {
						ok(tryWithGates([target], gates => retireOwned(gates, maintenance, { kind: "delete", selection })));
					} finally {
						releaseWriter(maintenance);
					}
					const stage = sealedStage(target, initial);
					try {
						const next = ok(
							tryWithGates([target], gates =>
								publishAbsent(gates, target, stage, {
									kind: "journal",
									reason: "create",
									sessionId: id,
									reservation: held,
								}),
							),
						);
						expect(next.incarnation).not.toBe(first.incarnation);
					} finally {
						releaseStage(stage);
					}
				}
				expect({ source: fs.existsSync(source), bytes: fs.readFileSync(destination, "utf8") }).toEqual({
					source: false,
					bytes: initial,
				});
				const replayed = await recoverPublishReceipt(target, {
					kind: "journal",
					sessionId: id,
					installedProof: first.proof,
					incarnation: first.incarnation!,
					move: moved.moveId,
				});
				const read = isRefusal(replayed)
					? `${replayed.kind}: ${"reason" in replayed ? replayed.reason : ""}`
					: replayed.incarnation === first.incarnation
						? "its own incarnation"
						: "a later incarnation";
				expect(read).toBe(reinstalled ? "changed: a later incarnation owns this slot" : "its own incarnation");
			});
		},
	);
}

it("a replay that names another move is refused although the incarnation still owns the name", async () => {
	await moveFixture(async ({ destination, id, held, writer }) => {
		const moved = await moveOwnedNoReplace({
			writer,
			destination,
			reservation: held,
			drainAtSource: async () => {},
		});
		expect(moved.disposition).toBe("moved");
		if (moved.binding === "unresolved" || !moved.destinationReceipt?.incarnation) {
			throw new Error("UNKNOWN: the move reported no destination receipt");
		}
		const first = moved.destinationReceipt;
		releaseWriter(moved.binding);
		const target = mutableFamily(destination);
		const expectation = {
			kind: "journal",
			sessionId: id,
			installedProof: first.proof,
			incarnation: first.incarnation!,
		} as const;
		// Control: this move's own identity reads the receipt.
		expect(await recoverPublishReceipt(target, { ...expectation, move: moved.moveId })).toMatchObject({
			incarnation: first.incarnation,
		});
		expect(await recoverPublishReceipt(target, { ...expectation, move: `${moved.moveId}-other` })).toMatchObject({
			kind: "changed",
			reason: "another operation's move record owns this slot",
		});
		// A recovery that names neither proves the installation alone, as it did before.
		expect(
			await recoverPublishReceipt(target, { kind: "journal", sessionId: id, installedProof: first.proof }),
		).toMatchObject({ incarnation: first.incarnation });
	});
});

/** A replay's answer: the refusal's kind and reason, or `receipt`. */
function replayRead(value: Awaited<ReturnType<typeof recoverPublishReceipt>>): string {
	return isRefusal(value) ? `${value.kind}: ${"reason" in value ? value.reason : ""}` : "receipt";
}

/**
 * How a move ends when decision writes after its publication fail (each named `role:phase` of the record whose rename
 * fails), and what a replay that names the move reads at its destination. The source record is the commit point; the
 * destination's record follows it, so a failed write there leaves the destination `prepared` and the source decides.
 */
const ENDINGS = [
	{
		ending: "cancelled",
		fail: ["source:destination-active"],
		disposition: "published-read-only",
		records: { source: "active/source-active", destination: "read-only/source-active" },
		oldWriter: "appended",
		withMove: "changed: the move was cancelled: the source stayed the writable journal",
	},
	{
		ending: "cancelled, its destination record not marked",
		fail: ["source:destination-active", "destination:source-active"],
		disposition: "published-read-only",
		records: { source: "active/source-active", destination: "read-only/prepared" },
		oldWriter: "appended",
		withMove: "changed: the move was cancelled: the source stayed the writable journal",
	},
	{
		ending: "neither committed nor marked cancelled",
		fail: ["source:destination-active", "destination:source-active", "source:source-active"],
		disposition: "published-read-only",
		records: { source: "active/prepared", destination: "read-only/prepared" },
		oldWriter: "appended",
		withMove: "needs-recovery: the move's records show it neither committed nor cancelled",
	},
	{
		ending: "committed, its destination record not activated (control)",
		fail: ["destination:destination-active"],
		disposition: "needs-recovery",
		records: { source: "read-only/destination-active", destination: "read-only/prepared" },
		oldWriter: "refused",
		withMove: "receipt",
	},
] as const;

for (const row of ENDINGS) {
	it(`a replay that names a move ${row.ending} reads what its records decide`, async () => {
		await moveFixture(async ({ source, destination, id, held, writer }) => {
			const sourceDecision = decisionRecordOf(path.dirname(source), mutableFamily(source).slotKey).file;
			const decisionDirs = {
				[path.resolve(path.dirname(sourceDecision))]: "source",
				[path.resolve(path.dirname(destination), ".omp-ns", "decisions")]: "destination",
			};
			const realRename = fs.renameSync.bind(fs);
			const fail: readonly string[] = row.fail;
			const fired: string[] = [];
			let armed = false;
			const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => {
				const side = decisionDirs[path.resolve(path.dirname(to.toString()))];
				if (armed && side) {
					const staged = JSON.parse(fs.readFileSync(from, "utf8")) as { move?: { role?: string; phase?: string } };
					const write = `${staged.move?.role}:${staged.move?.phase}`;
					if (side === staged.move?.role && fail.includes(write) && !fired.includes(write)) {
						fired.push(write);
						throw eio();
					}
				}
				return realRename(from, to);
			});
			let moved: MoveSettlement;
			try {
				moved = await moveOwnedNoReplace({
					writer,
					reservation: held,
					destination,
					drainAtSource: async () => {},
					hooks: {
						beforeActivate: () => {
							armed = true;
						},
					},
				});
			} finally {
				rename.mockRestore();
			}
			const receipt = moved.destinationReceipt;
			if (!receipt?.incarnation) throw new Error("UNKNOWN: the move reported no destination receipt");
			const destinationDecision = decisionRecordOf(
				path.dirname(destination),
				mutableFamily(destination).slotKey,
			).file;
			const records = { source: phaseOf(sourceDecision), destination: phaseOf(destinationDecision) };
			const target = mutableFamily(destination);
			// The caller's exact evidence: the destination's incarnation and installed bytes, and the move.
			const expectation = {
				kind: "journal",
				sessionId: id,
				installedProof: receipt.proof,
				incarnation: receipt.incarnation,
			} as const;
			const withMove = replayRead(await recoverPublishReceipt(target, { ...expectation, move: moved.moveId }));
			// Control: the installation alone is still this snapshot's, whatever the move's outcome.
			const installationOnly = replayRead(await recoverPublishReceipt(target, expectation));
			const oldWriter = isRefusal(appendOwned(writer, line(2))) ? "refused" : "appended";
			if (moved.binding !== "unresolved" && moved.binding !== writer) releaseWriter(moved.binding);
			expect({ fired, disposition: moved.disposition, records, oldWriter, withMove, installationOnly }).toEqual({
				fired: [...row.fail],
				disposition: row.disposition,
				records: row.records,
				oldWriter: row.oldWriter,
				withMove: row.withMove,
				installationOnly: "receipt",
			});
		});
	});
}

it("a replay that names the move at its retained source is refused: the move's receipt is its destination's", async () => {
	await moveFixture(async ({ source, destination, id, held, writer }) => {
		__setJournalNsHooksForTests({
			retireUnlink: target => {
				if (target === source) throw Object.assign(new Error("the fixture's unlink was denied"), { code: "EPERM" });
			},
		});
		let moved: MoveSettlement;
		try {
			moved = await moveOwnedNoReplace({ writer, reservation: held, destination, drainAtSource: async () => {} });
		} finally {
			__setJournalNsHooksForTests(undefined);
		}
		expect(moved.disposition).toBe("moved-source-retained");
		if (moved.binding === "unresolved" || !moved.destinationReceipt?.incarnation) {
			throw new Error("UNKNOWN: the move reported no destination receipt");
		}
		const first = moved.destinationReceipt;
		releaseWriter(moved.binding);
		const atDestination = replayRead(
			await recoverPublishReceipt(mutableFamily(destination), {
				kind: "journal",
				sessionId: id,
				installedProof: first.proof,
				incarnation: first.incarnation!,
				move: moved.moveId,
			}),
		);
		const atSource = replayRead(
			await recoverPublishReceipt(mutableFamily(source), { kind: "journal", sessionId: id, move: moved.moveId }),
		);
		expect({ atDestination, atSource }).toEqual({
			atDestination: "receipt",
			atSource: "changed: this slot is the move's source, not its destination",
		});
	});
});

/** A move whose decision writes after its publication fail, each named `role:phase` (as {@link ENDINGS} names them). */
async function endedMove(
	source: string,
	destination: string,
	writer: WriterBinding,
	held: IdReservation,
	fail: readonly string[],
): Promise<{ moved: MoveSettlement; fired: string[] }> {
	const sourceDecision = decisionRecordOf(path.dirname(source), mutableFamily(source).slotKey).file;
	const decisionDirs: Record<string, string> = {
		[path.resolve(path.dirname(sourceDecision))]: "source",
		[path.resolve(path.dirname(destination), ".omp-ns", "decisions")]: "destination",
	};
	const realRename = fs.renameSync.bind(fs);
	const fired: string[] = [];
	let armed = false;
	const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => {
		const side = decisionDirs[path.resolve(path.dirname(to.toString()))];
		if (armed && side) {
			const staged = JSON.parse(fs.readFileSync(from, "utf8")) as { move?: { role?: string; phase?: string } };
			const write = `${staged.move?.role}:${staged.move?.phase}`;
			if (side === staged.move?.role && fail.includes(write) && !fired.includes(write)) {
				fired.push(write);
				throw eio();
			}
		}
		return realRename(from, to);
	});
	try {
		const moved = await moveOwnedNoReplace({
			writer,
			reservation: held,
			destination,
			drainAtSource: async () => {},
			hooks: { beforeActivate: () => void (armed = true) },
		});
		return { moved, fired };
	} finally {
		rename.mockRestore();
	}
}

/**
 * Fail reads of the decision record `file` with EIO while `mode` is on: only the reads whose call stack holds the
 * function `frame`, or every read (a control that the answer can name the error at all).
 */
function readFault(file: string, frame: string) {
	const realRead = fs.readFileSync.bind(fs);
	const limit = Error.stackTraceLimit;
	Error.stackTraceLimit = 200;
	const state = { mode: "off" as "off" | "frame" | "all", fired: 0 };
	const spy = spyOn(fs, "readFileSync").mockImplementation(((target: fs.PathOrFileDescriptor, options?: unknown) => {
		if (state.mode !== "off" && path.resolve(target.toString()) === path.resolve(file)) {
			if (state.mode === "all" || (new Error().stack ?? "").includes(frame)) {
				state.fired++;
				throw Object.assign(new Error("the fixture's read failed"), { code: "EIO" });
			}
		}
		return realRead(target, options as BufferEncoding);
	}) as typeof fs.readFileSync);
	return {
		state,
		restore: () => {
			spy.mockRestore();
			Error.stackTraceLimit = limit;
		},
	};
}

/** How a wrapper names a decision record read that `readFault` failed: the record's needs-recovery with the code. */
function unreadable(slotKey: string): string {
	return `the decision record of slot ${slotKey} is unreadable (EIO)`;
}

// The move's outcome on a replay is read from the source record. A source read that fails inside that check is
// needs-recovery naming the read's error; the records were never read, so it says neither "committed" nor "cancelled".
for (const mode of ["off", "frame"] as const) {
	it(
		mode === "frame"
			? "a replay whose source record read fails inside the move's outcome check names the read's error"
			: "control: the same replay with no fault reads that the records decide neither",
		async () => {
			await moveFixture(async ({ source, destination, id, held, writer }) => {
				const neither = ["source:destination-active", "destination:source-active", "source:source-active"];
				const { moved, fired } = await endedMove(source, destination, writer, held, neither);
				const receipt = moved.destinationReceipt;
				if (!receipt?.incarnation) throw new Error("UNKNOWN: the move reported no destination receipt");
				const sourceDecision = decisionRecordOf(path.dirname(source), mutableFamily(source).slotKey).file;
				const fail = readFault(sourceDecision, "moveOutcomeUnderGate");
				fail.state.mode = mode;
				let value: Awaited<ReturnType<typeof recoverPublishReceipt>>;
				try {
					value = await recoverPublishReceipt(mutableFamily(destination), {
						kind: "journal",
						sessionId: id,
						installedProof: receipt.proof,
						incarnation: receipt.incarnation,
						move: moved.moveId,
					});
				} finally {
					fail.restore();
				}
				if (moved.binding !== "unresolved" && moved.binding !== writer) releaseWriter(moved.binding);
				const read = replayRead(value);
				const named =
					read.startsWith(
						"needs-recovery: the move's outcome cannot be read: its source record could not be read (needs-recovery at ",
					) && read.includes(unreadable("a.jsonl"));
				expect({ fired, faults: fail.state.fired, read, named }).toMatchObject({
					fired: neither,
					faults: mode === "frame" ? 1 : 0,
					...(mode === "frame"
						? { named: true }
						: { read: "needs-recovery: the move's records show it neither committed nor cancelled" }),
				});
			});
		},
	);
}

// A committed move whose destination record was not activated is rolled forward by the destination's lookup, which
// reads the source record (the commit point) and then reads the destination record again to settle the tree ledger's
// half. Either read failing is needs-recovery naming its error: never a plain read-only snapshot, never a silent skip.
for (const row of [
	{ name: "control: with no fault the lookup rolls the destination forward to active", frame: "", file: "source" },
	{
		name: "a committed move's destination lookup whose source record read fails names the error",
		frame: "stepMoveDestination",
		file: "source",
	},
	{
		name: "a committed move's destination lookup whose record cannot be read again names the error",
		frame: "afterCommittedMove",
		file: "destination",
	},
] as const) {
	it(row.name, async () => {
		await moveFixture(async ({ source, destination, held, writer }) => {
			const { moved, fired } = await endedMove(source, destination, writer, held, [
				"destination:destination-active",
			]);
			const decisions = {
				source: decisionRecordOf(path.dirname(source), mutableFamily(source).slotKey).file,
				destination: decisionRecordOf(path.dirname(destination), mutableFamily(destination).slotKey).file,
			};
			const before = { source: phaseOf(decisions.source), destination: phaseOf(decisions.destination) };
			const fail = readFault(decisions[row.file], row.frame || "never a frame");
			fail.state.mode = row.frame ? "frame" : "off";
			let value: Awaited<ReturnType<typeof resolveBinding>>;
			try {
				value = await resolveBinding(mutableFamily(destination));
			} finally {
				fail.restore();
			}
			if (moved.binding !== "unresolved" && moved.binding !== writer) releaseWriter(moved.binding);
			const said = isRefusal(value) ? `${value.kind}: ${"reason" in value ? value.reason : ""}` : value.kind;
			const expected = {
				"": { prefix: "active", inner: "" },
				stepMoveDestination: {
					prefix:
						"needs-recovery: the source record of the move that published this snapshot cannot be read (needs-recovery at ",
					inner: unreadable("a.jsonl"),
				},
				afterCommittedMove: {
					prefix:
						"needs-recovery: the record could not be read again to settle a committed move's tree ledger handoff (needs-recovery at ",
					inner: unreadable("b.jsonl"),
				},
			}[row.frame];
			expect({
				fired,
				before,
				faults: fail.state.fired,
				named: said.startsWith(expected.prefix) && said.includes(expected.inner),
				said,
			}).toMatchObject({
				fired: ["destination:destination-active"],
				before: { source: "read-only/destination-active", destination: "read-only/prepared" },
				faults: row.frame ? 1 : 0,
				named: true,
			});
		});
	});
}
