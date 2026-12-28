// omp/model-route-census: the census of the agents that can serve another route than the requested model, and of
// the pre-model-call gate that returns them to it (the plan's `t-member` census, `c-agents`).
//
// Each `.setRouteHook(` call gives an agent a route hook, so its runs can serve a route other than the requested
// model; each `.setBeforeModelCall(` and `.addBeforeModelCall(` call writes an `AgentBeforeModelCall` gate, and each
// `.beforeModelCall(` call reads one. A call counts in any of these forms: `x.name(`, `x?.name(`, `x["name"](`,
// ``x[`name`](``, with the callee wrapped in `(x.name)`, `x.name!`, `x.name as T`, `x.name satisfies T` or a comma
// expression `(0, x.name)`, and through `x.name.call(`, `x.name.apply(` or `x.name.bind(`, with `x.name` wrapped the
// same ways (`(0, x.name).call(`). A bound method counts where it is bound, whether it is called there,
// `x.name.bind(y)(...)`, or later. The census below lists, per file of `packages/<name>/src`, how many of each it
// holds, with how the return to the requested model reaches that agent; a file it does not list holds none. A new
// route-hook agent, gate writer or gate reader fails lint until its file is in the census with its return gate (or
// a reason it has none).
//
// The session's agent must also keep the return gate itself: one `.addBeforeModelCall(` gate added to `this.agent`
// (the receiver it is called on, or the `this` given to `.call`, `.apply` or `.bind`; a comma expression drops it),
// with its callback written in place, returns the stop that `this.#returnToRequestedModel(` gives it: as the
// callback's expression body, as the value of a `return`, or as a `const` the callback declares with that call
// and assigns nothing else, returned after it (each optionally through `await`). A gate that calls it and drops the
// stop lets the run go on on the route it was asked to leave. A gate added through `.bind` is added only where the
// bound function is called on the spot (`this.agent.addBeforeModelCall.bind(this.agent)(callback)`); a bound
// function held or handed on (to `addDisposer`, say) is counted in the census but adds no gate. A statement inside a
// `finally` block of a gate's callback that moves control out of the block is reported on its own: a `return`,
// which replaces the value the callback returned before it, the stop with it, and a `break` or `continue` whose
// target (the statement its label names, else the loop or `switch` it is in) lies outside the block, which cancels
// that value. Cleanup stays allowed, jumps inside the block included. And the stop is never returned from inside a
// `try` that has a `finally` (from its block, its `catch` or the `finally` itself): a `finally` that throws (a
// `throw`, a call that fails, an `await` of a rejected promise) replaces that return with its throw, which a `catch`
// of the callback can swallow and turn into a return of no stop. Such a return is reported where it sits. Cleanup
// runs before the return instead; no helper is listed for it, as no gate on the tree needs
// one.
//
// What it cannot see: a method held in a variable or a destructured binding (`const { setRouteHook } = agent`), a
// method passed as a value (`Reflect.apply(agent.setRouteHook, ...)`), and a computed key that is not a string
// (`agent[name](`). A return gate whose callback is not written in place (a method or a variable given to
// `addBeforeModelCall`), or whose bound function is called later than where it is bound, is not read, so the rule
// reports that the session has none. Nor does it read the condition a stop is returned under: `if (!stop) return
// stop;` returns it only when there is none to return, and passes.
//
// How the gates compose (the host gate, then each added gate, each given the call's model and turn-boundary flag)
// is behaviour, held by packages/agent/test/agent-loop.test.ts; this rule holds the sites.
import { repoPath } from "../repo-path.mjs";

/** Per file, from the repository root: how many calls of each kind it holds. A file not listed holds none. */
const CENSUS = {
	"packages/coding-agent/src/session/agent-session.ts": {
		// The session's route hook, and its removal at dispose: every session, task subagents included.
		setRouteHook: 2,
		// Added gates: the session's cost cap and its return to the requested model.
		addBeforeModelCall: 2,
	},
	// Each advisor's agent: it returns at its next batch, whose route hook chooses again. It adds no gate.
	"packages/coding-agent/src/session/session-advisors.ts": { setRouteHook: 1 },
	// The autolearn capture turn: a short side run whose tools refuse; it starts on the route its hook chooses and
	// adds no gate.
	"packages/coding-agent/src/sdk.ts": { setRouteHook: 1 },
	// The one reader: the loop's call before each provider request, with the call's model and turn-boundary flag.
	"packages/agent/src/agent-loop.ts": { beforeModelCall: 1 },
};
// The host's single gate (`.setBeforeModelCall(`) has no caller in the packages' sources.

