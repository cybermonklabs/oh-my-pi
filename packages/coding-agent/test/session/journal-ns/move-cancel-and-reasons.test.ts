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
 * - A wrapped refusal is described with every field its kind carries, so the outer reason keeps the inner one's
 *   error, evidence, rerun command or scope.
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
import { describeRefusal } from "../../../src/session/journal-ns/errors";
import { __setJournalNsHooksForTests } from "../../../src/session/journal-ns/hooks";
import { __setJournalNsNativeForTests, defaultJournalNsNative } from "../../../src/session/journal-ns/native";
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
			stays: notes[0],
		}).toEqual({
			faults: [1, 1],
			disposition: "refused",
			appended: "appended",
			sourceRecord: "active/prepared",
			sourceDir: "live a.jsonl:pending-intent",
			notes: 1,
			stays: expect.stringMatching(
				/^any intent of this move stays on .*a\.jsonl: its cancellation could not read the record \(.*: the decision record of slot .* is unreadable \(EIO\)( \(evidence: [^()]*\))?\)$/,
			),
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
			settle: moved.diagnostics[0],
		}).toEqual({
			faults: 1,
			disposition: "refused",
			settle: expect.stringMatching(
				/^needs-recovery at .*b\.jsonl: the publication is not settled \(io at .*: ENOSPC snapshot settle failed\)( \(evidence: [^()]*\))?$/,
			),
		});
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

/**
 * How a refused record write fails in the rows below: `rename` (EIO, it did not take effect: the control, with the
 * reason it always had), `flush` (the flush of `decisions` after its rename fails with ENOSPC: it is installed with its
 * durability not confirmed), or `unread` (its rename fails with EIO and the record's next read fails with EIO too).
 */
const RECORD_FAULTS = ["rename", "flush", "unread"] as const;
type RecordFault = (typeof RECORD_FAULTS)[number];
const FLUSHED = String.raw`\(io at .*decisions.*: ENOSPC the fixture's flush failed\): flush .*decisions again`;
const UNREAD = String.raw`\(io at .*: EIO the fixture's write failed\) and its record could not be read back \(needs-recovery at .*: the decision record of slot .* is unreadable \(EIO\)( \(evidence: [^()]*\))?\)`;

/**
 * Refuse the first write into `decisions` that `targeted(from, to)` picks, as `mode` says, while `body` runs. The
 * count is every fault that fired: 1, or 2 for `unread`.
 */
async function refusedRecordWrite<T>(
	decisions: string,
	targeted: (from: fs.PathLike, to: fs.PathLike) => boolean,
	mode: RecordFault,
	body: () => T | Promise<T>,
): Promise<{ value: T; faults: number }> {
	const realRename = fs.renameSync.bind(fs);
	const realFlush = domainModule.fsyncDirectory;
	const realReadFile = fs.readFileSync.bind(fs);
	const inDecisions = (file: string) => path.resolve(path.dirname(file)) === path.resolve(decisions);
	let faults = 0;
	let fired = false;
	let flushNext = false;
	let readNext: string | undefined;
	const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => {
		if (!fired && inDecisions(to.toString()) && targeted(from, to)) {
			fired = true;
			if (mode === "flush") {
				flushNext = true;
			} else {
				faults++;
				if (mode === "unread") readNext = path.resolve(to.toString());
				throw eio();
			}
		}
		return realRename(from, to);
	});
	const flush = spyOn(domainModule, "fsyncDirectory").mockImplementation(dir => {
		if (flushNext && path.resolve(dir) === path.resolve(decisions)) {
			flushNext = false;
			faults++;
			throw fault("ENOSPC", "the fixture's flush failed");
		}
		realFlush(dir);
	});
	const read = spyOn(fs, "readFileSync").mockImplementation(((where: fs.PathOrFileDescriptor, options?: unknown) => {
		if (readNext !== undefined && path.resolve(where.toString()) === readNext) {
			readNext = undefined;
			faults++;
			throw fault("EIO", "the fixture's read failed");
		}
		return realReadFile(where, options as BufferEncoding);
	}) as typeof fs.readFileSync);
	try {
		return { value: await body(), faults };
	} finally {
		rename.mockRestore();
		flush.mockRestore();
		read.mockRestore();
	}
}

