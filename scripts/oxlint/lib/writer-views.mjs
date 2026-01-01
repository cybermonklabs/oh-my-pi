// What the writer-view rules share: the full types, the writer members their views leave out, the private fields
// that hold a full type beside a view of the same object, and the syntax those rules read. Not a rule: the plugin
// loads only `rules/<name>.mjs`.
//
// A view is a TypeScript type of the same object as its full type: `SessionJournalView` of `SessionManager`
// (session/session-manager.ts), `AsyncJobManagerView` of `AsyncJobManagerApi` (async/job-manager.ts) and
// `IrcBusReads` of `IrcBusApi` (irc/bus.ts). `check:types` stops a writer call through a view. The rules read no
// type: they read syntax and names, and keep the full type where a table lists it.
import { unwrap } from "./class-members.mjs";
import * as path from "node:path";

export const SCOPE = "packages/coding-agent/src/";
export const MANAGER_FILE = "packages/coding-agent/src/session/session-manager.ts";
export const SESSION_FILE = "packages/coding-agent/src/session/agent-session.ts";
export const RECOVERY_FILE = "packages/coding-agent/src/session/turn-recovery.ts";
export const EXECUTOR_FILE = "packages/coding-agent/src/task/executor.ts";
export const BUS_FILE = "packages/coding-agent/src/irc/bus.ts";

/** The full types: each declares the writer members its view leaves out. */
export const FULL_TYPES = new Set(["SessionManager", "AsyncJobManagerApi", "AsyncJobManager", "IrcBusApi", "IrcBus"]);

/** `SessionWrite` (session-manager.ts): the session manager's members that `SessionJournalView` leaves out. */
export const SESSION_WRITES = [
	"branch",
	"resetLeaf",
	"branchWithSummary",
	"discardEntryDurably",
	"restoreState",
	"appendEntryCopies",
	"createBranchedSession",
	"fork",
	"appendMessageToBranch",
	"claimOpenedSession",
	"dropSession",
	"newSession",
	"persistCopy",
	"setSessionFile",
	"rollbackMove",
	"releaseRetainedEntries",
	"seal",
];

/** `JobEnding` (async/job-manager.ts): the job manager's members that `AsyncJobManagerView` leaves out. */
export const JOB_ENDINGS = ["cancel", "cancelAll", "cancelAndReapOwnerJobs", "retireRegistrations"];

/** The names of the writer members: a type that declares one may hold a writer. */
export const WRITER_NAMES = new Set([...SESSION_WRITES, ...JOB_ENDINGS, "send"]);

/**
 * The names of a receiver that may hold a full session manager by its name alone: `sessionManager`, `manager`, any
 * `…Manager`. The rules read a writer name that other classes declare too (`branch`, `fork`, `newSession`) as the
 * session manager's when it is called on such a receiver, whatever the receiver's type, as well as on a writer field:
 * so a call through a full manager that a carrier type hands on (`config.sessionManager.fork()`) is read without the
 * census of the types that carry one.
 */
export const MANAGER_RECEIVER = /(?:sessionManager|[mM]anager)$/;

/**
 * Whether `receiver`, a call's object already unwrapped, is named as MANAGER_RECEIVER says: an identifier
 * (`sessionManager`) or a member's key (`config.sessionManager`, `this.#manager`).
 */
export function namedManager(receiver) {
	const name = receiver?.type === "Identifier" ? receiver.name : memberKey(receiver);
	return name !== undefined && MANAGER_RECEIVER.test(name);
}

/**
 * Tracks the local names of one file that hold a session manager, so the rules that read a writer's name on its
 * receiver follow an alias: a binding that takes a value named as a manager (MANAGER_RECEIVER), a property read by
 * a manager's key (`const { sessionManager: journal } = config`), or another such name (`const mgr = manager; const
 * same = mgr`). Without it `const mgr = manager; mgr.newSession()` hides every writer call made on `mgr`, which the
 * rules read before the views did see. A writer field is no source here: a name that takes one
 * (`const sm = this.#journal`) is omp/writer-field-reads's to report, and the entries other classes declare too
 * stay theirs on it — each rule reads its own fields beside this (`ownField`). Names are read file-wide, as the
 * rest of the receiver reading is. Merge `visitors` into the rule's own (see `mergeVisitors`) and ask `holds` at
 * `Program:exit`, when every alias of the file is known: an alias declared after its use counts too.
 */
