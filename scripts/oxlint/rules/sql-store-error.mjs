// omp/sql-store-error: the SQL session store throws and builds only the errors this rule lists, and writes its
// message prefix in one place, so storeErrorFields never drops a message the store wrote.
//
// `storeErrorFields` (packages/coding-agent/src/session/sql-session-storage.ts) decides an error's provenance by its
// type: a StoreError keeps its message on the store's warnings, and any other error is the driver's, whose message
// is dropped. So the rule holds two things, each by an allowlist of syntax, not by following values.
//
// 1. One factory writes the prefix. The store module's top-level `class StoreError extends Error` writes
//    `SqlSessionStorage: ` before the message it is given (`super(\`SqlSessionStorage: ${message}\`, ...)`). No other
//    place, in the store or in any file the rule lints, spells the prefix, the store's name before a colon, or a
//    string that ends with a start of the store's name (`"SqlSession"`, a constant `"SqlSessionStorage"`): a store
//    message then exists only inside a StoreError.
// 2. In the store module, only listed errors are thrown or built:
//    - `throw` and `reject(...)` (`Promise.reject`, or the `reject` `Promise.withResolvers` gives) take
//      only `new StoreError(...)` or `new` of a top-level class of the module that extends it; `new` of a listed
//      imported error class or of a listed error class the module declares; a call of a listed imported error
//      function; a call of a listed store helper, by the declaration it names, never by its name alone:
//      `this.#helper(...)` where the class of that `this` declares `#helper` as a method of `this`'s kind (static
//      or not; not a field, an accessor or a generator; under `await` when it is `async`: unawaited, its call is a
//      promise), each of whose returns is one of these and whose body cannot run off its end (a `return` or a
//      `throw` ends each path, read as `canEnd` gives); the rollback failure's AggregateError (below); or a
//      rethrow: the name a `catch` clause binds, or the first parameter of a rejection handler (`.catch(h)`,
//      `.then(_, h)`), written nowhere else. A `throw` (only
//      a `throw`) of `this.#map.get(key) ?? <one of these>` is read in the one method its `HELD_ERRORS` entry
//      names, where the class declares `readonly #map = new Map<K, StoreError>()`, sets into it only a value of
//      these forms but a rethrow (a call of a function of the file each of whose returns is one counts, and a
//      helper counts only when each of its returns does; the boundary's plain Error does not, and neither does a
//      value a `catch` clause or a rejection handler caught: it may be any error, the boundary's among them), each
//      `set` a statement of its own (the map a `set` returns is the map), and reaches the field only as
//      `this.#map.get`, `set`, `has`, `delete` and `clear` called (`#map in x` is a finding too);
//    - `new X(...)` takes only a listed constructor: StoreError and its classes, the listed error classes, the
//      listed constructors that build no error (global or imported), a top-level class of the module that extends
//      nothing (or a listed constructor that builds no error) and returns nothing from its constructor;
//    - a built-in that can build an error (`Error`, `TypeError`, `AggregateError`, ..., `Reflect`, `Function`,
//      `eval`, `Proxy`, `structuredClone`) is read only as StoreError's superclass, a listed declared class's
//      superclass, the right side of `instanceof`, and `new AggregateError(errors, message, { cause: new
//      StoreError(...) })`, the SQLite rollback failure, which callers read as one AggregateError of both failures
//      and storeErrorFields reads through its StoreError cause;
//    - the global object (`globalThis`, `global`, `window`, `self`) is not read at all;
//    - a `.constructor(...)` call, and a `reject` bound under another name or read where it is not called, are
//      findings (`new Promise(executor)` is no listed constructor);
//    - a member's name is read through a static computed key as through a dot (`Promise["reject"]`,
//      ``Promise[`reject`]``, `Promise[method]` with `const method = "reject"`, `{ ["reject"]: fail }`); a computed key
//      the rule cannot read is a finding where it is called, destructured, or read off `Promise`;
//    - `abort(reason)` takes what `throw` takes, and `throwIfAborted()`, which throws a signal's reason, is a finding;
//    - values are imported only from the modules the rule lists, each with why, and of each module only the names it
//      lists: a module, and any name of it, can throw its own errors with any text (`node:assert` does, and
//      pi-utils' `withTimeout` rejects with `new Error(text)` for the text it is handed). The name is the one the
//      module exports, whatever the store calls it: `{ withTimeout as wait }` imports `withTimeout`, a default
//      import `default`, `export { x } from` the name `x`, and `export * from` every name, which is a finding. A
//      namespace import (`import * as fs`) is read only through a listed name (`fs.statSync`), and any other read of
//      it (`fs.rmSync`, `fs[key]`, `fs` held or handed on) is a finding, since the namespace reaches every name of
//      the module. The rule lists the names read through a namespace import instead of refusing the import, because
//      the store reads `node:fs`, `node:os` and `node:path` each through one, by one to three names. `import type`,
//      and an import whose every name is written `type` (`import { type X } from`), build nothing and are not read;
//    - a module is not loaded at run time: `import()`, `import x = require(...)` and any read of `require` (a call,
//      or the function held, as `const load = require`) are findings, and `process`, `import.meta` and `module`,
//      through which one loads (`process.getBuiltinModule(...)`, `import.meta.require(...)`, `module.require(...)`),
//      are read only through the members the rule lists of each (the store reads `process.pid`, and nothing of
//      `import.meta` or `module`).
//    - the client boundary (`CLIENT_BOUNDARY`: `heldErrorsClient`, the engine-own readers it is built on, and
//      `columnRefused`) reads `Reflect`, the global object, `new Proxy` and `new Error` where its entry lists each,
//      `Reflect`, the global object and a typed array kind each only in the one shape the store writes (see the
//      entries), and `heldErrorsClient` alone hands a client's `then` the promise's own `reject`. The errors it
//      builds are never store messages: an engine assertion at module load, or a refusal of a client's value that
//      `SqlDriverError.of` holds as it holds the client's own. Outside those declarations each read is a finding.
//    - a name in a type builds nothing and is not read; a namespace's body, an enum member's initializer, a
//      parameter property's default, `export =` and the name an `import x = N.y` aliases are values, and are read
//      as any other. An `import x = N.y` alias is a finding too: it reads a value under another name, which the rule
//      reads by its own name where it is used (`import fail = Promise.reject`), and the store writes none.
// Each allowance is one the store uses; a check of the store that needs no allowance gets none. `Promise.any` is no
// finding: it rejects with an AggregateError of what it was given, and storeErrorFields keeps the message of each
// StoreError it holds, however deep (a `Promise.any` of a `Promise.any`).
//
// Known limits. storeErrorFields drops the text of an error that is not a StoreError on purpose, so a form the rule
// misses loses a store message from the log and leaks nothing. The rule therefore closes the forms store code would
// write and does not detect these contrived ones, each with why real code does not write it:
//    - a thenable object (`await { then: (_ok, fail) => fail("...") }`): the warning-level `unicorn(no-thenable)`
//      already flags it, so the tree has none;
//    - a generator's `.throw(...)` (`(function* () {})().throw("...")`): code throws where it is, not through a
//      generator it made only to throw;
//    - a reflective read of a constructor (`Object.getPrototypeOf(StoreError)`, which is `Error`): code names the
//      class it builds;
//    - a key the rule cannot read, off a `withResolvers()` result held in a variable, called by another name (`const
//      fail = deferred[key]; fail("...")`): code destructures `reject`, or calls `deferred.reject`, by its name;
//    - `abort` or `throwIfAborted` reached through `.call` (`AbortSignal.abort.call(AbortSignal, "...")`,
//      `signal.throwIfAborted.call(signal)`): code calls a method, not its `call`;
//    - `AbortSignal.abort` held in a variable, or `throwIfAborted` bound (`const check =
//      signal.throwIfAborted.bind(signal)`): code calls each where it reads it.
// Anything else is a finding that names the expression, whatever its argument. Each list entry gives its reason.
import { repoPath } from "../repo-path.mjs";

const PREFIX = "SqlSessionStorage:";
const STORE_NAME = "SqlSessionStorage";
const STORE_ERROR = "StoreError";
/** The store module, from the repository root. */
const STORE_MODULE = "packages/coding-agent/src/session/sql-session-storage.ts";
/** The shortest start of the store's name that a string may not end with: "Sql". */
const SHORTEST_NAME_START = 3;

