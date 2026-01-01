// omp/job-result-claim: only the read-only views inspect a settled job's result; every route that hands one over
// takes its claim.
//
// A settled job's result is unreadable from its row by type. The job manager holds it beside the row, in a map of
// async/job-manager.ts, and hands it out only as the payload of `AsyncJobManagerApi.claimResult` (one compare-and-set,
// for a route that hands the result to its owner: `wait`, a kill, an eval cell's or a vibe `wait`, a sink's delivery
// as the session's yield queue injects it, the marked IRC owner report) or `inspectResult` (for a view that shows it
// and hands nothing over: `proc://<id>`, the jobs sheet, and the worker wire that serves a worker's call).
// packages/coding-agent/test/async-job-result-payload.types.ts holds that by type: the row types have no result
// member, only those two members of the manager return the payload, and the manager's module exports nothing else
// that does.
//
// What a type cannot say is which of the two a caller may take: a route that hands the result to its owner through
// `inspectResult` hands over a result whose claim another route may hold, or hands it over a second time. So, in
// packages/coding-agent/src:
// - `inspectResult` is called only in the files of INSPECTORS: `x.inspectResult(`, `x?.inspectResult(`,
//   `x["inspectResult"](`, a computed key the file shows spells it (lib/key-values.mjs), and a string
//   `"inspectResult"` handed to a call, as the worker wire's `callSync` takes it;
// - `inspectResult` is only called, never taken off the manager (`.bind`, `.call`, `.apply`, a destructuring, a
//   reference, `Reflect.get`): a taken method's calls cannot be read.
// The runtime census, packages/coding-agent/test/async-job-result-claim-census.test.ts, drives each route and fails
// one that took the result other than through the manager's claim or inspection.
import { calledMember, sourcePath } from "../lib/call-sites.mjs";
import { keyName, mergeVisitors, unwrap } from "../lib/class-members.mjs";
import { keyValues, spells } from "../lib/key-values.mjs";

/** The job manager's method that shows a settled result without its claim. */
const INSPECT = "inspectResult";

/** The files that may call `inspectResult`, with why each hands nothing over. */
const INSPECTORS = {
	"internal-urls/proc-protocol.ts": "`proc://<id>` shows a settled result and leaves its delivery as it was",
	"session/async-job-views.ts": "the jobs sheet shows a settled job's output and leaves its delivery as it was",
	"thread/services/async-jobs.ts": "the worker wire serves a worker's inspection on main's manager",
	"thread/services/async-jobs-remote.ts": "a worker's manager asks main for an inspection",
};

const RULE_FILE = "scripts/oxlint/rules/job-result-claim.mjs";

/** The node a wrapper (`(x)`, `x!`, `x?.y`'s chain, a cast) sits in, climbing out of every wrapper around `node`. */
function outerOf(node) {
	let current = node;
	while (
		current.parent &&
		(current.parent.type === "ChainExpression" ||
			current.parent.type === "TSNonNullExpression" ||
			current.parent.type === "ParenthesizedExpression" ||
			current.parent.type === "TSAsExpression" ||
			current.parent.type === "TSSatisfiesExpression" ||
			current.parent.type === "TSTypeAssertion")
	) {
		current = current.parent;
	}
	return current;
}

/** Whether a member expression is the callee of a call: `x.name(`, `x?.name(`, `x.name!(`. */
function isCallee(node) {
	const outer = outerOf(node);
	return outer.parent?.type === "CallExpression" && outer.parent.callee === outer;
}

/** Whether a member expression is written, not read: a plain assignment's target, or a destructuring's target. */
function isWritten(node) {
	const outer = outerOf(node);
	const parent = outer.parent;
	if (!parent) return false;
	if (parent.type === "AssignmentExpression") return parent.operator === "=" && parent.left === outer;
	if (parent.type === "AssignmentPattern") return parent.left === outer;
	if (parent.type === "ArrayPattern" || parent.type === "RestElement") return true;
	if (parent.type === "Property" && parent.parent?.type === "ObjectPattern") return parent.value === outer;
	if (parent.type === "ForOfStatement" || parent.type === "ForInStatement") return parent.left === outer;
	return parent.type === "UnaryExpression" && parent.operator === "delete";
}

