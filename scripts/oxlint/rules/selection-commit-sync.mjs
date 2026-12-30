// omp/selection-commit-sync: the selection commit is one synchronous step, and its writers do not leave it.
//
// `packages/coding-agent/src/session/selection/commit.ts` (`commitSelection`, `commitRoute`, `validate`) validates a
// prepared selection against the key its preparation captured and writes the whole selection in one step. Nothing can
// run between the check and the writes only while the step never yields: an `await` or a promise callback lets another
// selection, a transition or a run commit in between, and a timer or microtask writes after the step, past the key.
// The writers it is handed (`SelectionWriters`, from `claimSelectionWriters`) are the only references to the
// selection's write paths; one that the commit returns or stores outlives the step and can write outside it.
//
// This rule reads only that file and reports:
// - an `await`, a `for await`, and any `async` function, method or arrow;
// - a call of `.then(`, `.catch(` or `.finally(` on any receiver (also `x["then"](`, and through `.call`/`.apply`);
// - a call of `queueMicrotask`, `setTimeout`, `setInterval`, `setImmediate` or `nextTick` (`process.nextTick`), bare
//   or on any receiver (`globalThis.setTimeout`), and `new Promise(`;
// - a writer that escapes: a writer is a parameter or variable typed `SelectionWriters` (or `X.SelectionWriters`),
//   a binding destructured from one, or a variable initialized or assigned with one or with a member of one (`w`,
//   `w.records`). A writer escapes when it is returned (`return w`, `return w.records`, an arrow's expression body),
//   assigned to a member (`this.#kept = w.settings`) or to a variable declared outside the function, or held by a
//   constructor parameter property (`constructor(private w: SelectionWriters)`); the value is read through `(x)`,
//   `x as T`, `x!`, `x satisfies T`, both branches of `a ? b : c` and of `a ?? b` (`||`, `&&`), the last of `(a, b)`,
//   and the values of an object or array literal written in place (`return { records: w.records }`).
//   A call of a writer (`w.records.appendModelChange(...)`) and what it returns are no escape.
//
// What it cannot see: a writer passed as an argument to a helper defined elsewhere (by design: the commit hands its
// writers to the helpers that do one part of its step), a writer kept by a call (`list.push(w)`, `Object.assign(o,
// { w })`), a function that captures a writer and is returned or stored, a writer's own method returned unbound
// (`return w.records.appendModelChange`), a sync API that schedules work (an emitter with async listeners), an observer
// that keeps a callback, and a generator, whose body runs as its caller iterates.
import { repoPath } from "../repo-path.mjs";

/** The one file this rule reads. */
const COMMIT_FILE = "packages/coding-agent/src/session/selection/commit.ts";
/** The type of the commit's writers. */
const WRITERS_TYPE = "SelectionWriters";
/** The promise methods whose callbacks run after the current step. */
const PROMISE_CALLBACKS = new Set(["then", "catch", "finally"]);
/** The functions that schedule a callback after the current step. */
const SCHEDULERS = new Set(["queueMicrotask", "setTimeout", "setInterval", "setImmediate", "nextTick"]);
/** The methods that call a function on behalf of its caller: `f.call(`, `f.apply(`. */
const INDIRECT = new Set(["call", "apply"]);
/** The wrappers that leave a value as it is: `(x)`, `x as T`, `x!`, `x satisfies T`, `x?.y`. */
const WRAPPERS = new Set([
	"ParenthesizedExpression",
	"TSAsExpression",
	"TSNonNullExpression",
	"TSSatisfiesExpression",
	"ChainExpression",
]);

/** An expression without its wrappers. */
function unwrap(node) {
	while (WRAPPERS.has(node?.type)) node = node.expression;
	return node;
}

/** The name a member expression reads, `x.name`, `x?.name`, `x["name"]` or ``x[`name`]``; a private name is none. */
function memberName(member) {
	if (member?.type !== "MemberExpression") return undefined;
	const key = member.property;
	if (!member.computed) return key.type === "Identifier" ? key.name : undefined;
	if (key.type === "Literal" && typeof key.value === "string") return key.value;
	if (key.type === "TemplateLiteral" && key.expressions.length === 0) return key.quasis[0].value.cooked ?? undefined;
	return undefined;
}