/** The errors the store may build from other modules: `new` of a class, or a call of a function. */
const IMPORTED_ERRORS = new Map([
	[
		"SessionAppendBatchRolledBackError",
		{
			from: "./indexed-session-storage",
			call: "new",
			why: "the indexed storage's refusal of an append batch that rolled back; its caller retries each append on its own",
		},
	],
	[
		"SessionCaptureReservedError",
		{
			from: "./session-storage",
			call: "new",
			why: "every session storage's refusal of a capture another holder reserved; its caller matches it by type, and its message names the path, not the store",
		},
	],
	[
		"SessionClaimRefusedError",
		{
			from: "./session-storage",
			call: "new",
			why: "every session storage's refusal of a claim the database answered; recovery matches it by type and reads the answer off its cause",
		},
	],
	[
		"SessionLeaseLostError",
		{
			from: "./session-storage",
			call: "new",
			why: "every session storage's refusal of a write whose lease another process holds; callers match it by type",
		},
	],
	[
		"SessionReadConflictError",
		{
			from: "./session-storage",
			call: "new",
			why: "every session storage's report of a session replaced while it was read; readers match it by type",
		},
	],
	[
		"SessionWriteConflictError",
		{
			from: "./session-storage",
			call: "new",
			why: "every session storage's refusal of a rewrite of a changed session; writers match it by type",
		},
	],
	[
		"SqlDriverError",
		{
			from: "./session-storage",
			call: "static",
			member: "of",
			why: "the client's error, held: `SqlDriverError.of(error)` keeps a driver's, a pooler's or a wrapped client's error where no printer and no log reads its text, and carries the codes every classifier reads. It is the one error the store throws for what a client raised, so storeErrorFields drops that text on purpose",
		},
	],
	[
		"eexist",
		{
			from: "./session-storage-errors",
			call: "call",
			why: "the Node-shaped EEXIST error every indexed session storage gives a refused rename",
		},
	],
	[
		"enoent",
		{
			from: "./session-storage-errors",
			call: "call",
			why: "the Node-shaped ENOENT error every indexed session storage gives a missing path",
		},
	],
	[
		"storeUnavailable",
		{
			from: "./session-storage",
			call: "call",
			why: "the session storage's temporary refusal, whose code isPostgresLeaseFenceTimeout and recovery read",
		},
	],
]);
/** Error classes the store module declares that extend `Error`, not StoreError. */
const DECLARED_ERRORS = new Map([
	[
		"SessionRenameRaceError",
		"exported to the session manager, which matches it by type; its message names the paths, not the store",
	],
	[
		"LeaseFenceCause",
		"the cause of a PostgreSQL lease fence's refusal: no text, only the driver's codes, which recovery reads",
	],
]);
/**
 * Private methods of the store module's classes that build the errors it throws: each return is checked, and so is the
 * end of the body, where the method would return `undefined`.
 */
const HELPERS = new Map([
	[
		"#alterRefusal",
		"the refusal of a start-up ALTER the store's login may not run: it names the columns still to add and what to do, and returns a StoreError",
	],
	[
		"#grantsRefusal",
		"the refusal of a login that lacks the privileges the store uses: it names the grants to make, and returns a StoreError",
	],
	[
		"#sqliteRollbackFailure",
		"the SQLite rollback failure, an AggregateError of both failures with a StoreError cause",
	],
	[
		"#unmeasured",
		"the refusal of a row no build measured: it names the row and the byte_len backfill to run, and returns a StoreError",
	],
]);
/**
 * Errors a store class keeps in a map of its own and throws again, each entry keyed by `Class#method`, the one method
 * whose `throw this.<field>.get(key) ?? <a throwable value>` the rule reads; the same throw anywhere else is a
 * finding. The class must declare `readonly <field> = new Map<K, StoreError>()` (no annotation, no initial entries),
 * so the map's declared type holds only StoreError; each `this.<field>.set(key, value)` of the class must set a value
 * the store may throw (as `throw` takes it, or a call of a function of the file each of whose returns is one), never a
 * value a `catch` clause or a rejection handler caught (any error, the boundary's plain Error among them); and the
 * class may use the field only through `get`, `set`, `has`, `delete` and `clear`, so no value reaches it any other
 * way. The type alone does not hold it: an Error has StoreError's shape, so the writes are what the rule reads.
 */
const HELD_ERRORS = new Map([
	[
		"SqlBlobTier#land",
		{
			field: "#failed",
			why: "the last failure of each queued blob, a StoreError the pass that tried it built (its cause the write's error): the land that named the blob throws it, else a StoreError that the blob is still queued",
		},
	],
]);
/** Global constructors that build no error. */
const GLOBAL_CONSTRUCTORS = new Map([
	["DataView", "a view over bytes"],
	["Map", "a map"],
	["RegExp", "a regular expression"],
	["Set", "a set"],
	["TextDecoder", "a decoder"],
	["Uint32Array", "a typed array"],
	["Uint8Array", "a typed array"],
	["WeakMap", "a weak map"],
	["WeakSet", "a weak set"],
]);
/** Constructors of Bun's global namespace that build no error. */
const BUN_CONSTRUCTORS = new Map([
	["CryptoHasher", "a hash"],
	["SHA256", "a hash"],
]);
/** Imported constructors that build no error. */
const IMPORTED_CONSTRUCTORS = new Map([
	["ConcatSink", { from: "@oh-my-pi/pi-utils", why: "a byte sink" }],
	["IndexedSessionStorage", { from: "./indexed-session-storage", why: "the storage SqlSessionStorage extends" }],
]);
/**
 * The client boundary of the store module: `heldErrorsClient`, the engine-own readers it is built on, and the one
 * refusal that carries its own held twin. The store takes the engine's own `Reflect.get`, `Reflect.apply` and
 * `Reflect.ownKeys` when the module loads, before any client's code runs, and reads a client's values through them
 * alone, so a client that replaces the globals later changes none of its reads. Inside a declaration listed here the
 * rule allows what its `allow` names, and nowhere else in the store:
 *   - `reflect`: `Reflect`, read for the engine's own operations, only as the exact init of `reflectGet`,
 *     `reflectApply` or `reflectOwnKeys` (`Reflect.get` etc.) and as the callee of `float16Kind`'s lookup;
 *   - `global`: the global object, only as the first argument of the exact init
 *     `const float16Kind = Reflect.get(globalThis, "Float16Array")`, a builtin TypeScript's library does not declare;
 *   - `views`: `new` of a typed array kind the boundary looked up: a `const` of the function that builds it, bound
 *     to a `.get(...)` of the module's `byteViewKinds` map (through a condition whose other branch is `undefined`),
 *     never a name handed in, a global, an import or a class; it copies a client's bytes. The map is a top-level
 *     `const` the module does not export, built only of the engine's typed array kinds (each a global of
 *     {@link VIEW_KIND_NAMES} or the `float16Kind` lookup, as `[[key, kind], ...]` or `[kind, ...].map(kind =>
 *     [key, kind])`, a spread of a condition between such lists among them) and read only as `byteViewKinds.get(...)`
 *     called: no entry anyone hands in reaches it;
 *   - `proxy`: `new Proxy`, over the store's own empty target, which reads a client's options field by field;
 *   - `error`: `new Error(...)`, built and thrown. These errors are never store messages: an engine assertion at
 *     module load, or a refusal of a client's value that `SqlDriverError.of` holds as the client's own errors are;
 *   - `hold`: a `reject` read where it is not called, and a `reject(...)` the rule does not follow. The boundary
 *     hands a client's `then` the promise's own `reject` as the engine would, and rejects with what `SqlDriverError.of`
 *     built. This is the one place the rule stops reading what a promise rejects with; tests of the boundary's
 *     contract, not this rule, hold it: `packages/coding-agent/test/session/sql-session-driver-text.test.ts` (a
 *     client whose errors, answers or options run its code when read) and `sql-session-held-parity.test.ts`.
 */
const CLIENT_BOUNDARY = new Map([
	[
		"byteViewCopy",
		{ allow: ["error", "views"], why: "a client's byte view copied in its own kind, or refused out of bounds" },
	],
	[
		"columnRefused",
		{
			allow: ["error"],
			why: "the store's own refusal of an empty column, whose held twin a classifier walking the chain reads",
		},
	],
	["float16Kind", { allow: ["reflect", "global"], why: "`Float16Array` where this engine has it, read by name" }],
	[
		"heldErrorsClient",
		{
			allow: ["error", "proxy", "hold"],
			why: "the one place a client's error enters the store, held as a SqlDriverError",
		},
	],
	["reflectApply", { allow: ["reflect"], why: "the engine's own `Reflect.apply`, taken when the module loads" }],
	["reflectGet", { allow: ["reflect"], why: "the engine's own `Reflect.get`, taken when the module loads" }],
	["reflectOwnKeys", { allow: ["reflect"], why: "the engine's own `Reflect.ownKeys`, taken when the module loads" }],
	["slotProbe", { allow: ["error"], why: "an engine assertion at module load: the prototype has no such method" }],
	["slotReader", { allow: ["error"], why: "an engine assertion at module load: the prototype has no such getter" }],
]);
/**
 * The modules the store module imports values from, each with why, and the names it imports of each (for a namespace
 * import, the names it reads through it): a module, and any name of it, can throw its own errors with any text, so an
 * import from another module, or of another name, is a finding (`import type` builds nothing and is not read).
 */
