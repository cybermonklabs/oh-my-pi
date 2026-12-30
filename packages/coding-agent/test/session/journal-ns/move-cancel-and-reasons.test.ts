/**
 * What a refused move says, and what its cancellation leaves (design M.2-3, D.9, G).
 *
 * - Every diagnostic names each write that failed with its I/O code and message, also a write inside the move's
 *   cancellation, its `source-active` and retained marks, and a refusal another step wraps (a publication's settle,
 *   a retirement's cancel and settle).
 * - A cancellation write that renamed before its flush failed is told apart from one that did not take effect: the
 *   first is installed with its durability not confirmed, the second leaves the move's intent, and the refusal says
 *   which. A record the cancellation cannot read keeps any intent of the move, and the refusal says so.
 * - A destination publication that never settled is withdrawn when the move cancels: the name is free, both
 *   directories read idle, and the same move can be retried.
 * - A replay of a committed move that is refused gives the true reason: the journal grew after its installation, or
 *   the slot holds no move record.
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
	type NsRefusal,
	type PublishReceipt,
	probeLiveEntries,
	publishAbsent,
	recoverPublishReceipt,
	releaseStage,
	releaseWriter,
	resolveDirectory,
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
function fault(code: string, message: string) {
	return Object.assign(new Error(message), { code });
}

function eio() {
	return fault("EIO", "the fixture's write failed");
}

/** The decision record file of the journal `file`. */
function decisionOf(file: string): string {
	return decisionRecordOf(path.dirname(file), mutableFamily(file).slotKey).file;
}

/** A decision record's disposition and move phase, read from disk. */
function phaseOf(file: string): string {
	const record = JSON.parse(fs.readFileSync(file, "utf8")) as { disposition?: string; move?: { phase?: string } };
	return `${record.disposition}/${record.move?.phase ?? "no move"}`;
}

/** `dir` as `probeLiveEntries` reads it: `idle`, or each live entry's name and why; the leases of `exclude` are not live. */
function liveness(dir: string, exclude: readonly WriterBinding[] = []): string {
	const directory = ok(resolveDirectory(dir, "read"));
	const probed = tryWithGates([directory], gates => probeLiveEntries(gates, directory.path, exclude));
	if (isRefusal(probed)) return `UNKNOWN ${probed.kind}`;
	if (probed.kind === "idle") return "idle";
	return `live ${probed.entries.map(entry => `${path.basename(entry.path)}:${entry.why}`).join(",")}`;
}

/** A replay's answer: the refusal's kind and reason, or `receipt`. */
function replayRead(value: PublishReceipt | NsRefusal): string {
	return isRefusal(value) ? `${value.kind}: ${"reason" in value ? value.reason : ""}` : "receipt";
}

/** The staged decision record a rename is about to install. */
function stagedRecord(from: fs.PathLike): {
	disposition?: string;
	intent?: unknown;
	move?: { role?: string; phase?: string; retained?: boolean };
} {
	return JSON.parse(fs.readFileSync(from, "utf8"));
}

/** A published journal at `a.jsonl` with an owner binding, and a second domain to move it into (`b.jsonl`). */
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

function release(moved: MoveSettlement, writer: WriterBinding): void {
	if (moved.binding !== "unresolved" && moved.binding !== writer) releaseWriter(moved.binding);
}

const CANCELLATION_ENDS = {
	"clears (control)": { faults: [1, 0], sourceRecord: "active/no move", sourceDir: "idle", note: undefined },
	"rename refused": {
		faults: [1, 1],
		sourceRecord: "active/prepared",
		sourceDir: "live a.jsonl:pending-intent",
		note: /^the move's intent stays on .*a\.jsonl: its cancellation did not take effect \(io at .*: ENOSPC clear rename failed\)$/,
	},
	"flush refused": {
		faults: [1, 1],
		sourceRecord: "active/no move",
		sourceDir: "idle",
		note: /^the move's cancellation is installed on .*a\.jsonl, but its durability is not confirmed \(io at .*: ENOSPC clear flush failed\): flush .* again$/,
	},
} as const;