for (const step of ["cancel", "settle"] as const) {
	for (const mode of RECORD_FAULTS) {
		const title = {
			cancel: {
				rename: "a source retirement whose unlink and cancellation both fail names both errors",
				flush: "a source retirement whose cancellation renamed but did not flush says it is cancelled with durability not confirmed",
				unread:
					"a source retirement whose cancelled record cannot be read back says it may not be cancelled, with every error",
			},
			settle: {
				rename: "a source retirement whose settle write fails names its error",
				flush: "a source retirement whose settle renamed but did not flush says it is settled with durability not confirmed",
				unread:
					"a source retirement whose settled record cannot be read back says it may not be settled, with both errors",
			},
		}[step][mode];
		it(title, async () => {
			await moveFixture(async ({ source, destination, writer, held }) => {
				const sourceDecision = decisionOf(source);
				let unlinkDenied = false;
				if (step === "cancel") {
					__setJournalNsHooksForTests({
						retireUnlink: target => {
							if (target === source) {
								unlinkDenied = true;
								throw fault("EPERM", "the fixture's unlink was denied");
							}
						},
					});
				}
				// cancel: the first write on the source record after the denied unlink (the retirement's cancellation);
				// settle: the write that settles the retirement `retired`.
				let moved: MoveSettlement;
				let faults: number;
				try {
					({ value: moved, faults } = await refusedRecordWrite(
						path.dirname(sourceDecision),
						(from, to) =>
							path.resolve(to.toString()) === path.resolve(sourceDecision) &&
							(step === "cancel" ? unlinkDenied : stagedRecord(from).disposition === "retired"),
						mode,
						() => moveOwnedNoReplace({ writer, reservation: held, destination, drainAtSource: async () => {} }),
					));
				} finally {
					__setJournalNsHooksForTests(undefined);
				}
				release(moved, writer);
				const unlinkFailed = String.raw`its unlink failed \(io at .*a\.jsonl: EPERM the fixture's unlink was denied\)`;
				const reason = {
					cancel: {
						rename: String.raw`the failed retirement was not cancelled \(io at .*: EIO the fixture's write failed\) after ${unlinkFailed}`,
						flush: String.raw`the failed retirement is cancelled \(its record at .*decisions.* reads [a-z-]+\), but the cancellation's durability is not confirmed ${FLUSHED}; ${unlinkFailed}`,
						unread: String.raw`the failed retirement may not be cancelled: its cancellation failed ${UNREAD} after ${unlinkFailed}`,
					},
					settle: {
						rename: String.raw`the retirement is not settled \(io at .*: EIO the fixture's write failed\)`,
						flush: String.raw`the retirement is settled \(its record at .*decisions.* reads retired\), but the settle's durability is not confirmed ${FLUSHED}`,
						unread: String.raw`the retirement may not be settled: its settle failed ${UNREAD}`,
					},
				}[step][mode];
				const named = new RegExp(
					String.raw`the source was not retired \(needs-recovery at .*a\.jsonl: ${reason}( \(evidence: [^()]*\))?\)`,
				);
				expect({ faults, disposition: moved.disposition, said: moved.diagnostics.join(" | ") }).toEqual({
					faults: mode === "unread" ? 2 : 1,
					disposition: "moved-source-retained",
					said: expect.stringMatching(named),
				});
			});
		});
	}
}

for (const mode of RECORD_FAULTS) {
	it(
		{
			rename: "a refused settle of a journal publication names its error",
			flush: "a journal publication whose settle renamed but did not flush says it is settled with durability not confirmed",
			unread:
				"a journal publication whose settled record cannot be read back says it may not be settled, with both errors",
		}[mode],
		async () => {
			const scratch = tmpDomain();
			const file = path.join(scratch.dir, "p.jsonl");
			const id = crypto.randomUUID();
			const held = reserved(id);
			const target = mutableFamily(file);
			const stage = sealedStage(target, sessionHeader(id));
			const decisions = path.resolve(scratch.dir, ".omp-ns", "decisions");
			try {
				// The write that settles the publication `active`, after its create intent and the kernel publication.
				const { value: published, faults } = await refusedRecordWrite(
					decisions,
					from => {
						const staged = stagedRecord(from);
						return staged.disposition === "active" && staged.intent === undefined;
					},
					mode,
					() =>
						tryWithGates([target], gates =>
							publishAbsent(gates, target, stage, {
								kind: "journal",
								reason: "create",
								sessionId: id,
								reservation: held,
							}),
						),
				);
				const said = {
					rename: String.raw`the publication is not settled \(io at .*: EIO the fixture's write failed\)`,
					flush: String.raw`the publication is settled \(its record at .*decisions.* reads active\), but the settle's durability is not confirmed ${FLUSHED}`,
					unread: String.raw`the publication may not be settled: its settle failed ${UNREAD}`,
				}[mode];
				expect({
					faults,
					kind: isRefusal(published) ? published.kind : "receipt",
					reason: isRefusal(published) && "reason" in published ? published.reason : undefined,
					// No failure after the kernel publication removes the public name.
					name: fs.existsSync(file),
				}).toEqual({
					faults: mode === "unread" ? 2 : 1,
					kind: "needs-recovery",
					reason: expect.stringMatching(new RegExp(`^${said}$`)),
					name: true,
				});
			} finally {
				releaseStage(stage);
				held.release();
				scratch.remove();
			}
		},
	);
}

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