const IMPORTS = new Map([
	["node:crypto", { why: "the random bytes of the store's lease token", names: ["randomBytes"] }],
	[
		"node:fs",
		{
			why: "the size and descriptor of a local blob file the store streams; it rethrows the system's errors as they are",
			names: ["closeSync", "openSync", "statSync"],
		},
	],
	["node:os", { why: "the host name a lease row records", names: ["hostname"] }],
	["node:path", { why: "the paths of local blob files", names: ["join", "resolve"] }],
	[
		"@oh-my-pi/pi-utils",
		{
			why: "the logger, toError, the blob directory and the file locks every session storage uses",
			names: ["ConcatSink", "getBlobsDir", "isEnoent", "logger", "postmortem", "Snowflake", "toError"],
		},
	],
	["../utils/file-hash", { why: "the digest of a blob read as a stream", names: ["digestStream"] }],
	[
		"./blob-store",
		{
			why: "the blob reference prefix, the blob tier's interface, and the decoder of a JSON string's escapes, which reads a blob's text in parts and builds no error",
			names: ["BLOB_PREFIX", "decodeJsonEscapes"],
		},
	],
	[
		"./indexed-session-storage",
		{
			why: "the storage SqlSessionStorage extends, its append-batch refusal, and the empty read cover, a plain object",
			names: ["emptyReadCover", "IndexedSessionStorage", "SessionAppendBatchRolledBackError"],
		},
	],
	[
		"./session-entries",
		{
			why: "the size and entry type of a session's title slot",
			names: ["SESSION_TITLE_SLOT_BYTES", "SESSION_TITLE_SLOT_ENTRY_TYPE"],
		},
	],
	["./session-id-format", { why: "the canonical session id's pattern", names: ["CANONICAL_SESSION_ID_RE"] }],
	[
		"./session-spend",
		{ why: "the encoding of a session's spend summary", names: ["decodeSpendSummary", "encodeSpendSummary"] },
	],
	[
		"./session-staging",
		{
			why: "the age of stale staging and the bounds of UTF-8 parts",
			names: ["STALE_STAGING_MS", "utf8PartEnd", "utf8Parts"],
		},
	],
	[
		"./session-storage",
		{
			why: "the session storage contract: ids, leases and its typed refusals",
			names: [
				"canonicalSessionIdPrefixEnd",
				"driverText",
				"isCanonicalSessionIdPrefix",
				"isSessionStoreOutage",
				"MAX_SESSION_HEADER_NESTING",
				"MAX_STORED_SESSION_ID_CHARS",
				"readClientArray",
				"SessionCaptureReservedError",
				"SessionClaimRefusedError",
				"SessionLeaseLostError",
				"SessionReadConflictError",
				"SessionWriteConflictError",
				"SqlDriverError",
				"sessionHeaderIdInPrefix",
				"sessionIdRowKey",
				"sessionLeaseId",
				"storeUnavailable",
				"storedSessionHeader",
				"storedSessionId",
				"tryAcquireSessionLease",
			],
		},
	],
	["./session-storage-errors", { why: "the Node-shaped EEXIST and ENOENT errors", names: ["eexist", "enoent"] }],
	[
		"./sql-session-postgres-settings",
		{
			why: "the PostgreSQL connection settings and repair retries",
			names: ["PG_CONDITIONAL_PARAMETERS", "PG_REPAIR_RETRIES", "pgOpening"],
		},
	],
]);
/**
 * The objects through which a module loads at run time, each with the members the store reads of it and why: any
 * other read of one is a finding (`process.getBuiltinModule(...)`, `import.meta.require(...)`, `module.require(...)`).
 */
const LOADERS = new Map([
	["process", new Map([["pid", "the process id a lease row records"]])],
	["import.meta", new Map()],
	["module", new Map()],
]);
/** Built-ins that build an error, or anything at all, when read: the rule allows each only where it lists it. */
const BUILDERS = new Set([
	"Error",
	"EvalError",
	"RangeError",
	"ReferenceError",
	"SyntaxError",
	"TypeError",
	"URIError",
	"AggregateError",
	"SuppressedError",
	"DOMException",
	"Reflect",
	"Function",
	"eval",
	"Proxy",
	"structuredClone",
]);
const GLOBAL_OBJECTS = new Set(["globalThis", "global", "window", "self"]);
/** The engine's typed array kinds the boundary's `byteViewKinds` map may hold: a `new` of one copies bytes. */
const VIEW_KIND_NAMES = new Set([
	"Int8Array",
	"Uint8Array",
	"Uint8ClampedArray",
	"Int16Array",
	"Uint16Array",
	"Int32Array",
	"Uint32Array",
	"Float32Array",
	"Float64Array",
	"BigInt64Array",
	"BigUint64Array",
]);
/** The wrappers that leave a value as it is: `(x)`, `x as T`, `<T>x`, `x!`, `x satisfies T`, `x<T>`, `x?.y`. */
const WRAPPERS = new Set([
	"ParenthesizedExpression",
	"TSAsExpression",
	"TSTypeAssertion",
	"TSNonNullExpression",
	"TSSatisfiesExpression",
	"TSInstantiationExpression",
	"ChainExpression",
]);
const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);

/** The nearest function around a node, or undefined at the module's top level. */
function nearestFunction(node) {
	let at = node.parent;
	while (at && !FUNCTIONS.has(at.type)) at = at.parent;
	return at ?? undefined;
}

/** The value an expression hands on: through the wrappers, and the last expression of `(a, b)`. */
function bare(node) {
	while (node && (WRAPPERS.has(node.type) || node.type === "SequenceExpression")) {
		node = node.type === "SequenceExpression" ? node.expressions.at(-1) : node.expression;
	}
	return node;
}

/**
 * The name a member expression reads: `x.name`, `x.#name`, or a computed key that `resolve` reads as a static string
 * (`x["name"]`, ``x[`name`]``, `x[NAME]` with `const NAME = "name"`); undefined when it cannot.
 */
function memberKey(member, resolve) {
	if (member?.type !== "MemberExpression") return undefined;
	const key = member.property;
	if (!member.computed && key.type === "Identifier") return key.name;
	if (!member.computed && key.type === "PrivateIdentifier") return `#${key.name}`;
	return member.computed ? resolve(key) : undefined;
}

/** Whether a string spells the prefix, the store's name before a colon, or ends with a start of the store's name. */
function spellsPrefix(text) {
	if (text.includes(PREFIX) || new RegExp(`${STORE_NAME}\\s*:`).test(text)) return true;
	const end = text.trimEnd();
	for (let length = SHORTEST_NAME_START; length <= STORE_NAME.length; length++) {
		if (end.endsWith(STORE_NAME.slice(0, length))) return true;
	}
	return false;
}

/** Whether a node sits in a type (an annotation, an alias, an interface), where it builds nothing. */
function inType(node) {
	for (let child = node, parent = node.parent; parent; child = parent, parent = parent.parent) {
		if (WRAPPERS.has(parent.type)) {
			if (parent.expression === child) continue;
			return true;
		}
		// A namespace's body, an enum member's initializer, `export =` and the name a value `import x = N.y` aliases
		// hold values; a parameter property's parameter is the function's own parameter, and the left of `N.y` is
		// read where `N.y` is.
		if (parent.type === "TSModuleBlock") return false;
		if (parent.type === "TSEnumMember" && parent.initializer === child) return false;
		if (parent.type === "TSExportAssignment" && parent.expression === child) return false;
		if (parent.type === "TSImportEqualsDeclaration" && parent.moduleReference === child) {
			return parent.importKind === "type";
		}
		if (parent.type === "TSParameterProperty" && parent.parameter === child) continue;
		if (parent.type === "TSQualifiedName" && parent.left === child) continue;
		if (parent.type.startsWith("TS")) return true;
		if (FUNCTIONS.has(parent.type) || parent.type === "Program") return false;
	}
	return false;
}

/** Whether an identifier is a name a value is read by, not a key, a label or a specifier. */
function isRead(node) {
	const parent = node.parent;
	switch (parent?.type) {
		case "MemberExpression":
			return parent.object === node || parent.computed;
		case "Property":
			return parent.value === node || parent.computed;
		case "MethodDefinition":
		case "PropertyDefinition":
		case "AccessorProperty":
			return parent.computed && parent.key === node;
		case "ImportSpecifier":
		case "ImportDefaultSpecifier":
		case "ImportNamespaceSpecifier":
		case "ExportSpecifier":
		case "LabeledStatement":
		case "BreakStatement":
		case "ContinueStatement":
			return false;
		// `N.y`: `y` is a name of `N`, as a member's is.
		case "TSQualifiedName":
			return parent.left === node;
		default:
			return true;
	}
}