for (const [cleanup, end] of Object.entries(CANCELLATION_ENDS)) {
	it(`a refused prepared flush whose cancellation ${cleanup} names both errors and what the cancellation left`, async () => {
		await moveFixture(async ({ source, destination, writer, held, initial }) => {
			const sourceDecision = decisionOf(source);
			const sourceDecisions = path.resolve(path.dirname(sourceDecision));
			const realRename = fs.renameSync.bind(fs);
			const realFlush = domainModule.fsyncDirectory;
			let renamed: "prepared" | "clear" | undefined;
			let prepareFaults = 0;
			let cleanupFaults = 0;
			// The source's prepared record renames and its flush fails; then the cancellation's clearing write on that
			// record fails at its rename, or renames and fails at its flush.
			const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => {
				if (to.toString() === sourceDecision) {
					const staged = stagedRecord(from);
					if (staged.move?.phase === "prepared") renamed = "prepared";
					else if (prepareFaults === 1 && staged.move === undefined) {
						if (cleanup === "rename refused") {
							cleanupFaults++;
							throw fault("ENOSPC", "clear rename failed");
						}
						renamed = "clear";
					}
				}
				return realRename(from, to);
			});
			const sync = spyOn(domainModule, "fsyncDirectory").mockImplementation(dir => {
				if (path.resolve(dir) === sourceDecisions) {
					if (renamed === "prepared" && prepareFaults === 0) {
						prepareFaults++;
						throw fault("EIO", "prepare flush failed");
					}
					if (renamed === "clear" && cleanup === "flush refused" && cleanupFaults === 0) {
						cleanupFaults++;
						throw fault("ENOSPC", "clear flush failed");
					}
				}
				realFlush(dir);
			});
			let moved: MoveSettlement;
			try {
				moved = await moveOwnedNoReplace({ writer, reservation: held, destination, drainAtSource: async () => {} });
			} finally {
				sync.mockRestore();
				rename.mockRestore();
			}
			const appended = isRefusal(appendOwned(writer, line(2))) ? "refused" : "appended";
			releaseWriter(writer);
			const [first, ...notes] = moved.diagnostics;
			expect({
				faults: [prepareFaults, cleanupFaults],
				disposition: moved.disposition,
				appended,
				destination: fs.existsSync(destination),
				sourceRecord: phaseOf(sourceDecision),
				sourceDir: liveness(path.dirname(source)),
				// The refusal: the prepared flush's error, with its code and message.
				first: first?.endsWith(": EIO prepare flush failed"),
				// What the cancellation left, with its own error: nothing to say when it cleared.
				notes: notes.length,
				note: end.note === undefined || end.note.test(notes[0] ?? ""),
			}).toEqual({
				faults: [...end.faults],
				disposition: "refused",
				appended: "appended",
				destination: false,
				sourceRecord: end.sourceRecord,
				sourceDir: end.sourceDir,
				first: true,
				notes: end.note === undefined ? 0 : 1,
				note: true,
			});
			expect(fs.readFileSync(source, "utf8")).toBe(initial + line(2).toString());
		});
	});
}

it("a cancellation that cannot read the source record back says any intent of the move stays there", async () => {
	await moveFixture(async ({ source, destination, writer, held }) => {
		const sourceDecision = decisionOf(source);
		const sourceDecisions = path.resolve(path.dirname(sourceDecision));
		const realRename = fs.renameSync.bind(fs);
		const realFlush = domainModule.fsyncDirectory;
		const realRead = fs.readFileSync.bind(fs);
		let installed = false;
		let flushFaults = 0;
		let readFaults = 0;
		const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => {
			if (!installed && to.toString() === sourceDecision && stagedRecord(from).move?.phase === "prepared") {
				installed = true;
			}
			return realRename(from, to);
		});
		const sync = spyOn(domainModule, "fsyncDirectory").mockImplementation(dir => {
			if (installed && flushFaults === 0 && path.resolve(dir) === sourceDecisions) {
				flushFaults++;
				throw eio();
			}
			realFlush(dir);
		});
		// The cancellation's read of the source record, the first read of it after the failed flush, fails once.
		const read = spyOn(fs, "readFileSync").mockImplementation(((file: fs.PathOrFileDescriptor, options?: unknown) => {
			if (flushFaults === 1 && readFaults === 0 && file.toString() === sourceDecision) {
				readFaults++;
				throw eio();
			}
			return realRead(file, options as BufferEncoding);
		}) as typeof fs.readFileSync);
		let moved: MoveSettlement;
		try {
			moved = await moveOwnedNoReplace({ writer, reservation: held, destination, drainAtSource: async () => {} });
		} finally {
			read.mockRestore();
			sync.mockRestore();
			rename.mockRestore();
		}
		const appended = isRefusal(appendOwned(writer, line(2))) ? "refused" : "appended";
		releaseWriter(writer);
		const notes = moved.diagnostics.slice(1);
		expect({
			faults: [flushFaults, readFaults],
			disposition: moved.disposition,
			appended,
			sourceRecord: phaseOf(sourceDecision),
			sourceDir: liveness(path.dirname(source)),
			notes: notes.length,
			stays: /^any intent of this move stays on .*a\.jsonl: its cancellation could not read the record \(.*: the decision record of slot .* is unreadable \(EIO\)\)$/.test(
				notes[0] ?? "",
			),
		}).toEqual({
			faults: [1, 1],
			disposition: "refused",
			appended: "appended",
			sourceRecord: "active/prepared",
			sourceDir: "live a.jsonl:pending-intent",
			notes: 1,
			stays: true,
		});
	});
});