export function managerAliasTracker() {
	/** Each binding that may take a manager, in source order: the name it binds and the value it takes. */
	const edges = [];
	/** The names known to hold a manager. */
	const aliases = new Set();
	let resolved = false;
	const take = (binding, value) => {
		if (binding?.type === "Identifier" && value) edges.push({ name: binding.name, value });
	};
	/** Whether `value` holds a session manager: a name of one, or a name already known to. */
	const holdsValue = value => {
		const node = unwrap(value);
		if (node?.type === "LogicalExpression") return holdsValue(node.left) || holdsValue(node.right);
		if (node?.type === "ConditionalExpression") return holdsValue(node.consequent) || holdsValue(node.alternate);
		if (!node) return false;
		if (namedManager(node)) return true;
		return node.type === "Identifier" && aliases.has(node.name);
	};
	const resolve = () => {
		if (resolved) return;
		resolved = true;
		// A chain (`const a = manager; const b = a`) takes as many passes as it has links, in any source order.
		for (let grew = true; grew;) {
			grew = false;
			for (const edge of edges) {
				if (aliases.has(edge.name) || !holdsValue(edge.value)) continue;
				aliases.add(edge.name);
				grew = true;
			}
		}
	};
	return {
		visitors: {
			VariableDeclarator(node) {
				if (node.init) take(node.id, node.init);
			},
			AssignmentExpression(node) {
				if (node.operator === "=") take(node.left, node.right);
			},
			ObjectPattern(node) {
				// `{ sessionManager: journal }` and `{ manager: journal = fallback }`, in a declaration or a
				// parameter: the property's key names the manager, the binding takes it under another name.
				for (const property of node.properties) {
					const key = patternKey(property);
					if (key === undefined || !MANAGER_RECEIVER.test(key)) continue;
					const value = property.value.type === "AssignmentPattern" ? property.value.left : property.value;
					take(value, { type: "Identifier", name: key });
				}
			},
		},
		/** Whether `receiver`, a call's object, holds a session manager by its name or as an alias of one. */
		holds(receiver) {
			resolve();
			return holdsValue(receiver);
		},
	};
}

/**
 * Per class: its file and the private fields that hold the full type of an object whose view the class also holds
 * (`AgentSession.#journal` beside `sessionManager`, `#jobEnder` beside `#asyncJobManager`, `#ownedAsyncJobManager`,
 * the manager the session owns and disposes; `TurnRecovery.#leafWriter` beside its host's `sessionManager`).
 */
export const WRITER_FIELDS = {
	AgentSession: { file: SESSION_FILE, fields: ["#journal", "#jobEnder", "#ownedAsyncJobManager"] },
	TurnRecovery: { file: RECOVERY_FILE, fields: ["#leafWriter"] },
};

/** The writer fields of the classes declared in `file`. */
export function writerFieldsOf(file) {
	const fields = new Set();
	for (const entry of Object.values(WRITER_FIELDS)) {
		if (entry.file === file) for (const field of entry.fields) fields.add(field);
	}
	return fields;
}

/** The classes of WRITER_FIELDS declared in `file`. */
export function writerClassesOf(file) {
	return Object.keys(WRITER_FIELDS).filter(className => WRITER_FIELDS[className].file === file);
}

/** The node under the wrappers that keep a value and its type: `x!`, `(x)`. */
export function bare(node) {
	let current = node;
	while (current?.type === "TSNonNullExpression" || current?.type === "ParenthesizedExpression") {
		current = current.expression;
	}
	return current;
}

/**
 * The node that takes `node`'s value, above the wrappers that keep it and its type (`x!`, `(x)`, and the optional
 * chain that holds a call), with the child of that node that holds `node`.
 */
