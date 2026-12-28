// omp/sql-store-error: every error the SQL session store authors is a StoreError, so none loses its message.
//
// `storeErrorFields` (packages/coding-agent/src/session/sql-session-storage.ts) decides an error's provenance by its
// type: a StoreError keeps its message on the store's warnings, and any other error is the driver's, whose message
// is dropped. So an error the store writes as a bare `Error` loses its message silently. This rule reports each
// error authored with a message that starts `SqlSessionStorage:` unless it is the store's StoreError or a class of
// the same file that extends it, directly or through another such class.
//
// What a constructor can be, read through the file's bindings with oxlint's scope analysis:
// - the store's own error: the StoreError class the store module declares at its top level (in another file, that
//   class imported from the store module), a class that extends it, or a name bound to one of them only. Never
//   reported. Any other class called StoreError (one declared inside a function, a global of that name) is no
//   store error: it is read as anything else below.
// - a built-in error (`Error`, `TypeError`, `AggregateError`, ...): named, read off the global object
//   (`globalThis.Error`, `globalThis["Error"]`), or through a name bound to one: a `const`, a binding destructured
//   off the global object (`const { Error: E } = globalThis`), a name assigned one (`let A; A = Error`), or another
//   such name (`const F = E`). Its message is the argument the constructor reads it from: the first, the second for
//   `AggregateError(errors, message)`, the third for `SuppressedError(error, suppressed, message)`.
// - a built-in constructor that builds no error (`RegExp`, `URL`, `Map`, ...): out of this rule.
// - a choice, `c ? X : Y`, `X || Y`, `X ?? Y` or `X && Y`: each of the values it can hand on, directly or through a
//   name bound to it (`const C = flag ? Error : TypeError`).
// - anything else: a class of the file that does not reach StoreError (`class Agg extends AggregateError`), an
//   import, a parameter, a call's result, a member of another object. Its message argument is unknown, so any
//   argument that is a store message is reported.
// A name or a choice that can be several values passes only if each is the store's own error or no error.
//
// The sites read:
// - `new X(...)`: reported for a built-in error or anything else.
// - `X(...)` without `new`: reported only when X can be a built-in error, which builds one when called; a call of
//   anything else (a logger, a warning helper) authors no error.
// - `super(...)` in a class: its constructor is the class's superclass, read as above.
// - each as X itself through `X.call(thisArg, ...)`, `X.apply(thisArg, [...])`, `X.bind(thisArg, ...)(...)` and
//   `(0, X)(...)`, and with X wrapped in `(x)`, `x as T`, `x!` or `x satisfies T`.
// A message is read by the string its source says it starts with: a string; a template, up to its first
// interpolation; a template tagged `String.raw` by its raw text, which is the string `String.raw` builds (so
// `\x3a` there is no colon), and one with another tag by its text; a concatenation `a + b`, joined while each part
// is a string the source spells out in full (`"SqlSession" + "Storage: ..."`).
//
// What it cannot see: a message held in a constant, starting with an interpolation (`${PREFIX}: ...`), chosen by a
// condition, or spread from an array; `.apply` given an array that is not written in place; a constructor held by
// an object or a call's result and called without `new` (`errors.E(...)`, `const B = Error.bind(x); B(...)`); a
// subclass of StoreError declared in another file (read as an import: reported with `new`); and an error built out
// of its sight: by `Reflect.construct(Error, [...])` or `Reflect.apply`, or by a helper function the store calls
// with the message. It is a net under the type rule, not a second decider.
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
const GLOBAL_OBJECTS = new Set(["globalThis", "global", "window", "self"]);
/** The wrappers that leave a value as it is: `(x)`, `x as T`, `x!`, `x satisfies T`. */
const WRAPPERS = new Set(["ParenthesizedExpression", "TSAsExpression", "TSNonNullExpression", "TSSatisfiesExpression"]);
/** The statements that export a declaration and leave it at the module's top level. */
const EXPORTS = new Set(["ExportNamedDeclaration", "ExportDefaultDeclaration"]);

const STORE = { kind: "store" };
const NO_ERROR = { kind: "no error" };
const UNKNOWN = { kind: "unknown" };

/** The value an expression hands on: through the wrappers, and the last expression of `(a, b)`. */
function bare(node) {
	while (node && (WRAPPERS.has(node.type) || node.type === "SequenceExpression")) {
		node = node.type === "SequenceExpression" ? node.expressions.at(-1) : node.expression;
	}
	return node;
}

