// omp/agent-selection-writes: the agent's route, effort and context are written only by the selection commit.
//
// A session's selection (its route, its effort, the context built for its route) is written in one synchronous step
// of `packages/coding-agent/src/session/selection/`, after the last await and only under the key that intervening
// commits change; the writers it uses come from `claimSelectionWriters`, which only that module holds. `session.agent`
// stays public (an extension and test API) and is the full `Agent`, whose `state` is its mutable object, so the type
// cannot stop a caller from writing the agent directly: a write there lands outside the commit, after or across a
// newer selection, and moves no generation a prepared selection was keyed on.
//
// This rule reports, in `packages/coding-agent/src` outside `src/session/selection/`:
// - `.agent.setModel(`, `.agent.replaceMessages(`, `.agent.setThinkingLevel(` and `.agent.installPrepared(`, in the
//   forms `x.agent.m(`, `x.agent?.m(`, `x?.agent.m(`, `x.agent["m"](`, ``x.agent[`m`](``, `x["agent"].m(`, with the
//   receiver or the callee wrapped in `(x)`, `x!`, `x as T`, `x satisfies T` or a comma expression `(0, x.agent.m)`,
//   and through `x.agent.m.call(`, `.apply(` or `.bind(` (a bound method counts where it is bound);
// - `.installPrepared(` on any receiver, in the same forms: only the commit installs a prepared route;
// - an assignment to `.state.model`, `.state.messages` or `.state.thinkingLevel` (`=`, `??=`, `||=`, `&&=` or any
//   other operator), written `x.state.p` or `x.state["p"]`, with the same wrappers.
// The holders below may write the agent for the reason each gives: per file, per owner (the class member a write is
// in, `Class.member`, else the top-level declaration), how many writes of each kind. A write beyond a count, or a
// count short of the table, fails too, so the table names only real writers.
//
// What it cannot see: a write through an alias (`const agent = this.agent; agent.setModel(m)`) or a destructured
// binding (`const { replaceMessages } = this.agent`), a method held in a variable or passed as a value, a computed key
// that is not a string, a write through a destructuring assignment (`[x.state.model] = [m]`), `Object.assign(x.state,
// ...)` or `Reflect.set`, a mutation of the array the state holds (`x.state.messages.push(...)`), and writes in
// packages other than coding-agent (the core agent's own install on its plain route-hook path is in packages/agent; the
// `setRouteHook` assert and the route-hook rows hold it).
import { repoPath } from "../repo-path.mjs";

/** The files this rule reads: coding-agent's sources. */
const SCOPE = "packages/coding-agent/src/";
/** The selection module, whose commit is the writer this rule protects. */
const SELECTION_MODULE = "packages/coding-agent/src/session/selection/";

const GUEST =
	"the collab guest mirrors the host's session: it serves what the host's frames say and makes no choice of its own";
const ADVISOR = "it writes an advisor's own agent, not the session's: the advisor's selection is its own";

/**
 * Per file, from the repository root, per owner: each kind of write it may make, `[count, reason]`. A file, owner or
 * kind not listed holds none.
 */
const HOLDERS = {
	"packages/coding-agent/src/collab/guest.ts": {
		"CollabGuestLink.#applyFrame": {
			replaceMessages: [3, `${GUEST}: the replica's messages after an entry patch, a message, and any other entry`],
		},
		"CollabGuestLink.#applyHostState": {
			setModel: [1, `${GUEST}: the model of the host's state frame`],
			setThinkingLevel: [1, `${GUEST}: the effort of the host's state frame`],
		},
	},
	"packages/coding-agent/src/session/session-advisors.ts": {
		"SessionAdvisors.#retuneAutoThinkingAdvisors": {
			setThinkingLevel: [1, `${ADVISOR}: an auto-thinking advisor's effort retuned to the session's`],
		},
		"SessionAdvisors.#chooseAdvisorRoute": {
			setThinkingLevel: [1, `${ADVISOR}: the effort of the route its batch keeps`],
		},
	},
};

/** The agent's methods that write its selection. */
const AGENT_METHODS = new Set(["setModel", "replaceMessages", "setThinkingLevel", "installPrepared"]);
/** The method that writes a route on any receiver. */
const ANY_RECEIVER = "installPrepared";
/** The fields of `Agent.state` that hold the selection. */
const STATE_FIELDS = new Set(["model", "messages", "thinkingLevel"]);
/** The methods that call a function on behalf of its caller: `f.call(`, `f.apply(`, `f.bind(`. */
const INDIRECT = new Set(["call", "apply", "bind"]);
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