export function valueParent(node) {
	let child = node;
	let parent = node.parent;
	while (
		parent &&
		(parent.type === "TSNonNullExpression" ||
			parent.type === "ParenthesizedExpression" ||
			parent.type === "ChainExpression")
	) {
		child = parent;
		parent = parent.parent;
	}
	return { parent, child };
}

/** `<object>.#name` read: the `#name`, else undefined. */
export function privateName(member) {
	return member?.type === "MemberExpression" && member.property?.type === "PrivateIdentifier"
		? `#${member.property.name}`
		: undefined;
}

/** `this.#field` (through `!` and parentheses) for one of `fields`: the field's `#name`, else undefined. */
export function ownField(node, fields) {
	const member = bare(node);
	const name = privateName(member);
	return name !== undefined && fields.has(name) && bare(member.object)?.type === "ThisExpression" ? name : undefined;
}

/** A member expression's key: `x.name`, `x.#name` (`#name`), `x["name"]`; undefined for a computed key. */
export function memberKey(member) {
	if (member?.type !== "MemberExpression") return undefined;
	const key = member.property;
	if (key.type === "PrivateIdentifier") return `#${key.name}`;
	if (!member.computed && key.type === "Identifier") return key.name;
	if (key.type === "Literal" && typeof key.value === "string") return key.value;
	return undefined;
}

/** An object pattern property's key, or undefined for a rest element or a computed key. */
export function patternKey(property) {
	if (property.type !== "Property") return undefined;
	if (!property.computed && property.key.type === "Identifier") return property.key.name;
	if (property.key.type === "Literal" && typeof property.key.value === "string") return property.key.value;
	return undefined;
}

/** Whether `node` is the target of a plain assignment (`node = value`), which writes it and reads nothing. */
export function isAssigned(node) {
	const { parent, child } = valueParent(node);
	return parent?.type === "AssignmentExpression" && parent.operator === "=" && parent.left === child;
}

const DECLARATION_IDS = new Set([
	"FunctionDeclaration",
	"FunctionExpression",
	"ClassDeclaration",
	"ClassExpression",
	"TSInterfaceDeclaration",
	"TSTypeAliasDeclaration",
	"TSEnumDeclaration",
	"TSModuleDeclaration",
	"TSTypeParameter",
]);
const KEYED = new Set([
	"MethodDefinition",
	"PropertyDefinition",
	"AccessorProperty",
	"TSAbstractMethodDefinition",
	"TSAbstractPropertyDefinition",
	"TSPropertySignature",
	"TSMethodSignature",
	"TSEnumMember",
]);
const SPECIFIERS = new Set([
	"ImportSpecifier",
	"ImportDefaultSpecifier",
	"ImportNamespaceSpecifier",
	"ExportSpecifier",
]);
/** The TypeScript nodes whose `expression` is a value: `x!`, `x as T`, `<T>x`, `x satisfies T`, `f<T>`, `export = x`. */
const VALUE_WRAPPERS = new Set([
	"TSNonNullExpression",
	"TSAsExpression",
	"TSTypeAssertion",
	"TSSatisfiesExpression",
	"TSInstantiationExpression",
	"TSExportAssignment",
]);

/**
 * How an identifier is used: `"specifier"` in an import or export specifier, `"declaration"` as a name a declaration
 * binds or a key (a class member's, a type member's, an object literal's), `"property"` as the name a member
 * expression reads (`x.name`), `"type"` in a type, else `"value"`.
 */
export function identifierUse(node) {
	const parent = node.parent;
	if (!parent) return "value";
	if (SPECIFIERS.has(parent.type)) return "specifier";
	if (DECLARATION_IDS.has(parent.type) && parent.id === node) return "declaration";
	if (KEYED.has(parent.type) && parent.key === node && !parent.computed) return "declaration";
	if (parent.type === "Property") {
		if (parent.key === node && !parent.computed && !parent.shorthand) return "declaration";
		if (parent.key === node && parent.shorthand && parent.value !== node) return "declaration";
		if (parent.parent?.type === "ObjectPattern" && parent.value === node) return "declaration";
	}
	if (parent.type === "VariableDeclarator" && parent.id === node) return "declaration";
	if (parent.type === "AssignmentPattern" && parent.left === node) return "declaration";
	if (parent.type === "ArrayPattern" || parent.type === "RestElement") return "declaration";
	if (
		(parent.type === "FunctionDeclaration" ||
			parent.type === "FunctionExpression" ||
			parent.type === "ArrowFunctionExpression") &&
		parent.params.includes(node)
	) {
		return "declaration";
	}
	if (parent.type === "MemberExpression" && parent.property === node && !parent.computed) return "property";
	if (parent.type === "LabeledStatement" || parent.type === "BreakStatement" || parent.type === "ContinueStatement") {
		return "declaration";
	}
	if (parent.type === "TSParameterProperty") return "declaration";
	if (VALUE_WRAPPERS.has(parent.type)) return parent.expression === node ? "value" : "type";
	if (parent.type.startsWith("TS")) return "type";
	return "value";
}

