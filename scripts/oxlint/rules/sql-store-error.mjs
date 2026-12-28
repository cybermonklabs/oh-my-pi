// omp/sql-store-error: every error the SQL session store authors is a StoreError, so none loses its message.
//
// `storeErrorFields` (packages/coding-agent/src/session/sql-session-storage.ts) decides an error's provenance by its
// type: a StoreError keeps its message on the store's warnings, and any other error is the driver's, whose message
// is dropped. So an error the store writes as a bare `Error` loses its message silently. This rule reports each
// error authored with a message that starts `SqlSessionStorage:` unless it is StoreError or a class of the same
// file that extends it, directly or through another such class:
// - `new X(message)`: X must be such a class, named by its identifier. Any other callee is reported: a member
//   (`new globalThis.Error(`), an alias (`const E = Error; new E(`), a call's result.
// - `X(message)` without `new`: reported when X is a built-in error constructor (`Error(`, `TypeError(`), one read
//   off the global object (`globalThis.Error(`), or a name the file binds to either (`const E = Error`). A call to
//   anything else (a logger, a warning helper) authors no error and is not read.
// - `super(message)`: the class must extend such a class.
// `AggregateError`'s message is its second argument.
//
// What it cannot see: a message held in a constant or starting with an interpolation (`${PREFIX}: ...`), a subclass
// declared in another file, and an error built out of its sight: by `Reflect.construct(Error, [...])`, or by a
// helper function the store calls with the message. It is a net under the type rule, not a second decider.
const PREFIX = "SqlSessionStorage:";
const STORE_ERROR = "StoreError";
const BUILT_IN_ERRORS = new Set([
	"Error",
	"AggregateError",
	"EvalError",
	"RangeError",
	"ReferenceError",
	"SyntaxError",
	"TypeError",
	"URIError",
	"SuppressedError",
	"DOMException",
]);
const GLOBAL_OBJECTS = new Set(["globalThis", "global", "window", "self"]);

/** The text a message expression starts with, when the source says it: a string, a template's head, `"..." + x`. */
function leadingText(node) {
	switch (node?.type) {
		case "Literal":
			return typeof node.value === "string" ? node.value : undefined;
		case "TemplateLiteral":
			return node.quasis[0]?.value.cooked ?? node.quasis[0]?.value.raw;
		case "BinaryExpression":
			return node.operator === "+" ? leadingText(node.left) : undefined;
		case "TSAsExpression":
		case "TSSatisfiesExpression":
		case "TSNonNullExpression":
		case "ParenthesizedExpression":
			return leadingText(node.expression);
		default:
			return undefined;
	}
}

const isStoreMessage = node => leadingText(node)?.startsWith(PREFIX) === true;

/** Drops the wrappers that leave a value as it is: `(x)`, `x as T`, `x!`, `x satisfies T`. */
function bare(node) {
	while (
		node &&
		["ParenthesizedExpression", "TSAsExpression", "TSNonNullExpression", "TSSatisfiesExpression"].includes(node.type)
	) {
		node = node.expression;
	}
	return node;
}

/** The built-in error an expression names directly: `Error`, `globalThis.Error`, `globalThis["Error"]`. */
function builtInErrorName(node) {
	node = bare(node);
	if (node?.type === "Identifier") return BUILT_IN_ERRORS.has(node.name) ? node.name : undefined;
	if (node?.type !== "MemberExpression" || bare(node.object)?.type !== "Identifier") return undefined;
	if (!GLOBAL_OBJECTS.has(bare(node.object).name)) return undefined;
	const key = node.computed ? leadingText(node.property) : node.property.name;
	return BUILT_IN_ERRORS.has(key) ? key : undefined;
}

/** How a callee reads in a message: `Error`, `globalThis.Error`, or `(an expression)` for any other form. */
function calleeName(node) {
	node = bare(node);
	if (node?.type === "Identifier") return node.name;
	if (node?.type === "MemberExpression" && !node.computed && node.property.type === "Identifier") {
		return `${calleeName(node.object)}.${node.property.name}`;
	}
	return "(an expression)";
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
				"`{{name}}` authors a `SqlSessionStorage:` message but is no StoreError: storeErrorFields decides provenance by type and drops this message. Throw a StoreError, or a class of this file that extends it.",
		},
		schema: [],
	},
	create(context) {
		/** class name -> the name of the class it extends, for each class of the file with a named superclass */
		const parents = new Map();
		/** the enclosing classes, innermost last: { name, parent } */
		const classes = [];
		/** names the file binds to a built-in error: `const E = Error` */
		const errorAliases = new Set();
		/** each authoring site: { node, name, check? } where `check` (or `name`) is the class that must reach StoreError */
		const sites = [];

		const enterClass = node => {
			const parent = node.superClass?.type === "Identifier" ? node.superClass.name : undefined;
			const name = node.id?.name;
			if (name && parent) parents.set(name, parent);
			classes.push({ name: name ?? "(anonymous class)", parent });
		};
		const leaveClass = () => classes.pop();

		const reaches = (name, seen = new Set()) => {
			if (name === STORE_ERROR) return true;
			if (!parents.has(name) || seen.has(name)) return false;
			seen.add(name);
			return reaches(parents.get(name), seen);
		};

		const messageOf = (node, errorName) =>
			errorName === "AggregateError" ? node.arguments[1] : node.arguments[0];
		/** calls without `new` to a plain name with a store message: { node, name }, decided once aliases are known */
		const calls = [];
		const at = node => node.range?.[0] ?? node.start;

		return {
			ClassDeclaration: enterClass,
			"ClassDeclaration:exit": leaveClass,
			ClassExpression: enterClass,
			"ClassExpression:exit": leaveClass,
			VariableDeclarator(node) {
				if (node.id.type === "Identifier" && builtInErrorName(node.init) !== undefined) errorAliases.add(node.id.name);
			},
			NewExpression(node) {
				const callee = bare(node.callee);
				const builtIn = builtInErrorName(callee);
				if (!isStoreMessage(messageOf(node, builtIn ?? callee.name))) return;
				// Only a class named by its identifier can be read as StoreError; any other callee is reported.
				sites.push({ node, name: calleeName(node.callee), check: callee.type === "Identifier" ? callee.name : null });
			},
			CallExpression(node) {
				if (node.callee.type === "Super") {
					if (!isStoreMessage(node.arguments[0])) return;
					const owner = classes.at(-1);
					sites.push({ node, name: owner?.name ?? "super", check: owner?.parent ?? null });
					return;
				}
				// A call without `new` authors an error only through a built-in error or a name bound to one; which names
				// the file binds is known once it is read, so the decision waits for Program:exit.
				const callee = bare(node.callee);
				const builtIn = builtInErrorName(callee);
				if (!isStoreMessage(messageOf(node, builtIn))) return;
				if (builtIn !== undefined) sites.push({ node, name: calleeName(node.callee), check: null });
				else if (callee.type === "Identifier") calls.push({ node, name: callee.name });
			},
			"Program:exit"() {
				for (const call of calls) {
					if (errorAliases.has(call.name)) sites.push({ ...call, check: null });
				}
				sites.sort((a, b) => at(a.node) - at(b.node));
				for (const site of sites) {
					// A name the file binds to a built-in error is never StoreError, whatever the class map says.
					const ok = site.check !== null && !errorAliases.has(site.check) && reaches(site.check);
					if (!ok) context.report({ node: site.node, messageId: "notStoreError", data: { name: site.name } });
				}
			},
		};
	},
};