/** The file whose agent returns to the requested model through an added gate. */
const RETURN_GATE_FILE = "packages/coding-agent/src/session/agent-session.ts";

const KINDS = new Set(["setRouteHook", "setBeforeModelCall", "addBeforeModelCall", "beforeModelCall"]);
/** The methods that call a function on behalf of its caller: `f.call(`, `f.apply(`, `f.bind(`. */
const INDIRECT = new Set(["call", "apply", "bind"]);
/** The callbacks a gate's callback can be when written in place. */
const CALLBACKS = new Set(["ArrowFunctionExpression", "FunctionExpression"]);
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

/** An expression without its wrappers and the comma expressions around it: `(0, x.name)` is `x.name`. */
function bare(node) {
	while (WRAPPERS.has(node?.type) || node?.type === "SequenceExpression") {
		node = node.type === "SequenceExpression" ? node.expressions.at(-1) : node.expression;
	}
	return node;
}

/** The value an expression hands on: through the wrappers and `await x`. */
function handedOn(node) {
	while (node?.type === "AwaitExpression" || WRAPPERS.has(node?.type)) {
		node = node.type === "AwaitExpression" ? node.argument : node.expression;
	}
	return node;
}

/**
 * A call's callee without its wrappers and the comma expressions around it; `method` is false once a comma
 * expression drops the receiver (`(0, x.name)(...)` calls `x.name` with no `this`).
 */
