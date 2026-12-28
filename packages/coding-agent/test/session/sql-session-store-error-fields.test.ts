/**
 * storeErrorFields keeps the store's own text and no other: the message of each StoreError the failure holds, on
 * its cause chain and in each AggregateError's `errors`, however deep (`Promise.any` over the store's calls rejects
 * with one, also of another), and none of a driver's text beside them. The StoreErrors are the store's own: public
 * SQLite reads, refused at their `PRAGMA data_version` check by a client that answers that pragma with no row.
 */
import { expect, test } from "bun:test";
import { storeErrorFields } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { openLeaseDb } from "./sql-session-lease-fixture";
import { recordingClient } from "./sql-statement-recorder";

const REFUSAL = "SqlSessionStorage: SQLite answered PRAGMA data_version with no row";
/** Driver text as a pooler could word a failure: it quotes the server it tried. */
const DRIVER_TEXT = "connection to postgres://db.example:5432/sessions failed (store error fields probe)";

/** Public SQLite reads of `files` (two by default), each refused by the store; the refusals, in order. */
async function refusedReads(count = 2): Promise<Error[]> {
	await using db = await openLeaseDb("sqlite", "sqlite");
	let answerNoRows = false;
	let pragmas = 0;
	const storage = await db.open({
		claims: false,
		wrap(client) {
			const wrapped = recordingClient(client, []);
			return {
				...wrapped,
				async unsafe(query: string, values?: unknown[]) {
					if (query === "PRAGMA data_version") {
						pragmas++;
						if (answerNoRows) return [];
					}
					return wrapped.unsafe(query, values);
				},
			};
		},
	});
	const files = Array.from({ length: count }, (_, index) => `/sessions/fields/${index}.jsonl`);
	for (const file of files) await storage.writeText(file, '{"n":1}\n');
	answerNoRows = true;
	const before = pragmas;
	const refusals = await Promise.all(
		files.map(file =>
			Array.fromAsync(storage.readChunks(file)).then(
				() => new Error("expected the read to be refused"),
				(reason: Error) => reason,
			),
		),
	);
	// A control: each read reached the refusal, which is the store's own error.
	expect(pragmas - before).toBe(files.length);
	expect(refusals.map(each => [each.constructor.name, each.message])).toEqual(
		files.map(() => ["StoreError", REFUSAL]),
	);
	return refusals;
}

const driverFailure = () => Object.assign(new Error(DRIVER_TEXT), { name: "PostgresError", errno: "XX000" });

test("an AggregateError of refused SQLite reads keeps each StoreError's message, and no driver text", async () => {
	const failure = await Promise.any([
		...(await refusedReads()).map(each => Promise.reject(each)),
		Promise.reject(driverFailure()),
	]).then(
		() => {
			throw new Error("expected every read to be refused");
		},
		(reason: unknown) => reason,
	);
	expect(failure).toBeInstanceOf(AggregateError);
	expect((failure as AggregateError).errors.map(each => [each.constructor.name, each.message])).toEqual([
		["StoreError", REFUSAL],
		["StoreError", REFUSAL],
		["Error", DRIVER_TEXT],
	]);
	const fields = storeErrorFields(failure);
	expect(fields).toEqual({ sqlstate: null, code: null, reason: null, errors: [REFUSAL, REFUSAL] });
	expect(JSON.stringify(fields)).not.toContain("db.example");
	// An AggregateError that holds no StoreError gives no message at all, its own or its errors'.
	expect(storeErrorFields(new AggregateError([driverFailure()], DRIVER_TEXT))).toEqual({
		sqlstate: null,
		code: null,
		reason: null,
	});
});

test("a Promise.any of a Promise.any keeps the refusals the inner AggregateError holds", async () => {
	const refusals = await refusedReads();
	const failure = await Promise.any([
		Promise.any(refusals.map(each => Promise.reject(each))),
		Promise.reject(driverFailure()),
	]).catch((reason: unknown) => reason);
	expect((failure as AggregateError).errors.map(each => each.constructor.name)).toEqual(["AggregateError", "Error"]);
	expect(storeErrorFields(failure)).toEqual({ sqlstate: null, code: null, reason: null, errors: [REFUSAL, REFUSAL] });
});

test("the walk goes on past the codes and the store's own error to the refusals held below them", async () => {
	const [outer, held] = await refusedReads();
	Object.assign(outer!, { cause: new AggregateError([held, driverFailure()], DRIVER_TEXT) });
	expect(storeErrorFields(new Error(DRIVER_TEXT, { cause: outer }))).toEqual({
		sqlstate: null,
		code: null,
		reason: null,
		message: REFUSAL,
		errors: [REFUSAL],
	});
	// The codes come first on the chain; the walk does not stop once it has them and the store's message.
	const coded = Object.assign(new Error(DRIVER_TEXT, { cause: outer }), { sqlState: "XX000" });
	expect(storeErrorFields(coded)).toEqual({
		sqlstate: "XX000",
		code: null,
		reason: null,
		message: REFUSAL,
		errors: [REFUSAL],
	});
	// A wrapper inside an AggregateError: its cause is read too.
	const wrapped = new AggregateError([new Error(DRIVER_TEXT, { cause: held })], DRIVER_TEXT);
	expect(storeErrorFields(wrapped)).toEqual({ sqlstate: null, code: null, reason: null, errors: [REFUSAL] });
});

test("each error is read once, so a cycle ends the walk; a chain is read up to its bound", async () => {
	const [first, second] = await refusedReads();
	const loop = new AggregateError([first, second], DRIVER_TEXT);
	loop.errors.push(loop);
	Object.assign(first!, { cause: loop });
	Object.assign(loop, { cause: loop });
	expect(storeErrorFields(loop)).toEqual({ sqlstate: null, code: null, reason: null, errors: [REFUSAL, REFUSAL] });
	// Ten wrappers deep is read; a chain past the bound (64 errors) is not read to its end.
	const under = (depth: number, at: Error): Error =>
		depth === 0 ? at : under(depth - 1, new Error(DRIVER_TEXT, { cause: at }));
	expect(storeErrorFields(under(10, second!))).toEqual({ sqlstate: null, code: null, reason: null, message: REFUSAL });
	expect(storeErrorFields(under(64, second!))).toEqual({ sqlstate: null, code: null, reason: null });
});

/**
 * The number of errors storeErrorFields reads of an AggregateError of `members` errors whose cause chain is `causes`
 * errors long: each error it reads has its `cause` read, which the error counts.
 */
function errorsRead(causes: number, members: number): number {
	const read = new Set<Error>();
	const watched = (error: Error, cause?: Error): Error =>
		Object.defineProperty(error, "cause", {
			get() {
				read.add(error);
				return cause;
			},
		});
	let cause: Error | undefined;
	for (let index = 0; index < causes; index++) cause = watched(new Error(`cause ${index}`), cause);
	const held = Array.from({ length: members }, (_, index) => watched(new Error(`member ${index}`)));
	expect(storeErrorFields(watched(new AggregateError(held, DRIVER_TEXT), cause))).toEqual({
		sqlstate: null,
		code: null,
		reason: null,
	});
	return read.size;
}

test("a control: under the bound, the failure, each cause and each error it holds are read", () => {
	expect(errorsRead(2, 3)).toBe(6);
});

test("the cause chain and the errors the failure holds share one bound of 64 errors read", () => {
	// 63 causes and 63 held errors: 127 errors, of which 64 are read in all.
	expect(errorsRead(63, 63)).toBe(64);
});