export default {
	meta: {
		type: "problem",
		docs: {
			description:
				"The SQL session store throws and builds only listed errors, and only its StoreError writes the `SqlSessionStorage:` prefix, so storeErrorFields keeps every message the store wrote.",
		},
		messages: {
			prefix:
				"`{{text}}` spells the store's message prefix `SqlSessionStorage:`, or ends with a start of the store's name, outside StoreError's constructor, the one place that writes it. Hand the text after the prefix to `new StoreError(...)`.",
			noFactory:
				"The store module declares no top-level `class StoreError extends Error` whose constructor writes the prefix (`super(`SqlSessionStorage: ${message}`, ...)`): the rule reads it as the one factory of store messages.",
			throwOperand:
				"`{{how}} {{operand}}`: the store throws only `new StoreError(...)` (or a class of the module that extends it), a listed error, a call of a listed helper's own declaration (a method the class of `this` declares, never a field, an accessor or a generator; under `await` when it is async: unawaited, its call is a promise), the rollback failure's AggregateError, or a rethrow of the name a `catch` clause or a rejection handler binds. Throw `new StoreError(...)`.",
			construction:
				"`new {{name}}(...)` builds what the rule does not list, so it may be an error whose message storeErrorFields drops. Throw `new StoreError(...)`, or list the constructor in scripts/oxlint/rules/sql-store-error.mjs with why it builds no error.",
			builder:
				"`{{name}}` can build an error, or anything, and is read here where the rule allows none (only StoreError's superclass, a listed declared class's, `instanceof` and the rollback failure's AggregateError). Throw `new StoreError(...)`.",
			globalObject:
				"`{{name}}` is the global object, read here as `{{text}}`: through it any builtin, an error constructor included, is reached unseen. The store reads no global through it; read the global by its own name.",
			rejectName:
				"`{{text}}` binds a promise's reject function under another name than `reject`, or reads it where it is not called: the rule checks what a store promise rejects with at each call of that name.",
			constructorCall:
				"`{{name}}(...)` calls an object's constructor, which may be an error constructor read unseen. Throw `new StoreError(...)`.",
			importModule:
				"`{{name}}` is imported by the store module but not listed in scripts/oxlint/rules/sql-store-error.mjs: a module can throw its own errors, with any text, which storeErrorFields drops. Use a listed module, or list this one with why.",
			importName:
				"`{{name}}` of `{{module}}` is imported by the store module but not listed for that module in scripts/oxlint/rules/sql-store-error.mjs: a name of a listed module can throw its own errors with any text (`withTimeout` of @oh-my-pi/pi-utils rejects with `new Error(text)`), which storeErrorFields drops. Use a listed name, or list this one with why.",
			namespaceRead:
				"`{{text}}` reads the namespace import of `{{module}}` other than through a listed name: the namespace reaches every name of the module, and a name can throw its own errors with any text. Read a listed name through it (`{{name}}.<name>`).",
			dynamicImport:
				"`{{text}}` loads a module at run time, which the rule cannot list: its errors, and the module's own, may carry any text. Import a listed module statically.",
			importAlias:
				"`{{text}}` reads a value under another name: the rule reads each value by its own name where it is used (`import fail = Promise.reject` is a promise's reject), and the store writes no `import x = N.y`. Read the value by its own name.",
			loader:
				"`{{text}}` reads `{{name}}` other than through a member the rule lists, and through it a module loads at run time (`process.getBuiltinModule(...)`, `import.meta.require(...)`, `module.require(...)`): its errors, and the module's own, may carry any text. Read only a listed member, or list this one with why.",
			abortThrow:
				"`{{text}}` throws an abort signal's reason, which may be any value with any text. Throw `new StoreError(...)`.",
			unresolvedKey:
				"`{{text}}` reads a computed key the rule cannot resolve to a static name, so it may be a promise's `reject`. Use the member's name.",
			helper:
				"`{{name}}` is listed as a helper that builds the store's errors, but the store module declares none of that name.",
			helperEnd:
				"`{{name}}` can run off the end of its body, where it returns `undefined`, and a `throw` of its call throws that. End each path of a listed helper with a `return` of a value the store may throw, or a `throw`.",
			heldDeclaration:
				"`{{entry}}` is listed in HELD_ERRORS, but the store module {{what}}: the rule reads its held throw only where the class declares `readonly {{field}} = new Map<K, StoreError>()` and the method exists.",
			heldWrite:
				"`{{text}}` sets into `{{field}}`, whose values `{{entry}}` throws again: set only a value the store may throw (`new StoreError(...)`, or a call of a function of the file each of whose returns is one), never one it caught, which may be any error.",
			heldUse:
				"`{{text}}` uses `{{field}}` other than through `get`, `set`, `has`, `delete` or `clear` called on `this.{{field}}`, each `set` a statement of its own (a `set` returns the map): a value could reach the map, whose values `{{entry}}` throws again, without the rule reading it.",
		},
		schema: [],
	},
	create(context) {
		const { sourceCode } = context;
		const file = repoPath(context);
		const inStore = file === STORE_MODULE;
		const shown = node => sourceCode.getText(node).replace(/\s+/g, " ").slice(0, 60);

		/** The findings reported, so that a node is reported once for each reason. */
		const reported = new Set();
		const report = (node, messageId, data) => {
			// Each missing helper is named: they are all reported on the module.
			const key = `${node.start}:${node.end}:${messageId}${messageId === "helper" ? `:${data.name}` : ""}`;
			if (reported.has(key)) return;
			reported.add(key);
			context.report({ node, messageId, data });
		};

		/** The variable a name refers to where it is read, or null for a global (a name the file does not bind). */
		const variableOf = identifier => {
			for (let scope = sourceCode.getScope(identifier); scope; scope = scope.upper) {
				const variable = scope.set.get(identifier.name);
				if (variable) return variable.defs.length > 0 ? variable : null;
			}
			return null;
		};
		const writtenAfter = variable => variable.references.some(reference => reference.isWrite() && !reference.init);
		/**
		 * The static string an expression is: a string literal, a template with no expression, or a `const` bound to
		 * one and never written. Undefined when it is not one.
		 */
		const staticString = (node, depth = 0) => {
			const value = bare(node);
			if (value?.type === "Literal" && typeof value.value === "string") return value.value;
			if (value?.type === "TemplateLiteral" && value.expressions.length === 0) return value.quasis[0].value.cooked;
			if (value?.type !== "Identifier" || depth > 8) return undefined;
			const variable = variableOf(value);
			const def = variable?.defs.length === 1 ? variable.defs[0] : undefined;
			if (def?.type !== "Variable" || def.parent?.kind !== "const" || def.node.id !== def.name) return undefined;
			if (writtenAfter(variable)) return undefined;
			return staticString(def.node.init, depth + 1);
		};
		const memberName = member => memberKey(member, staticString);
		const isGlobal = (node, names) =>
			node?.type === "Identifier" && names.has(node.name) && variableOf(node) === null;

		/** The store's StoreError class (the factory), and its constructor, set at the module's start. */
		let factory = null;
		let factoryConstructor = null;
		const isTopLevel = node =>
			node.parent?.type === "Program" ||
			((node.parent?.type === "ExportNamedDeclaration" || node.parent?.type === "ExportDefaultDeclaration") &&
				node.parent.parent?.type === "Program");
		const insideFactory = node => {
			for (let at = node; at; at = at.parent) if (at === factoryConstructor) return true;
			return false;
		};

		/** What a top-level class of the store module is: "store", "declared", "plain", or null when not listed. */
		const classKind = (node, seen = new Set()) => {
			if (!node || seen.has(node) || !isTopLevel(node) || !node.id) return null;
			seen.add(node);
			if (node === factory) return "store";
			const superClass = bare(node.superClass);
			if (DECLARED_ERRORS.has(node.id.name)) return isGlobal(superClass, new Set(["Error"])) ? "declared" : null;
			const returns = node.body.body.some(
				item =>
					item.type === "MethodDefinition" &&
					item.kind === "constructor" &&
					returnsOf(item.value).some(statement => statement.argument),
			);
			if (!superClass) return returns ? null : "plain";
			if (superClass.type !== "Identifier") return null;
			const variable = variableOf(superClass);
			if (variable === null || variable.defs.length !== 1 || writtenAfter(variable)) return null;
			const def = variable.defs[0];
			if (def.type === "ImportBinding") return importedAs(def, IMPORTED_CONSTRUCTORS) && !returns ? "plain" : null;
			if (def.type !== "ClassName") return null;
			const kind = classKind(def.node, seen);
			if (kind === "store") return "store";
			return kind === "plain" && !returns ? "plain" : null;
		};
		/** The return statements of a function, not of the functions inside it. */
		const returnsOf = fn => {
			const out = [];
			const walk = node => {
				if (!node || typeof node.type !== "string") return;
				if (node.type === "ReturnStatement") out.push(node);
				for (const [key, value] of Object.entries(node)) {
					if (key === "parent" || value === null || typeof value !== "object") continue;
					for (const child of Array.isArray(value) ? value : [value]) {
						if (child && typeof child.type === "string" && !FUNCTIONS.has(child.type)) walk(child);
					}
				}
			};
			walk(fn.body);
			return out;
		};
		/**
		 * Whether control can run off the end of a statement: where a helper's body can, the helper returns `undefined`. A
		 * `return` or a `throw` cannot; a block can when each statement in it can (a statement that cannot leaves the rest
		 * unreached); an `if` can when it has no `else` or when either branch can; a `try` can when its block or its
		 * `catch` can, unless its `finally` cannot. Any other statement can, a loop, a `switch`, a labeled statement, a
		 * `break` and a `continue` among them: the rule does not follow where they jump, and a helper ends each path in
		 * a `return` or a `throw` of its own.
		 */
		const canEnd = node => {
			switch (node?.type) {
				case "ReturnStatement":
				case "ThrowStatement":
					return false;
				case "BlockStatement":
					return node.body.every(canEnd);
				case "IfStatement":
					return node.alternate === null || canEnd(node.consequent) || canEnd(node.alternate);
				case "TryStatement":
					if (node.finalizer && !canEnd(node.finalizer)) return false;
					return canEnd(node.block) || (node.handler !== null && canEnd(node.handler.body));
				default:
					return true;
			}
		};
		/** Whether an import binding imports an entry of `list` from the module the entry names. */
		const importedAs = (def, list) => {
			const specifier = def.node;
			if (specifier?.type !== "ImportSpecifier") return false;
			const imported = specifier.imported?.name ?? specifier.imported?.value;
			const entry = list.get(imported);
			return entry !== undefined && def.parent?.source?.value === entry.from;
		};

		/** What a `new` callee is: "store", "declared", "imported", "plain", "aggregate", or null when not listed. */
		const constructorKind = newNode => {
			const callee = bare(newNode.callee);
			if (callee?.type === "MemberExpression" && !callee.computed && isGlobal(callee.object, new Set(["Bun"]))) {
				return BUN_CONSTRUCTORS.has(memberName(callee)) ? "plain" : null;
			}
			if (callee?.type !== "Identifier") return null;
			const variable = variableOf(callee);
			if (variable === null) {
				if (GLOBAL_CONSTRUCTORS.has(callee.name)) return "plain";
				return callee.name === "AggregateError" && isRollbackFailure(newNode) ? "aggregate" : null;
			}
			if (variable.defs.length !== 1 || writtenAfter(variable)) return null;
			const def = variable.defs[0];
			if (def.type === "ImportBinding") {
				if (importedAs(def, IMPORTED_ERRORS) && IMPORTED_ERRORS.get(importName(def)).call === "new")
					return "imported";
				return importedAs(def, IMPORTED_CONSTRUCTORS) ? "plain" : null;
			}
			return def.type === "ClassName" ? classKind(def.node) : null;
		};
		const importName = def => def.node.imported?.name ?? def.node.imported?.value;
		/** `new AggregateError(errors, message, { cause: new StoreError(...) })`: the SQLite rollback failure. */
		const isRollbackFailure = newNode => {
			const options = bare(newNode.arguments[2]);
			if (newNode.arguments.length !== 3 || options?.type !== "ObjectExpression") return false;
			if (newNode.arguments.some(arg => arg.type === "SpreadElement")) return false;
			const causes = options.properties.filter(
				property => property.type === "Property" && !property.computed && property.key.name === "cause",
			);
			if (causes.length !== 1 || options.properties.length !== 1) return false;
			const cause = bare(causes[0].value);
			return cause?.type === "NewExpression" && constructorKind(cause) === "store";
		};

		/**
		 * The name of the top-level declaration `node` sits in: a function, or the `const` declarator that holds it.
		 * Undefined when it sits in none (a top-level statement of its own, a `let`), or in a class anywhere on the way
		 * (a class declaration, or a class expression a listed `const` holds).
		 */
		const topLevelName = node => {
			for (let at = node, parent = node.parent; parent; at = parent, parent = parent.parent) {
				if (parent.type === "ClassBody") return undefined;
				if (parent.type !== "Program") continue;
				const declaration = at.type === "ExportNamedDeclaration" ? at.declaration : at;
				if (declaration?.type === "FunctionDeclaration") return declaration.id?.name;
				if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") return undefined;
				const holds = (owner, inner) => {
					for (let each = inner; each; each = each.parent) if (each === owner) return true;
					return false;
				};
				const owner = declaration.declarations.find(each => holds(each, node));
				return owner?.id?.type === "Identifier" ? owner.id.name : undefined;
			}
			return undefined;
		};
		/** Whether `node` sits in a client-boundary declaration ({@link CLIENT_BOUNDARY}) that allows `token`. */
		const boundaryAllows = (node, token) => {
			const name = topLevelName(node);
			return name !== undefined && (CLIENT_BOUNDARY.get(name)?.allow.includes(token) ?? false);
		};
		/** The top-level `const` declarator named `name` that `node` is the init of, or undefined. */
		const topLevelInit = (node, name) => {
			const declarator = node.parent;
			if (declarator?.type !== "VariableDeclarator" || declarator.init !== node) return undefined;
			if (declarator.id.type !== "Identifier" || declarator.id.name !== name) return undefined;
			const declaration = declarator.parent;
			if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") return undefined;
			const holder =
				declaration.parent?.type === "ExportNamedDeclaration" ? declaration.parent.parent : declaration.parent;
			return holder?.type === "Program" ? declarator : undefined;
		};
		/** Whether a call is the exact `Reflect.get(globalThis, "Float16Array")` that initialises `float16Kind`. */
		const float16Lookup = call =>
			call?.type === "CallExpression" &&
			!call.optional &&
			call.callee.type === "MemberExpression" &&
			!call.callee.computed &&
			!call.callee.optional &&
			call.callee.object.type === "Identifier" &&
			call.callee.object.name === "Reflect" &&
			variableOf(call.callee.object) === null &&
			memberName(call.callee) === "get" &&
			call.arguments.length === 2 &&
			call.arguments[0].type === "Identifier" &&
			call.arguments[0].name === "globalThis" &&
			call.arguments[1].type === "Literal" &&
			call.arguments[1].value === "Float16Array" &&
			topLevelInit(call, "float16Kind") !== undefined;
		/** The `Reflect` member each engine-own reader is bound to, exactly: `const reflectGet = Reflect.get`. */
		const REFLECT_READERS = new Map([
			["reflectGet", "get"],
			["reflectApply", "apply"],
			["reflectOwnKeys", "ownKeys"],
		]);
		/** Whether a read of `Reflect` is one of the boundary's exact shapes: a reader's init, or the Float16Array lookup. */
		const reflectShape = identifier => {
			const member = identifier.parent;
			if (
				member?.type !== "MemberExpression" ||
				member.object !== identifier ||
				member.computed ||
				member.optional
			) {
				return false;
			}
			if (float16Lookup(member.parent) && member.parent.callee === member) return true;
			for (const [name, key] of REFLECT_READERS) {
				if (memberName(member) === key && topLevelInit(member, name) !== undefined) return true;
			}
			return false;
		};
		/** Whether a read of `globalThis` is the Float16Array lookup's first argument. */
		const globalShape = identifier =>
			identifier.name === "globalThis" &&
			float16Lookup(identifier.parent) &&
			identifier.parent.arguments[0] === identifier;
		/** The module map the byte-view copy looks a kind up in. */
		const VIEW_KINDS = "byteViewKinds";
		/** Whether an expression is, through a condition or `??`, a `.get(...)` of the module's `byteViewKinds`. */
		const viewKindLookup = node => {
			node = bare(node);
			if (node?.type === "ConditionalExpression") {
				return (
					[node.consequent, node.alternate].some(viewKindLookup) &&
					[node.consequent, node.alternate].every(
						each =>
							viewKindLookup(each) || (bare(each)?.type === "Identifier" && bare(each).name === "undefined"),
					)
				);
			}
			if (node?.type !== "CallExpression" || node.optional || node.arguments.length !== 1) return false;
			const callee = bare(node.callee);
			if (
				callee?.type !== "MemberExpression" ||
				callee.computed ||
				callee.optional ||
				memberName(callee) !== "get"
			) {
				return false;
			}
			const map = bare(callee.object);
			return map?.type === "Identifier" && viewKindMap(map);
		};
		/** Whether an expression is a typed array kind: a global of VIEW_KIND_NAMES, or the `float16Kind` lookup. */
		const viewKind = node => {
			node = bare(node);
			if (node?.type !== "Identifier") return false;
			if (isGlobal(node, VIEW_KIND_NAMES)) return true;
			const variable = variableOf(node);
			if (!variable || variable.defs.length !== 1 || writtenAfter(variable)) return false;
			const def = variable.defs[0];
			return def.type === "Variable" && def.node.id === def.name && float16Lookup(def.node.init);
		};
		/** Whether an array literal holds only kinds, each one, or a spread of a condition between two such lists. */
		const viewKindList = node => {
			node = bare(node);
			return (
				node?.type === "ArrayExpression" &&
				node.elements.every(element => {
					if (element?.type !== "SpreadElement") return viewKind(element);
					const choice = bare(element.argument);
					return (
						choice?.type === "ConditionalExpression" &&
						viewKindList(choice.consequent) &&
						viewKindList(choice.alternate)
					);
				})
			);
		};
		/** Whether a pair `[key, kind]` holds a kind as its value, or (`value`) names the one name it holds. */
		const kindPair = (node, value) => {
			node = bare(node);
			if (node?.type !== "ArrayExpression" || node.elements.length !== 2) return false;
			const [key, kind] = node.elements;
			if (!key || !kind || key.type === "SpreadElement" || kind.type === "SpreadElement") return false;
			return value === undefined ? viewKind(kind) : bare(kind)?.type === "Identifier" && bare(kind).name === value;
		};
		/** Whether a Map's entries are kinds: `[[key, kind], ...]`, or `[kind, ...].map(kind => [key, kind])`. */
		const viewKindEntries = node => {
			node = bare(node);
			if (node?.type === "ArrayExpression") return node.elements.every(pair => kindPair(pair));
			if (node?.type !== "CallExpression" || node.optional || node.arguments.length !== 1) return false;
			const callee = bare(node.callee);
			if (callee?.type !== "MemberExpression" || callee.computed || callee.optional) return false;
			if (memberName(callee) !== "map" || !viewKindList(callee.object)) return false;
			const pick = node.arguments[0];
			if (pick.type !== "ArrowFunctionExpression" || pick.params.length !== 1) return false;
			return pick.params[0].type === "Identifier" && kindPair(pick.body, pick.params[0].name);
		};
		/**
		 * Whether a name is the module's `byteViewKinds`: a top-level `const` the module does not export, bound once to
		 * `new Map(entries)` of the engine's typed array kinds alone, and read only as `byteViewKinds.get(...)` called. A
		 * `set`, the map held or handed on, or an export would let an entry in that the rule does not read.
		 */
		const viewKindMap = identifier => {
			const variable = variableOf(identifier);
			if (!variable || variable.defs.length !== 1 || writtenAfter(variable)) return false;
			const def = variable.defs[0];
			if (def.type !== "Variable" || !def.node.init) return false;
			const declarator = topLevelInit(def.node.init, VIEW_KINDS);
			if (declarator === undefined || declarator.parent.parent?.type !== "Program") return false;
			const init = bare(def.node.init);
			if (init?.type !== "NewExpression" || !isGlobal(bare(init.callee), new Set(["Map"]))) return false;
			if (init.arguments.length !== 1 || !viewKindEntries(init.arguments[0])) return false;
			return variable.references.every(reference => {
				if (reference.init) return true;
				const member = memberRead(reference.identifier);
				const call = member?.parent;
				return (
					member !== undefined &&
					!member.computed &&
					!member.optional &&
					memberName(member) === "get" &&
					call?.type === "CallExpression" &&
					call.callee === member &&
					!call.optional
				);
			});
		};
		/**
		 * Whether `callee` names a `const` of the function that `new`s it, bound once, never written again, to a kind the
		 * function looked up in the module's `byteViewKinds`.
		 */
		const localKind = (callee, at) => {
			if (callee?.type !== "Identifier") return false;
			const variable = variableOf(callee);
			if (!variable || variable.defs.length !== 1 || writtenAfter(variable)) return false;
			const def = variable.defs[0];
			if (def.type !== "Variable" || def.parent?.kind !== "const" || def.node.id !== def.name) return false;
			const home = nearestFunction(def.node);
			return home !== undefined && home === nearestFunction(at) && viewKindLookup(def.node.init);
		};
		/** Whether a `new` builds a plain `Error` the boundary allows here. */
		const boundaryError = node =>
			node?.type === "NewExpression" &&
			isGlobal(bare(node.callee), new Set(["Error"])) &&
			boundaryAllows(node, "error");

		/**
		 * What `this` names at `node`, through arrow functions: the class body of the method, field or static block around
		 * it, and whether that member is static. Undefined where `this` is a function's own, or the module's.
		 */
		const thisClass = node => {
			for (let child = node, at = node.parent; at; child = at, at = at.parent) {
				if (at.type === "ArrowFunctionExpression") continue;
				if (at.type === "FunctionExpression" || at.type === "FunctionDeclaration") {
					const method = at.parent;
					return method?.type === "MethodDefinition" && method.value === at && method.parent?.type === "ClassBody"
						? { body: method.parent, static: method.static }
						: undefined;
				}
				if ((at.type === "PropertyDefinition" || at.type === "AccessorProperty") && at.value === child) {
					return { body: at.parent, static: at.static };
				}
				if (at.type === "StaticBlock") return { body: at.parent, static: true };
				if (at.type === "ClassBody" || at.type === "Program") return undefined;
			}
			return undefined;
		};
		/**
		 * The declaration of the listed store helper a call names, by what its callee is bound to, never by the name
		 * alone: `this.#helper(...)` where the class of that `this` declares `#helper` as a method of `this`'s kind
		 * (static or not), not a field, an accessor or a generator. Undefined for any other call.
		 */
		const helperOf = call => {
			if (call?.type !== "CallExpression") return undefined;
			const callee = bare(call.callee);
			const key = memberName(callee);
			if (!key?.startsWith("#") || !HELPERS.has(key) || callee.object.type !== "ThisExpression") return undefined;
			const owner = thisClass(callee.object);
			const declared = (owner?.body.body ?? []).filter(
				member => member.key?.type === "PrivateIdentifier" && memberKeyName(member) === key,
			);
			const [method] = declared;
			return declared.length === 1 &&
				method.type === "MethodDefinition" &&
				method.kind === "method" &&
				method.static === owner.static &&
				!method.value.generator
				? method.value
				: undefined;
		};
		/** Whether each return of a helper is a value the store may hold: not a rethrow, nor the boundary's plain Error. */
		const heldHelper = (fn, depth) => {
			if (depth > 4) return false;
			const returns = returnsOf(fn);
			return (
				returns.length > 0 &&
				returns.every(statement => statement.argument !== null && throwable(statement.argument, depth + 1, true))
			);
		};

		/** Whether a value may be thrown (or rejected, or returned by a helper). */
		const throwable = (operand, depth = 0, held = false) => {
			const node = bare(operand);
			switch (node?.type) {
				case "NewExpression":
					// A value the store holds and throws again later is never the boundary's own plain Error.
					return (
						["store", "declared", "imported", "aggregate"].includes(constructorKind(node)) ||
						(!held && boundaryError(node))
					);
				case "CallExpression": {
					// A helper of the store that builds its errors; each of its returns is checked where it is declared. An
					// async helper's call is a promise: it counts only under `await`. A value the store holds counts only
					// when each of the helper's returns is one the store may hold.
					const helper = helperOf(node);
					if (helper !== undefined) return !helper.async && (!held || heldHelper(helper, depth));
					const callee = bare(node.callee);
					// A listed error's static factory: `SqlDriverError.of(...)`.
					if (callee?.type === "MemberExpression") return staticErrorFactory(callee);
					if (callee?.type !== "Identifier") return false;
					const variable = variableOf(callee);
					if (!variable || variable.defs.length !== 1 || writtenAfter(variable)) return false;
					const def = variable.defs[0];
					return (
						def.type === "ImportBinding" &&
						importedAs(def, IMPORTED_ERRORS) &&
						IMPORTED_ERRORS.get(importName(def)).call === "call"
					);
				}
				case "AwaitExpression": {
					const helper = helperOf(bare(node.argument));
					if (helper !== undefined) return !held || heldHelper(helper, depth);
					return throwable(node.argument, depth + 1, held);
				}
				case "Identifier":
					// A rethrow hands on what was caught, which may be any error: the store may throw it again where it
					// caught it, never hold it to throw again later.
					return (!held && isRethrow(node)) || boundName(node, depth, held);
				default:
					return false;
			}
		};
		/**
		 * Whether a member call names a listed error's static factory, as its entry gives it
		 * (`SqlDriverError.of(...)`): the class is imported from the module the entry names, and the member is the one
		 * it lists.
		 */
		const staticErrorFactory = callee => {
			const object = bare(callee.object);
			if (object?.type !== "Identifier") return false;
			const variable = variableOf(object);
			if (!variable || variable.defs.length !== 1 || writtenAfter(variable)) return false;
			const def = variable.defs[0];
			if (def.type !== "ImportBinding" || !importedAs(def, IMPORTED_ERRORS)) return false;
			const entry = IMPORTED_ERRORS.get(importName(def));
			return entry.call === "static" && memberName(callee) === entry.member;
		};
		/**
		 * Whether a name is a `const` of the function that throws it, never written again, bound once to a value that may
		 * be thrown: the store builds a refusal, names it, and throws it where each of its two paths reaches. A `const` of
		 * the module, or of another function, holds one error that each throw would hand on again.
		 */
		const boundName = (identifier, depth, held = false) => {
			if (depth > 4) return false;
			const variable = variableOf(identifier);
			if (!variable || variable.defs.length !== 1 || writtenAfter(variable)) return false;
			const def = variable.defs[0];
			if (def.type !== "Variable" || def.parent?.kind !== "const" || def.node.id !== def.name) return false;
			const home = nearestFunction(def.node);
			if (home === undefined || home !== nearestFunction(identifier)) return false;
			return def.node.init !== null && throwable(def.node.init, depth + 1, held);
		};
		/** The name a `catch` clause binds, or the first parameter of a rejection handler, written nowhere else. */
		const isRethrow = identifier => {
			const variable = variableOf(identifier);
			if (!variable || variable.defs.length !== 1 || writtenAfter(variable)) return false;
			const def = variable.defs[0];
			if (def.type === "CatchClause") return def.node.param === def.name;
			if (def.type !== "Parameter") return false;
			const fn = def.node;
			if (fn.params[0] !== def.name) return false;
			const call = fn.parent;
			if (call?.type !== "CallExpression") return false;
			const method = memberName(bare(call.callee));
			return (method === "catch" && call.arguments[0] === fn) || (method === "then" && call.arguments[1] === fn);
		};
		const checkThrown = (operand, at, how) => {
			if (!throwable(operand)) report(at, "throwOperand", { how, operand: operand ? shown(operand) : "(nothing)" });
		};

		/** The top-level class named `name` of the store module, or undefined. */
		const topLevelClass = (program, name) => {
			for (const statement of program.body) {
				const declaration = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
				if (declaration?.type === "ClassDeclaration" && declaration.id?.name === name) return declaration;
			}
			return undefined;
		};
		/** The name a class member's key spells: `x`, or `#x` for a private one; undefined for a computed key. */
		const memberKeyName = member => {
			if (member.computed) return undefined;
			if (member.key.type === "PrivateIdentifier") return `#${member.key.name}`;
			return member.key.type === "Identifier" ? member.key.name : undefined;
		};
		/**
		 * Whether a class declares `readonly <field> = new Map<K, StoreError>()`: no annotation, no initial entries, and
		 * the type argument is the store's own StoreError.
		 */
		const declaresHeldMap = (klass, field) => {
			const found = klass.body.body.filter(
				member => member.type === "PropertyDefinition" && !member.static && memberKeyName(member) === field,
			);
			if (found.length !== 1) return false;
			const [property] = found;
			if (property.readonly !== true || property.declare || property.typeAnnotation) return false;
			const value = property.value;
			if (value?.type !== "NewExpression" || !isGlobal(value.callee, new Set(["Map"]))) return false;
			if (value.arguments.length !== 0) return false;
			const params = (value.typeArguments ?? value.typeParameters)?.params;
			const held = params?.length === 2 ? params[1] : undefined;
			return (
				held?.type === "TSTypeReference" &&
				held.typeName.type === "Identifier" &&
				held.typeName.name === STORE_ERROR &&
				!(held.typeArguments ?? held.typeParameters) &&
				factory !== null &&
				factory.id.name === STORE_ERROR
			);
		};
		/** The method `name` of a class (`#name` for a private one), its function, or undefined. */
		const classMethod = (klass, name) => {
			const found = klass.body.body.filter(
				member =>
					member.type === "MethodDefinition" &&
					member.kind === "method" &&
					!member.static &&
					memberKeyName(member) === name,
			);
			return found.length === 1 ? found[0].value : undefined;
		};
		/** The held-errors entries whose class, field and method the store module declares as the entry needs them. */
		const heldMaps = [];
		/** Whether `operand`, thrown at `at`, is `this.<field>.get(key) ?? <throwable>` in a method an entry names. */
		const heldThrow = (operand, at) => {
			const node = bare(operand);
			if (node?.type !== "LogicalExpression" || node.operator !== "??") return false;
			const call = bare(node.left);
			if (call?.type !== "CallExpression" || call.optional || call.arguments.length !== 1) return false;
			if (call.arguments[0].type === "SpreadElement") return false;
			const get = bare(call.callee);
			if (get?.type !== "MemberExpression" || get.optional || memberName(get) !== "get") return false;
			const map = bare(get.object);
			if (map?.type !== "MemberExpression" || map.object.type !== "ThisExpression" || map.computed) return false;
			// The method itself must be the nearest function: a function inside it has a `this` of its own.
			const fn = nearestFunction(at);
			const held = heldMaps.find(entry => entry.method === fn && entry.field === memberName(map));
			return held !== undefined && throwable(node.right);
		};
		/**
		 * Whether a value set into a held map is one the store may throw: as `throw` takes it, a call of a function of
		 * the file bound once by a `const` each of whose returns is one, or a `const` bound once to such a value.
		 */
		const builtThrowable = (operand, depth = 0) => {
			if (throwable(operand, depth, true)) return true;
			if (depth > 4) return false;
			const node = bare(operand);
			const constInit = identifier => {
				const variable = variableOf(identifier);
				if (!variable || variable.defs.length !== 1 || writtenAfter(variable)) return undefined;
				const def = variable.defs[0];
				if (def.type !== "Variable" || def.parent?.kind !== "const" || def.node.id !== def.name) return undefined;
				return def.node.init ?? undefined;
			};
			if (node?.type === "Identifier") {
				const init = constInit(node);
				return init !== undefined && builtThrowable(init, depth + 1);
			}
			if (node?.type !== "CallExpression" || bare(node.callee)?.type !== "Identifier") return false;
			const callee = bare(node.callee);
			const variable = variableOf(callee);
			let fn;
			if (variable?.defs.length === 1 && variable.defs[0].type === "FunctionName" && !writtenAfter(variable)) {
				fn = variable.defs[0].node;
			} else {
				const init = bare(constInit(callee));
				if (init?.type === "ArrowFunctionExpression" || init?.type === "FunctionExpression") fn = init;
			}
			if (!fn || fn.async || fn.generator) return false;
			if (fn.body?.type !== "BlockStatement") return builtThrowable(fn.body, depth + 1);
			const returns = returnsOf(fn);
			return returns.length > 0 && returns.every(statement => builtThrowable(statement.argument, depth + 1));
		};
		/** Each use of a held map's field in its class: only `get`, `set`, `has`, `delete` and `clear` of `this`'s. */
		const checkHeldUses = (klass, entry, field) => {
			const walk = node => {
				if (!node || typeof node.type !== "string") return;
				if (
					node.type === "MemberExpression" &&
					!node.computed &&
					node.property.type === "PrivateIdentifier" &&
					`#${node.property.name}` === field
				) {
					const member = node.parent;
					const method =
						member?.type === "MemberExpression" && member.object === node ? memberName(member) : undefined;
					const call = member?.parent;
					const called =
						call?.type === "CallExpression" && call.callee === member && !call.optional && !member.optional;
					const used = node.object.type === "ThisExpression" && called;
					if (!used || !["get", "set", "has", "delete", "clear"].includes(method)) {
						report(node, "heldUse", { text: shown(call ?? member ?? node), field, entry });
					} else if (
						method === "set" &&
						!(call.parent?.type === "ExpressionStatement" && call.parent.expression === call)
					) {
						// `set` returns the map: a call whose result is used hands the map on (a chain, a name, a return).
						report(node, "heldUse", { text: shown(call.parent ?? call), field, entry });
					} else if (method === "set") {
						const [key, value] = call.arguments;
						if (
							call.arguments.length !== 2 ||
							key.type === "SpreadElement" ||
							value.type === "SpreadElement" ||
							!builtThrowable(value)
						) {
							report(call, "heldWrite", { text: shown(call), field, entry });
						}
					}
				}
				// `#f in x`, and any other reach of the field than a member read of it.
				if (
					node.type === "PrivateIdentifier" &&
					`#${node.name}` === field &&
					!(node.parent?.type === "MemberExpression" && node.parent.property === node) &&
					!(node.parent?.type === "PropertyDefinition" && node.parent.key === node)
				) {
					report(node, "heldUse", { text: shown(node.parent ?? node), field, entry });
				}
				for (const [key, value] of Object.entries(node)) {
					if (key === "parent" || value === null || typeof value !== "object") continue;
					for (const child of Array.isArray(value) ? value : [value]) {
						if (child && typeof child.type === "string") walk(child);
					}
				}
			};
			walk(klass.body);
		};
		/** Whether a call rejects a promise: `reject(...)`, `x.reject(...)`, `Promise.reject(...)`. */
		const isReject = call => {
			const callee = bare(call.callee);
			return (callee?.type === "Identifier" && callee.name === "reject") || memberName(callee) === "reject";
		};
		/** The name a specifier takes from its module: `{ a as b }` takes `a`, a default import `default`. */
		const importedName = specifier => {
			if (specifier.type === "ImportDefaultSpecifier") return "default";
			const name = specifier.type === "ExportSpecifier" ? specifier.local : specifier.imported;
			return name.name ?? name.value;
		};
		/** The member expression that reads a member of `node` (through the wrappers), or undefined. */
		const memberRead = node => {
			let at = node;
			while (WRAPPERS.has(at.parent?.type)) at = at.parent;
			const parent = at.parent;
			return parent?.type === "MemberExpression" && parent.object === at ? parent : undefined;
		};
		/** Each value read of a namespace import is a read of a listed name through it (`fs.statSync`). */
		const checkNamespace = (specifier, module, names) => {
			for (const variable of sourceCode.getDeclaredVariables(specifier)) {
				for (const { identifier } of variable.references) {
					if (inType(identifier)) continue;
					const member = memberRead(identifier);
					const name = member && memberName(member);
					if (name === undefined) {
						report(identifier, "namespaceRead", {
							text: shown(member ?? identifier.parent ?? identifier),
							module,
							name: identifier.name,
						});
					} else if (!names.includes(name)) report(member, "importName", { name, module });
				}
			}
		};
		/** A read of `process` or `import.meta` is a read of a member the rule lists of it (`process.pid`). */
		const checkLoaderRead = (node, name) => {
			const member = memberRead(node);
			const key = member && memberName(member);
			if (key === undefined || !LOADERS.get(name).has(key)) {
				report(node, "loader", { text: shown(member ?? node.parent ?? node), name });
			}
		};
		const visitors = {
			Literal(node) {
				if (typeof node.value === "string" && spellsPrefix(node.value)) {
					report(node, "prefix", { text: shown(node) });
				}
			},
			TemplateElement(node) {
				const { cooked, raw } = node.value;
				if ((spellsPrefix(cooked ?? "") || spellsPrefix(raw)) && !insideFactory(node)) {
					report(node, "prefix", { text: raw.slice(0, 60) });
				}
			},
		};
		if (!inStore) return visitors;

		return {
			...visitors,
			Program(node) {
				for (const statement of node.body) {
					const declaration = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
					if (declaration?.type !== "ClassDeclaration" || declaration.id?.name !== STORE_ERROR) continue;
					if (!isGlobal(bare(declaration.superClass), new Set(["Error"]))) continue;
					const ctor = declaration.body.body.find(
						item => item.type === "MethodDefinition" && item.kind === "constructor",
					);
					const param = ctor?.value.params[0];
					const name = param?.type === "TSParameterProperty" ? param.parameter : param;
					const first = ctor?.value.body.body.find(
						statement =>
							statement.type === "ExpressionStatement" &&
							statement.expression.type === "CallExpression" &&
							statement.expression.callee.type === "Super",
					)?.expression.arguments[0];
					const writes =
						first?.type === "TemplateLiteral" &&
						first.quasis[0].value.cooked === `${PREFIX} ` &&
						first.expressions.length === 1 &&
						first.expressions[0].type === "Identifier" &&
						name?.type === "Identifier" &&
						first.expressions[0].name === name.name &&
						first.quasis[1].value.cooked === "";
					if (writes) {
						factory = declaration;
						factoryConstructor = ctor;
					}
				}
				if (!factory) report(node, "noFactory", {});
				for (const [entry, { field }] of HELD_ERRORS) {
					const [className, methodName] = entry.split("#");
					const klass = topLevelClass(node, className);
					const method = klass && classMethod(klass, methodName);
					const what = !klass
						? `declares no top-level class \`${className}\``
						: !method
							? `declares no method \`${methodName}\` of \`${className}\``
							: !declaresHeldMap(klass, field)
								? `does not declare \`readonly ${field} = new Map<K, StoreError>()\` in \`${className}\``
								: undefined;
					if (what !== undefined) {
						report(node, "heldDeclaration", { entry, what, field });
						continue;
					}
					heldMaps.push({ method, field });
					checkHeldUses(klass, entry, field);
				}
				for (const name of HELPERS.keys()) {
					const found = helperDeclarations(node, name);
					if (found.length === 0) report(node, "helper", { name });
					for (const fn of found) {
						for (const statement of returnsOf(fn)) checkThrown(statement.argument, statement, "return");
						if (fn.body?.type !== "BlockStatement") checkThrown(fn.body, fn.body, "return");
						else if (canEnd(fn.body)) report(fn, "helperEnd", { name });
					}
				}
			},
			ThrowStatement(node) {
				if (heldThrow(node.argument, node)) return;
				checkThrown(node.argument, node, "throw");
			},
			CallExpression(node) {
				const callee = bare(node.callee);
				const method = memberName(callee);
				if (method === "constructor") report(node, "constructorCall", { name: shown(callee) });
				if (isReject(node) && !boundaryAllows(node, "hold")) {
					checkThrown(node.arguments[0], node, shown(callee));
				}
				// An abort's reason is what a signal throws: `abort(reason)` takes what `throw` takes.
				if (method === "abort" && node.arguments.length > 0) checkThrown(node.arguments[0], node, shown(callee));
				if (method === "throwIfAborted") report(node, "abortThrow", { text: shown(node) });
				if (callee?.type === "MemberExpression" && callee.computed && method === undefined) {
					report(node, "unresolvedKey", { text: shown(callee) });
				}
			},
			ImportExpression(node) {
				report(node, "dynamicImport", { text: shown(node) });
			},
			TSImportEqualsDeclaration(node) {
				if (node.importKind === "type") return;
				// `import x = require("m")` loads `m` by `require`; `import x = N.y` reads `N.y` under another name.
				if (node.moduleReference.type === "TSExternalModuleReference") {
					report(node, "dynamicImport", { text: shown(node) });
				} else report(node, "importAlias", { text: shown(node) });
			},
			MetaProperty(node) {
				if (node.meta.name === "import" && node.property.name === "meta") checkLoaderRead(node, "import.meta");
			},
			"ImportDeclaration, ExportNamedDeclaration, ExportAllDeclaration"(node) {
				if (!node.source || node.importKind === "type" || node.exportKind === "type") return;
				const values = (node.specifiers ?? []).filter(
					specifier => specifier.importKind !== "type" && specifier.exportKind !== "type",
				);
				// `import { type X } from "m"`: every name is a type, so it builds nothing, as `import type` does.
				if (values.length === 0 && node.specifiers?.length > 0) return;
				const module = node.source.value;
				const listed = IMPORTS.get(module);
				if (!listed) {
					report(node.source, "importModule", { name: module });
					return;
				}
				// `export * from "m"` re-exports every name of `m`.
				if (node.type === "ExportAllDeclaration") report(node, "importName", { name: "*", module });
				for (const specifier of values) {
					if (specifier.type === "ImportNamespaceSpecifier") checkNamespace(specifier, module, listed.names);
					else if (!listed.names.includes(importedName(specifier))) {
						report(specifier, "importName", { name: importedName(specifier), module });
					}
				}
			},
			MemberExpression(node) {
				// `Promise[key]` with a key the rule cannot read may be its `reject`, wherever it is read.
				if (!node.computed || memberName(node) !== undefined) return;
				if (isGlobal(bare(node.object), new Set(["Promise"]))) report(node, "unresolvedKey", { text: shown(node) });
			},
			NewExpression(node) {
				// `new Promise(executor)` is unlisted too: its executor's reject is a function of any name.
				if (constructorKind(node) !== null) return;
				if (boundaryError(node)) return;
				if (isGlobal(bare(node.callee), new Set(["Proxy"])) && boundaryAllows(node, "proxy")) return;
				// `new kind(...)`: a typed array constructor the boundary read off its own list of this engine's kinds, a
				// `const` of the function that builds it. A global (`new Proxy`), an import or a class is named, not
				// looked up, so its `new` is read as anywhere else.
				if (localKind(bare(node.callee), node) && boundaryAllows(node, "views")) return;
				report(node, "construction", { name: shown(node.callee) });
			},
			Property(node) {
				// `{ reject: other } = Promise.withResolvers()`: the reject function under another name.
				if (node.parent?.type !== "ObjectPattern") return;
				const key = node.computed ? staticString(node.key) : (node.key.name ?? node.key.value);
				if (key === undefined) {
					report(node, "unresolvedKey", { text: shown(node) });
					return;
				}
				if (key !== "reject") return;
				const value = node.value.type === "AssignmentPattern" ? node.value.left : node.value;
				if (!(value.type === "Identifier" && value.name === "reject") && !boundaryAllows(node, "hold"))
					report(node, "rejectName", { text: shown(node) });
			},
			"Identifier, MemberExpression"(node) {
				// A reject function read where it is neither called nor handed on.
				const named =
					node.type === "Identifier" ? isRead(node) && node.name === "reject" : memberName(node) === "reject";
				if (!named || inType(node)) return;
				let at = node;
				while (WRAPPERS.has(at.parent?.type)) at = at.parent;
				if (at.parent?.type === "CallExpression" && at.parent.callee === at) return;
				if (node.type === "Identifier") {
					// A declaration or a write of the name is no read of it.
					const variable = variableOf(node);
					const reference = variable?.references.find(each => each.identifier === node);
					if (variable && !reference?.isRead()) return;
				}
				if (boundaryAllows(node, "hold")) return;
				report(node, "rejectName", { text: shown(at.parent ?? node) });
			},
			"Identifier:exit"(node) {
				if (!isRead(node) || inType(node) || variableOf(node) !== null) return;
				if (GLOBAL_OBJECTS.has(node.name)) {
					if (!(boundaryAllows(node, "global") && globalShape(node))) {
						report(node, "globalObject", { name: node.name, text: shown(node.parent ?? node) });
					}
					return;
				}
				// `require`, called or held (`const load = require`), loads a module at run time.
				if (node.name === "require") {
					report(node, "dynamicImport", { text: shown(node.parent ?? node) });
					return;
				}
				if (LOADERS.has(node.name)) {
					checkLoaderRead(node, node.name);
					return;
				}
				if (!BUILDERS.has(node.name)) return;
				let at = node;
				while (WRAPPERS.has(at.parent?.type)) at = at.parent;
				const parent = at.parent;
				// StoreError's superclass, and a listed declared class's.
				if (
					node.name === "Error" &&
					(parent?.type === "ClassDeclaration" || parent?.type === "ClassExpression") &&
					parent.superClass === at
				) {
					if (parent === factory || classKind(parent) === "declared") return;
				}
				// `x instanceof Error`.
				if (parent?.type === "BinaryExpression" && parent.operator === "instanceof" && parent.right === at) return;
				// `new` of a builtin: the NewExpression visitor reports it unless it is the rollback failure's AggregateError.
				if (parent?.type === "NewExpression" && parent.callee === at) return;
				if (node.name === "Reflect" && boundaryAllows(node, "reflect") && reflectShape(node)) return;
				report(node, "builder", { name: shown(parent && parent.type !== "Program" ? parent : node) });
			},
		};

		/**
		 * The private methods of the store module called `name`, in any class: each one's returns are checked. A field
		 * or an accessor of that name is none, and a call of one is no helper's ({@link helperOf}).
		 */
		function helperDeclarations(program, name) {
			const out = [];
			const walk = node => {
				if (!node || typeof node.type !== "string") return;
				if (
					node.type === "MethodDefinition" &&
					node.kind === "method" &&
					node.key.type === "PrivateIdentifier" &&
					`#${node.key.name}` === name
				) {
					out.push(node.value);
				}
				for (const [key, value] of Object.entries(node)) {
					if (key === "parent" || value === null || typeof value !== "object") continue;
					for (const child of Array.isArray(value) ? value : [value]) {
						if (child && typeof child.type === "string") walk(child);
					}
				}
			};
			walk(program);
			return out;
		}
	},
};
