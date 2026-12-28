// omp/sql-store-error: every error the SQL session store authors is a StoreError, so none loses its message.
//
// `storeErrorFields` (packages/coding-agent/src/session/sql-session-storage.ts) decides an error's provenance by its
// type: a StoreError keeps its message on the store's warnings, and any other error is the driver's, whose message
// is dropped. So a message the store writes, which starts `SqlSessionStorage:`, must reach only the store's
// StoreError. The rule fails closed: what it cannot prove is a finding that names the expression.
//
// Every string the source spells out that may be or make a store message is followed to where it ends. In every
// file that is a string or template that holds the prefix, and a message joined at a site (`"SqlSession" +
// "Storage: ..."`); in the store module also a start of the prefix (`"SqlSession" + detail`). It may end:
// - in the store's StoreError: as an argument of a site whose constructor can only be it;
// - in a built-in that builds no error (`String(m)`, `new RegExp(m)`, `console.warn(m)`, `String.raw`), whose result
//   is followed on, as are a member of it (`.source`, `.slice(...)`), `+` and templates it is joined into, `await`, a
//   choice (`c ? m : x`, `m ?? x`) and the last of `(a, m)`;
// - in a plain name (`const m = ...`, `m = ...`): each place the name is read is followed, unless the module exports
//   it;
// - in a function or private method of this file: the parameter it binds is followed as a name, if it is a plain
//   one and the function never reads `arguments`;
// - unused, in a comparison (`===`, `case`), a test, `typeof`, or a key it names.
// Anywhere else it is a finding: a built-in error, a constructor the rule cannot resolve (an import, a declared
// function, a parameter, a call's result such as `.bind(...)`, a member of any object but the global one), a class
// of this file that is handed it, a return, a throw of the string, an object's property, an array, a destructuring.
//
// A site is `new X(...)`, `X(...)`, `X?.(...)`, `super(...)`, a tag (called with the template's strings, then its
// interpolations), each also through `X.call(thisArg, ...)`, `X.apply(thisArg, [...])`, `X.bind(thisArg, ...)(...)`
// and `(0, X)(...)`, with X wrapped in `(x)`, `x as T`, `<T>x`, `x!`, `x satisfies T`, `x<T>` or `x?.y`. What a
// constructor X can be, read through the file's bindings with oxlint's scope analysis:
// - the store's own error: the StoreError class the store module declares at its top level (in another file, that
//   class imported from the store module), a class that extends only it, or a name bound to one of them only.
//   Any other class called StoreError (one declared inside a function, a global of that name) is no store error.
// - a built-in error (`Error`, `TypeError`, `AggregateError`, ...): named, read off the global object or a name
//   bound to it (`globalThis.Error`, `globalThis?.["Error"]`, `const g = globalThis; g.Error`), or through a name
//   bound to one by a `const`, a destructuring declaration (`const { Error: E = F } = globalThis`) or a plain `=`.
//   A class of this file without a constructor of its own that extends one is one too. Its message is the argument
//   it reads it from: the first, the second for `AggregateError`, the third for `SuppressedError`.
// - a built-in that builds no error: a constructor (`RegExp`, `URL`, `Map`, ...), a function of a namespace
//   (`JSON`, `Math`, `console`, `String`, `Promise`, ...), `Error.captureStackTrace`.
// - a function or class of this file: followed into as above; a class is a finding.
// - a choice, `c ? X : Y`, `X || Y`, `X ?? Y`, `X && Y`: each value it can hand on.
// - anything else, including any write to a name other than a plain `=` (`??=`, a destructuring assignment, a
//   loop's binding): unresolved.
// A site passes only when each value its constructor can be passes.
//
// A message is read by the text its source spells out: a string; a template, its strings joined with what its
// interpolations read; a template tagged `String.raw` (named, or a name bound to it) by its raw text, so `\x3a`
// there is no colon; a concatenation; a constant (one declaration with a value, written nowhere else); a choice.
// Any other tag, a call (`.concat`, `String(x)`), a member, a parameter, a name it cannot fold, and a template or a
// concatenation whose spelled-out start is a start of the prefix are unreadable. In the store module, a site whose
// constructor can be a built-in error and whose message is unreadable (or `.apply` of an array not written in
// place) is a finding, as a message the rule did not see made may be the store's. Outside it, `new Error(message)`
// is the norm and nothing spells a store message, which the following above holds.
//
// What it cannot see: a store message made out of its sight (joined from an array, built by a string method, read
// from a file) and handed to a constructor it cannot resolve; outside the store module, also one handed to a
// built-in error. In the store module such a message handed to a built-in error is a finding. It is a net under the
// type rule, not a second decider.
import * as path from "node:path";
import { repoPath } from "../repo-path.mjs";