/**
 * A move whose destination publication cannot settle: the rename of the destination's read-only snapshot record
 * fails, so `publishMoveStage` refuses with the record still `create-pending` and the move's copy at the name.
 */
async function unsettledMove(destination: string, run: () => Promise<MoveSettlement>) {
	const destinationDecisions = path.resolve(path.dirname(destination), ".omp-ns", "decisions");
	const realRename = fs.renameSync.bind(fs);
	let faults = 0;
	const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => {
		if (faults === 0 && path.resolve(path.dirname(to.toString())) === destinationDecisions) {
			const staged = stagedRecord(from);
			if (
				staged.disposition === "read-only" &&
				staged.move?.role === "destination" &&
				staged.move.phase === "prepared"
			) {
				faults++;
				throw fault("ENOSPC", "snapshot settle failed");
			}
		}
		return realRename(from, to);
	});
	try {
		return { moved: await run(), faults };
	} finally {
		rename.mockRestore();
	}
}

it("a refused snapshot settlement names its error inside the move's refusal", async () => {
	await moveFixture(async ({ destination, writer, held }) => {
		const { moved, faults } = await unsettledMove(destination, () =>
			moveOwnedNoReplace({ writer, reservation: held, destination, drainAtSource: async () => {} }),
		);
		expect({
			faults,
			disposition: moved.disposition,
			settle:
				/^needs-recovery at .*b\.jsonl: the publication is not settled \(io at .*: ENOSPC snapshot settle failed\)$/.test(
					moved.diagnostics[0] ?? "",
				),
		}).toEqual({ faults: 1, disposition: "refused", settle: true });
	});
});

it("a destination copy that never settled is withdrawn: the name is free, both directories idle, and the move retries", async () => {
	await moveFixture(async ({ source, destination, id, writer, held, initial }) => {
		const { moved, faults } = await unsettledMove(destination, () =>
			moveOwnedNoReplace({ writer, reservation: held, destination, drainAtSource: async () => {} }),
		);
		const withdrawn = moved.diagnostics.some(said =>
			/^the move's unsettled copy at .*b\.jsonl is withdrawn: the name is free$/.test(said),
		);
		const state = {
			faults,
			disposition: moved.disposition,
			withdrawn,
			name: fs.existsSync(destination),
			destinationRecord: phaseOf(decisionOf(destination)),
			sourceRecord: phaseOf(decisionOf(source)),
			destinationDir: liveness(path.dirname(destination)),
			// The source is idle apart from the lease of its own writer, which is still bound.
			sourceDir: liveness(path.dirname(source), [writer]),
			replay: replayRead(
				await recoverPublishReceipt(mutableFamily(destination), {
					kind: "journal",
					sessionId: id,
					move: moved.moveId,
				}),
			),
			oldWriter: isRefusal(appendOwned(writer, line(2))) ? "refused" : "appended",
		};
		// The same move again, from the writable source: it moves, and the moved journal writes and can be selected.
		const retried = await moveOwnedNoReplace({
			writer,
			reservation: held,
			destination,
			drainAtSource: async () => {},
		});
		let wrote = "unresolved";
		if (retried.binding !== "unresolved") {
			wrote = isRefusal(appendOwned(retried.binding, line(3))) ? "refused" : "appended";
			releaseWriter(retried.binding);
		}
		const after = [liveness(path.dirname(destination)), liveness(path.dirname(source))];
		const selected = await selectForDelete(destination, id);
		expect({
			...state,
			retry: retried.disposition,
			wrote,
			after,
			selected: isRefusal(selected) ? `${selected.kind}` : "selected",
		}).toEqual({
			faults: 1,
			disposition: "refused",
			withdrawn: true,
			name: false,
			destinationRecord: "vacant/no move",
			sourceRecord: "active/no move",
			destinationDir: "idle",
			sourceDir: "idle",
			replay: "changed: no publication is installed at this name",
			oldWriter: "appended",
			retry: "moved",
			wrote: "appended",
			selected: "selected",
			after: ["idle", "idle"],
		});
		expect(fs.readFileSync(destination, "utf8")).toBe(initial + line(2).toString() + line(3).toString());
	});
});

