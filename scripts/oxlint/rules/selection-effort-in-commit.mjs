// omp/selection-effort-in-commit: an effort chosen with a model goes into that selection, not after its await.
//
// `setThinkingLevel(level)` is, by contract, a new choice of whoever calls it. A program that derived an effort with a
// model passes it in that selection (`select({ model, effort })`, `setModel(model, role, { effort })`), whose commit
// writes both in one step, or neither when a newer selection committed first. An effort set after awaiting the
// selection lands whether the selection committed or not, and over a newer selection's effort: `/model
// <selector>:<level>` once set its level after `await setModel(...)`, the preset its level after a `try { await
// setModel(...) } catch`, and the tagged prewalk's withdrawal its effort snapshot after the restore's selection. The
// type cannot tell such a continuation from a new choice, so this rule tracks it.
//
// It reports, in `packages/coding-agent/src`, a call of an effort setter (below) that runs after an `await` of a
// selection earlier in the same function, in source order: an await in a block that already closed (an `if`, a
// `try`, a loop, a `switch` case) counts, an await in a nested function does not, and a call whose arguments await
// the selection (`setThinkingLevel(await select(...))`) counts. It also reports an effort setter anywhere inside a
// callback, written in place, given to `.then(`, `.catch(` or `.finally(` of a selection (`setModel(m).then(() =>
// setThinkingLevel(l))`), also further down a chain of them (`setModel(m).then(a).finally(b)`); awaiting such a chain
// is a selection's await too. `.catch` is the promise form of `try { await setModel(m) } catch {}`. A call counts as
// `name(`, `x.name(`, `x?.name(`, `x.#name(`, `x["name"](`, with the callee wrapped in `(x)`, `x!`, `x as T` or
// `x satisfies T`, and through `.call(` or `.apply(`.
//
// The table below may list a function's effort calls after a selection's await, with the reason each is no part of
// that selection. It is empty: an entry needs a reader's approval; restructure instead (pass the effort in the
// selection, or move the call to a function of its own).
//
// What it cannot see: a selection awaited in another function (a helper that awaits it, then returns) or inside
// another call (`await Promise.all([select(a)])`), a setter held in an alias or bound (`const set =
// session.setThinkingLevel.bind(session)`), an effort set by a helper called after the await, a callback passed by
// name (`.then(applyEffort)`), a non-literal computed name, and a setter that precedes the await in a loop body, which
// runs after it on the next iteration. Behavioral rows hold `/model` and the presets.
import { repoPath } from "../repo-path.mjs";

/** The files this rule reads: coding-agent's sources. */
const SCOPE = "packages/coding-agent/src/";

/** The calls that select a model. */
const SELECTIONS = new Set([
	"select",
	"setModel",
	"setModelTemporary",
	"applyRoleModel",
	"cycleModel",
	"cycleRoleModels",
]);

/** The calls that set an effort. */
const EFFORT_SETTERS = new Set(["setThinkingLevel", "restoreThinkingLevel", "restoreThinkingSnapshot"]);

/** The promise methods whose callbacks run once the promise settles. */
const PROMISE_CALLBACKS = new Set(["then", "catch", "finally"]);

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

/**
 * Per file, from the repository root, per function: effort calls after a selection's await, `[count, reason]`.
 * Empty: an entry needs a reader's approval.
 */
const ALLOWED = {};

/** An expression without its wrappers. */
function unwrap(node) {
	while (WRAPPERS.has(node?.type)) node = node.expression;
	return node;
}

/** The name a member expression reads: `x.name`, `x.#name`, `x["name"]`, ``x[`name`]``. */
function memberName(member) {
	if (member?.type !== "MemberExpression") return undefined;
	const key = member.property;
	if (!member.computed) return key.type === "Identifier" || key.type === "PrivateIdentifier" ? key.name : undefined;
	if (key.type === "Literal" && typeof key.value === "string") return key.value;
	if (key.type === "TemplateLiteral" && key.expressions.length === 0) return key.quasis[0].value.cooked ?? undefined;
	return undefined;
}

/**
 * What a call calls, as `{ name, object }`: the name (`name(`, `x.name(`, `x.name.call(`, `x.name.apply(`) and, for a
 * method, the expression it is called on.
 */
function called(node) {
	if (node?.type !== "CallExpression") return undefined;
	const callee = unwrap(node.callee);
	if (callee?.type === "Identifier") return { name: callee.name, object: undefined };
	const name = memberName(callee);
	if (!INDIRECT.has(name)) return name === undefined ? undefined : { name, object: callee.object };
	const inner = unwrap(callee.object);
	if (inner?.type === "Identifier") return { name: inner.name, object: undefined };
	const innerName = memberName(inner);
	return innerName === undefined ? { name, object: callee.object } : { name: innerName, object: inner.object };
}

/**
 * The selection an expression waits on: a selection call, or a `.then`/`.catch`/`.finally` chain that starts at one.
 */
function selectionOf(node) {
	const call = called(unwrap(node));
	if (!call) return undefined;
	if (SELECTIONS.has(call.name)) return call.name;
	if (PROMISE_CALLBACKS.has(call.name)) return selectionOf(call.object);
	return undefined;
}

