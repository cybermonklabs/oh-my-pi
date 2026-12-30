/**
 * Fixtures for the journal-ns rows: a ready domain in a scratch directory, a second process that runs a script
 * against the same module, and native seams that count or fail a primitive.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	acquireOfflineMigration,
	createInitializedDirectory,
	createStage,
	type DirRole,
	type DomainStatus,
	type FamilyRef,
	type IdReservation,
	isRefusal,
	type ProducerCapability,
	type PublishReceipt,
	publishAbsent,
	releaseStage,
	reserveSessionId,
	resolveDirectory,
	resolveFamily,
	type SealedStage,
	sealStageSync,
	tryWithGates,
} from "../../src/session/journal-ns";
import { TEST_RESERVATION_ANCHOR_ENV } from "../../src/session/journal-ns/anchor";
import type { DecisionRecord } from "../../src/session/journal-ns/decision-record";
import { renameOverSealed } from "../../src/session/journal-ns/domain";
import { NS_DIR } from "../../src/session/journal-ns/names";
import {
	__setJournalNsNativeForTests,
	defaultJournalNsNative,
	type NsDirectoryHandle,
} from "../../src/session/journal-ns/native";

const PACKAGE_DIR = path.resolve(import.meta.dir, "..", "..");
const MODULE_DIR = path.join(PACKAGE_DIR, "src", "session", "journal-ns");

/** A scratch root holding ready domains; `remove()` deletes it. */
export interface TmpDomain {
	readonly root: string;
	/** The first ready domain, `<root>/sessions`. */
	readonly dir: string;
	readonly status: DomainStatus;
	/** Another ready domain under the same root. */
	domain(name: string, role?: DirRole): DomainStatus;
	remove(): void;
}

/** Run `body` with `anchor` as this process's reservation anchor, then restore the previous one. */
export function withTestAnchor<T>(anchor: string | undefined, body: () => T): T {
	const previous = process.env[TEST_RESERVATION_ANCHOR_ENV];
	if (anchor === undefined) delete process.env[TEST_RESERVATION_ANCHOR_ENV];
	else process.env[TEST_RESERVATION_ANCHOR_ENV] = anchor;
	try {
		return body();
	} finally {
		if (previous === undefined) delete process.env[TEST_RESERVATION_ANCHOR_ENV];
		else process.env[TEST_RESERVATION_ANCHOR_ENV] = previous;
	}
}

/**
 * A new provisioned reservation anchor (a mode 0o700 scratch directory this account owns), activated by the offline
 * migration as `omp session init-file-storage --apply` activates the platform one. Not made current.
 */
export function makeTestAnchor(): string {
	const anchor = fs.mkdtempSync(path.join(os.tmpdir(), "omp-ns-anchor-"));
	fs.chmodSync(anchor, 0o700);
	withTestAnchor(anchor, () => {
		const migration = acquireOfflineMigration();
		if (isRefusal(migration)) throw new Error(`test anchor not activated: ${JSON.stringify(migration)}`);
		migration.release();
	});
	return anchor;
}

let sharedAnchor: string | undefined;

/**
 * The reservation anchor of this test process, made once and current through `OMP_TEST_RESERVATION_ANCHOR`, which
 * child processes inherit.
 */
export function testAnchor(): string {
	if (!sharedAnchor) {
		sharedAnchor = makeTestAnchor();
		process.env[TEST_RESERVATION_ANCHOR_ENV] = sharedAnchor;
	}
	return sharedAnchor;
}

export function tmpDomain(role: DirRole = "sessions"): TmpDomain {
	testAnchor();
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-ns-"));
	const domain = (name: string, domainRole: DirRole = role): DomainStatus => {
		const status = createInitializedDirectory(path.join(root, name), domainRole);
		if (isRefusal(status)) throw new Error(`domain ${name} not created: ${JSON.stringify(status)}`);
		return status;
	};
	const status = domain("sessions");
	return { root, dir: status.dir, status, domain, remove: () => fs.rmSync(root, { recursive: true, force: true }) };
}

/** The lines of a domain's allocation log. */
export function allocationLines(dir: string): string[] {
	const text = fs.readFileSync(path.join(dir, NS_DIR, "allocations"), "utf8");
	return text === "" ? [] : text.trimEnd().split("\n");
}

/**
 * Append `count` well-formed allocation lines for keys `bulk-<n>.jsonl` (no lease records: these slots are never
 * gated). Each line is one write, as the module appends.
 */