/** A call's callee without its wrappers and the comma expressions around it. */
function calleeOf(call) {
	let callee = call.callee;
	while (WRAPPERS.has(callee?.type) || callee?.type === "SequenceExpression") {
		callee = callee.type === "SequenceExpression" ? callee.expressions.at(-1) : callee.expression;
	}
	return callee;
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

/** The kind a method reference writes, when it is one: `x.agent.m` for the agent's methods, `x.installPrepared`. */
function methodKind(member) {
	const name = memberName(member);
	if (!AGENT_METHODS.has(name)) return undefined;
	if (name === ANY_RECEIVER || memberName(unwrap(member.object)) === "agent") return name;
	return undefined;
}

/** The kind a call writes: the method it calls, directly or through `.call`, `.apply` or `.bind`. */
function callKind(call) {
	const callee = calleeOf(call);
	const direct = methodKind(callee);
	if (direct) return direct;
	if (!INDIRECT.has(memberName(callee))) return undefined;
	return methodKind(unwrap(callee.object));
}

/** The kind an assignment writes: `state.<field>` for `x.state.<field> = ...`. */
function assignmentKind(assignment) {
	const target = unwrap(assignment.left);
	const field = memberName(target);
	if (!STATE_FIELDS.has(field) || memberName(unwrap(target.object)) !== "state") return undefined;
	return `state.${field}`;
}

/** How a kind reads in a message. */
const describeKind = kind =>
	kind.startsWith("state.") ? `.${kind} =` : kind === ANY_RECEIVER ? `.${kind}(` : `.agent.${kind}(`;

/** The name a member key names: `name`, `#name`, or a string key; undefined for a computed one. */
function keyName(key, computed) {
	if (!computed && key?.type === "Identifier") return key.name;
	if (key?.type === "PrivateIdentifier") return `#${key.name}`;
	if (key?.type === "Literal" && typeof key.value === "string") return key.value;
	return undefined;
}

/** The top-level declaration's name: a function, a class, or the first declared variable. */
function topName(statement) {
	const node =
		statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration"
			? statement.declaration
			: statement;
	if (!node) return undefined;
	if (node.type === "VariableDeclaration") return node.declarations[0]?.id?.name;
	return node.id?.name;
}

const rangeOf = node => node.range ?? [node.start, node.end];

export default {
	meta: {
		type: "problem",
		docs: {
			description:
				"The agent's route, effort and context are written only by the selection commit (src/session/selection/), or by a listed holder with its reason.",
		},
		messages: {
			unlisted:
				"`{{what}}` in `{{owner}}` writes the agent's selection outside the selection commit. A route, an effort or a context for a route is a selection: pass it to `session.select(...)`, whose commit writes it in one step with the rest of the selection; a conversation edit goes through `ConversationEdits.replace(...)`, which moves the conversation generation. A holder that mirrors another session or owns another agent goes into the table of scripts/oxlint/rules/agent-selection-writes.mjs with its reason.",
			more: "`{{what}}` write {{index}} in `{{owner}}`; the table of scripts/oxlint/rules/agent-selection-writes.mjs lists {{expected}}. Pass this write through the selection commit (`session.select(...)` or `ConversationEdits.replace(...)`), or list it with its reason.",
			fewer: "`{{owner}}` holds {{found}} `{{what}}` write(s); the table of scripts/oxlint/rules/agent-selection-writes.mjs lists {{expected}}. Update the table to the writes this file holds.",
		},
		schema: [],
	},
	create(context) {
		const file = repoPath(context);
		if (!file.startsWith(SCOPE) || file.startsWith(SELECTION_MODULE)) return {};
		const listed = HOLDERS[file] ?? {};
		/** "owner|kind" -> the write nodes, in source order */
		const sites = new Map();
		/** the top-level statements' ranges and names */
		let tops = [];
		/** the enclosing classes, innermost last */
		const classes = [];
		/** the enclosing class members, innermost last: { className, member } */
		const members = [];

		const ownerOf = node => {
			const member = members.at(-1);
			if (member && member.className === classes.at(-1)) return `${member.className}.${member.member}`;
			const [start] = rangeOf(node);
			const top = tops.find(({ range }) => range[0] <= start && start < range[1]);
			return top?.name ?? "(module)";
		};
		const record = (node, kind) => {
			const key = `${ownerOf(node)}|${kind}`;
			if (!sites.has(key)) sites.set(key, []);
			sites.get(key).push(node);
		};
		const enterClass = node => classes.push(node.id?.name ?? "(anonymous class)");
		const leaveClass = () => classes.pop();
		const enterMember = node => {
			const name = node.kind === "constructor" ? "constructor" : keyName(node.key, node.computed);
			members.push({ className: classes.at(-1), member: name ?? "(computed)" });
		};
		const leaveMember = () => members.pop();

		return {
			Program(node) {
				tops = node.body.map(statement => ({ range: rangeOf(statement), name: topName(statement) }));
			},
			ClassDeclaration: enterClass,
			"ClassDeclaration:exit": leaveClass,
			ClassExpression: enterClass,
			"ClassExpression:exit": leaveClass,
			MethodDefinition: enterMember,
			"MethodDefinition:exit": leaveMember,
			PropertyDefinition: enterMember,
			"PropertyDefinition:exit": leaveMember,
			CallExpression(node) {
				const kind = callKind(node);
				if (kind) record(node, kind);
			},
			AssignmentExpression(node) {
				const kind = assignmentKind(node);
				if (kind) record(node, kind);
			},
			"Program:exit"() {
				const found = new Set();
				for (const [key, nodes] of sites) {
					found.add(key);
					const [owner, kind] = key.split("|");
					const what = describeKind(kind);
					const want = listed[owner]?.[kind]?.[0] ?? 0;
					if (want === 0) {
						for (const node of nodes) context.report({ node, messageId: "unlisted", data: { owner, what } });
					} else if (nodes.length > want) {
						nodes.slice(want).forEach((node, i) =>
							context.report({
								node,
								messageId: "more",
								data: { owner, what, index: want + i + 1, expected: want },
							}),
						);
					} else if (nodes.length < want) {
						context.report({
							loc: { line: 1, column: 0 },
							messageId: "fewer",
							data: { owner, what, found: nodes.length, expected: want },
						});
					}
				}
				for (const [owner, kinds] of Object.entries(listed)) {
					for (const [kind, [want]] of Object.entries(kinds)) {
						if (found.has(`${owner}|${kind}`)) continue;
						context.report({
							loc: { line: 1, column: 0 },
							messageId: "fewer",
							data: { owner, what: describeKind(kind), found: 0, expected: want },
						});
					}
				}
			},
		};
	},
};