const PREFIX = "SqlSessionStorage:";
const STORE_ERROR = "StoreError";
/** The store module, from the repository root: the StoreError it declares at its top level is the store's own. */
const STORE_MODULE = "packages/coding-agent/src/session/sql-session-storage.ts";
/** Each built-in error constructor, with the index of the argument it reads its message from. */
const BUILT_IN_ERRORS = new Map([
	["Error", 0],
	["EvalError", 0],
	["RangeError", 0],
	["ReferenceError", 0],
	["SyntaxError", 0],
	["TypeError", 0],
	["URIError", 0],
	["AggregateError", 1],
	["SuppressedError", 2],
	["DOMException", 0],
]);
/** The members of a built-in error constructor that build no error: `Error.captureStackTrace(this)`. */
const ERROR_STATICS = new Set(["captureStackTrace", "isError"]);
/** Built-in constructors that build no error. */
const NO_ERRORS = new Set([
	"Array",
	"ArrayBuffer",
	"BigInt",
	"Blob",
	"Boolean",
	"DataView",
	"Date",
	"Event",
	"File",
	"FinalizationRegistry",
	"FormData",
	"Function",
	"Headers",
	"Map",
	"Number",
	"Object",
	"Promise",
	"Proxy",
	"RegExp",
	"Request",
	"Response",
	"Set",
	"SharedArrayBuffer",
	"String",
	"Symbol",
	"TextDecoder",
	"TextEncoder",
	"URL",
	"URLSearchParams",
	"WeakMap",
	"WeakRef",
	"WeakSet",
]);
/** The built-in namespaces whose functions build no error when called: `JSON.stringify`, `Math.max`, `String.raw`. */
const NO_ERROR_NAMESPACES = new Set([
	"Array",
	"Atomics",
	"BigInt",
	"Boolean",
	"console",
	"Date",
	"JSON",
	"Math",
	"Number",
	"Promise",
	"String",
	"Symbol",
]);
/** The names of the global object. */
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
/** The statements that export a declaration and leave it at the module's top level. */
const EXPORTS = new Set(["ExportNamedDeclaration", "ExportDefaultDeclaration"]);
/** The most readings one message is read as (a choice joined to a choice multiplies them) before it is unreadable. */
const MOST_READINGS = 64;

/** What a constructor can be. */
const STORE = { kind: "store" };
const NO_ERROR = { kind: "no error" };
/** A class of the file that builds no error, which may still keep a message it is handed and build one later. */
const LOCAL = { kind: "local" };
/** What a message can be: a string that is not text the source spells out, or any value that is no such string. */
const UNREADABLE = { kind: "unreadable" };
const NO_TEXT = { kind: "no text" };
/** A tag's first argument, the template's strings. */
const STRINGS = { kind: "strings" };

/** The value an expression hands on: through the wrappers, and the last expression of `(a, b)`. */
function bare(node) {
	while (node && (WRAPPERS.has(node.type) || node.type === "SequenceExpression")) {
		node = node.type === "SequenceExpression" ? node.expressions.at(-1) : node.expression;
	}
	return node;
}

/** The name a key reads: `name` written plainly, or a string in brackets (`["name"]`), or `#name`. */
function keyName(key, computed) {
	if (!computed && key.type === "Identifier") return key.name;
	if (!computed && key.type === "PrivateIdentifier") return `#${key.name}`;
	const value = bare(key);
	if (value?.type === "Literal" && typeof value.value === "string") return value.value;
	if (value?.type === "TemplateLiteral" && value.expressions.length === 0)
		return value.quasis[0].value.cooked ?? undefined;
	return undefined;
}

/** The name a member expression reads, `x.name`, `x["name"]` or `x.#name`. */
const memberKey = member =>
	member?.type === "MemberExpression" ? keyName(member.property, member.computed) : undefined;

/** How an expression reads in a message: `Error`, `globalThis.Error`, `this.#make`, or `(an expression)`. */
function nameOf(node) {
	node = bare(node);
	if (node?.type === "Identifier") return node.name;
	if (node?.type === "ThisExpression") return "this";
	const key = memberKey(node);
	return key === undefined ? "(an expression)" : `${nameOf(node.object)}.${key}`;
}

/** Whether an expression is the target of a write: `x = v`, `x += v`, `x++`, `delete x`, `[x] = v`, `for (x of v)`. */
function isWritten(node) {
	let target = node;
	while (WRAPPERS.has(target.parent?.type)) target = target.parent;
	for (;;) {
		const parent = target.parent;
		if (parent?.type === "Property" && parent.value === target && parent.parent?.type === "ObjectPattern") {
			target = parent.parent;
		} else if (parent?.type === "ArrayPattern" || parent?.type === "RestElement") {
			target = parent;
		} else if (parent?.type === "AssignmentPattern" && parent.left === target) {
			target = parent;
		} else break;
	}
	const parent = target.parent;
	switch (parent?.type) {
		case "AssignmentExpression":
		case "ForInStatement":
		case "ForOfStatement":
			return parent.left === target;
		case "UpdateExpression":
			return true;
		case "UnaryExpression":
			return parent.operator === "delete";
		default:
			return false;
	}
}