export function appendBulkAllocations(dir: string, count: number): void {
	const existing = allocationLines(dir).length;
	const lines: string[] = [];
	for (let n = 1; n <= count; n++) {
		const seq = existing + n;
		lines.push(
			JSON.stringify({
				seq,
				slotKey: `bulk-${seq}.jsonl`,
				slotId: seq.toString(16).padStart(16, "0"),
				nonce: randomBytes(8).toString("hex"),
				lease: { volume: "0", fileId: String(seq) },
			}),
		);
	}
	fs.appendFileSync(path.join(dir, NS_DIR, "allocations"), `${lines.join("\n")}\n`);
}

/** The header line of a journal for `sessionId`. */
export function sessionHeader(sessionId: string): string {
	return `${JSON.stringify({ type: "session", id: sessionId })}\n`;
}

/** `file` resolved for mutation; a refusal fails the row. */
export function mutableFamily(file: string): FamilyRef {
	const family = resolveFamily(file, "mutate");
	if (isRefusal(family)) throw new Error(`${file} did not resolve: ${JSON.stringify(family)}`);
	return family;
}

export function reserved(sessionId: string): IdReservation {
	const reservation = reserveSessionId(sessionId);
	if (isRefusal(reservation)) throw new Error(`${sessionId} not reserved: ${JSON.stringify(reservation)}`);
	return reservation;
}

/** A stage next to `target` holding `bytes`, sealed synchronously (no decode). */
export function sealedStage(target: FamilyRef | { readonly dir: string }, bytes: string | Uint8Array): SealedStage {
	const stage = createStage(target);
	if (isRefusal(stage)) throw new Error(`no stage: ${JSON.stringify(stage)}`);
	const buffer = typeof bytes === "string" ? Buffer.from(bytes) : bytes;
	fs.writeSync(stage.fd, buffer, 0, buffer.length, 0);
	const sealed = sealStageSync(stage);
	if (isRefusal(sealed)) throw new Error(`not sealed: ${JSON.stringify(sealed)}`);
	return sealed;
}

/**
 * Publish `bytes` (by default the bare header) as journal `sessionId` at `file` through `publishAbsent`, holding the
 * ID's reservation for the publication only; a refusal fails the row. A managed child passes its `admission`, and
 * the publication then also holds the gate of every scope directory the capability names.
 */
export function publishJournal(
	file: string,
	sessionId: string,
	bytes: string = sessionHeader(sessionId),
	admission?: ProducerCapability,
): PublishReceipt {
	const family = mutableFamily(file);
	const scopeDirs = (admission?.scopes ?? []).map(scope => {
		const ref = resolveDirectory(path.dirname(scope.rootKey), "mutate");
		if (isRefusal(ref)) throw new Error(`${scope.rootKey}: ${JSON.stringify(ref)}`);
		return ref;
	});
	const reservation = reserved(sessionId);
	const sealed = sealedStage(family, bytes);
	try {
		const receipt = tryWithGates([family, ...scopeDirs], gates =>
			publishAbsent(gates, family, sealed, {
				kind: "journal",
				sessionId,
				reservation,
				reason: "create",
				...(admission ? { admission } : {}),
			}),
		);
		if (isRefusal(receipt)) throw new Error(`${file} not published: ${JSON.stringify(receipt)}`);
		return receipt;
	} finally {
		releaseStage(sealed);
		reservation.release();
	}
}

/** The decision record of `slotKey` in the domain `dir`, read from disk, and its path. */
export function decisionRecordOf(
	dir: string,
	slotKey: string,
): { readonly file: string; readonly record: DecisionRecord } {
	for (const text of allocationLines(dir)) {
		const entry: unknown = JSON.parse(text);
		if (typeof entry !== "object" || entry === null || !("slotKey" in entry) || !("slotId" in entry)) continue;
		if (entry.slotKey !== slotKey || typeof entry.slotId !== "string") continue;
		const file = path.join(dir, NS_DIR, "decisions", entry.slotId);
		return { file, record: JSON.parse(fs.readFileSync(file, "utf8")) as DecisionRecord };
	}
	throw new Error(`${slotKey} is not allocated in ${dir}`);
}

/**
 * Replace the published file `to` with `from`, as another process would. A published file is sealed, and Windows
 * refuses to rename over a read-only name, so this goes through the module's own replacing rename.
 */