/**
 * Run `body` while the kernel publication at `target` fails with ENOSPC and the cancellation of the create intent
 * after it fails: by default its rename in `decisions` (EIO, the cancellation did not take effect); with `"flush"`, the
 * flush of `decisions` after its rename (ENOSPC, the cancellation is installed but its durability is not confirmed);
 * with `"unread"`, its rename (EIO) and then the record's next read (EIO), so what it left cannot be read back.
 */
async function refusedPublication<T>(
	target: string,
	decisions: string,
	body: () => T | Promise<T>,
	cancelFault: RecordFault = "rename",
) {
	const realRename = fs.renameSync.bind(fs);
	const realFlush = domainModule.fsyncDirectory;
	const realReadFile = fs.readFileSync.bind(fs);
	let refused = false;
	let faults = 0;
	let readNext: string | undefined;
	__setJournalNsNativeForTests({
		renameNoReplace: (from, to) => {
			if (path.resolve(to) === path.resolve(target)) {
				refused = true;
				throw fault("ENOSPC", "the fixture's publication failed");
			}
			defaultJournalNsNative.renameNoReplace(from, to);
		},
	});
	const inDecisions = (file: string) => path.resolve(file) === path.resolve(decisions);
	const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => {
		if (cancelFault !== "flush" && refused && faults === 0 && inDecisions(path.dirname(to.toString()))) {
			faults++;
			if (cancelFault === "unread") readNext = path.resolve(to.toString());
			throw eio();
		}
		return realRename(from, to);
	});
	const flush = spyOn(domainModule, "fsyncDirectory").mockImplementation(dir => {
		if (cancelFault === "flush" && refused && faults === 0 && inDecisions(dir)) {
			faults++;
			throw fault("ENOSPC", "the fixture's flush failed");
		}
		realFlush(dir);
	});
	const read = spyOn(fs, "readFileSync").mockImplementation(((where: fs.PathOrFileDescriptor, options?: unknown) => {
		if (readNext !== undefined && path.resolve(where.toString()) === readNext) {
			readNext = undefined;
			faults++;
			throw fault("EIO", "the fixture's read failed");
		}
		return realReadFile(where, options as BufferEncoding);
	}) as typeof fs.readFileSync);
	try {
		return { value: await body(), refused, faults };
	} finally {
		rename.mockRestore();
		flush.mockRestore();
		read.mockRestore();
		__setJournalNsNativeForTests(undefined);
	}
}

