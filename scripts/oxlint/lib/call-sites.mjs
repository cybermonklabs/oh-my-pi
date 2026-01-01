// Helpers for the omp rules that read call sites from the syntax tree (ESTree with the TypeScript-ESTree node
// types, as oxlint gives a JS plugin). Not a rule: the plugin loads only files directly in ../rules.
import * as path from "node:path";
import { repoPath } from "../repo-path.mjs";

const CODING_AGENT_SRC = "packages/coding-agent/src/";

/** Where a report about the file as a whole goes. */
export const FIRST_LINE = { line: 1, column: 0 };

/** The linted file's path under packages/coding-agent/src (`task/executor.ts`), or undefined outside it. */
export function sourcePath(context) {
	const file = repoPath(context);
	return file.startsWith(CODING_AGENT_SRC) ? file.slice(CODING_AGENT_SRC.length) : undefined;
}

/** The absolute path of `file`, a path under packages/coding-agent/src, in the tree the linted file is in. */
export function sourceFile(context, file) {
	const linted = path.resolve(context.filename);
	const root = linted.slice(0, linted.length - repoPath(context).length);
	return path.join(root, CODING_AGENT_SRC, file);
}

/** The expression under `x!`, `x as T`, `x satisfies T`, parentheses and an optional chain. */
export function unwrap(node) {
	let current = node;
	while (
		current?.type === "TSNonNullExpression" ||
		current?.type === "TSAsExpression" ||
		current?.type === "TSSatisfiesExpression" ||
		current?.type === "ParenthesizedExpression" ||
		current?.type === "ChainExpression"
	) {
		current = current.expression;
	}
	return current;
}

/** The name a member expression reads: `x.name`, `x?.name`, `x.#name`, `x["name"]`. */
export function memberName(node) {
	const member = unwrap(node);
	if (member?.type !== "MemberExpression") return undefined;
	const key = member.property;
	if (!member.computed && (key.type === "Identifier" || key.type === "PrivateIdentifier")) return key.name;
	if (member.computed && key.type === "Literal" && typeof key.value === "string") return key.value;
	return undefined;
}

/** The method a call names and its receiver, for `x.name(`, `x?.name(` and `x["name"](`; undefined otherwise. */
export function calledMember(call) {
	const callee = unwrap(call.callee);
	const name = memberName(callee);
	return name === undefined ? undefined : { name, receiver: unwrap(callee.object) };
}

/**
 * Whether a call registers a job: `<x>.register(type, label, run, options?)`, the job manager's shape (or a spread
 * that may hold it). A registration of fewer arguments, such as a renderer registry's `register(name, renderer)`,
 * starts no job.
 */
export function isJobRegistration(call) {
	if (calledMember(call)?.name !== "register") return false;
	return call.arguments.length >= 3 || call.arguments.some(argument => argument.type === "SpreadElement");
}

/** The name an expression ends with: an identifier's, or the property a member reads (`this.#jobs` is `jobs`). */
export function endName(node) {
	const expression = unwrap(node);
	return expression?.type === "Identifier" ? expression.name : memberName(expression);
}

/** Whether `node` reads `<objectName>.<name>`, optional chains included (`wakeJob?.outcome`). */
export function isMemberOf(node, objectName, name) {
	const member = unwrap(node);
	if (memberName(member) !== name) return false;
	const object = unwrap(member.object);
	return object?.type === "Identifier" && object.name === objectName;
}

/** The text a string literal spells, quoted or a template without interpolation; undefined for anything else. */
export function literalString(node) {
	const expression = unwrap(node);
	if (expression?.type === "Literal") return typeof expression.value === "string" ? expression.value : undefined;
	if (expression?.type === "TemplateLiteral" && expression.expressions.length === 0) {
		return expression.quasis[0]?.value.cooked ?? undefined;
	}
	return undefined;
}

