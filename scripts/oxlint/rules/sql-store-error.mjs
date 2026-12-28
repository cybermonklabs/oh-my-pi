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
//      function; an `await` of a call of a listed store helper, each of whose returns is one of these; the
//      rollback failure's AggregateError (below); or a rethrow: the name a `catch` clause binds, or the first
//      parameter of a rejection handler (`.catch(h)`, `.then(_, h)`), written nowhere else;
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
//      findings (`new Promise(executor)` is no listed constructor).
// Each allowance is one the store uses; a check of the store that needs no allowance gets none.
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
/** Functions and private methods of the store module that build the errors it throws; each return is checked. */
const HELPERS = new Map([
	[
		"#sqliteRollbackFailure",
		"the SQLite rollback failure, an AggregateError of both failures with a StoreError cause",
	],
]);
/** Global constructors that build no error. */
const GLOBAL_CONSTRUCTORS = new Map([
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

/** The value an expression hands on: through the wrappers, and the last expression of `(a, b)`. */
function bare(node) {
	while (node && (WRAPPERS.has(node.type) || node.type === "SequenceExpression")) {
		node = node.type === "SequenceExpression" ? node.expressions.at(-1) : node.expression;
	}
	return node;
}

/** The name a member expression reads, `x.name`, `x["name"]` or `x.#name`, or undefined for a computed one. */
function memberKey(member) {
	if (member?.type !== "MemberExpression") return undefined;
	const key = member.property;
	if (!member.computed && key.type === "Identifier") return key.name;
	if (!member.computed && key.type === "PrivateIdentifier") return `#${key.name}`;
	const value = bare(key);
	if (value?.type === "Literal" && typeof value.value === "string") return value.value;
	return undefined;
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
				"`{{how}} {{operand}}`: the store throws only `new StoreError(...)` (or a class of the module that extends it), a listed error, an `await` of a listed helper's call, the rollback failure's AggregateError, or a rethrow of the name a `catch` clause or a rejection handler binds. Throw `new StoreError(...)`.",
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
			helper:
				"`{{name}}` is listed as a helper that builds the store's errors, but the store module declares none of that name.",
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
			const key = `${node.start}:${node.end}:${messageId}`;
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
				return BUN_CONSTRUCTORS.has(memberKey(callee)) ? "plain" : null;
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

		/** Whether a store helper is named by a call's callee: `helper(...)` or `this.#helper(...)`. */
		const helperOf = call => {
			if (call?.type !== "CallExpression") return undefined;
			const callee = bare(call.callee);
			if (callee?.type === "Identifier" && HELPERS.has(callee.name)) {
				const variable = variableOf(callee);
				return variable?.defs[0]?.type === "FunctionName" && !writtenAfter(variable) ? callee.name : undefined;
			}
			const key = memberKey(callee);
			return key?.startsWith("#") && callee.object.type === "ThisExpression" && HELPERS.has(key) ? key : undefined;
		};

		/** Whether a value may be thrown (or rejected, or returned by a helper). */
		const throwable = operand => {
			const node = bare(operand);
			switch (node?.type) {
				case "NewExpression":
					return ["store", "declared", "imported", "aggregate"].includes(constructorKind(node));
				case "CallExpression": {
					const callee = bare(node.callee);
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
				case "AwaitExpression":
					return helperOf(bare(node.argument)) !== undefined;
				case "Identifier":
					return isRethrow(node);
				default:
					return false;
			}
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
			const method = memberKey(bare(call.callee));
			return (method === "catch" && call.arguments[0] === fn) || (method === "then" && call.arguments[1] === fn);
		};
		const checkThrown = (operand, at, how) => {
			if (!throwable(operand)) report(at, "throwOperand", { how, operand: operand ? shown(operand) : "(nothing)" });
		};
		/** Whether a call rejects a promise: `reject(...)`, `x.reject(...)`, `Promise.reject(...)`. */
		const isReject = call => {
			const callee = bare(call.callee);
			return (callee?.type === "Identifier" && callee.name === "reject") || memberKey(callee) === "reject";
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
				for (const name of HELPERS.keys()) {
					const found = helperDeclarations(node, name);
					if (found.length === 0) report(node, "helper", { name });
					for (const fn of found) {
						for (const statement of returnsOf(fn)) checkThrown(statement.argument, statement, "return");
						if (fn.body?.type !== "BlockStatement") checkThrown(fn.body, fn.body, "return");
					}
				}
			},
			ThrowStatement(node) {
				checkThrown(node.argument, node, "throw");
			},
			CallExpression(node) {
				const callee = bare(node.callee);
				if (memberKey(callee) === "constructor") report(node, "constructorCall", { name: shown(callee) });
				if (isReject(node)) checkThrown(node.arguments[0], node, shown(callee));
			},
			NewExpression(node) {
				// `new Promise(executor)` is unlisted too: its executor's reject is a function of any name.
				if (constructorKind(node) === null) report(node, "construction", { name: shown(node.callee) });
			},
			Property(node) {
				// `{ reject: other } = Promise.withResolvers()`: the reject function under another name.
				const key = node.computed ? undefined : (node.key.name ?? node.key.value);
				if (node.parent?.type !== "ObjectPattern" || key !== "reject") return;
				const value = node.value.type === "AssignmentPattern" ? node.value.left : node.value;
				if (!(value.type === "Identifier" && value.name === "reject"))
					report(node, "rejectName", { text: shown(node) });
			},
			"Identifier, MemberExpression"(node) {
				// A reject function read where it is neither called nor handed on.
				const named =
					node.type === "Identifier" ? isRead(node) && node.name === "reject" : memberKey(node) === "reject";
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
				report(node, "rejectName", { text: shown(at.parent ?? node) });
			},
			"Identifier:exit"(node) {
				if (!isRead(node) || inType(node) || variableOf(node) !== null) return;
				if (GLOBAL_OBJECTS.has(node.name)) {
					report(node, "globalObject", { name: node.name, text: shown(node.parent ?? node) });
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
				report(node, "builder", { name: shown(parent && parent.type !== "Program" ? parent : node) });
			},
		};

		/** The functions and private methods of the store module called `name` (`#name` for a private method). */
		function helperDeclarations(program, name) {
			const out = [];
			const walk = node => {
				if (!node || typeof node.type !== "string") return;
				if (name.startsWith("#")) {
					if (
						node.type === "MethodDefinition" &&
						node.key.type === "PrivateIdentifier" &&
						`#${node.key.name}` === name
					) {
						out.push(node.value);
					}
				} else if (node.type === "FunctionDeclaration" && node.id?.name === name) out.push(node);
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
