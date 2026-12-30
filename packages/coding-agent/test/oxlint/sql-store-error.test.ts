/**
 * omp/sql-store-error (scripts/oxlint/rules/sql-store-error.mjs), read by an allowlist: in the store module a
 * `throw` (or a promise's rejection) carries only a listed error, any construction or builder read the rule does not
 * list is a finding, and the store's message prefix is spelled only in StoreError's constructor, its one factory.
 * Real oxlint over scripts/oxlint/fixtures/sql-store-error: each planted row of `bad` is found at its line with the
 * kind of finding its form gives; `good`, which holds each listed form at least once and imports every listed name of
 * every listed module, is clean; a store module whose StoreError writes no prefix, with no listed helper and no class
 * a HELD_ERRORS entry names, is found; and the held-errors entry takes its throw only where the class declares the map
 * `readonly #failed = new Map<K, StoreError>()` and has the method the entry names (`held-type`, written each way).
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { FIXTURES, type OxlintFinding, lintFixture, runOxlint } from "./oxlint";

const STORE = "packages/coding-agent/src/session/sql-session-storage.ts";
const OTHER = "packages/coding-agent/src/session/other-store-error.ts";
const USER = "packages/coding-agent/src/session/store-user.ts";

/** Each finding's kind, read off its message: the rule's message ids. */
const KINDS: ReadonlyArray<readonly [string, RegExp]> = [
	["prefix", /spells the store's message prefix/],
	["noFactory", /^The store module declares no/],
	["throwOperand", /: the store throws only/],
	["construction", /builds what the rule does not list/],
	["builder", /can build an error, or anything/],
	["globalObject", /is the global object/],
	["rejectName", /binds a promise's reject function/],
	["constructorCall", /calls an object's constructor/],
	["helper", /is listed as a helper/],
	["helperEnd", /can run off the end of its body/],
	["importModule", /is imported by the store module but not listed in/],
	["importName", /is imported by the store module but not listed for that module/],
	["namespaceRead", /reads the namespace import of/],
	["dynamicImport", /loads a module at run time/],
	["importAlias", /reads a value under another name/],
	["loader", /other than through a member the rule lists/],
	["abortThrow", /throws an abort signal's reason/],
	["unresolvedKey", /reads a computed key the rule cannot resolve/],
	["heldDeclaration", /is listed in HELD_ERRORS/],
	["heldWrite", /whose values `[^`]+` throws again: set only/],
	["heldUse", /other than through `get`, `set`, `has`, `delete` or `clear`/],
];

/** `<file>:<line> <kind>` of each finding, sorted by file, line and kind. */
function rows(findings: OxlintFinding[]): string[] {
	return findings
		.map(({ rule, file, line, message }) => {
			expect(rule).toBe("omp/sql-store-error");
			const kind = KINDS.find(([, pattern]) => pattern.test(message))?.[0] ?? message;
			return { file, line, kind };
		})
		.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.kind.localeCompare(b.kind))
		.map(({ file, line, kind }) => `${file}:${line} ${kind}`);
}

describe("omp/sql-store-error", () => {
	it("finds each row the store may not throw, build or spell", async () => {
		expect(rows(await lintFixture("sql-store-error", "bad"))).toEqual([
			// The prefix spelled in another file than the store module, by a StoreError that is not the store's.
			`${OTHER}:5 prefix`,
			// The four listed helpers are missing, each named (reported at the module's first line).
			`${STORE}:3 helper`,
			`${STORE}:3 helper`,
			`${STORE}:3 helper`,
			`${STORE}:3 helper`,
			// Round 7: imports of modules the rule does not list.
			`${STORE}:4 importModule`,
			`${STORE}:6 importModule`,
			// Subclasses of Error that are not StoreError's: the superclass read is a builder read, and their
			// `super(...)` spells the prefix.
			`${STORE}:17 builder`,
			`${STORE}:19 prefix`,
			`${STORE}:23 builder`,
			`${STORE}:27 prefix`,
			// An alias of Error: its declaration reads the builder.
			`${STORE}:32 builder`,
			// Rounds 1 to 4: bare errors, errors read off globalThis, aliases called with and without `new`,
			// AggregateError and SuppressedError, `.call`, `.apply`, `.bind`, a comma expression, a tagged template; each spells the prefix.
			`${STORE}:37 construction`,
			`${STORE}:37 prefix`,
			`${STORE}:38 construction`,
			`${STORE}:38 prefix`,
			`${STORE}:39 construction`,
			`${STORE}:39 prefix`,
			`${STORE}:40 construction`,
			`${STORE}:40 prefix`,
			`${STORE}:41 construction`,
			`${STORE}:41 construction`,
			`${STORE}:41 prefix`,
			`${STORE}:42 construction`,
			`${STORE}:43 construction`,
			`${STORE}:44 construction`,
			`${STORE}:44 globalObject`,
			`${STORE}:44 prefix`,
			`${STORE}:45 builder`,
			`${STORE}:45 prefix`,
			`${STORE}:46 globalObject`,
			`${STORE}:46 prefix`,
			`${STORE}:47 construction`,
			`${STORE}:47 prefix`,
			`${STORE}:48 prefix`,
			`${STORE}:49 construction`,
			`${STORE}:49 construction`,
			`${STORE}:49 prefix`,
			`${STORE}:50 prefix`,
			`${STORE}:51 construction`,
			`${STORE}:51 construction`,
			`${STORE}:51 construction`,
			`${STORE}:51 prefix`,
			`${STORE}:52 construction`,
			`${STORE}:52 prefix`,
			`${STORE}:53 prefix`,
			`${STORE}:54 prefix`,
			`${STORE}:55 prefix`,
			`${STORE}:56 builder`,
			`${STORE}:56 prefix`,
			`${STORE}:57 builder`,
			`${STORE}:57 prefix`,
			`${STORE}:58 builder`,
			`${STORE}:58 prefix`,
			`${STORE}:59 builder`,
			`${STORE}:59 prefix`,
			`${STORE}:60 construction`,
			`${STORE}:60 prefix`,
			// The aliases' declarations, a `let` assigned Error, and subclasses of AggregateError.
			`${STORE}:65 builder`,
			`${STORE}:67 globalObject`,
			`${STORE}:69 builder`,
			`${STORE}:71 builder`,
			`${STORE}:73 builder`,
			`${STORE}:75 prefix`,
			// A const chosen by a condition or by `??`, a StoreError of a function's own, a global StoreError, constructors
			// chosen by a condition or a logical operator, and the prefix split over a concatenation.
			`${STORE}:82 builder`,
			`${STORE}:82 builder`,
			`${STORE}:83 builder`,
			`${STORE}:83 globalObject`,
			`${STORE}:86 builder`,
			`${STORE}:87 construction`,
			`${STORE}:87 prefix`,
			`${STORE}:92 construction`,
			`${STORE}:92 globalObject`,
			`${STORE}:93 prefix`,
			`${STORE}:95 builder`,
			`${STORE}:95 builder`,
			`${STORE}:95 prefix`,
			`${STORE}:96 prefix`,
			`${STORE}:97 prefix`,
			`${STORE}:98 builder`,
			`${STORE}:98 globalObject`,
			`${STORE}:98 prefix`,
			`${STORE}:99 builder`,
			`${STORE}:99 builder`,
			`${STORE}:99 prefix`,
			`${STORE}:100 builder`,
			`${STORE}:100 construction`,
			`${STORE}:100 prefix`,
			`${STORE}:101 construction`,
			`${STORE}:101 prefix`,
			`${STORE}:102 construction`,
			`${STORE}:102 prefix`,
			// Round 4: a bound Error, an object member, globalThis held and read with `?.`, a destructuring assignment, `??=`;
			// the prefix held by a name, exported, returned, handed to a logger or a function; a `.concat`, an interpolation,
			// a split, a message the rule cannot read, a tag that is not String.raw, Error as a tag, a thrown string.
			`${STORE}:115 builder`,
			`${STORE}:116 builder`,
			`${STORE}:117 globalObject`,
			`${STORE}:119 globalObject`,
			`${STORE}:121 globalObject`,
			`${STORE}:123 builder`,
			`${STORE}:124 prefix`,
			`${STORE}:125 prefix`,
			`${STORE}:132 prefix`,
			`${STORE}:137 prefix`,
			`${STORE}:138 prefix`,
			`${STORE}:139 prefix`,
			`${STORE}:140 prefix`,
			`${STORE}:141 globalObject`,
			`${STORE}:141 prefix`,
			`${STORE}:142 prefix`,
			`${STORE}:143 prefix`,
			`${STORE}:144 prefix`,
			`${STORE}:145 prefix`,
			`${STORE}:146 prefix`,
			`${STORE}:148 construction`,
			`${STORE}:148 prefix`,
			`${STORE}:149 construction`,
			`${STORE}:150 construction`,
			`${STORE}:150 prefix`,
			`${STORE}:151 construction`,
			`${STORE}:152 construction`,
			`${STORE}:153 construction`,
			`${STORE}:153 prefix`,
			`${STORE}:154 construction`,
			`${STORE}:155 builder`,
			`${STORE}:156 builder`,
			`${STORE}:156 prefix`,
			`${STORE}:157 prefix`,
			`${STORE}:162 prefix`,
			`${STORE}:162 throwOperand`,
			`${STORE}:166 prefix`,
			// Rebinding by a destructuring assignment and by `&&=`.
			`${STORE}:172 globalObject`,
			`${STORE}:174 builder`,
			`${STORE}:178 construction`,
			`${STORE}:178 prefix`,
			`${STORE}:179 construction`,
			`${STORE}:179 prefix`,
			// Round 6, the store's name held in a constant.
			`${STORE}:188 prefix`,
			// Round 6, the readers' rows: `await Promise.reject` of a string with the prefix (S5a) and without it, and of a
			// built-in Error; an imported class handed an imported name (S5b); an inherited `toString` (Sol); a message of
			// char codes; `new globalThis[key](...)` (Sol); an import that is not listed; classes of the module that are not
			// StoreError's; unlisted globals (`Date`, `Promise`); an AggregateError with no cause or another cause; a condition;
			// `.constructor(...)`; `Reflect.construct`; `structuredClone`; `Function`; members of Error and globalThis; a listed
			// class handed the prefix; the store's name before a spaced colon.
			`${STORE}:198 prefix`,
			`${STORE}:198 throwOperand`,
			`${STORE}:199 throwOperand`,
			`${STORE}:200 construction`,
			`${STORE}:200 throwOperand`,
			`${STORE}:201 construction`,
			`${STORE}:202 construction`,
			`${STORE}:203 construction`,
			`${STORE}:204 construction`,
			`${STORE}:204 globalObject`,
			`${STORE}:205 construction`,
			`${STORE}:206 construction`,
			`${STORE}:207 construction`,
			`${STORE}:208 construction`,
			`${STORE}:209 construction`,
			`${STORE}:210 construction`,
			`${STORE}:211 construction`,
			`${STORE}:212 builder`,
			`${STORE}:212 construction`,
			`${STORE}:213 constructorCall`,
			`${STORE}:214 builder`,
			`${STORE}:215 builder`,
			`${STORE}:216 construction`,
			`${STORE}:217 builder`,
			`${STORE}:218 globalObject`,
			`${STORE}:219 prefix`,
			`${STORE}:221 prefix`,
			// Round 6, throws and rejections: `reject` renamed; a string; an unlisted call; a held name; a condition; an
			// imported class with the prefix; a rethrow of a catch name written again, of a destructured catch, of a fulfilment
			// handler's parameter; `reject` handed on; `toError` handed an imported name (S5b); a `reject` of a string.
			`${STORE}:226 rejectName`,
			`${STORE}:230 throwOperand`,
			`${STORE}:232 throwOperand`,
			`${STORE}:234 throwOperand`,
			`${STORE}:236 throwOperand`,
			`${STORE}:238 construction`,
			`${STORE}:238 prefix`,
			`${STORE}:238 throwOperand`,
			`${STORE}:244 throwOperand`,
			`${STORE}:251 throwOperand`,
			`${STORE}:256 throwOperand`,
			`${STORE}:263 rejectName`,
			`${STORE}:266 throwOperand`,
			`${STORE}:268 throwOperand`,
			// Round 6, forms the store does not use, which the rule allows nowhere: `Error.captureStackTrace`, a member of
			// the global object that is no error builder, a `reject` handed on uncalled.
			`${STORE}:276 builder`,
			`${STORE}:277 globalObject`,
			`${STORE}:278 rejectName`,
			// Round 7: `node:assert` and a re-export from a module the rule does not list; an abort's reason that is no
			// StoreError, and `throwIfAborted`; `Promise.reject` through a const key and a template key; `reject`
			// destructured through a computed key; keys the rule cannot read; `import()` and `require`.
			`${STORE}:283 importModule`,
			`${STORE}:284 importModule`,
			`${STORE}:290 abortThrow`,
			`${STORE}:290 throwOperand`,
			`${STORE}:291 throwOperand`,
			`${STORE}:292 abortThrow`,
			`${STORE}:294 throwOperand`,
			`${STORE}:295 throwOperand`,
			`${STORE}:296 rejectName`,
			`${STORE}:298 unresolvedKey`,
			`${STORE}:299 unresolvedKey`,
			`${STORE}:300 unresolvedKey`,
			`${STORE}:301 dynamicImport`,
			`${STORE}:302 dynamicImport`,
			// Round 8: names of listed modules the rule does not list for them (pi-utils' `withTimeout` by name, renamed,
			// as a string; a default import; `export { ... } from` and `export *`), loads by `import ... = require`;
			// a namespace import read through an unlisted name, a static key, and held whole; `import.meta.require`,
			// `process.getBuiltinModule` read and destructured, and `require` held.
			`${STORE}:309 importName`,
			`${STORE}:310 importName`,
			`${STORE}:311 importName`,
			`${STORE}:312 importName`,
			`${STORE}:315 importName`,
			`${STORE}:316 importName`,
			`${STORE}:317 dynamicImport`,
			`${STORE}:321 importName`,
			`${STORE}:322 importName`,
			`${STORE}:323 namespaceRead`,
			`${STORE}:324 importName`,
			`${STORE}:325 loader`,
			`${STORE}:326 loader`,
			`${STORE}:327 loader`,
			`${STORE}:328 dynamicImport`,
			// Round 9: CommonJS `module.require`.
			`${STORE}:330 loader`,
			// Round 19: the client boundary's reads outside the declarations it lists (another function, a function of a
			// listed name nested in another, a class and a `let` of listed names), and listed declarations reading what
			// their entries do not allow: `new Proxy` beside the engine's `Reflect.apply`, a plain Error in `float16Kind`,
			// a `reject` handed on in `columnRefused`, `new Proxy` and `new Function` named in `byteViewCopy`. Round 20:
			// `Reflect.apply` handed to `new Proxy` is no exact init of `reflectApply`.
			`${STORE}:340 builder`,
			`${STORE}:340 construction`,
			`${STORE}:340 construction`,
			`${STORE}:340 globalObject`,
			`${STORE}:345 builder`,
			`${STORE}:352 construction`,
			`${STORE}:356 construction`,
			`${STORE}:358 builder`,
			`${STORE}:358 construction`,
			`${STORE}:361 construction`,
			`${STORE}:361 throwOperand`,
			`${STORE}:366 rejectName`,
			`${STORE}:370 construction`,
			`${STORE}:370 construction`,
			// Round 19, throws of the round's forms where the rule does not take them: an unlisted static member, a `new`
			// of the static factory's class, a `let` written again, a `const` of an outer function thrown from a callback,
			// and a `let` never written again.
			`${STORE}:383 throwOperand`,
			`${STORE}:385 construction`,
			`${STORE}:385 throwOperand`,
			`${STORE}:387 throwOperand`,
			`${STORE}:390 throwOperand`,
			`${STORE}:395 throwOperand`,
			// Round 19, the held error thrown other than as its entry reads it: a fallback the rule does not list, `||`, a
			// get of two keys, another tier's map, a function inside `land`, a rejection, a method no entry names, and a
			// private method that is no listed helper; set with a plain Error, a string, a promise, a spread, a third
			// argument; the map held, iterated, and read with `?.`.
			`${STORE}:410 construction`,
			`${STORE}:410 throwOperand`,
			`${STORE}:411 throwOperand`,
			`${STORE}:412 throwOperand`,
			`${STORE}:413 heldUse`,
			`${STORE}:413 throwOperand`,
			`${STORE}:417 throwOperand`,
			`${STORE}:421 throwOperand`,
			`${STORE}:425 throwOperand`,
			`${STORE}:429 throwOperand`,
			`${STORE}:439 construction`,
			`${STORE}:439 heldWrite`,
			`${STORE}:440 heldWrite`,
			`${STORE}:441 heldWrite`,
			`${STORE}:442 heldWrite`,
			`${STORE}:443 heldWrite`,
			`${STORE}:444 heldUse`,
			`${STORE}:445 heldUse`,
			`${STORE}:446 heldUse`,
			// The prefix spelled in a file that imports the store's StoreError.
			`${USER}:5 prefix`,
		]);
	});

	it("finds a store module whose StoreError writes no prefix and that declares no listed helper or held map", async () => {
		expect(rows(await lintFixture("sql-store-error", "no-factory"))).toEqual([
			`${STORE}:2 builder`,
			`${STORE}:2 heldDeclaration`,
			`${STORE}:2 helper`,
			`${STORE}:2 helper`,
			`${STORE}:2 helper`,
			`${STORE}:2 helper`,
			`${STORE}:2 noFactory`,
			`${STORE}:5 construction`,
		]);
	});

	it("passes each listed throw, construction, builder read and import name, and the factory's prefix", async () => {
		expect(await lintFixture("sql-store-error", "good")).toEqual([]);
	});

	/** What the held-type tree's map declaration refuses: the entry, and so its throw, read as any other. */
	const REFUSED = [`${STORE}:3 heldDeclaration`, `${STORE}:29 throwOperand`];
	const DECLARED = "readonly #failed = new Map<string, Error>();";
	const HELD = "readonly #failed = new Map<string, StoreError>();";

	/** The held-type tree's store with each `[from, to]` written and `tail` appended, linted as a tree of its own. */
	async function heldVariant(edits: ReadonlyArray<readonly [string, string]>, tail = ""): Promise<string[]> {
		let store = await Bun.file(path.join(FIXTURES, "sql-store-error", "held-type", STORE)).text();
		for (const [from, to] of edits) {
			expect(store.split(from)).toHaveLength(2);
			store = store.replace(from, to);
		}
		store += tail;
		using dir = TempDir.createSync("@omp-sql-store-error-held-");
		fs.mkdirSync(path.dirname(dir.join(STORE)), { recursive: true });
		await Bun.write(dir.join(STORE), store);
		return rows(await runOxlint({ root: dir.path(), rules: { "omp/sql-store-error": ["error"] } }));
	}

	it("refuses the held-errors entry where the map is declared to hold an Error", async () => {
		expect(rows(await lintFixture("sql-store-error", "held-type"))).toEqual(REFUSED);
	});

	it("takes the held throw where the map is declared `readonly #failed = new Map<K, StoreError>()`", async () => {
		expect(await heldVariant([[DECLARED, HELD]])).toEqual([]);
	});

	it.each([
		["a union with Error", "readonly #failed = new Map<string, StoreError | Error>();"],
		["no type arguments", "readonly #failed = new Map();"],
		["no readonly", "#failed = new Map<string, StoreError>();"],
		["static", "static readonly #failed = new Map<string, StoreError>();"],
		["an annotation", "readonly #failed: Map<string, Error> = new Map<string, StoreError>();"],
		["initial entries", "readonly #failed = new Map<string, StoreError>(Object.entries({}));"],
	])("refuses the held-errors entry where the map's declaration has %s", async (_form, declaration) => {
		expect(await heldVariant([[DECLARED, declaration]])).toEqual(REFUSED);
	});

	it("refuses the held-errors entry where the class has no method of the entry's name", async () => {
		expect(
			await heldVariant([
				[DECLARED, HELD],
				["\tland(hash: string): void {", "\tlanded(hash: string): void {"],
			]),
		).toEqual(REFUSED);
	});

	/**
	 * Round 20. The held-type store with its map declared to hold StoreError (clean as it is), with `methods` written
	 * into SqlBlobTier after `land` from line 32, other `[from, to]` edits, and `tail` appended from the line after the
	 * store's last.
	 */
	const LAND_END = "is still queued`);\n\t}\n";
	const shaped = (methods: readonly string[], edits: ReadonlyArray<readonly [string, string]> = [], tail = "") => {
		const written: Array<readonly [string, string]> = [[DECLARED, HELD]];
		if (methods.length > 0) written.push([LAND_END, `${LAND_END}\n${methods.join("\n")}\n`]);
		return heldVariant([...written, ...edits], tail);
	};
	/** A listed async helper of SqlBlobTier's own, as the store's tier declares it. */
	const ROLLBACK = [
		"\tasync #sqliteRollbackFailure(err: unknown, again: unknown): Promise<AggregateError> {",
		'\t\tconst message = "a blob tier transaction failed and its ROLLBACK failed too";',
		"\t\treturn new AggregateError([err, again], message, { cause: new StoreError(message) });",
		"\t}",
	];

	it("takes a listed async helper's call only under `await`: without it, the value is a promise", async () => {
		const rollback = [
			"",
			"\tasync rollback(hash: string, err: unknown): Promise<void> {",
			'\t\tif (hash === "awaited") throw await this.#sqliteRollbackFailure(err, hash);',
			'\t\tif (hash === "thrown") throw this.#sqliteRollbackFailure(err, hash);',
			"\t\tconst failure = this.#sqliteRollbackFailure(err, hash);",
			'\t\tif (hash === "named") throw failure;',
			"\t\tthis.#failed.set(hash, await this.#sqliteRollbackFailure(err, hash));",
			"\t\tthis.#failed.set(hash, this.#sqliteRollbackFailure(err, hash));",
			"\t}",
		];
		// Thrown, bound to a `const` and thrown, and set into the held map without `await`; the awaited throw (38) and
		// the awaited set (42) are taken.
		expect(await shaped([...ROLLBACK, ...rollback])).toEqual([
			`${STORE}:39 throwOperand`,
			`${STORE}:41 throwOperand`,
			`${STORE}:43 heldWrite`,
		]);
		// As `land`'s fallback.
		expect(
			await shaped(ROLLBACK, [
				[
					"?? new StoreError(`session image ${hash} is still queued`)",
					"?? this.#sqliteRollbackFailure(hash, hash)",
				],
			]),
		).toEqual([`${STORE}:29 throwOperand`]);
	});

	it("refuses a held map's `set` whose result is used, and any reach of the field but a member read", async () => {
		const keep = [
			"\tkeep(hash: string, plain: Error): unknown {",
			'\t\tthis.#failed.set(hash, new StoreError("a write of the blob failed"));',
			'\t\tthis.#failed.set(hash, new StoreError("a write failed")).set(hash + "+", plain);',
			'\t\tconst again = this.#failed.set(hash, new StoreError("a write failed"));',
			'\t\tagain.set(hash + "+", plain);',
			'\t\tif (hash === "kept") return again;',
			"\t\tif (#failed in this) return undefined;",
			'\t\treturn this.#failed.set(hash, new StoreError("a write failed"));',
			"\t}",
		];
		// The set as a statement (33) is taken; a chained set, a kept map, `#failed in`, and a returned set are not.
		expect(await shaped(keep)).toEqual([
			`${STORE}:34 heldUse`,
			`${STORE}:35 heldUse`,
			`${STORE}:38 heldUse`,
			`${STORE}:39 heldUse`,
		]);
	});

	it("refuses a value set into the held map that a boundary function builds as a plain Error", async () => {
		const probe = ["\tprobe(hash: string): void {", "\t\tthis.#failed.set(hash, slotProbe());", "\t}"];
		const tail = ["function slotProbe(): Error {", '\treturn new Error("an engine assertion");', "}", ""].join("\n");
		expect(await shaped(probe, [], tail)).toEqual([`${STORE}:33 heldWrite`]);
	});

	it("allows the client boundary's reads only in their exact shapes", async () => {
		const tail = [
			'export const float16Kind = (whole: boolean) => (whole ? globalThis : Reflect.get(globalThis, "Float16Array"));',
			"export function byteViewCopy(clientKind: ErrorConstructor): Error {",
			"\tconst kind = clientKind;",
			'\treturn new kind("a byte copy failed");',
			"}",
			"const reflectGet = Reflect.get, sneaky = Reflect.get;",
			"const reflectApply = Reflect.construct;",
			"const { reflectOwnKeys } = { reflectOwnKeys: Reflect.ownKeys };",
			"export const heldErrorsClient = class {",
			"\tproxy(): unknown {",
			"\t\treturn new Proxy({}, {});",
			"\t}",
			"};",
			'export class columnRefused extends new Error("a refusal").constructor {}',
			"export const boundary = [reflectGet, sneaky, reflectApply, reflectOwnKeys];",
			"",
		].join("\n");
		// The whole global object handed out by `float16Kind`, and its Float16Array lookup read in a function rather
		// than as the const's init; `new` of a kind handed in; `Reflect` beside the exact init, for another operation,
		// or in a pattern; `new Proxy` in a class expression a listed `const` holds; and `new Error` in the `extends`
		// clause of a listed class, which no class body holds.
		expect(await shaped([], [], tail)).toEqual([
			`${STORE}:32 builder`,
			`${STORE}:32 globalObject`,
			`${STORE}:32 globalObject`,
			`${STORE}:35 construction`,
			`${STORE}:37 builder`,
			`${STORE}:38 builder`,
			`${STORE}:39 builder`,
			`${STORE}:42 construction`,
			`${STORE}:45 construction`,
		]);
	});

	it("reads a namespace's body, an enum member's initializer, a parameter property's default and `export =` as values", async () => {
		const tail = [
			"namespace Probe {",
			'\texport const assert = require("node:assert");',
			"\texport const held = globalThis;",
			"}",
			"enum Kind {",
			"\tA = globalThis.length,",
			"}",
			"export class Kept {",
			"\tconstructor(readonly kind: unknown = globalThis) {}",
			"}",
			"export const probes = [Probe, Kind, Kept];",
			"",
		].join("\n");
		expect(await shaped([], [], tail)).toEqual([
			`${STORE}:33 dynamicImport`,
			`${STORE}:34 globalObject`,
			`${STORE}:37 globalObject`,
			`${STORE}:40 globalObject`,
		]);
		// `export =` stands only in a module that exports nothing else.
		const exported = [
			["export class Store {", "class Store {"],
			["export class SqlBlobTier {", "class SqlBlobTier {"],
		] as const;
		expect(await shaped([], exported, "export = { Store, SqlBlobTier, held: globalThis };\n")).toEqual([
			`${STORE}:32 globalObject`,
		]);
	});

	it("trusts a helper's call only where it names the helper's own method, never by the name alone", async () => {
		const methods = [
			"\t#alterRefusal = (column: string): string => `a plain text about ${column}`;",
			"\t#grantsRefusal(lacking: string): StoreError {",
			"\t\treturn new StoreError(`the tier's login lacks ${lacking}`);",
			"\t}",
			"",
			"\trefuse(hash: string): void {",
			'\t\tif (hash === "granted") throw this.#grantsRefusal(hash);',
			'\t\tif (hash === "kept") this.#failed.set(hash, this.#grantsRefusal(hash));',
			'\t\tif (hash === "field") throw this.#alterRefusal(hash);',
			"\t\tthis.#failed.set(hash, this.#alterRefusal(hash));",
			"\t}",
		];
		const tail = [
			"export class FieldHelper {",
			"\t#sqliteRollbackFailure = async (err: unknown): Promise<StoreError> => new StoreError(String(err));",
			"",
			"\tasync refuse(err: unknown): Promise<never> {",
			"\t\tthrow await this.#sqliteRollbackFailure(err);",
			"\t}",
			"}",
			"export class GeneratorHelper {",
			"\t*#alterRefusal(column: string): Generator<never, StoreError> {",
			"\t\treturn new StoreError(column);",
			"\t}",
			"",
			"\trefuse(column: string): never {",
			"\t\tthrow this.#alterRefusal(column);",
			"\t}",
			"}",
			"export class AccessorHelper {",
			"\tget #grantsRefusal(): (lacking: string) => StoreError {",
			"\t\treturn lacking => new StoreError(lacking);",
			"\t}",
			"",
			"\trefuse(lacking: string): never {",
			"\t\tthrow this.#grantsRefusal(lacking);",
			"\t}",
			"}",
			"export class StaticHelper {",
			"\tstatic #alterRefusal(column: string): StoreError {",
			"\t\treturn new StoreError(column);",
			"\t}",
			"",
			"\trefuse(column: string): never {",
			"\t\tthrow this.#alterRefusal(column);",
			"\t}",
			"}",
			"export class NestedHelper {",
			"\t#alterRefusal(column: string): StoreError {",
			"\t\treturn new StoreError(column);",
			"\t}",
			"",
			"\tlater(column: string): () => never {",
			"\t\treturn () => {",
			"\t\t\tthrow this.#alterRefusal(column);",
			"\t\t};",
			"\t}",
			"",
			"\tunbound(column: string): () => never {",
			"\t\treturn function (this: NestedHelper) {",
			"\t\t\tthrow this.#alterRefusal(column);",
			"\t\t};",
			"\t}",
			"}",
			"",
		].join("\n");
		// SqlBlobTier declares #grantsRefusal as a method (its throw at 38 and its set at 39 are taken) and #alterRefusal
		// as a field, whose call throws a string (40) and sets it into the held map (41), while the store's class
		// declares the real #alterRefusal. A class that declares a listed name as an async field (48), a generator (57),
		// an accessor (66) or a static method called on an instance (75) gets no trust, and neither does a function's
		// own `this` (91); an arrow function's `this` is its method's (85).
		expect(await shaped(methods, [], tail)).toEqual([
			`${STORE}:40 throwOperand`,
			`${STORE}:41 heldWrite`,
			`${STORE}:48 throwOperand`,
			`${STORE}:57 throwOperand`,
			`${STORE}:66 throwOperand`,
			`${STORE}:75 throwOperand`,
			`${STORE}:91 throwOperand`,
		]);
	});

	it("refuses a listed helper that can run off the end of its body, where it returns `undefined`", async () => {
		const tail = [
			"export class NoElse {",
			"\t#alterRefusal(flag: boolean): StoreError | undefined {",
			'\t\tif (flag) return new StoreError("only some branches");',
			"\t}",
			"",
			"\trefuse(): never {",
			"\t\tthrow this.#alterRefusal(false);",
			"\t}",
			"}",
			"export class ElseEnds {",
			"\t#alterRefusal(flag: boolean): StoreError | undefined {",
			"\t\tif (flag) {",
			'\t\t\treturn new StoreError("one branch");',
			"\t\t} else {",
			"\t\t\tvoid flag;",
			"\t\t}",
			"\t}",
			"}",
			"export class CatchEnds {",
			"\t#alterRefusal(column: string): StoreError | undefined {",
			"\t\ttry {",
			"\t\t\treturn new StoreError(column);",
			"\t\t} catch {}",
			"\t}",
			"}",
			"export class LoopEnds {",
			"\t#alterRefusal(columns: string[]): StoreError | undefined {",
			"\t\tfor (const column of columns) return new StoreError(column);",
			"\t}",
			"}",
			"export class EveryPathReturns {",
			"\t#alterRefusal(flag: boolean): StoreError {",
			'\t\tif (flag) return new StoreError("one branch");',
			'\t\treturn new StoreError("the other branch");',
			"\t}",
			"}",
			"export class ElseThrows {",
			"\t#alterRefusal(flag: boolean): StoreError {",
			"\t\tif (flag) {",
			'\t\t\treturn new StoreError("one branch");',
			"\t\t} else {",
			'\t\t\tthrow new StoreError("the other branch");',
			"\t\t}",
			"\t}",
			"}",
			"export class FinallyThrows {",
			"\t#alterRefusal(column: string): StoreError {",
			"\t\ttry {",
			"\t\t\tvoid column;",
			"\t\t} finally {",
			"\t\t\tthrow new StoreError(column);",
			"\t\t}",
			"\t}",
			"}",
			"export class FinallyAfterReturn {",
			"\t#alterRefusal(column: string): StoreError {",
			"\t\ttry {",
			"\t\t\treturn new StoreError(column);",
			"\t\t} finally {",
			"\t\t\tvoid column;",
			"\t\t}",
			"\t}",
			"}",
			"export class AsyncNoElse {",
			"\tasync #sqliteRollbackFailure(err: unknown): Promise<StoreError | undefined> {",
			'\t\tif (err) return new StoreError("rolled back");',
			"\t}",
			"",
			"\tasync refuse(err: unknown): Promise<never> {",
			"\t\tthrow await this.#sqliteRollbackFailure(err);",
			"\t}",
			"}",
			"",
		].join("\n");
		// A helper with no `else` (33, whose throw at 38 is the call it trusts), an `else` that ends (42), a `catch` that
		// ends (51), a loop (58) and an async helper with no `else` (96, whose awaited throw at 101 the rule trusts) can
		// each return `undefined`. Controls: a `return` after the `if` (63), an `else` that throws (69), a `finally` that
		// throws (78) and a `finally` after the block's `return` (87) end every path.
		expect(await shaped([], [], tail)).toEqual([
			`${STORE}:33 helperEnd`,
			`${STORE}:42 helperEnd`,
			`${STORE}:51 helperEnd`,
			`${STORE}:58 helperEnd`,
			`${STORE}:96 helperEnd`,
		]);
	});

	it("takes the helper and the imported names the trial's store adds: #unmeasured, decodeJsonEscapes, emptyReadCover", async () => {
		const methods = [
			"\t#unmeasured(path: string): StoreError {",
			"\t\treturn new StoreError(`the row of ${path} has no byte_len`);",
			"\t}",
			"",
			"\tmeasured(path: string, byteLen: number | null): number {",
			"\t\tif (byteLen === null) throw this.#unmeasured(path);",
			"\t\treturn byteLen;",
			"\t}",
		];
		const tail =
			'import { decodeJsonEscapes } from "./blob-store";\nimport { emptyReadCover } from "./indexed-session-storage";\n';
		expect(await shaped(methods, [], tail)).toEqual([]);
	});

	it("refuses a value set into the held map that a `catch` clause or a rejection handler caught, or a helper returns from one", async () => {
		const methods = [
			"\t#grantsRefusal(lacking: string): StoreError {",
			"\t\ttry {",
			"\t\t\tslotReader();",
			"\t\t} catch (failure) {",
			"\t\t\treturn failure as StoreError;",
			"\t\t}",
			"\t\treturn new StoreError(`the tier's login lacks ${lacking}`);",
			"\t}",
			"",
			"\tcaught(hash: string): Promise<void> {",
			"\t\ttry {",
			"\t\t\tslotReader();",
			"\t\t} catch (failure) {",
			'\t\t\tif (hash === "again") throw failure;',
			'\t\t\tif (hash === "wrapped") this.#failed.set(hash, new StoreError("a probe failed", { cause: failure }));',
			"\t\t\tconst kept = failure;",
			'\t\t\tif (hash === "kept") this.#failed.set(hash, kept);',
			"\t\t\tif (failure instanceof Error) this.#failed.set(hash, failure);",
			"\t\t}",
			'\t\tif (hash === "boundary") this.#failed.set(hash, slotProbe());',
			'\t\tif (hash === "helper") throw this.#grantsRefusal(hash);',
			"\t\tthis.#failed.set(hash, this.#grantsRefusal(hash));",
			"\t\treturn Promise.resolve().then(slotReader, failure => {",
			"\t\t\tthis.#failed.set(hash, failure);",
			"\t\t});",
			"\t}",
		];
		const tail = [
			"function slotReader(): never {",
			'\tthrow new Error("an engine assertion");',
			"}",
			"function slotProbe(): Error {",
			'\treturn new Error("an engine assertion");',
			"}",
			"",
		].join("\n");
		// The caught boundary error set as it is (49), through a `const` (48) and from a rejection handler (55) is held
		// as a boundary function's own Error is (51), and so is a helper's call one of whose returns is a caught value
		// (53). Thrown again (45), wrapped in a StoreError (46) and thrown through that helper (52), it is taken.
		expect(await shaped(methods, [], tail)).toEqual([
			`${STORE}:48 heldWrite`,
			`${STORE}:49 heldWrite`,
			`${STORE}:51 heldWrite`,
			`${STORE}:53 heldWrite`,
			`${STORE}:55 heldWrite`,
		]);
	});

	it("reads the name an `import x = N.y` aliases as a value, and refuses the alias", async () => {
		const tail = [
			"import aliasGlobal = globalThis;",
			"import aliasReflect = Reflect;",
			"import aliasReject = Promise.reject;",
			"import aliasNested = globalThis.Reflect;",
			"export const aliases = [aliasGlobal, aliasReflect, aliasReject, aliasNested];",
			"",
		].join("\n");
		expect(await shaped([], [], tail)).toEqual([
			`${STORE}:32 globalObject`,
			`${STORE}:32 importAlias`,
			`${STORE}:33 builder`,
			`${STORE}:33 importAlias`,
			`${STORE}:34 importAlias`,
			`${STORE}:35 globalObject`,
			`${STORE}:35 importAlias`,
		]);
	});

	/** The byte-view copy over the module's own map of the engine's kinds (clean), each edit written, `extra` after. */
	const KINDS_LIST =
		'\t([Uint8Array, ...(typeof float16Kind === "function" ? [float16Kind] : [])] as Uint8ArrayConstructor[]).map(kind => [kind.name, kind]),';
	const TO_ERROR = 'import { toError } from "@oh-my-pi/pi-utils";';
	const views = (edits: ReadonlyArray<readonly [string, string]> = [], extra: readonly string[] = []) => {
		let text = [
			'const float16Kind: unknown = Reflect.get(globalThis, "Float16Array");',
			"const byteViewKinds = new Map<string, Uint8ArrayConstructor>(",
			KINDS_LIST,
			");",
			"export function byteViewCopy(view: Uint8Array, named: string): ArrayBufferView {",
			"\tconst kind = named ? byteViewKinds.get(named) : undefined;",
			"\treturn kind !== undefined ? new kind(view.buffer, 0, view.length) : view;",
			"}",
			"",
		].join("\n");
		for (const [from, to] of edits) {
			expect(text.split(from)).toHaveLength(2);
			text = text.replace(from, to);
		}
		return text + extra.map(line => `${line}\n`).join("");
	};

	it("takes a byte view's kind from the module's own map of the engine's typed array kinds", async () => {
		expect(await shaped([], [], views())).toEqual([]);
	});

	it.each([
		[
			"takes a kind handed in",
			[],
			[
				"export function supply(key: string, supplied: Uint8ArrayConstructor): void {",
				"\tbyteViewKinds.set(key, supplied);",
				"}",
			],
		],
		[
			"holds an entry that is no kind",
			[[KINDS_LIST, '\t[["Uint8Array", Uint8Array], ["Error", toError as unknown as Uint8ArrayConstructor]],']],
			[TO_ERROR],
		],
		[
			"picks another value than the kind",
			[["[kind.name, kind]", "[kind.name, toError as unknown as Uint8ArrayConstructor]"]],
			[TO_ERROR],
		],
		["is exported", [["const byteViewKinds", "export const byteViewKinds"]], []],
		["is handed on", [], ["export const kinds = byteViewKinds;"]],
		["is exported by name", [], ["export { byteViewKinds };"]],
	] as const)("refuses a byte view's kind where the map %s", async (_form, edits, extra) => {
		expect(await shaped([], [], views(edits, extra))).toEqual([`${STORE}:38 construction`]);
	});

	it("refuses each reach of the held map past its own called members", async () => {
		const reach = [
			"\treach(hash: string, plain: Error): void {",
			"\t\tMap.prototype.set.call(this.#failed, hash, plain);",
			"\t\tthis.#failed.set?.(hash, plain as StoreError);",
			"\t\tconst self = this;",
			"\t\tself.#failed.set(hash, plain as StoreError);",
			"\t\tconst { set } = this.#failed;",
			"\t\tset.call(this.#failed, hash, plain);",
			"\t}",
		];
		// `Map.prototype.set.call`, an optional call, an alias of `this`, a destructured member and its `.call`.
		expect(await shaped(reach)).toEqual([
			`${STORE}:33 heldUse`,
			`${STORE}:34 heldUse`,
			`${STORE}:36 heldUse`,
			`${STORE}:37 heldUse`,
			`${STORE}:38 heldUse`,
		]);
	});
});