for (const step of ["cancel", "settle"] as const) {
	it(
		step === "cancel"
			? "a source retirement whose unlink and cancellation both fail names both errors"
			: "a source retirement whose settle write fails names its error",
		async () => {
			await moveFixture(async ({ source, destination, writer, held }) => {
				const sourceDecision = decisionOf(source);
				const realRename = fs.renameSync.bind(fs);
				let armed = step === "settle";
				let faults = 0;
				if (step === "cancel") {
					__setJournalNsHooksForTests({
						retireUnlink: target => {
							if (target === source) {
								armed = true;
								throw fault("EPERM", "the fixture's unlink was denied");
							}
						},
					});
				}
				// cancel: the first write on the source record after the denied unlink (the retirement's cancellation);
				// settle: the write that settles the retirement `retired`.
				const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => {
					if (armed && faults === 0 && to.toString() === sourceDecision) {
						if (step === "cancel" || stagedRecord(from).disposition === "retired") {
							faults++;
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
					});
				} finally {
					rename.mockRestore();
					__setJournalNsHooksForTests(undefined);
				}
				release(moved, writer);
				const said = moved.diagnostics.join(" | ");
				const named =
					step === "cancel"
						? /the source was not retired \(needs-recovery at .*a\.jsonl: the failed retirement was not cancelled \(io at .*: EIO the fixture's write failed\) after its unlink failed \(io at .*a\.jsonl: EPERM the fixture's unlink was denied\)\)/
						: /the source was not retired \(needs-recovery at .*a\.jsonl: the retirement is not settled \(io at .*: EIO the fixture's write failed\)\)/;
				expect({ faults, disposition: moved.disposition, named: named.test(said) }).toEqual({
					faults: 1,
					disposition: "moved-source-retained",
					named: true,
				});
			});
		},
	);
}

it("a refused settle of a journal publication names its error", async () => {
	const scratch = tmpDomain();
	const file = path.join(scratch.dir, "p.jsonl");
	const id = crypto.randomUUID();
	const held = reserved(id);
	const target = mutableFamily(file);
	const stage = sealedStage(target, sessionHeader(id));
	const decisions = path.resolve(scratch.dir, ".omp-ns", "decisions");
	const realRename = fs.renameSync.bind(fs);
	let faults = 0;
	// The write that settles the publication `active`, after its create intent and the kernel publication.
	const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => {
		if (faults === 0 && path.resolve(path.dirname(to.toString())) === decisions) {
			const staged = stagedRecord(from);
			if (staged.disposition === "active" && staged.intent === undefined) {
				faults++;
				throw eio();
			}
		}
		return realRename(from, to);
	});
	try {
		const published = tryWithGates([target], gates =>
			publishAbsent(gates, target, stage, { kind: "journal", reason: "create", sessionId: id, reservation: held }),
		);
		expect({
			faults,
			kind: isRefusal(published) ? published.kind : "receipt",
			named:
				isRefusal(published) &&
				"reason" in published &&
				/^the publication is not settled \(io at .*: EIO the fixture's write failed\)$/.test(published.reason),
			// No failure after the kernel publication removes the public name.
			name: fs.existsSync(file),
		}).toEqual({ faults: 1, kind: "needs-recovery", named: true, name: true });
	} finally {
		rename.mockRestore();
		releaseStage(stage);
		held.release();
		scratch.remove();
	}
});

it("a committed move's replay after an append says the journal grew after its installation", async () => {
	await moveFixture(async ({ destination, id, writer, held, initial }) => {
		const moved = await moveOwnedNoReplace({ writer, reservation: held, destination, drainAtSource: async () => {} });
		if (moved.disposition !== "moved" || moved.binding === "unresolved" || !moved.destinationReceipt?.incarnation) {
			throw new Error(`UNKNOWN: the move did not commit (${moved.disposition})`);
		}
		const first = moved.destinationReceipt;
		const target = mutableFamily(destination);
		const expectation = {
			kind: "journal",
			sessionId: id,
			installedProof: first.proof,
			incarnation: first.incarnation!,
			move: moved.moveId,
		} as const;
		// Control: right after the commit the replay answers with the receipt.
		const atOnce = replayRead(await recoverPublishReceipt(target, expectation));
		ok(appendOwned(moved.binding, line(2)));
		const afterAppend = replayRead(await recoverPublishReceipt(target, expectation));
		releaseWriter(moved.binding);
		const from = Buffer.byteLength(initial);
		expect({ atOnce, afterAppend }).toEqual({
			atOnce: "receipt",
			afterAppend: `changed: the journal grew after its installation (from ${from} to ${from + line(2).length} bytes)`,
		});
	});
});

it("a committed move's replay after a later refused move from its destination says the slot holds no move record", async () => {
	await moveFixture(async ({ source, destination, id, writer, held }) => {
		const moved = await moveOwnedNoReplace({ writer, reservation: held, destination, drainAtSource: async () => {} });
		if (moved.disposition !== "moved" || moved.binding === "unresolved" || !moved.destinationReceipt?.incarnation) {
			throw new Error(`UNKNOWN: the move did not commit (${moved.disposition})`);
		}
		const first = moved.destinationReceipt;
		const target = mutableFamily(destination);
		const expectation = {
			kind: "journal",
			sessionId: id,
			installedProof: first.proof,
			incarnation: first.incarnation!,
			move: moved.moveId,
		} as const;
		const atOnce = replayRead(await recoverPublishReceipt(target, expectation));
		// A second move from the destination, refused at its drain: it cancels, and its cancellation removes the
		// slot's single move record, which held the first move.
		const second = await moveOwnedNoReplace({
			writer: moved.binding,
			reservation: held,
			destination: path.join(path.dirname(source), "c.jsonl"),
			drainAtSource: async () => {
				throw eio();
			},
		});
		const afterRefusedMove = replayRead(await recoverPublishReceipt(target, expectation));
		const destinationRecord = phaseOf(decisionOf(destination));
		releaseWriter(moved.binding);
		expect({ atOnce, second: second.disposition, destinationRecord, afterRefusedMove }).toEqual({
			atOnce: "receipt",
			second: "refused",
			destinationRecord: "active/no move",
			afterRefusedMove: "changed: the slot holds no move record",
		});
	});
});

it("a refused source-active mark is named with its error: the move's intent stays on that record", async () => {
	await moveFixture(async ({ source, destination, writer, held }) => {
		const sourceDecision = decisionOf(source);
		const decisionDirs = {
			[path.resolve(path.dirname(sourceDecision))]: "source",
			[path.resolve(path.dirname(destination), ".omp-ns", "decisions")]: "destination",
		};
		const realRename = fs.renameSync.bind(fs);
		const fail = ["source:destination-active", "destination:source-active"];
		const fired: string[] = [];
		let armed = false;
		// The commit write fails, so the move ends source-active; then the destination's source-active mark fails.
		const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => {
			const side = decisionDirs[path.resolve(path.dirname(to.toString()))];
			if (armed && side) {
				const staged = stagedRecord(from);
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
		release(moved, writer);
		const destinationRecord = phaseOf(decisionOf(destination));
		expect({
			fired,
			disposition: moved.disposition,
			destinationRecord,
			named: moved.diagnostics.some(said =>
				/^the move's intent stays on .*b\.jsonl: its source-active mark did not take effect \(io at .*: EIO the fixture's write failed\)$/.test(
					said,
				),
			),
		}).toEqual({
			fired: fail,
			disposition: "published-read-only",
			destinationRecord: "read-only/prepared",
			named: true,
		});
	});
});

it("a refused retained mark on the source is named with its error", async () => {
	await moveFixture(async ({ source, destination, writer, held }) => {
		const sourceDecision = decisionOf(source);
		const realRename = fs.renameSync.bind(fs);
		let faults = 0;
		__setJournalNsHooksForTests({
			retireUnlink: target => {
				if (target === source) throw fault("EPERM", "the fixture's unlink was denied");
			},
		});
		// The write that marks the kept source `retained`.
		const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => {
			if (faults === 0 && to.toString() === sourceDecision && stagedRecord(from).move?.retained === true) {
				faults++;
				throw eio();
			}
			return realRename(from, to);
		});
		let moved: MoveSettlement;
		try {
			moved = await moveOwnedNoReplace({ writer, reservation: held, destination, drainAtSource: async () => {} });
		} finally {
			rename.mockRestore();
			__setJournalNsHooksForTests(undefined);
		}
		release(moved, writer);
		expect({
			faults,
			disposition: moved.disposition,
			named: moved.diagnostics.some(said =>
				/^the move's intent stays on .*a\.jsonl: its retained mark did not take effect \(io at .*: EIO the fixture's write failed\)$/.test(
					said,
				),
			),
		}).toEqual({ faults: 1, disposition: "moved-source-retained", named: true });
	});
});
