// omp/model-route-census: the census of the agents that can serve another route than the requested model, and of
// the pre-model-call gate that returns them to it (the plan's `t-member` census, `c-agents`).
//
// Each `.setRouteHook(` call gives an agent a route hook, so its runs can serve a route other than the requested
// model; each `.setBeforeModelCall(` and `.addBeforeModelCall(` call writes an `AgentBeforeModelCall` gate, and each
// `.beforeModelCall(` call reads one. A call counts in any of these forms: `x.name(`, `x?.name(`, `x["name"](`, and
// through `x.name.call(`, `x.name.apply(` or `x.name.bind(` (a bound method counts where it is bound, whether it is
// called there, `x.name.bind(y)(...)`, or later). The census below lists, per file of `packages/<name>/src`, how
// many of each it holds, with how the return to the requested model reaches that agent; a file it does not list
// holds none. A new route-hook agent, gate writer or gate reader fails lint until its file is in the census with its
// return gate (or a reason it has none). The session's agent must also keep the return gate itself: one of its
// `this.agent.addBeforeModelCall(` gates, its callback written in place, returns the stop that
// `this.#returnToRequestedModel(` gives it: as the callback's expression body, as the value of a `return`, or as a
// variable bound to the call and then returned (each optionally through `await`). A gate that calls it and drops
// the stop lets the run go on on the route it was asked to leave.
//
// What it cannot see: a method held in a variable or a destructured binding (`const { setRouteHook } = agent`), a
// method passed as a value (`Reflect.apply(agent.setRouteHook, ...)`), and a computed key that is not a string
// literal (`agent[name](`). A return gate whose callback is not written in place (a method or a variable given to
// `addBeforeModelCall`) is not read, so the rule reports that the session has none.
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
const FUNCTIONS = new Set(["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"]);

/** The name a member expression reads, `x.name`, `x?.name` or `x["name"]`; a private name is none. */
function memberName(member) {
	if (member?.type !== "MemberExpression") return undefined;
	const key = member.property;
	if (!member.computed && key.type === "Identifier") return key.name;
	if (member.computed && key.type === "Literal" && typeof key.value === "string") return key.value;
	return undefined;
}

/** The census kind a call reaches: `x.kind(`, or `x.kind.call(`, `x.kind.apply(`, `x.kind.bind(`. */
function calledKind(node) {
	const name = memberName(node.callee);
	if (KINDS.has(name)) return name;
	if (INDIRECT.has(name) && KINDS.has(memberName(node.callee.object))) return memberName(node.callee.object);
	return undefined;
}

/** `this.agent.addBeforeModelCall(...)` */
function isSessionGateWrite(node) {
	const object = node.callee.object;
	return (
		object.type === "MemberExpression" &&
		object.object.type === "ThisExpression" &&
		!object.computed &&
		object.property.type === "Identifier" &&
		object.property.name === "agent"
	);
}

/** `this.#returnToRequestedModel(...)` */
function isReturnCall(node) {
	const callee = node?.type === "CallExpression" ? node.callee : undefined;
	return (
		callee?.type === "MemberExpression" &&
		callee.object.type === "ThisExpression" &&
		callee.property.type === "PrivateIdentifier" &&
		callee.property.name === "returnToRequestedModel"
	);
}

/** The wrappers that leave a value as it is: `(x)`, `x as T`, `x!`, `x satisfies T`. */
const WRAPPERS = new Set(["ParenthesizedExpression", "TSAsExpression", "TSNonNullExpression", "TSSatisfiesExpression"]);

/** The value an expression hands on: through `(x)`, `x as T`, `x!`, `x satisfies T` and `await x`. */
function handedOn(node) {
	while (node?.type === "AwaitExpression" || WRAPPERS.has(node?.type)) {
		node = node.type === "AwaitExpression" ? node.argument : node.expression;
	}
	return node;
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
				"The session's agent has no return to the requested model: none of its `this.agent.addBeforeModelCall(` gates returns the stop `this.#returnToRequestedModel(` gives it. Return that stop from the gate's callback (its expression body, a `return` of the call, or a `return` of the variable that holds it); a gate that only calls it lets the run go on on the route it was asked to leave.",
		},
		schema: [],
	},
	create(context) {
		const file = repoPath(context);
		const expected = CENSUS[file] ?? {};
		/** @type {Map<string, unknown[]>} each kind's call nodes, in source order */
		const sites = new Map();
		/** the session's gate writes being read, innermost last: { node, callback, bound } */
		const openGates = [];
		/** the functions being read, innermost last */
		const functions = [];
		let returnGate = false;
		/** The open gate whose callback is the function being read: a `return` there is the gate's own. */
		const gateOfThisFunction = () => openGates.find(gate => gate.callback === functions.at(-1));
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
				const kind = calledKind(node);
				if (kind === undefined) return;
				if (!sites.has(kind)) sites.set(kind, []);
				sites.get(kind).push(node);
				if (kind !== "addBeforeModelCall" || memberName(node.callee) !== kind || !isSessionGateWrite(node)) return;
				const callback = node.arguments[0];
				openGates.push({ node, callback, bound: new Set() });
				// An expression body is the callback's value.
				const body = FUNCTIONS.has(callback?.type) ? callback.body : undefined;
				if (body && body.type !== "BlockStatement" && isReturnCall(handedOn(body))) {
					returnGate = true;
				}
			},
			"CallExpression:exit"(node) {
				if (openGates.at(-1)?.node === node) openGates.pop();
			},
			VariableDeclarator(node) {
				const gate = gateOfThisFunction();
				if (gate && node.id.type === "Identifier" && isReturnCall(handedOn(node.init))) gate.bound.add(node.id.name);
			},
			ReturnStatement(node) {
				const gate = gateOfThisFunction();
				const value = handedOn(node.argument);
				if (gate && (isReturnCall(value) || (value?.type === "Identifier" && gate.bound.has(value.name)))) {
					returnGate = true;
				}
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
				if (file === RETURN_GATE_FILE && !returnGate) {
					context.report({ loc: { line: 1, column: 0 }, messageId: "noReturnGate" });
				}
			},
		};
	},
};