/**
 * The string a name always holds, read file-wide: `const kind = "task"` (or `let`, `var`) makes `kind` read
 * `"task"`, when every declaration of the name in the file gives it the same string literal and nothing assigns it
 * again. A name declared otherwise anywhere in the file (a parameter, a non-literal value, an assignment, a
 * destructuring) reads no string. Merge `visitors` into the rule's visitors; call `stringOf(node)` once the walk is
 * done (in `Program:exit`): a string literal's text, a name's string, or undefined.
 */
export function stringConstants() {
	/** each name, with the strings its declarations give it; undefined once anything else declares or assigns it */
	const values = new Map();
	const spoil = name => values.set(name, undefined);
	const spoilPattern = pattern => {
		if (!pattern) return;
		if (pattern.type === "Identifier") spoil(pattern.name);
		else if (pattern.type === "AssignmentPattern") spoilPattern(pattern.left);
		else if (pattern.type === "RestElement") spoilPattern(pattern.argument);
		else if (pattern.type === "ArrayPattern") for (const element of pattern.elements) spoilPattern(element);
		else if (pattern.type === "ObjectPattern") {
			for (const property of pattern.properties)
				spoilPattern(property.type === "Property" ? property.value : property);
		} else if (pattern.type === "TSParameterProperty") spoilPattern(pattern.parameter);
	};
	const spoilParams = node => {
		for (const param of node.params) spoilPattern(param);
	};
	return {
		visitors: {
			VariableDeclarator(node) {
				const value = literalString(node.init);
				if (node.id.type !== "Identifier" || value === undefined) {
					spoilPattern(node.id);
					return;
				}
				const name = node.id.name;
				if (!values.has(name)) values.set(name, new Set());
				values.get(name)?.add(value);
			},
			AssignmentExpression(node) {
				spoilPattern(unwrap(node.left));
			},
			UpdateExpression(node) {
				spoilPattern(unwrap(node.argument));
			},
			FunctionDeclaration: spoilParams,
			FunctionExpression: spoilParams,
			ArrowFunctionExpression: spoilParams,
			CatchClause(node) {
				spoilPattern(node.param);
			},
			ForOfStatement(node) {
				if (node.left.type !== "VariableDeclaration") spoilPattern(unwrap(node.left));
			},
			ForInStatement(node) {
				if (node.left.type !== "VariableDeclaration") spoilPattern(unwrap(node.left));
			},
		},
		/** The string `node` always spells: a string literal's, or a name's that every declaration gives one string. */
		stringOf(node) {
			const literal = literalString(node);
			if (literal !== undefined) return literal;
			const expression = unwrap(node);
			if (expression?.type !== "Identifier") return undefined;
			const strings = values.get(expression.name);
			return strings?.size === 1 ? [...strings][0] : undefined;
		},
	};
}

/** The key a property spells: `name: x`, `name`, `"name": x`, `["name"]: x`. */
export function keyName(property) {
	const key = property.key;
	if (!property.computed && key.type === "Identifier") return key.name;
	if (key.type === "Literal" && typeof key.value === "string") return key.value;
	return undefined;
}

/** The property `name` an object literal spells, or undefined; a spread (`...options`) names none. */
export function propertyOf(node, name) {
	const object = unwrap(node);
	if (object?.type !== "ObjectExpression") return undefined;
	return object.properties.find(property => property.type === "Property" && keyName(property) === name);
}

export const startOf = node => node.range?.[0] ?? node.start;
export const endOf = node => node.range?.[1] ?? node.end;

/**
 * Report a file's sites against the count its census lists: each site of a file the census does not list
 * (`unlisted`), each site past the listed count (`more`, data `expected`), and, at the file's first line, a file
 * short of it (`fewer`, data `found` and `expected`).
 */
export function reportCensus(context, sites, expected, messageIds) {
	if (expected === 0) {
		for (const node of sites) context.report({ node, messageId: messageIds.unlisted });
	} else if (sites.length > expected) {
		for (const node of sites.slice(expected)) {
			context.report({ node, messageId: messageIds.more, data: { expected } });
		}
	} else if (sites.length < expected) {
		context.report({ loc: FIRST_LINE, messageId: messageIds.fewer, data: { found: sites.length, expected } });
	}
}