// A diagnostic that describes the refusal ends with its evidence; the reason itself ends where the pattern does.
const NOT_CANCELLED =
	/the refused publication's intent was not cancelled \(io at .*: EIO the fixture's write failed\) after the publication was refused \(io at .*\.jsonl: ENOSPC the fixture's publication failed\)( \(evidence: [^()]*\))?$/;
const CANCELLED_UNCONFIRMED =
	/the refused publication's intent is cancelled \(its record at .*decisions.* reads vacant\), but the cancellation's durability is not confirmed \(io at .*decisions.*: ENOSPC the fixture's flush failed\): flush .*decisions again; the publication was refused \(io at .*\.jsonl: ENOSPC the fixture's publication failed\)( \(evidence: [^()]*\))?$/;
const MAY_NOT_BE_CANCELLED = new RegExp(
	String.raw`the refused publication's intent may not be cancelled: its cancellation failed ${UNREAD} after the publication was refused \(io at .*\.jsonl: ENOSPC the fixture's publication failed\)( \(evidence: [^()]*\))?$`,
);

it("a refused publication whose cancellation is refused names both errors", async () => {
	const scratch = tmpDomain();
	const file = path.join(scratch.dir, "q.jsonl");
	const id = crypto.randomUUID();
	const held = reserved(id);
	const target = mutableFamily(file);
	const stage = sealedStage(target, sessionHeader(id));
	try {
		const { value, refused, faults } = await refusedPublication(
			file,
			path.join(scratch.dir, ".omp-ns", "decisions"),
			() =>
				tryWithGates([target], gates =>
					publishAbsent(gates, target, stage, {
						kind: "journal",
						reason: "create",
						sessionId: id,
						reservation: held,
					}),
				),
		);
		expect({
			refused,
			faults,
			kind: isRefusal(value) ? value.kind : "receipt",
			named: isRefusal(value) && "reason" in value && NOT_CANCELLED.test(value.reason),
			reason: isRefusal(value) && "reason" in value ? value.reason : undefined,
			name: fs.existsSync(file),
			record: phaseOf(decisionOf(file)),
		}).toMatchObject({
			refused: true,
			faults: 1,
			kind: "needs-recovery",
			named: true,
			name: false,
			record: "create-pending/no move",
		});
	} finally {
		releaseStage(stage);
		held.release();
		scratch.remove();
	}
});

it("a move whose refused destination publication cannot be cancelled names both errors", async () => {
	await moveFixture(async ({ destination, writer, held }) => {
		const {
			value: moved,
			refused,
			faults,
		} = await refusedPublication(destination, path.join(path.dirname(destination), ".omp-ns", "decisions"), () =>
			moveOwnedNoReplace({ writer, reservation: held, destination, drainAtSource: async () => {} }),
		);
		release(moved, writer);
		expect({
			refused,
			faults,
			disposition: moved.disposition,
			named: moved.diagnostics.some(said => NOT_CANCELLED.test(said)),
			said: moved.diagnostics,
		}).toMatchObject({ refused: true, faults: 1, disposition: "refused", named: true });
	});
});

for (const cancelFault of RECORD_FAULTS) {
	const installed = cancelFault === "flush";
	it(
		{
			rename:
				"control: a refused publication whose cancellation rename is refused says the intent was not cancelled",
			flush: "a refused publication whose cancellation renamed but did not flush says it is cancelled with durability not confirmed",
			unread:
				"a refused publication whose cancelled record cannot be read back says the intent may not be cancelled, with every error",
		}[cancelFault],
		async () => {
			const scratch = tmpDomain();
			const file = path.join(scratch.dir, "q.jsonl");
			const id = crypto.randomUUID();
			const held = reserved(id);
			const target = mutableFamily(file);
			const stage = sealedStage(target, sessionHeader(id));
			try {
				const { value, refused, faults } = await refusedPublication(
					file,
					path.join(scratch.dir, ".omp-ns", "decisions"),
					() =>
						tryWithGates([target], gates =>
							publishAbsent(gates, target, stage, {
								kind: "journal",
								reason: "create",
								sessionId: id,
								reservation: held,
							}),
						),
					cancelFault,
				);
				const reason = isRefusal(value) && "reason" in value ? value.reason : JSON.stringify(value);
				expect({
					refused,
					faults,
					kind: isRefusal(value) ? value.kind : "receipt",
					named: { rename: NOT_CANCELLED, flush: CANCELLED_UNCONFIRMED, unread: MAY_NOT_BE_CANCELLED }[
						cancelFault
					].test(reason),
					saysNotCancelled: reason.includes("not cancelled"),
					reason,
					name: fs.existsSync(file),
					record: phaseOf(decisionOf(file)),
				}).toMatchObject({
					refused: true,
					faults: cancelFault === "unread" ? 2 : 1,
					kind: "needs-recovery",
					named: true,
					saysNotCancelled: cancelFault === "rename",
					name: false,
					record: installed ? "vacant/no move" : "create-pending/no move",
				});
			} finally {
				releaseStage(stage);
				held.release();
				scratch.remove();
			}
		},
	);
}

it("a move whose refused destination publication's cancellation did not flush says it is cancelled, not 'not cancelled'", async () => {
	await moveFixture(async ({ destination, writer, held }) => {
		const {
			value: moved,
			refused,
			faults,
		} = await refusedPublication(
			destination,
			path.join(path.dirname(destination), ".omp-ns", "decisions"),
			() => moveOwnedNoReplace({ writer, reservation: held, destination, drainAtSource: async () => {} }),
			"flush",
		);
		release(moved, writer);
		expect({
			refused,
			faults,
			disposition: moved.disposition,
			named: moved.diagnostics.some(said => CANCELLED_UNCONFIRMED.test(said)),
			saysNotCancelled: moved.diagnostics.some(said => said.includes("not cancelled")),
			said: moved.diagnostics,
		}).toMatchObject({ refused: true, faults: 1, disposition: "refused", named: true, saysNotCancelled: false });
	});
});

it("an unsettled copy whose removal is denied and whose name cannot then be read names both errors", async () => {
	await moveFixture(async ({ destination, writer, held }) => {
		const realLstat = fs.lstatSync.bind(fs);
		let denied = false;
		let readFaults = 0;
		const unlink = spyOn(domainModule, "unlinkSealed").mockImplementation(file => {
			if (path.resolve(file) !== path.resolve(destination)) throw new Error(`unexpected unlink of ${file}`);
			denied = true;
			throw fault("EPERM", "the fixture's unlink was denied");
		});
		const lstat = spyOn(fs, "lstatSync").mockImplementation(((file: fs.PathLike, options?: fs.StatSyncOptions) => {
			if (
				denied &&
				readFaults === 0 &&
				options?.bigint &&
				path.resolve(file.toString()) === path.resolve(destination)
			) {
				readFaults++;
				throw fault("EIO", "the fixture's read failed");
			}
			return Reflect.apply(realLstat, fs, [file, options]);
		}) as typeof fs.lstatSync);
		let result: { moved: MoveSettlement; faults: number };
		try {
			result = await unsettledMove(destination, () =>
				moveOwnedNoReplace({ writer, reservation: held, destination, drainAtSource: async () => {} }),
			);
		} finally {
			lstat.mockRestore();
			unlink.mockRestore();
		}
		const { moved, faults } = result;
		release(moved, writer);
		const note =
			/^the move's intent stays on .*b\.jsonl: its unsettled copy was not removed \(io at .*b\.jsonl: EPERM the fixture's unlink was denied\), and the name could not be read after it \(io at .*b\.jsonl: EIO the fixture's read failed\)$/;
		expect({
			faults,
			denied,
			readFaults,
			disposition: moved.disposition,
			named: moved.diagnostics.some(said => note.test(said)),
			said: moved.diagnostics,
		}).toMatchObject({ faults: 1, denied: true, readFaults: 1, disposition: "refused", named: true });
	});
});

it("describeRefusal prints every field of each refusal kind", () => {
	const cases: [Parameters<typeof describeRefusal>[0], string][] = [
		[{ kind: "busy", path: "/d/a.jsonl" }, "busy at /d/a.jsonl"],
		[
			{ kind: "pending-tree-intent", path: "/d/a.jsonl", operationId: "op-1", dirs: ["/d", "/e"] },
			"pending-tree-intent at /d/a.jsonl: tree intent op-1 over /d, /e",
		],
		[
			{
				kind: "lock-domain-unavailable",
				dir: "/d",
				reason: "the registry is unreadable: EIO",
				rerun: "omp ns init /d",
			},
			"lock-domain-unavailable at /d: the registry is unreadable: EIO (rerun: omp ns init /d)",
		],
		[
			{ kind: "lock-domain-unavailable", dir: "/d", reason: "the directory is initializing" },
			"lock-domain-unavailable at /d: the directory is initializing",
		],
		[{ kind: "unsupported", path: "/d/a", reason: "why" }, "unsupported at /d/a: why"],
		[{ kind: "occupied", path: "/d/a.jsonl" }, "occupied at /d/a.jsonl"],
		[{ kind: "changed", path: "/d/a.jsonl", reason: "why" }, "changed at /d/a.jsonl: why"],
		[
			{ kind: "needs-recovery", path: "/d/a.jsonl", reason: "why", evidence: ["/d/a.jsonl", "/d/.omp-ns/x"] },
			"needs-recovery at /d/a.jsonl: why (evidence: /d/a.jsonl, /d/.omp-ns/x)",
		],
		[
			{ kind: "needs-recovery", path: "/d/a.jsonl", reason: "why", evidence: [] },
			"needs-recovery at /d/a.jsonl: why",
		],
		[
			{ kind: "protected", path: "/d/.omp-ns", entry: "ns-metadata" },
			"protected at /d/.omp-ns: a protected ns-metadata entry",
		],
		[{ kind: "not-admitted", path: "/d/a.jsonl", reason: "revoked" }, "not-admitted at /d/a.jsonl: revoked"],
		[
			{ kind: "io", path: "/d/a.jsonl", code: "EIO", message: "the read failed" },
			"io at /d/a.jsonl: EIO the read failed",
		],
		[{ kind: "unknown", reason: "why", scope: "/d/tree.jsonl" }, "unknown: why (scope: /d/tree.jsonl)"],
		[{ kind: "unknown", reason: "why" }, "unknown: why"],
	];
	expect(cases.map(([refusal]) => describeRefusal(refusal))).toEqual(cases.map(([, text]) => text));
});