/** Each node below `node` (its own subtree, `parent` links not followed). */
function* descendants(node) {
	for (const [key, value] of Object.entries(node)) {
		if (key === "parent" || value === null || typeof value !== "object") continue;
		for (const child of Array.isArray(value) ? value : [value]) {
			if (child && typeof child.type === "string") {
				yield child;
				yield* descendants(child);
			}
		}
	}
}

/**
 * What a call runs and with which arguments, `X(...)` or `new X(...)` read through `.call`, `.apply` and `.bind`:
 * `{ target, args }`, where `args` is null when they cannot be read (`.apply` of an array not written in place).
 */
function invocation(node) {
	const callee = bare(node.callee);
	const method = memberKey(callee);
	if ((method === "call" || method === "apply") && node.type === "CallExpression") {
		const [, ...rest] = node.arguments;
		if (method === "call") return { target: callee.object, args: rest };
		return { target: callee.object, args: bare(rest[0])?.type === "ArrayExpression" ? bare(rest[0]).elements : null };
	}
	// `X.bind(thisArg, ...bound)(...rest)`: X with the bound arguments, then the call's own.
	if (callee?.type === "CallExpression" && memberKey(bare(callee.callee)) === "bind") {
		return { target: bare(callee.callee).object, args: [...callee.arguments.slice(1), ...node.arguments] };
	}
	return { target: callee, args: node.arguments };
}