const SIGNATURES = new Set([
	"TSFunctionType",
	"TSConstructorType",
	"TSMethodSignature",
	"TSCallSignatureDeclaration",
	"TSConstructSignatureDeclaration",
	"TSDeclareFunction",
	"TSEmptyBodyFunctionExpression",
]);

/** Whether `node` is in a type signature (a parameter pattern of a function type), which runs nothing. */
function inSignature(node) {
	for (let current = node.parent; current; current = current.parent) {
		if (SIGNATURES.has(current.type)) return true;
		if (current.type.endsWith("Statement") || current.type === "Program") return false;
	}
	return false;
}

export default {
	meta: {
		type: "problem",
		docs: {
			description:
				"Only the listed views call `inspectResult`, and only directly: a route that hands a settled job's " +
				"result to its owner takes the result's claim (`claimResult`).",
		},
		messages: {
			taken:
				"`inspectResult` taken off the job manager rather than called on it (`.bind`, `.call`, `.apply`, a " +
				"destructuring, a reference or `Reflect.get`): this rule reads only direct calls of where a result is " +
				"inspected. Call it as `manager.inspectResult(…)`.",
			inspect:
				"`inspectResult` in a file that may not see a settled job's result without its claim: only the views of " +
				`INSPECTORS in ${RULE_FILE} (proc://, the jobs sheet, the worker wire) inspect a result. A route that ` +
				"hands the result to its owner takes `claimResult` instead; a new view goes on the list with why it " +
				"hands nothing over.",
		},
		schema: [],
	},
	create(context) {
		const file = sourcePath(context);
		if (file === undefined) return {};
		const keys = keyValues();
		/** the computed keys read once the walk is done: `{ node, key, callee }` */
		const computed = [];

		const takenOf = (node, name) => {
			if (name === INSPECT) context.report({ node, messageId: "taken" });
		};
		const inspectionOf = node => {
			if (!Object.hasOwn(INSPECTORS, file)) context.report({ node, messageId: "inspect" });
		};
		/** A member read by `key` (a literal or not) at `node`, called when `callee`. */
		const readByKey = (node, key, callee) => {
			const literal = unwrap(key);
			if (literal?.type === "Literal") {
				if (!callee && typeof literal.value === "string") takenOf(node, literal.value);
				return;
			}
			computed.push({ node, key, callee });
		};

		return mergeVisitors(keys.visitors, {
			MemberExpression(node) {
				if (node.property.type === "PrivateIdentifier" || isWritten(node)) return;
				const callee = isCallee(node);
				if (node.computed) readByKey(node, node.property, callee);
				else if (!callee) takenOf(node, node.property.name);
			},
			ObjectPattern(node) {
				if (inSignature(node)) return;
				for (const property of node.properties) {
					if (property.type !== "Property") continue;
					const name = keyName(property.key, property.computed);
					if (name !== undefined) takenOf(property, name);
					else readByKey(property, property.key, false);
				}
			},
			CallExpression(node) {
				if (calledMember(node)?.name === INSPECT) inspectionOf(node);
				const callee = unwrap(node.callee);
				const object = callee?.type === "MemberExpression" ? unwrap(callee.object) : undefined;
				const method = callee?.type === "MemberExpression" ? keyName(callee.property, callee.computed) : undefined;
				if (object?.type === "Identifier" && object.name === "Reflect" && method === "get" && node.arguments[1]) {
					readByKey(node, node.arguments[1], false);
				}
			},
			Literal(node) {
				// The worker wire calls a method by its name: `callSync("inspectResult", …)`.
				const parent = node.parent;
				if (node.value === INSPECT && parent?.type === "CallExpression" && parent.arguments.includes(node)) {
					inspectionOf(node);
				}
			},
			"Program:exit"() {
				for (const { node, key, callee } of computed) {
					if (!spells(keys.valueOf(key), [INSPECT]).exact.has(INSPECT)) continue;
					if (callee) inspectionOf(node);
					else takenOf(node, INSPECT);
				}
			},
		});
	},
};