/**
 * What the source says a string expression's value starts with: `{ text, whole }`, `whole` when `text` is all of
 * it, or undefined when the source does not say. A string; a template, up to its first interpolation; a tagged
 * template, by its raw text when `isRaw(tag)` (the string `String.raw` builds) and else by its text, never whole
 * (the tag builds the value); `a + b`, joined while each part is a string the source spells out in full.
 */
function leading(node, isRaw) {
	node = bare(node);
	switch (node?.type) {
		case "Literal":
			return typeof node.value === "string" ? { text: node.value, whole: true } : undefined;
		case "TemplateLiteral":
			return quasiText(node, false, false);
		case "TaggedTemplateExpression":
			return quasiText(node.quasi, isRaw(node.tag), true);
		case "BinaryExpression": {
			if (node.operator !== "+") return undefined;
			const left = leading(node.left, isRaw);
			// A string the source spells out in part still starts what it is joined into.
			if (left?.whole !== true) return left;
			const right = leading(node.right, isRaw);
			return { text: left.text + (right?.text ?? ""), whole: right?.whole === true };
		}
		default:
			return undefined;
	}
}

/** A template's text up to its first interpolation: raw (`raw`) or cooked; whole when it has none and no tag. */
function quasiText(template, raw, tagged) {
	const value = template.quasis[0]?.value;
	const text = raw ? value?.raw : (value?.cooked ?? value?.raw);
	if (typeof text !== "string") return undefined;
	return { text, whole: template.expressions.length === 0 && (raw || !tagged) };
}

/** The whole string an expression is, when the source spells it out (no tag is read as `String.raw`). */
function stringValue(node) {
	const value = leading(node, () => false);
	return value?.whole ? value.text : undefined;
}

/** The name a key reads: `name` written plainly, or a string in brackets (`["name"]`). */
function keyName(key, computed) {
	if (!computed && key.type === "Identifier") return key.name;
	return stringValue(key);
}

/** The name a member expression reads, `x.name` or `x["name"]`. */
const memberKey = member =>
	member?.type === "MemberExpression" ? keyName(member.property, member.computed) : undefined;

/** How a callee reads in a message: `Error`, `globalThis.Error`, or `(an expression)` for any other form. */
function calleeName(node) {
	node = bare(node);
	if (node?.type === "Identifier") return node.name;
	const key = memberKey(node);
	return key === undefined ? "(an expression)" : `${calleeName(node.object)}.${key}`;
}