/** The first line of a file, where a report about the file as a whole goes. */
export const FIRST_LINE = { line: 1, column: 0 };

/** The name a class element is keyed by in a member's name: `name`, `#name`, `static name`, `constructor`. */
function elementName(element) {
	if (element.type === "StaticBlock") return "static {}";
	if (element.kind === "constructor") return "constructor";
	const key = element.key;
	let name;
	if (key?.type === "PrivateIdentifier") name = `#${key.name}`;
	else if (!element.computed && key?.type === "Identifier") name = key.name;
	else if (key?.type === "Literal") name = String(key.value);
	else name = "[computed]";
	return element.static ? `static ${name}` : name;
}

const startOf = node => node.range?.[0] ?? node.start;

/**
 * The member of the file a node is in, read at the top of the file: `Class.member` for an element of a class
 * declared at the top (or given to a top `const`), the name of a top function, `const`, interface, type alias or
 * enum, `import` or `export` for those statements, and `(module)` for any other top statement. A node in a function
 * or class nested in a member is that member's.
 */
export function enclosingMember(node) {
	let top = node;
	const chain = [];
	while (top.parent && top.parent.type !== "Program") {
		chain.push(top);
		top = top.parent;
	}
	chain.push(top);
	let statement = top;
	if (
		(statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration") &&
		statement.declaration
	) {
		statement = statement.declaration;
	}
	const inClass = (classNode, className) => {
		const element = classNode.body?.body?.find(candidate => chain.includes(candidate));
		return element ? `${className}.${elementName(element)}` : className;
	};
	switch (statement.type) {
		case "ClassDeclaration":
		case "ClassExpression":
			return inClass(statement, statement.id?.name ?? "default");
		case "FunctionDeclaration":
		case "TSInterfaceDeclaration":
		case "TSTypeAliasDeclaration":
		case "TSEnumDeclaration":
		case "TSModuleDeclaration":
			return statement.id?.name ?? (statement.id?.value !== undefined ? String(statement.id.value) : "default");
		case "VariableDeclaration": {
			const declarator = statement.declarations.find(candidate => chain.includes(candidate));
			const name = declarator?.id.type === "Identifier" ? declarator.id.name : "(pattern)";
			const init = declarator?.init;
			let value = init;
			while (value && (value.type === "TSAsExpression" || value.type === "ParenthesizedExpression")) {
				value = value.expression;
			}
			return value?.type === "ClassExpression" ? inClass(value, name) : name;
		}
		case "ImportDeclaration":
			return "import";
		case "ExportNamedDeclaration":
		case "ExportAllDeclaration":
			return "export";
		case "ExportDefaultDeclaration":
			return "default";
		default:
			return "(module)";
	}
}

/** The repository path a module specifier of `file` names, without its extension; undefined for a package name. */
export function importedPath(file, source) {
	if (typeof source !== "string" || !source.startsWith(".")) return undefined;
	const joined = path.posix.normalize(path.posix.join(path.posix.dirname(file), source));
	return joined.replace(/\.(?:[cm]?[jt]sx?)$/, "");
}

/** Whether `source`, a module specifier in `file`, names the module at `target` (a repository path of a `.ts` file). */
export function namesModule(file, source, target) {
	return importedPath(file, source) === target.replace(/\.ts$/, "");
}

export { startOf };