export default {
	meta: {
		type: "problem",
		docs: {
			description:
				"An error the SQL session store authors is its StoreError, so storeErrorFields keeps its message; the rule reports what it cannot prove.",
		},
		messages: {
			builtInError:
				"`{{name}}` authors a `SqlSessionStorage:` message as a built-in error, not the store's StoreError: storeErrorFields decides provenance by type and drops this message. Throw the StoreError the store module declares, or a class of it that extends it.",
			unresolved:
				"`{{name}}` is handed a `SqlSessionStorage:` message, and the rule cannot resolve it to the store's StoreError or to something that builds no error. Throw the StoreError the store module declares, or call a function or private method of this file.",
			unreadableMessage:
				"`{{name}}` can build an error that is not the store's StoreError, and the rule cannot read the message `{{message}}`: it may be a `SqlSessionStorage:` message, which storeErrorFields would drop. Throw the StoreError the store module declares, or spell the message out.",
			local: "`{{name}}` is a function or class of this file handed a `SqlSessionStorage:` message that the rule cannot follow into it: it may keep the message and build an error from it later. Throw the StoreError the store module declares where the message is written.",
			escapes:
				"A `SqlSessionStorage:` message reaches {{where}}: the rule cannot prove it ends in the store's StoreError, which storeErrorFields needs to keep it.",
		},
		schema: [],
	},
	create(context) {
		const { sourceCode } = context;
		const file = repoPath(context);
		const inStore = file === STORE_MODULE;

		/** The variable a name refers to where it is read, or null for a global (a name the file does not bind). */
		const variableOf = identifier => {
			for (let scope = sourceCode.getScope(identifier); scope; scope = scope.upper) {
				const variable = scope.set.get(identifier.name);
				if (variable) return variable.defs.length > 0 ? variable : null;
			}
			return null;
		};
		/** Each write to a name after its declaration: the node written to it (`x = v`), or null for any other write. */
		const writesOf = variable =>
			variable.references
				.filter(reference => reference.isWrite() && !reference.init)
				.map(reference => {
					const parent = reference.identifier.parent;
					const plain =
						parent?.type === "AssignmentExpression" &&
						parent.operator === "=" &&
						parent.left === reference.identifier;
					return plain ? parent.right : null;
				});

		/**
		 * The values an expression can be, through the file's bindings: `{ global: [names] }` for a path off the global
		 * object (`[]` for the global object itself, `["String", "raw"]`), `{ class }`, `{ function }` for a function of
		 * this file, `STORE` for the store's StoreError imported from the store module, or `{ unknown }`.
		 */
		const valuesOf = (node, seen = new Set()) => {
			node = bare(node);
			switch (node?.type) {
				case "Identifier": {
					const variable = variableOf(node);
					if (variable === null) return [{ global: GLOBAL_OBJECTS.has(node.name) ? [] : [node.name] }];
					// A name met again on its own chain adds nothing.
					if (seen.has(variable)) return [];
					const chain = new Set(seen).add(variable);
					const defined = variable.defs.flatMap(def => definedValues(def, variable, chain));
					const written = writesOf(variable).flatMap(value =>
						value === null ? [{ unknown: node }] : valuesOf(value, chain),
					);
					return [...defined, ...written];
				}
				case "MemberExpression": {
					const key = memberKey(node);
					if (key === undefined) return [{ unknown: node }];
					if (key.startsWith("#")) return privateValues(node, key, seen);
					return valuesOf(node.object, seen).map(value =>
						value.global && value.global.length < 2 ? { global: [...value.global, key] } : { unknown: node },
					);
				}
				case "ConditionalExpression":
					return [...valuesOf(node.consequent, seen), ...valuesOf(node.alternate, seen)];
				case "LogicalExpression":
					return [...valuesOf(node.left, seen), ...valuesOf(node.right, seen)];
				case "AssignmentExpression":
					return node.operator === "=" ? valuesOf(node.right, seen) : [{ unknown: node }];
				case "ClassExpression":
				case "ClassDeclaration":
					return [{ class: node }];
				case "FunctionExpression":
				case "ArrowFunctionExpression":
					return [{ function: node }];
				default:
					return [{ unknown: node }];
			}
		};
		/** What a declaration binds a name to. */
		const definedValues = (def, variable, seen) => {
			switch (def.type) {
				case "ClassName":
					return [{ class: def.node }];
				case "FunctionName":
					// An overload signature has no body; the implementation beside it does. A function declared and
					// defined elsewhere (`declare function f`) is unknown.
					if (def.node.body) return [{ function: def.node }];
					return variable.defs.some(other => other.type === "FunctionName" && other.node.body)
						? []
						: [{ unknown: def.name }];
				case "ImportBinding":
					return [isStoreImport(def.name) ? STORE : { unknown: def.name }];
				case "Variable": {
					const { id, init } = def.node;
					const loop = def.node.parent?.parent;
					if (loop?.type === "ForOfStatement" || loop?.type === "ForInStatement") return [{ unknown: def.name }];
					if (id === def.name) return init ? valuesOf(init, seen) : [];
					// `const { Error: E } = globalThis` and `const { Error: E = fallback } = globalThis`
					const holder = def.name.parent?.type === "AssignmentPattern" ? def.name.parent : def.name;
					const property = holder.parent;
					const key =
						property?.type === "Property" && property.parent === id && property.value === holder
							? keyName(property.key, property.computed)
							: undefined;
					if (key === undefined || !init) return [{ unknown: def.name }];
					const read = valuesOf(init, seen).map(value =>
						value.global && value.global.length < 2 ? { global: [...value.global, key] } : { unknown: def.name },
					);
					return holder === def.name ? read : [...read, ...valuesOf(holder.right, seen)];
				}
				default:
					return [{ unknown: def.name }];
			}
		};
		/**
		 * A private member, `x.#name`: a private method of the class that declares it is a function of this file
		 * (a private method cannot be written), a private field the value it is declared with while no code of the
		 * class writes it, anything else unknown.
		 */
		const privateValues = (member, key, seen) => {
			for (let node = member.parent; node; node = node.parent) {
				if (node.type !== "ClassBody") continue;
				const element = node.body.find(
					item =>
						(item.type === "MethodDefinition" || item.type === "PropertyDefinition") &&
						keyName(item.key, item.computed) === key,
				);
				if (!element) continue;
				if (seen.has(element)) return [];
				if (element.type === "MethodDefinition")
					return element.kind === "method" ? [{ function: element.value }] : [{ unknown: member }];
				if (!element.value || privateWrites(node).has(key)) return [{ unknown: member }];
				return valuesOf(element.value, new Set(seen).add(element));
			}
			return [{ unknown: member }];
		};
		/** The private names code in a class body writes (`this.#f = v`). */
		const written = new WeakMap();
		const privateWrites = body => {
			if (!written.has(body)) {
				const names = new Set();
				for (const node of descendants(body)) {
					const key = memberKey(node);
					if (key?.startsWith("#") && isWritten(node)) names.add(key);
				}
				written.set(body, names);
			}
			return written.get(body);
		};

		/** Whether a class is the store's StoreError: the one the store module declares at its top level. */
		const isStoreClass = node => {
			if (!inStore || node.type !== "ClassDeclaration" || node.id?.name !== STORE_ERROR) return false;
			const holder = EXPORTS.has(node.parent?.type) ? node.parent.parent : node.parent;
			return holder?.type === "Program";
		};
		/** Whether an imported name is StoreError imported from the store module: `import { StoreError } from "./..."`. */
		const isStoreImport = local => {
			const specifier = local.parent;
			const declaration = specifier?.parent;
			if (specifier?.type !== "ImportSpecifier" || declaration?.type !== "ImportDeclaration") return false;
			const source = declaration.source?.value;
			if (keyName(specifier.imported, false) !== STORE_ERROR || typeof source !== "string") return false;
			if (!source.startsWith(".")) return false;
			const target = path.posix.join(path.posix.dirname(file), source);
			return target.replace(/\.[cm]?[jt]s$/, "") === STORE_MODULE.replace(/\.ts$/, "");
		};

		/**
		 * The kinds of constructor an expression can be: `STORE`, `NO_ERROR`, `{ kind: "error", name, message }` for a
		 * built-in error that reads its message from argument `message`, or `{ kind: "unknown" }`.
		 */
		const kindsOf = (node, seen = new Set()) => {
			const kinds = valuesOf(node, seen).flatMap(value => kindOf(value, seen));
			return kinds.length > 0 ? kinds : [{ kind: "unknown" }];
		};
		const kindOf = (value, seen) => {
			if (value === STORE) return [STORE];
			if (value.function) return [{ kind: "local", function: value.function }];
			if (value.class) return classKinds(value.class, seen);
			if (value.global) {
				const [name, member] = value.global;
				if (value.global.length === 1) {
					if (BUILT_IN_ERRORS.has(name)) return [{ kind: "error", name, message: BUILT_IN_ERRORS.get(name) }];
					if (NO_ERRORS.has(name)) return [NO_ERROR];
				} else if (value.global.length === 2) {
					if (BUILT_IN_ERRORS.has(name) && ERROR_STATICS.has(member)) return [NO_ERROR];
					if (NO_ERROR_NAMESPACES.has(name)) return [NO_ERROR];
				}
			}
			return [{ kind: "unknown" }];
		};
		/**
		 * A class: the store's StoreError; a class whose superclass is only that (directly or through other such
		 * classes) is too. A class that extends nothing, or only what builds no error, builds no error. A class with
		 * a constructor of its own that extends anything else is unknown, since its constructor hands on what it
		 * likes (its own `super(...)` is a site of its own); without one it is what it extends.
		 */
		const classKinds = (node, seen) => {
			if (isStoreClass(node)) return [STORE];
			if (!node.superClass) return [LOCAL];
			// A class met again on its own chain adds nothing.
			if (seen.has(node)) return [];
			const kinds = kindsOf(node.superClass, new Set(seen).add(node));
			if (kinds.every(kind => kind === STORE)) return [STORE];
			if (kinds.every(kind => kind === NO_ERROR || kind.kind === "local")) return [LOCAL];
			const constructs = node.body.body.some(
				item => item.type === "MethodDefinition" && item.kind === "constructor",
			);
			return constructs ? [{ kind: "unknown" }] : kinds.filter(kind => kind !== STORE);
		};

		/** Whether a tag is `String.raw`: each value it can be is that function. */
		const isStringRaw = tag => {
			const values = valuesOf(tag);
			return (
				values.length > 0 &&
				values.every(
					value => value.global?.length === 2 && value.global[0] === "String" && value.global[1] === "raw",
				)
			);
		};

		/**
		 * What a message can be: each reading is `{ text, whole }` (the string starts with `text`, and is all of it when
		 * `whole`), `NO_TEXT` (a value whose string cannot start with the prefix: a number, a boolean, `undefined`, a
		 * function, a plain object) or `UNREADABLE` (a string the source does not spell out: a name held by no
		 * constant, a call such as `.concat`, a member, a tag other than `String.raw`).
		 */
		const readingsOf = (node, seen = new Set()) => {
			const readings = readOf(bare(node), seen);
			return readings.length > MOST_READINGS ? [UNREADABLE] : readings;
		};
		const readOf = (node, seen) => {
			switch (node?.type) {
				case "Literal":
					return [typeof node.value === "string" ? { text: node.value, whole: true } : NO_TEXT];
				case "TemplateLiteral":
					return templateReadings(node, false, seen);
				case "TemplateStrings":
					// A tag's first argument, the template's strings: its string is them joined by commas.
					return [quasiReading(node.template, false)];
				case "TaggedTemplateExpression":
					return isStringRaw(node.tag) ? templateReadings(node.quasi, true, seen) : [UNREADABLE];
				case "BinaryExpression": {
					if (node.operator !== "+") return [NO_TEXT];
					const left = readingsOf(node.left, seen);
					return joined(left, left.some(reading => reading.whole) ? readingsOf(node.right, seen) : []);
				}
				case "ConditionalExpression":
					return [...readingsOf(node.consequent, seen), ...readingsOf(node.alternate, seen)];
				case "LogicalExpression":
					return [...readingsOf(node.left, seen), ...readingsOf(node.right, seen)];
				case "AssignmentExpression":
					return node.operator === "=" ? readingsOf(node.right, seen) : [UNREADABLE];
				case "UnaryExpression":
				case "UpdateExpression":
				case "FunctionExpression":
				case "ArrowFunctionExpression":
				case "ClassExpression":
					return [NO_TEXT];
				case "ObjectExpression":
					// A plain object is "[object Object]"; one that may say otherwise is unreadable.
					return node.properties.every(
						property =>
							property.type === "Property" &&
							!["toString", "valueOf", undefined].includes(keyName(property.key, property.computed)),
					)
						? [NO_TEXT]
						: [UNREADABLE];
				case "ArrayExpression": {
					// An array's string is its elements' joined by commas.
					if (node.elements.length === 0) return [{ text: "", whole: true }];
					const [first] = node.elements;
					if (!first || first.type === "SpreadElement") return [UNREADABLE];
					const whole = node.elements.length === 1;
					return readingsOf(first, seen).map(reading =>
						reading.text === undefined ? reading : { text: reading.text, whole: reading.whole && whole },
					);
				}
				case "Identifier": {
					const variable = variableOf(node);
					if (variable === null)
						return ["undefined", "NaN", "Infinity"].includes(node.name) ? [NO_TEXT] : [UNREADABLE];
					// A constant the source spells out: one declaration with a value, written nowhere else.
					const [def, ...more] = variable.defs;
					if (more.length > 0 || seen.has(variable) || def.type !== "Variable") return [UNREADABLE];
					if (def.node.id !== def.name || !def.node.init || writesOf(variable).length > 0) return [UNREADABLE];
					return readingsOf(def.node.init, new Set(seen).add(variable));
				}
				default:
					return [UNREADABLE];
			}
		};
		/** Readings joined, `a + b`: each whole reading of `a` goes on with each of `b`; `b` that is no text ends it. */
		const joined = (left, right) =>
			left.flatMap(reading =>
				reading.whole !== true
					? [reading]
					: right.map(next =>
							next.text === undefined
								? { text: reading.text, whole: false }
								: { text: reading.text + next.text, whole: next.whole },
						),
			);
		/** A template's readings: its strings, raw (`String.raw`) or cooked, joined with its interpolations' readings. */
		const templateReadings = (template, raw, seen) => {
			let readings = [{ text: "", whole: true }];
			template.quasis.forEach((quasi, index) => {
				const text = raw ? quasi.value.raw : quasi.value.cooked;
				readings = joined(readings, [typeof text === "string" ? { text, whole: true } : UNREADABLE]);
				const expression = template.expressions[index];
				if (expression) readings = joined(readings, readingsOf(expression, seen));
				if (readings.length > MOST_READINGS) readings = [UNREADABLE];
			});
			return readings;
		};
		/** A tag's first argument: the template's strings, whose string is them joined by commas. */
		const quasiReading = (template, raw) => {
			const value = template.quasis[0]?.value;
			const text = raw ? value?.raw : value?.cooked;
			if (typeof text !== "string") return UNREADABLE;
			return { text, whole: template.expressions.length === 0 };
		};
		/**
		 * Whether a text may be or make a store message: it holds the prefix, or, in the store module, it is a start
		 * of it (`"SqlSession" + ...`). Outside the store module a start of the prefix is common text (`"S"`), and a
		 * message joined from one is read where it is handed to a site.
		 */
		const mayMake = text =>
			typeof text === "string" && (text.includes(PREFIX) || (inStore && text.length > 0 && PREFIX.startsWith(text)));
		/** A message's verdict: "store" when a reading starts with the prefix, "unreadable" when one may, else "other". */
		const verdictOf = node => {
			if (node.type === "SpreadElement") return "unreadable";
			let unreadable = false;
			for (const reading of readingsOf(node)) {
				if (reading === UNREADABLE) unreadable = true;
				else if (reading === NO_TEXT) continue;
				else if (reading.text.startsWith(PREFIX)) return "store";
				else if (!reading.whole && PREFIX.startsWith(reading.text)) unreadable = true;
			}
			return unreadable ? "unreadable" : "other";
		};
		/** Whether an expression is no store message: each reading is no text, or a whole text that holds no prefix. */
		const isNoMessage = node =>
			readingsOf(node).every(reading => reading === NO_TEXT || (reading.whole === true && !mayMake(reading.text)));

		/** The class a `super(...)` call is in. */
		const ownerOf = node => {
			for (let at = node.parent; at; at = at.parent) {
				if (at.type === "ClassBody") return at.parent;
			}
			return undefined;
		};
		/** A site's constructor and arguments: `{ target, args, name }`, read through `.call`, `.apply` and `.bind`. */
		const siteOf = node => {
			if (node.type === "TaggedTemplateExpression") {
				// A tag is called with the template's strings, then its interpolations.
				return {
					target: node.tag,
					args: [{ type: "TemplateStrings", template: node.quasi }, ...node.quasi.expressions],
				};
			}
			if (node.callee.type === "Super") {
				const owner = ownerOf(node);
				return {
					target: owner?.superClass,
					args: node.arguments,
					name: owner?.id?.name ?? "(anonymous class)",
					owner,
				};
			}
			return invocation(node);
		};

		/** The nodes reported, so that a site several messages reach is reported once. */
		const reported = new Set();
		const report = (node, messageId, data) => {
			if (reported.has(node)) return;
			reported.add(node);
			context.report({ node, messageId, data });
		};

		/**
		 * Follows a value that may be or make a store message from `node` to where it ends. Returns nothing when the
		 * rule proves it ends in the store's StoreError, in a test or a comparison, or unused; else reports the first
		 * place it cannot prove and returns true. `seen`: the names and parameters already followed.
		 */
		const follow = (node, seen) => {
			for (;;) {
				// A value the source spells out in full that holds no prefix is no store message.
				if (node.type !== "Literal" && node.type !== "TemplateLiteral" && isNoMessage(node)) return false;
				const parent = node.parent;
				switch (parent?.type) {
					case "ParenthesizedExpression":
					case "TSAsExpression":
					case "TSTypeAssertion":
					case "TSNonNullExpression":
					case "TSSatisfiesExpression":
					case "TSInstantiationExpression":
					case "ChainExpression":
					case "AwaitExpression":
					case "TemplateLiteral":
					case "LogicalExpression":
						node = parent;
						continue;
					case "SequenceExpression":
						if (parent.expressions.at(-1) !== node) return false;
						node = parent;
						continue;
					case "ConditionalExpression":
						if (parent.test === node) return false;
						node = parent;
						continue;
					case "BinaryExpression":
						// `+` joins it into a longer string; any other operator compares or counts.
						if (parent.operator !== "+") return false;
						node = parent;
						continue;
					case "UnaryExpression":
					case "ExpressionStatement":
					case "TSLiteralType":
					case "ImportDeclaration":
					case "ExportAllDeclaration":
					case "ExportNamedDeclaration":
					case "ImportExpression":
						return false;
					case "SwitchCase":
						if (parent.test === node) return false;
						break;
					case "MemberExpression":
						// A member of it (`.length`, `.slice`) is read on; a key it names reads a property.
						if (parent.object !== node) return false;
						node = parent;
						continue;
					case "Property":
						if (parent.key === node && parent.parent?.type === "ObjectExpression") return false;
						break;
					case "TaggedTemplateExpression":
						if (parent.quasi === node && isStringRaw(parent.tag)) {
							node = parent;
							continue;
						}
						if (parent.quasi === node) return followIntoSite(parent, STRINGS, seen);
						break;
					case "ArrayExpression": {
						// The arguments of `X.apply(thisArg, [...])`, written in place.
						const site = parent.parent;
						if (
							site?.type === "CallExpression" &&
							site.arguments[1] === parent &&
							memberKey(bare(site.callee)) === "apply"
						) {
							const escaped = followIntoSite(site, node, seen);
							if (escaped !== "carried") return escaped;
							node = site;
							continue;
						}
						break;
					}
					case "VariableDeclarator":
						if (parent.init === node && parent.id.type === "Identifier") return followName(parent.id, seen);
						break;
					case "AssignmentExpression":
						if (parent.right === node && parent.left.type === "Identifier") {
							if (followName(parent.left, seen)) return true;
							node = parent;
							continue;
						}
						break;
					case "CallExpression":
					case "NewExpression": {
						// A method of it, `message.slice(1)`: what the call returns is read on.
						if (parent.callee === node) {
							node = parent;
							continue;
						}
						if (!parent.arguments.includes(node)) break;
						const escaped = followIntoSite(parent, node, seen);
						if (escaped !== "carried") return escaped;
						node = parent;
						continue;
					}
					default:
						break;
				}
				report(parent ?? node, "escapes", { where: placeOf(parent, node) });
				return true;
			}
		};
		/** How a place reads in a message. */
		const placeOf = (parent, node) => {
			switch (parent?.type) {
				case "ReturnStatement":
				case "ArrowFunctionExpression":
					return "a return, which the rule does not follow";
				case "ThrowStatement":
					return "a throw of a string, which is no StoreError";
				case "Property":
					return "an object's property, which the rule does not follow";
				case "ArrayExpression":
				case "SpreadElement":
					return "an array, which the rule does not follow";
				case "VariableDeclarator":
				case "AssignmentExpression":
				case "AssignmentPattern":
					return "a binding the rule does not follow (only a plain name is followed)";
				default:
					return `${parent ? `a ${parent.type}` : "the end of the file"} beside \`${sourceCode.getText(node).slice(0, 40)}\``;
			}
		};
		/**
		 * A name a message is bound to: each place the name is read is followed. A name exported from the module is
		 * read where the rule cannot see.
		 */
		const followName = (identifier, seen) => {
			const variable = variableOf(identifier);
			if (variable === null) {
				report(identifier, "escapes", {
					where: `the global \`${identifier.name}\`, which the rule does not follow`,
				});
				return true;
			}
			if (seen.has(variable)) return false;
			const chain = new Set(seen).add(variable);
			const declaration = variable.defs[0]?.node?.parent;
			if (declaration?.parent?.type === "ExportNamedDeclaration") {
				report(identifier, "escapes", { where: `\`${identifier.name}\`, which the module exports` });
				return true;
			}
			// Every place it is read is followed, so that each place it escapes is reported.
			let escaped = false;
			for (const reference of variable.references) {
				if (reference.isRead() && follow(reference.identifier, chain)) escaped = true;
			}
			return escaped;
		};
		/**
		 * A message handed to a site as `argument` (`STRINGS`: a tag's strings): nothing when every constructor the site can be is the
		 * store's StoreError; "carried" when each is that or a built-in that builds no error (the message goes on in
		 * what it returns: `String(m)`, `new RegExp(m).source`); followed into the parameter it binds when the site
		 * is a function of this file (a parameter read only plainly, by a function that never reads `arguments`);
		 * else reported at the site.
		 */
		const followIntoSite = (site, argument, seen) => {
			const { target, args, name } = siteOf(site);
			const at = argument === STRINGS ? 0 : args === null ? -1 : args.indexOf(argument);
			const shown = name ?? nameOf(target);
			const kinds = kindsOf(target);
			if (kinds.every(kind => kind === STORE)) return false;
			if (kinds.every(kind => kind === STORE || kind === NO_ERROR)) return "carried";
			for (const kind of kinds) {
				if (kind === STORE || kind === NO_ERROR) continue;
				if (
					kind.kind === "local" &&
					kind.function &&
					at >= 0 &&
					!args.slice(0, at).some(arg => arg?.type === "SpreadElement")
				) {
					const param = kind.function.params[at];
					const binding = param?.type === "AssignmentPattern" ? param.left : param;
					if (binding?.type === "Identifier" && !readsArguments(kind.function)) {
						if (followName(binding, seen)) return true;
						continue;
					}
				}
				const messageId = kind.kind === "error" ? "builtInError" : kind.kind === "local" ? "local" : "unresolved";
				report(site, messageId, { name: shown });
				return true;
			}
			return false;
		};
		/** Whether a function reads `arguments`, through which a parameter's value is read unseen. */
		const readsArguments = fn => {
			for (const node of descendants(fn.body ?? fn)) {
				if (node.type === "Identifier" && node.name === "arguments") return true;
			}
			return false;
		};

		/**
		 * Follows each argument of a site that reads as a store message, as a string the source spells out: one
		 * joined from parts that hold no prefix alone (`"SqlSession" + "Storage: ..."` outside the store module).
		 */
		const checkJoined = node => {
			const args =
				node.type === "TaggedTemplateExpression" ? [node.quasi, ...node.quasi.expressions] : node.arguments;
			for (const arg of args) {
				if (arg.type !== "SpreadElement" && verdictOf(arg) === "store") follow(arg, new Set());
			}
		};
		/**
		 * In the store module, reports a site whose constructor can be a built-in error when the message it reads is
		 * one the rule cannot read: it may be a store message the rule did not see made.
		 */
		const checkUnreadable = node => {
			const { target, args, name, owner } = siteOf(node);
			// The store's StoreError hands its own message to Error: that is what makes it one.
			if (owner && isStoreClass(owner)) return;
			for (const kind of kindsOf(target)) {
				if (kind.kind !== "error") continue;
				const before = args?.slice(0, kind.message) ?? [];
				const message =
					args === null || before.some(arg => arg?.type === "SpreadElement") ? null : args[kind.message];
				if (message === undefined) continue;
				const verdict = message === null ? "unreadable" : verdictOf(message);
				if (verdict === "other") continue;
				if (verdict === "store") {
					report(node, "builtInError", { name: name ?? nameOf(target) });
					return;
				}
				const shownArg = message?.template ?? message;
				report(node, "unreadableMessage", {
					name: name ?? nameOf(target),
					message: shownArg
						? sourceCode.getText(shownArg).replace(/\s+/g, " ").slice(0, 60)
						: "(the arguments of .apply)",
				});
				return;
			}
		};

		const sources = [];
		const sites = [];
		/** A string the source spells out that may be or make a store message: a template's text read raw under `String.raw`. */
		const isSource = node => {
			if (node.type === "Literal") return mayMake(node.value);
			const tagged = node.parent?.type === "TaggedTemplateExpression" && node.parent.quasi === node;
			const raw = tagged && isStringRaw(node.parent.tag);
			return node.quasis.some((quasi, index) => {
				const texts = raw
					? [quasi.value.raw]
					: tagged
						? [quasi.value.cooked, quasi.value.raw]
						: [quasi.value.cooked];
				return texts.some(
					text => typeof text === "string" && (text.includes(PREFIX) || (index === 0 && mayMake(text))),
				);
			});
		};
		return {
			Literal(node) {
				if (typeof node.value === "string") sources.push(node);
			},
			TemplateLiteral(node) {
				sources.push(node);
			},
			NewExpression(node) {
				sites.push(node);
			},
			CallExpression(node) {
				sites.push(node);
			},
			TaggedTemplateExpression(node) {
				sites.push(node);
			},
			"Program:exit"() {
				for (const source of sources) if (isSource(source)) follow(source, new Set());
				for (const site of sites) checkJoined(site);
				if (inStore) for (const site of sites) checkUnreadable(site);
			},
		};
	},
};