/** A function's name for the table: its own, its variable's or property's, or its class member's. */
function functionName(node, member) {
	if (node.id?.name) return node.id.name;
	return member ?? "(anonymous)";
}

export default {
	meta: {
		type: "problem",
		docs: {
			description:
				"An effort chosen with a model is passed into the selection, not set after the selection's await or in its promise callback.",
		},
		messages: {
			afterSelection:
				"`{{setter}}(` after `await {{selection}}(` in `{{fn}}`: a newer selection may have committed during the await, and this writes over its effort, whether this selection committed or not. Pass the effort in the selection (`select({ model, effort })`, `setModel(model, role, { effort })`), whose commit writes it in the step that writes the model, or not at all; or move a call that is no part of the selection to a function of its own.",
			inCallback:
				"`{{setter}}(` in a `.{{method}}(` callback of `{{selection}}(`: it runs once the selection settled, whether it committed or not, and over any newer selection's effort. Pass the effort in the selection (`select({ model, effort })`, `setModel(model, role, { effort })`), whose commit writes it in the step that writes the model, or not at all.",
			fewer: "`{{fn}}` holds {{found}} effort call(s) after a selection's await; the table of scripts/oxlint/rules/selection-effort-in-commit.mjs lists {{expected}}. Update the table.",
		},
		schema: [],
	},
	create(context) {
		const file = repoPath(context);
		if (!file.startsWith(SCOPE)) return {};
		const listed = ALLOWED[file] ?? {};
		/**
		 * The enclosing functions, innermost last (the module first): each with its name, the selection an earlier
		 * `await` in it waited on, and, for a callback given to a selection's promise method, `{ method, selection }`.
		 */
		const functions = [{ name: "(module)", selection: undefined, callback: undefined }];
		/** the enclosing class members' and properties' names, innermost last */
		const names = [];
		/** function name -> the effort calls after a selection's await */
		const sites = new Map();

		/** The promise method and selection a function is a callback of, when it is given to one in place. */
		const callbackOf = node => {
			let child = node;
			let parent = node.parent;
			while (WRAPPERS.has(parent?.type)) {
				child = parent;
				parent = parent.parent;
			}
			if (parent?.type !== "CallExpression" || !parent.arguments.includes(child)) return undefined;
			const call = called(parent);
			if (!call || !PROMISE_CALLBACKS.has(call.name)) return undefined;
			const selection = selectionOf(call.object);
			return selection ? { method: call.name, selection } : undefined;
		};
		const enterFunction = node =>
			functions.push({ name: functionName(node, names.at(-1)), selection: undefined, callback: callbackOf(node) });
		const leaveFunction = () => functions.pop();
		const enterName = node => {
			const key = node.key;
			names.push(
				node.kind === "constructor"
					? "constructor"
					: key?.type === "PrivateIdentifier"
						? `#${key.name}`
						: key?.type === "Identifier"
							? key.name
							: undefined,
			);
		};
		const leaveName = () => names.pop();

		return {
			FunctionDeclaration: enterFunction,
			"FunctionDeclaration:exit": leaveFunction,
			FunctionExpression: enterFunction,
			"FunctionExpression:exit": leaveFunction,
			ArrowFunctionExpression: enterFunction,
			"ArrowFunctionExpression:exit": leaveFunction,
			MethodDefinition: enterName,
			"MethodDefinition:exit": leaveName,
			PropertyDefinition: enterName,
			"PropertyDefinition:exit": leaveName,
			Property: enterName,
			"Property:exit": leaveName,
			VariableDeclarator(node) {
				names.push(node.id?.type === "Identifier" ? node.id.name : undefined);
			},
			"VariableDeclarator:exit": leaveName,
			"AwaitExpression:exit"(node) {
				const frame = functions.at(-1);
				frame.selection ??= selectionOf(node.argument);
			},
			// On leaving the call: its arguments, which run before it, have been read.
			"CallExpression:exit"(node) {
				const setter = called(node)?.name;
				if (!EFFORT_SETTERS.has(setter)) return;
				const callback = functions.findLast(frame => frame.callback)?.callback;
				if (callback) {
					context.report({ node, messageId: "inCallback", data: { setter, ...callback } });
					return;
				}
				const frame = functions.at(-1);
				if (!frame.selection) return;
				if (!sites.has(frame.name)) sites.set(frame.name, []);
				sites.get(frame.name).push({ node, setter, selection: frame.selection });
			},
			"Program:exit"() {
				for (const [fn, found] of sites) {
					const want = listed[fn]?.[0] ?? 0;
					for (const { node, setter, selection } of found.slice(want)) {
						context.report({ node, messageId: "afterSelection", data: { setter, selection, fn } });
					}
				}
				for (const [fn, [want]] of Object.entries(listed)) {
					const found = sites.get(fn)?.length ?? 0;
					if (found < want) {
						context.report({
							loc: { line: 1, column: 0 },
							messageId: "fewer",
							data: { fn, found, expected: want },
						});
					}
				}
			},
		};
	},
};
