/**
 * The move's outcome after its commit point, the intent a refused preparation leaves, and what a replayed receipt
 * proves (design M.3, D.9, G).
 *
 * - A decision write renames the complete record and then flushes the directory. After the rename the outcome is the
 *   record on disk, read back, whatever the flush reported: the phases are never put back, and no path ends with no
 *   writable binding and nothing said. A read-back that fails names the outcome unknown, stops the old writer and
 *   leaves the record for the next open.
 * - A refusal after the source's prepared record is installed clears the intent, so the directory reads idle.
 * - Evidence of one incarnation, or of one move, authenticates nothing in a later one at the same name.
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

/** The error a fault injection raises, as the file system raises one. */
function eio() {
	return Object.assign(new Error("the fixture's write returned EIO"), { code: "EIO" });
}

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
