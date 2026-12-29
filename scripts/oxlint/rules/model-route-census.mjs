// omp/model-route-census: the census of the agents that can serve another route than the requested model, and of
// the pre-model-call gate that returns them to it (the plan's `t-member` census, `c-agents`).
//
// Each `.setRouteHook(` call gives an agent a plain route hook and each `.setSessionRouteHook(` call gives it the
// session's own, so its runs can serve a route other than the requested model; each `.setBeforeModelCall(` and
// `.addBeforeModelCall(` call writes an `AgentBeforeModelCall` gate, and each `.beforeModelCall(` call reads one. The census below lists, per file of `packages/<name>/src`, how many of each
// it holds, with how the return to the requested model reaches that agent; a file it does not list holds none. A
// new route-hook agent, gate writer or gate reader fails lint until its file is in the census with its return gate
// (or a reason it has none). The session's agent must also keep the return gate itself: one of its
// `this.agent.addBeforeModelCall(` gates calls `this.#returnToRequestedModel(`.
//
// How the gates compose (the host gate, then each added gate, each given the call's model and turn-boundary flag)
// is behaviour, held by packages/agent/test/agent-loop.test.ts; this rule holds the sites.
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

/** The method name a call's callee names, `x.name(`, `x?.name(` or `x["name"](`; private names are no site. */
function calledMember(node) {
	const callee = node.callee;
	if (callee?.type !== "MemberExpression") return undefined;
	const key = callee.property;
	if (!callee.computed && key.type === "Identifier") return key.name;
	if (callee.computed && key.type === "Literal" && typeof key.value === "string") return key.value;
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
	const callee = node.callee;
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
				"The session's agent has no return to the requested model: none of its `this.agent.addBeforeModelCall(` gates calls `this.#returnToRequestedModel(`.",
		},
		schema: [],
	},
	create(context) {
		const file = repoPath(context);
		const expected = CENSUS[file] ?? {};
		/** @type {Map<string, unknown[]>} each kind's call nodes, in source order */
		const sites = new Map();
		const openGates = [];
		let returnGate = false;
		return {
			CallExpression(node) {
				const kind = calledMember(node);
				if (kind !== undefined && KINDS.has(kind)) {
					if (!sites.has(kind)) sites.set(kind, []);
					sites.get(kind).push(node);
					if (kind === "addBeforeModelCall" && isSessionGateWrite(node)) openGates.push(node);
				}
				if (openGates.length > 0 && isReturnCall(node)) returnGate = true;
			},
			"CallExpression:exit"(node) {
				if (openGates.at(-1) === node) openGates.pop();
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