/** The name a call calls: `name(`, `x.name(`, `x["name"](`, and `x.name.call(` or `x.name.apply(`. */
function calledName(call) {
	let callee = call.callee;
	while (WRAPPERS.has(callee?.type) || callee?.type === "SequenceExpression") {
		callee = callee.type === "SequenceExpression" ? callee.expressions.at(-1) : callee.expression;
	}
	if (callee?.type === "Identifier") return callee.name;
	const name = memberName(callee);
	if (INDIRECT.has(name)) {
		const inner = unwrap(callee.object);
		if (inner?.type === "Identifier") return inner.name;
		return memberName(inner) ?? name;
	}
	return name;
}

/** Whether a type annotation names the writers' type: `SelectionWriters` or `X.SelectionWriters`. */
function isWritersType(annotation) {
	const type = annotation?.typeAnnotation;
	if (type?.type !== "TSTypeReference") return false;
	const name = type.typeName;
	return (
		(name?.type === "Identifier" && name.name === WRITERS_TYPE) ||
		(name?.type === "TSQualifiedName" && name.right?.name === WRITERS_TYPE)
	);
}

/** The identifiers a binding pattern declares. */
function boundNames(pattern, into = []) {
	if (!pattern) return into;
	switch (pattern.type) {
		case "Identifier":
			into.push(pattern);
			break;
		case "ObjectPattern":
			for (const property of pattern.properties) {
				boundNames(property.type === "RestElement" ? property.argument : property.value, into);
			}
			break;
		case "ArrayPattern":
			for (const element of pattern.elements) boundNames(element, into);
			break;
		case "AssignmentPattern":
			boundNames(pattern.left, into);
			break;
		case "RestElement":
			boundNames(pattern.argument, into);
			break;
		case "TSParameterProperty":
			boundNames(pattern.parameter, into);
			break;
	}
	return into;
}

/** The node that carries a parameter's type annotation: the parameter, or the left side of its default. */
const annotated = param => (param.type === "AssignmentPattern" ? param.left : param);

const span = node => node.range ?? [node.start, node.end];
const within = (inner, outer) => span(outer)[0] <= span(inner)[0] && span(inner)[1] <= span(outer)[1];