/** A global's kind by its name. A global called StoreError is not the store's: the store module declares that one. */
function globalKind(name) {
	if (BUILT_IN_ERRORS.has(name)) return { kind: "error", name, message: BUILT_IN_ERRORS.get(name) };
	return NO_ERRORS.has(name) ? NO_ERROR : UNKNOWN;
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
				"An error authored with a `SqlSessionStorage:` message is a StoreError, so storeErrorFields keeps its message.",
		},
		messages: {
			notStoreError:
				"`{{name}}` authors a `SqlSessionStorage:` message but is not the store's StoreError: storeErrorFields decides provenance by type and drops this message. Throw the StoreError the store module declares, or a class of this file that extends it.",
		},
		schema: [],
	},
	create(context) {
		const { sourceCode } = context;
		const file = repoPath(context);
		/** the enclosing classes, innermost last */
		const classes = [];

		/** The variable a name refers to where it is read, or null for a global (a name the file does not bind). */
		const variableOf = identifier => {
			for (let scope = sourceCode.getScope(identifier); scope; scope = scope.upper) {
				const variable = scope.set.get(identifier.name);
				if (variable) return variable.defs.length > 0 ? variable : null;
			}
			return null;
		};
		const isGlobalObject = node =>
			bare(node)?.type === "Identifier" && GLOBAL_OBJECTS.has(bare(node).name) && variableOf(bare(node)) === null;
		/** `String.raw`, off the global `String`, named or read off the global object. */
		const isStringRaw = tag => {
			tag = bare(tag);
			if (memberKey(tag) !== "raw") return false;
			const object = bare(tag.object);
			if (object?.type === "Identifier") return object.name === "String" && variableOf(object) === null;
			return memberKey(object) === "String" && isGlobalObject(object.object);
		};
		const isStoreMessage = node => leading(node, isStringRaw)?.text.startsWith(PREFIX) === true;

		/** The kinds of constructor an expression can be: see the header. */
		const kindsOf = (node, seen = new Set()) => {
			const kinds = readKinds(bare(node), seen);
			return kinds.length > 0 ? kinds : [UNKNOWN];
		};
		const readKinds = (node, seen) => {
			switch (node?.type) {
				case "Identifier": {
					const variable = variableOf(node);
					if (variable === null) return [globalKind(node.name)];
					// A name met again on its own chain adds nothing.
					if (seen.has(variable)) return [];
					const chain = new Set(seen).add(variable);
					return [...variable.defs.flatMap(def => definedKinds(def, chain)), ...assignedKinds(variable, chain)];
				}
				case "MemberExpression": {
					const key = memberKey(node);
					return key !== undefined && isGlobalObject(node.object) ? [globalKind(key)] : [UNKNOWN];
				}
				case "ConditionalExpression":
					return [...kindsOf(node.consequent, seen), ...kindsOf(node.alternate, seen)];
				case "LogicalExpression":
					return [...kindsOf(node.left, seen), ...kindsOf(node.right, seen)];
				case "ClassExpression":
				case "ClassDeclaration":
					return [classKind(node, seen)];
				default:
					return [UNKNOWN];
			}
		};
		/** Whether a class is the store's StoreError: the one the store module declares at its top level. */
		const isStoreClass = node => {
			if (file !== STORE_MODULE || node.type !== "ClassDeclaration" || node.id?.name !== STORE_ERROR) return false;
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
		const classKind = (node, seen) => {
			if (isStoreClass(node)) return STORE;
			if (!node.superClass) return UNKNOWN;
			return kindsOf(node.superClass, seen).every(kind => kind === STORE) ? STORE : UNKNOWN;
		};
		/** What a declaration binds a name to. */
		const definedKinds = (def, seen) => {
			if (def.type === "ClassName") return [classKind(def.node, seen)];
			if (def.type === "ImportBinding") return [isStoreImport(def.name) ? STORE : UNKNOWN];
			if (def.type !== "Variable") return [UNKNOWN];
			const { id, init } = def.node;
			if (id === def.name) return init ? kindsOf(init, seen) : [];
			// `const { Error: E } = globalThis` and `const { Error: E = fallback } = globalThis`
			const property = def.name.parent?.type === "AssignmentPattern" ? def.name.parent.parent : def.name.parent;
			const key =
				property?.type === "Property" && property.parent === id
					? keyName(property.key, property.computed)
					: undefined;
			return key !== undefined && isGlobalObject(init) ? [globalKind(key)] : [UNKNOWN];
		};
		/** What later assignments bind a name to: `A = Error`; any other write (`A ||= x`, a loop's binding) is unknown. */
		const assignedKinds = (variable, seen) =>
			variable.references
				.filter(reference => reference.isWrite() && !reference.init)
				.flatMap(reference => {
					const parent = reference.identifier.parent;
					const plain =
						parent?.type === "AssignmentExpression" &&
						parent.operator === "=" &&
						parent.left === reference.identifier;
					return plain ? kindsOf(parent.right, seen) : [UNKNOWN];
				});

		/**
		 * Reports `node` when one of the constructors `target` can be reads a store message from `args`. `withNew`: the
		 * site builds with `new` or `super`, so a constructor of unknown kind builds there too.
		 */
		const check = (node, target, args, withNew, name) => {
			if (args === null || !args.some(isStoreMessage)) return;
			const kinds = kindsOf(target);
			const read = new Set();
			for (const kind of kinds) {
				if (kind.kind === "error") read.add(kind.message);
				else if (kind.kind === "unknown" && withNew) args.forEach((_, index) => read.add(index));
			}
			if ([...read].some(index => isStoreMessage(args[index]))) {
				context.report({ node, messageId: "notStoreError", data: { name: name ?? calleeName(target) } });
			}
		};

		const enterClass = node => classes.push(node);
		const leaveClass = () => classes.pop();
		return {
			ClassDeclaration: enterClass,
			"ClassDeclaration:exit": leaveClass,
			ClassExpression: enterClass,
			"ClassExpression:exit": leaveClass,
			NewExpression(node) {
				const { target, args } = invocation(node);
				check(node, target, args, true);
			},
			CallExpression(node) {
				if (node.callee.type === "Super") {
					const owner = classes.at(-1);
					check(node, owner?.superClass, node.arguments, true, owner?.id?.name ?? "(anonymous class)");
					return;
				}
				const { target, args } = invocation(node);
				check(node, target, args, false);
			},
		};
	},
};