export function replacePublished(from: string, to: string): void {
	renameOverSealed(from, to);
}

const PRELUDE = `
import * as fs from "node:fs";
import * as path from "node:path";
import * as ns from ${JSON.stringify(path.join(MODULE_DIR, "index.ts"))};
import * as nsDomain from ${JSON.stringify(path.join(MODULE_DIR, "domain.ts"))};
import * as nsGates from ${JSON.stringify(path.join(MODULE_DIR, "gates.ts"))};
import * as nsNative from ${JSON.stringify(path.join(MODULE_DIR, "native.ts"))};
import * as nsReservation from ${JSON.stringify(path.join(MODULE_DIR, "reservation.ts"))};
import * as nsSlots from ${JSON.stringify(path.join(MODULE_DIR, "slots.ts"))};
import * as nsAnchor from ${JSON.stringify(path.join(MODULE_DIR, "anchor.ts"))};
import * as nsStage from ${JSON.stringify(path.join(MODULE_DIR, "stage.ts"))};
import * as nsHooks from ${JSON.stringify(path.join(MODULE_DIR, "hooks.ts"))};
import * as nsRecord from ${JSON.stringify(path.join(MODULE_DIR, "decision-record.ts"))};
import * as nsDecision from ${JSON.stringify(path.join(MODULE_DIR, "decision.ts"))};
void fs; void path; void ns; void nsDomain; void nsGates; void nsNative; void nsReservation; void nsSlots; void nsAnchor;
void nsStage; void nsHooks; void nsRecord; void nsDecision;
/** One JSON line on stdout. */
const say = (value: unknown) => process.stdout.write(JSON.stringify(value) + "\\n");
const stdinLines = (async function* () {
	const decoder = new TextDecoder();
	let buffered = "";
	for await (const chunk of Bun.stdin.stream()) {
		buffered += decoder.decode(chunk, { stream: true });
		for (let nl = buffered.indexOf("\\n"); nl >= 0; nl = buffered.indexOf("\\n")) {
			yield buffered.slice(0, nl);
			buffered = buffered.slice(nl + 1);
		}
	}
})();
/** The next line the parent writes to stdin. */
const waitLine = async (): Promise<string | undefined> => (await stdinLines.next()).value;
/** Block this thread (a gate body cannot await) until \`file\` exists. */
const holdUntilFile = (file: string) => {
	const cell = new Int32Array(new SharedArrayBuffer(4));
	while (!fs.existsSync(file)) Atomics.wait(cell, 0, 0, 2);
};
/**
 * The session ID reservation every child takes before it stages or publishes: a refusal (\`busy\`, or
 * \`lock-domain-unavailable\` for a missing anchor or one whose gate stayed held) is reported as \`{ refused }\` and the
 * child exits at once, so nothing is staged or published under a reservation it does not hold.
 */
const reserveOrStop = (sessionId: string) => {
	const reservation = ns.reserveSessionId(sessionId);
	if (ns.isRefusal(reservation)) {
		say({ refused: reservation });
		process.exit(0);
	}
	return reservation;
};
void say; void waitLine; void holdUntilFile; void reserveOrStop;
`;

/** This process's environment with `env` applied; an `undefined` value removes the variable. */
function childEnv(env: Record<string, string | undefined>): Record<string, string> {
	const merged: Record<string, string> = {};
	for (const [key, value] of Object.entries({ ...process.env, ...env })) {
		if (value !== undefined) merged[key] = value;
	}
	return merged;
}

function writeChildScript(body: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-ns-child-"));
	const file = path.join(dir, "child.ts");
	fs.writeFileSync(file, `${PRELUDE}\n${body}\n`);
	return file;
}

/**
 * Run `body` in a second process to completion and return the JSON values it printed with `say`. Synchronous, so a
 * gate body of this process can hold its gate while the child runs. The body sees `ns` (the public module),
 * `nsDomain`, `nsGates`, `nsNative`, `nsReservation`, `nsSlots`, `nsAnchor`, `nsStage`, `nsHooks`, `nsRecord`
 * (decision records), `nsDecision`, `fs`, `path`, `say`, `waitLine`, `holdUntilFile` and `reserveOrStop` (every
 * child that publishes reserves through it). An `env` value of `undefined` removes that variable from the child's
 * environment.
 */
