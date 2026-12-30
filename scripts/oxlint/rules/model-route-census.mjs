// omp/model-route-census: the census of the agents that can serve another route than the requested model, and of
// the pre-model-call gate that returns them to it (the plan's `t-member` census, `c-agents`).
//
// Each `.setRouteHook(` call gives an agent a plain route hook and each `.setSessionRouteHook(` call gives it the
// session's own, so its runs can serve a route other than the requested model; each `.setBeforeModelCall(` and
// `.addBeforeModelCall(` call writes an `AgentBeforeModelCall` gate, and each `.beforeModelCall(` call reads one.
// A call counts in any of these forms: `x.name(`, `x?.name(`, `x["name"](`, ``x[`name`](``, with the callee
// wrapped in `(x.name)`, `x.name!`, `x.name as T`, `x.name satisfies T` or a comma expression `(0, x.name)`, and
// through `x.name.call(`, `x.name.apply(` or `x.name.bind(`, with `x.name` wrapped the same ways
// (`(0, x.name).call(`). A bound method counts where it is bound, whether it is called there,
// `x.name.bind(y)(...)`, or later. The census below lists, per file of `packages/<name>/src`, how many of each it
// holds, with how the return to the requested model reaches that agent; a file it does not list holds none. A new
// route-hook agent, gate writer or gate reader fails lint until its file is in the census with its return gate (or
// a reason it has none).
//
// The session's agent must also keep the return gate itself: one `.addBeforeModelCall(` gate added to `this.agent`
// (the receiver it is called on, or the `this` given to `.call`, `.apply` or `.bind`; a comma expression drops it),
// with its callback written in place, calls `this.#returnToRequestedModel(` in its own body, not in a function
// nested in it, which can run after the gate has returned. A gate added through `.bind` is added only where the
// bound function is called on the spot (`this.agent.addBeforeModelCall.bind(this.agent)(callback)`); a bound
// function held or handed on (to `addDisposer`, say) is counted in the census but adds no gate. The callback's
// return value is not read: the return holds its answer on the call it is given (`AgentModelCall.hold`) before its
// first `await`, and the agent loop takes a stop held before the gate returned whatever the gate returns or throws
// (agent-loop.ts), so a second call, a `finally`, a disposal or a `catch` of the callback cannot drop it.
//
// What it cannot see: a method held in a variable or a destructured binding (`const { setRouteHook } = agent`), a
// method passed as a value (`Reflect.apply(agent.setRouteHook, ...)`), and a computed key that is not a string
// (`agent[name](`). A return gate whose callback is not written in place (a method or a variable given to
// `addBeforeModelCall`), or whose bound function is called later than where it is bound, is not read, so the rule
// reports that the session has none. Nor does it read the condition the return is called under: a callback that
// skips it on a turn-boundary request (`if (call.turnBoundary) return undefined;` before it) makes no stop to
// hold, which the live session rows (packages/coding-agent/test/model-route-rows-turn-return.test.ts) fail on.
// Nor what the return is given, or when: a callback that passes it `{ ...call, hold() {} }` defeats the hold, and
// one that calls it after an `await` of its own holds too late (the hold is ignored); both lint clean, and the stop
// then reaches the loop only as the callback's return value.
//
// How the gates compose (the host gate, then each added gate, each given the call's model, turn-boundary flag and
// request) and how a held stop is taken are behaviour, held by packages/agent/test/agent-loop.test.ts; this rule
// holds the sites.
import { repoPath } from "../repo-path.mjs";

/** Per file, from the repository root: how many calls of each kind it holds. A file not listed holds none. */
const CENSUS = {
	"packages/coding-agent/src/session/agent-session.ts": {
		// The session's own route hook, which prepares and commits a route through the commit point.
		setSessionRouteHook: 1,
		// The plain hook's removal at dispose, which clears the session hook with it: every session, task subagents
		// included.
		setRouteHook: 1,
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

const KINDS = new Set([
	"setRouteHook",
	"setSessionRouteHook",
	"setBeforeModelCall",
	"addBeforeModelCall",
	"beforeModelCall",
]);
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

export default {
	meta: {
		type: "problem",
		docs: {
			description:
				"Every route-hook agent, plain or session, and every AgentBeforeModelCall writer and reader is in the census, with how the return to the requested model reaches it.",
		},
		messages: {
			unlisted:
				"`.{{kind}}(` in a file the model-route census does not list. Add the file to the census in scripts/oxlint/rules/model-route-census.mjs with how the return to the requested model reaches this agent, or why it needs none.",
			more: "`.{{kind}}(` call {{index}} in this file; the model-route census lists {{expected}}. Add it to the census in scripts/oxlint/rules/model-route-census.mjs with how the return to the requested model reaches it, or why it needs none.",
			fewer: "{{found}} `.{{kind}}(` call(s) in this file; the model-route census lists {{expected}}. Update the census in scripts/oxlint/rules/model-route-census.mjs to the sites this file holds.",
			noReturnGate:
				"The session's agent has no return to the requested model: none of its `this.agent.addBeforeModelCall(` gates calls `this.#returnToRequestedModel(` in its callback's own body. Call it there, with the call the gate is given; a call in a function nested in the callback can run after the gate has answered, and a gate that never calls it lets the run go on on the route it was asked to leave.",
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
		/** for each call of the return, the innermost function it is in */
		const returnCallers = [];
		/** the functions being read, innermost last */
		const functions = [];
		const enterFunction = node => functions.push(node);
		const leaveFunction = () => functions.pop();

		return {
			ArrowFunctionExpression: enterFunction,
			"ArrowFunctionExpression:exit": leaveFunction,
			FunctionExpression: enterFunction,
			"FunctionExpression:exit": leaveFunction,
			FunctionDeclaration: enterFunction,
			"FunctionDeclaration:exit": leaveFunction,
			CallExpression(node) {
				if (isReturnCall(node)) returnCallers.push(functions.at(-1));
				const call = censusCall(node);
				if (call === undefined) return;
				if (!sites.has(call.kind)) sites.set(call.kind, []);
				sites.get(call.kind).push(node);
				if (call.kind !== "addBeforeModelCall" || !call.runs || !isThisAgent(call.receiver)) return;
				const callback = unwrap(call.args[0]);
				if (CALLBACKS.has(callback?.type)) gates.add(callback);
			},
			"Program:exit"() {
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
				if (file === RETURN_GATE_FILE && !returnCallers.some(from => gates.has(from))) {
					context.report({ loc: { line: 1, column: 0 }, messageId: "noReturnGate" });
				}
			},
		};
	},
};