function calleeOf(call) {
	let callee = call.callee;
	let method = true;
	while (WRAPPERS.has(callee?.type) || callee?.type === "SequenceExpression") {
		if (callee.type === "SequenceExpression") method = false;
		callee = callee.type === "SequenceExpression" ? callee.expressions.at(-1) : callee.expression;
	}
	return { callee, method };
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

/**
 * A census call in any of its forms, as `{ kind, receiver, args, runs }`: the method it reaches, the `this` it runs
 * on (undefined when none is given), the arguments the method gets, and whether the method runs at this site.
 * `x.kind(a)`; `x.kind.call(r, a)`; `x.kind.apply(r, [a])` (no arguments are read from an array not written in
 * place); `x.kind.bind(r, a)`, which runs the method only when the bound function is called: read on the spot,
 * `x.kind.bind(r)(a)`, with that call's arguments.
 */
function censusCall(node) {
	const { callee, method } = calleeOf(node);
	const name = memberName(callee);
	if (KINDS.has(name)) {
		return { kind: name, receiver: method ? callee.object : undefined, args: node.arguments, runs: true };
	}
	const kind = memberName(bare(callee?.object));
	if (!INDIRECT.has(name) || !KINDS.has(kind)) return undefined;
	const [receiver, ...rest] = node.arguments;
	if (name === "call") return { kind, receiver, args: rest, runs: true };
	if (name === "apply") return { kind, receiver, args: unwrap(rest[0])?.elements ?? [], runs: true };
	let outer = node.parent;
	while (WRAPPERS.has(outer?.type) || outer?.type === "SequenceExpression") outer = outer.parent;
	const called = outer?.type === "CallExpression" && calleeOf(outer).callee === node;
	return { kind, receiver, args: called ? [...rest, ...outer.arguments] : rest, runs: called };
}

/** `this.agent` */
function isThisAgent(node) {
	node = unwrap(node);
	return node?.type === "MemberExpression" && node.object.type === "ThisExpression" && memberName(node) === "agent";
}

/** `this.#returnToRequestedModel(...)` */
function isReturnCall(node) {
	const callee = node?.type === "CallExpression" ? unwrap(node.callee) : undefined;
	return (
		callee?.type === "MemberExpression" &&
		callee.object.type === "ThisExpression" &&
		callee.property.type === "PrivateIdentifier" &&
		callee.property.name === "returnToRequestedModel"
	);
}

const span = node => node.range ?? [node.start, node.end];

/** The functions a `return` returns from. */
const FUNCTIONS = new Set(["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"]);

/** The statements an unlabeled `break` leaves: a loop or a `switch`; an unlabeled `continue` leaves a loop. */
const LOOPS = new Set(["ForStatement", "ForInStatement", "ForOfStatement", "WhileStatement", "DoWhileStatement"]);

/** Whether `jump`'s target is `statement`: the labeled statement it names, else the loop (or `switch`) it is in. */
function isTarget(statement, jump) {
	if (jump.label) return statement.type === "LabeledStatement" && statement.label.name === jump.label.name;
	return LOOPS.has(statement.type) || (jump.type === "BreakStatement" && statement.type === "SwitchStatement");
}

/** Whether a statement sits inside a `try` that has a `finally`, below the callback it returns from. */
function inTryWithFinally(node, callback) {
	for (let parent = node.parent; parent && parent !== callback; parent = parent.parent) {
		if (parent.type === "TryStatement" && parent.finalizer) return true;
	}
	return false;
}

/**
 * Whether a statement moves control out of a `finally` block of the function it is in: a `return` in one, or a
 * `break` or `continue` whose target lies outside it (met only after the walk up leaves the block). A jump whose
 * target lies inside the block is cleanup.
 */
function leavesFinally(node) {
	let child = node;
	for (let parent = node.parent; parent && !FUNCTIONS.has(parent.type); parent = parent.parent) {
		if (parent.type === "TryStatement" && parent.finalizer === child) return true;
		if (node.type !== "ReturnStatement" && isTarget(parent, node)) return false;
		child = parent;
	}
	return false;
}

export default {
	meta: {
		type: "problem",
		docs: {
			description:
				"Every route-hook agent and every AgentBeforeModelCall writer and reader is in the census, with how the return to the requested model reaches it.",
		},
		messages: {
			unlisted:
				"`.{{kind}}(` in a file the model-route census does not list. Add the file to the census in scripts/oxlint/rules/model-route-census.mjs with how the return to the requested model reaches this agent, or why it needs none.",
			more: "`.{{kind}}(` call {{index}} in this file; the model-route census lists {{expected}}. Add it to the census in scripts/oxlint/rules/model-route-census.mjs with how the return to the requested model reaches it, or why it needs none.",
			fewer: "{{found}} `.{{kind}}(` call(s) in this file; the model-route census lists {{expected}}. Update the census in scripts/oxlint/rules/model-route-census.mjs to the sites this file holds.",
			noReturnGate:
				"The session's agent has no return to the requested model: none of its `this.agent.addBeforeModelCall(` gates returns the stop `this.#returnToRequestedModel(` gives it. Return that stop from the gate's callback (its expression body, a `return` of the call, or a `return` of a `const` the callback declares with it and never assigns again); a gate that only calls it lets the run go on on the route it was asked to leave.",
			finallyReturn:
				"A `return` inside a `finally` block of a `this.agent.addBeforeModelCall(` gate's callback: it replaces the value the callback returned before it, so the gate can drop the stop `this.#returnToRequestedModel(` gave it. Return from the callback outside `finally`.",
			stopInTry:
				"The stop `this.#returnToRequestedModel(` gave this `this.agent.addBeforeModelCall(` gate's callback is returned inside a `try` that has a `finally`: a `finally` that throws (a `throw`, a failing call, a rejected `await`) replaces the return, and a `catch` of the callback can then return no stop. Run the cleanup before the return, outside the `try`.",
			finallyJump:
				"A `{{jump}}` inside a `finally` block of a `this.agent.addBeforeModelCall(` gate's callback whose target lies outside the block: it cancels the value the callback returned before it, so the gate can drop the stop `this.#returnToRequestedModel(` gave it. Keep `finally` to cleanup whose jumps stay inside it.",
		},
		schema: [],
	},
	create(context) {
		const file = repoPath(context);
		const expected = CENSUS[file] ?? {};
		/** @type {Map<string, unknown[]>} each kind's call nodes, in source order */
		const sites = new Map();
		/** the callbacks, written in place, of the gates added to `this.agent` */
		const gates = new Set();
		/** each `return` with a value, and the function it returns from */
		const returns = [];
		/** each `return`, `break` or `continue` that leaves a `finally` block, and the function it is in */
		const finallyExits = [];
		/** the functions being read, innermost last */
		const functions = [];
		let returnGate = false;
		const enterFunction = node => functions.push(node);
		const leaveFunction = () => functions.pop();

		/**
		 * Whether `identifier`, returned by `ret` from the gate callback `callback`, is the stop: a `const` the callback
		 * declares before `ret`, initialized with the return call, that nothing assigns again.
		 */
		const isBoundStop = (identifier, ret, callback) => {
			let variable;
			for (let scope = context.sourceCode.getScope(identifier); scope && !variable; scope = scope.upper) {
				variable = scope.set.get(identifier.name);
			}
			const def = variable?.defs.length === 1 ? variable.defs[0] : undefined;
			const declaration = def?.parent ?? def?.node.parent;
			if (def?.type !== "Variable" || def.node.id !== def.name || declaration?.kind !== "const") return false;
			if (!isReturnCall(handedOn(def.node.init))) return false;
			if (variable.references.some(reference => reference.isWrite() && !reference.init)) return false;
			const [start, end] = span(def.node);
			return span(callback)[0] <= start && end <= span(callback)[1] && end <= span(ret)[0];
		};

		return {
			ArrowFunctionExpression: enterFunction,
			"ArrowFunctionExpression:exit": leaveFunction,
			FunctionExpression: enterFunction,
			"FunctionExpression:exit": leaveFunction,
			FunctionDeclaration: enterFunction,
			"FunctionDeclaration:exit": leaveFunction,
			CallExpression(node) {
				const call = censusCall(node);
				if (call === undefined) return;
				if (!sites.has(call.kind)) sites.set(call.kind, []);
				sites.get(call.kind).push(node);
				if (call.kind !== "addBeforeModelCall" || !call.runs || !isThisAgent(call.receiver)) return;
				const callback = unwrap(call.args[0]);
				if (!CALLBACKS.has(callback?.type)) return;
				gates.add(callback);
				// An expression body is the callback's value.
				if (callback.body.type !== "BlockStatement" && isReturnCall(handedOn(callback.body))) returnGate = true;
			},
			ReturnStatement(node) {
				if (node.argument) returns.push({ node, from: functions.at(-1) });
				if (leavesFinally(node)) finallyExits.push({ node, from: functions.at(-1) });
			},
			BreakStatement(node) {
				if (leavesFinally(node)) finallyExits.push({ node, from: functions.at(-1) });
			},
			ContinueStatement(node) {
				if (leavesFinally(node)) finallyExits.push({ node, from: functions.at(-1) });
			},
			"Program:exit"() {
				for (const { node, from } of finallyExits) {
					if (!gates.has(from)) continue;
					if (node.type === "ReturnStatement") context.report({ node, messageId: "finallyReturn" });
					else {
						const jump = node.type === "BreakStatement" ? "break" : "continue";
						context.report({ node, messageId: "finallyJump", data: { jump } });
					}
				}
				for (const { node, from } of returns) {
					if (!gates.has(from)) continue;
					const value = handedOn(node.argument);
					if (isReturnCall(value) || (value?.type === "Identifier" && isBoundStop(value, node, from))) {
						// Reported where it sits, it is still the gate's return: the finding names the place, not a
						// missing gate.
						if (inTryWithFinally(node, from)) context.report({ node, messageId: "stopInTry" });
						returnGate = true;
					}
				}
				for (const kind of KINDS) {
					const nodes = sites.get(kind) ?? [];
					const want = expected[kind] ?? 0;
					if (want === 0) {
						for (const node of nodes) context.report({ node, messageId: "unlisted", data: { kind } });
					} else if (nodes.length > want) {
						nodes.slice(want).forEach((node, i) =>
							context.report({
								node,
								messageId: "more",
								data: { kind, index: want + i + 1, expected: want },
							}),
						);
					} else if (nodes.length < want) {
						context.report({
							loc: { line: 1, column: 0 },
							messageId: "fewer",
							data: { kind, found: nodes.length, expected: want },
						});
					}
				}
				if (file === RETURN_GATE_FILE && !returnGate) {
					context.report({ loc: { line: 1, column: 0 }, messageId: "noReturnGate" });
				}
			},
		};
	},
};