export function runNsChildSync(body: string, env: Record<string, string | undefined> = {}): unknown[] {
	const file = writeChildScript(body);
	try {
		const child = Bun.spawnSync([process.execPath, file], {
			cwd: PACKAGE_DIR,
			env: childEnv(env),
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const stdout = child.stdout.toString();
		if (child.exitCode !== 0) throw new Error(`child exited ${child.exitCode}: ${child.stderr.toString()}`);
		return stdout
			.split("\n")
			.filter(line => line !== "")
			.map(line => JSON.parse(line) as unknown);
	} finally {
		fs.rmSync(path.dirname(file), { recursive: true, force: true });
	}
}

/** A second process with stdin and stdout barriers. */
export interface NsChild {
	/** The next JSON value the child printed with `say`. */
	next(): Promise<unknown>;
	/** Write one line to the child's stdin (its `waitLine()` returns it). */
	send(line: string): void;
	/** Close stdin and wait for the exit code. */
	finish(): Promise<number>;
	/** SIGKILL the child and wait until it is gone (its locks are released). */
	kill(): Promise<number | null>;
}

export function spawnNsChild(body: string, env: Record<string, string | undefined> = {}): NsChild {
	const file = writeChildScript(body);
	const child = Bun.spawn([process.execPath, file], {
		cwd: PACKAGE_DIR,
		env: childEnv(env),
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	const reader = child.stdout.getReader();
	const decoder = new TextDecoder();
	let buffered = "";
	const stderr = new Response(child.stderr).text();
	const cleanup = () => fs.rmSync(path.dirname(file), { recursive: true, force: true });
	return {
		async next() {
			for (;;) {
				const nl = buffered.indexOf("\n");
				if (nl >= 0) {
					const line = buffered.slice(0, nl);
					buffered = buffered.slice(nl + 1);
					return JSON.parse(line) as unknown;
				}
				const { done, value } = await reader.read();
				if (done) throw new Error(`child ended before its next line: ${await stderr}`);
				buffered += decoder.decode(value, { stream: true });
			}
		},
		send(line) {
			child.stdin.write(`${line}\n`);
			child.stdin.flush();
		},
		async finish() {
			child.stdin.end();
			const code = await child.exited;
			cleanup();
			return code;
		},
		async kill() {
			child.kill("SIGKILL");
			await child.exited;
			cleanup();
			return child.exitCode;
		},
	};
}

/** A directory handle that forwards to `inner`, with `tryLockGate` replaced. */
function handleWith(inner: NsDirectoryHandle, tryLockGate: () => boolean): NsDirectoryHandle {
	return {
		get volume() {
			return inner.volume;
		},
		get fileId() {
			return inner.fileId;
		},
		tryLockGate,
		unlockGate: () => inner.unlockGate(),
		close: () => inner.close(),
	};
}

/** Count every native `tryLockGate` call until `restore()`. */
export function countGateLocks(): { readonly calls: () => number; restore(): void } {
	let calls = 0;
	__setJournalNsNativeForTests({
		openDirectory: dir => {
			const inner = defaultJournalNsNative.openDirectory(dir);
			return handleWith(inner, () => {
				calls++;
				return inner.tryLockGate();
			});
		},
	});
	return { calls: () => calls, restore: () => __setJournalNsNativeForTests(undefined) };
}

/** Make every gate primitive throw `code` (`ENOLCK`, `EOPNOTSUPP`, …) until `restore()`. */
export function failGatePrimitive(code: string): { restore(): void } {
	__setJournalNsNativeForTests({
		openDirectory: dir => {
			const inner = defaultJournalNsNative.openDirectory(dir);
			return handleWith(inner, () => {
				throw Object.assign(new Error(`take directory gate: injected ${code}`), { code });
			});
		},
	});
	return { restore: () => __setJournalNsNativeForTests(undefined) };
}

/** Count the bytes the module reads from its metadata through the native read seam until `restore()`. */
export function countMetadataReads(): { readonly bytes: () => number; reset(): void; restore(): void } {
	let bytes = 0;
	__setJournalNsNativeForTests({
		readSync: (fd, buffer, offset, length, position) => {
			const got = defaultJournalNsNative.readSync(fd, buffer, offset, length, position);
			bytes += got;
			return got;
		},
	});
	return {
		bytes: () => bytes,
		reset: () => {
			bytes = 0;
		},
		restore: () => __setJournalNsNativeForTests(undefined),
	};
}