export default {
	meta: {
		type: "problem",
		docs: {
			description:
				"The selection commit (src/session/selection/commit.ts) is one synchronous step, and the writers it is handed never leave it.",
		},
		messages: {
			await: "`await` in the selection commit: the commit is one synchronous step, and an await lets another selection, a transition or a run commit between its key check and its writes. Do the async work in preparation (prepare.ts, route-prepare.ts) and pass its result in.",
			forAwait:
				"`for await` in the selection commit: the commit is one synchronous step, and each iteration awaits. Do the async work in preparation (prepare.ts, route-prepare.ts) and pass its result in.",
			async: "An async function in the selection commit: the commit is one synchronous step, and an async function runs its body past its first await after the step. Make it synchronous; async work belongs to preparation (prepare.ts, route-prepare.ts).",
			promiseCallback:
				"`.{{name}}(` in the selection commit: its callback runs after the commit's step, past the key the step checked. Write in the step itself; async work belongs to preparation (prepare.ts, route-prepare.ts).",
			scheduled:
				"`{{name}}(` in the selection commit schedules work after the commit's step, past the key the step checked. Write in the step itself; a step after the commit is a post-commit step of the commit point.",
			newPromise:
				"`new Promise(` in the selection commit: the commit is one synchronous step and hands out no promise of its own. Write in the step itself; a pending result is the commit point's (its route reports).",
			writerEscapes:
				"A selection writer ({{name}}, `SelectionWriters`) {{how}} in the selection commit: the writers are the commit's alone (`claimSelectionWriters`), and a reference that outlives the step can write a selection outside it. Call the writer here, and return or store only what it gives back.",
		},
		schema: [],
	},
	create(context) {
		if (repoPath(context) !== COMMIT_FILE) return {};
		const { sourceCode } = context;
		/** the scope variables that hold a writer */
		const writers = new Set();
		/** the functions being read, innermost last */
		const functions = [];

		const variableOf = identifier => {
			for (let scope = sourceCode.getScope(identifier); scope; scope = scope.upper) {
				const variable = scope.set.get(identifier.name);
				if (variable) return variable;
			}
			return undefined;
		};
		/** Marks each name a pattern declares, as declared in the scope of `node`, as a writer. */
		const markPattern = (pattern, node) => {
			for (const identifier of boundNames(pattern)) {
				const variable = variableOf(identifier) ?? sourceCode.getScope(node).set.get(identifier.name);
				if (variable) writers.add(variable);
			}
		};
		/** The writer an expression is, `w` or `w.k`, read through the wrappers: its identifier. */
		const writerOf = node => {
			node = unwrap(node);
			if (node?.type === "MemberExpression") node = unwrap(node.object);
			if (node?.type !== "Identifier") return undefined;
			const variable = variableOf(node);
			return variable && writers.has(variable) ? node : undefined;
		};
		/** Each writer a value hands on: through branches, the last of a sequence, and literals written in place. */
		const writersIn = (node, into = []) => {
			node = unwrap(node);
			if (!node) return into;
			const writer = writerOf(node);
			if (writer) {
				into.push(writer);
				return into;
			}
			switch (node.type) {
				case "ConditionalExpression":
					writersIn(node.consequent, into);
					writersIn(node.alternate, into);
					break;
				case "LogicalExpression":
					writersIn(node.left, into);
					writersIn(node.right, into);
					break;
				case "SequenceExpression":
					writersIn(node.expressions.at(-1), into);
					break;
				case "ObjectExpression":
					for (const property of node.properties) {
						writersIn(property.type === "SpreadElement" ? property.argument : property.value, into);
					}
					break;
				case "ArrayExpression":
					for (const element of node.elements) {
						writersIn(element?.type === "SpreadElement" ? element.argument : element, into);
					}
					break;
			}
			return into;
		};
		/** Reports `node` once when `value` hands on a writer, naming the first. */
		const escapes = (node, value, how) => {
			const [writer] = writersIn(value);
			if (writer) context.report({ node, messageId: "writerEscapes", data: { name: `\`${writer.name}\``, how } });
		};
		/** Whether `identifier` names a variable declared outside the innermost function (or none at all). */
		const isOuter = identifier => {
			const fn = functions.at(-1);
			const name = variableOf(identifier)?.defs[0]?.name;
			return !fn || !name || !within(name, fn);
		};

		const enterFunction = node => {
			functions.push(node);
			if (node.async) {
				const parent = node.parent;
				const reported = parent?.type === "MethodDefinition" || parent?.type === "Property" ? parent : node;
				context.report({ node: reported, messageId: "async" });
			}
			for (const param of node.params) {
				if (param.type === "TSParameterProperty") {
					if (isWritersType(annotated(param.parameter).typeAnnotation)) {
						const [name] = boundNames(param);
						context.report({
							node: param,
							messageId: "writerEscapes",
							data: { name: `\`${name?.name}\``, how: "is held by a constructor parameter property" },
						});
					}
					continue;
				}
				if (isWritersType(annotated(param).typeAnnotation)) markPattern(param, node);
			}
			if (node.type === "ArrowFunctionExpression" && node.body.type !== "BlockStatement") {
				escapes(node.body, node.body, "is returned by an arrow");
			}
		};
		const leaveFunction = () => functions.pop();

		return {
			FunctionDeclaration: enterFunction,
			"FunctionDeclaration:exit": leaveFunction,
			FunctionExpression: enterFunction,
			"FunctionExpression:exit": leaveFunction,
			ArrowFunctionExpression: enterFunction,
			"ArrowFunctionExpression:exit": leaveFunction,
			AwaitExpression(node) {
				context.report({ node, messageId: "await" });
			},
			ForOfStatement(node) {
				if (node.await) context.report({ node, messageId: "forAwait" });
			},
			CallExpression(node) {
				const name = calledName(node);
				if (PROMISE_CALLBACKS.has(name)) context.report({ node, messageId: "promiseCallback", data: { name } });
				else if (SCHEDULERS.has(name)) context.report({ node, messageId: "scheduled", data: { name } });
			},
			NewExpression(node) {
				const callee = unwrap(node.callee);
				if ((callee?.type === "Identifier" && callee.name === "Promise") || memberName(callee) === "Promise") {
					context.report({ node, messageId: "newPromise" });
				}
			},
			VariableDeclarator(node) {
				if (isWritersType(node.id.typeAnnotation) || writersIn(node.init).length > 0) markPattern(node.id, node);
			},
			ReturnStatement(node) {
				if (node.argument) escapes(node, node.argument, "is returned");
			},
			AssignmentExpression(node) {
				const target = unwrap(node.left);
				if (target?.type === "MemberExpression") {
					escapes(node, node.right, "is stored in a member");
				} else if (target?.type === "Identifier") {
					if (isOuter(target)) escapes(node, node.right, "is stored in a variable declared outside the function");
					else if (writersIn(node.right).length > 0) markPattern(target, node);
				}
			},
		};
	},
};
