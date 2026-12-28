// omp/job-result-claim: a settled async job's result reaches its owner through the job manager's one claim on it,
// and only the read-only views see it without one.
//
// Every route that hands a settled job's result to its owner (`wait`, a kill, an eval cell's or a vibe `wait`, a
// sink's delivery as the session's yield queue injects it, the marked IRC owner report) first takes the result's
// claim, `AsyncJobManagerApi.claimResult` (one compare-and-set), and hands over only the claim's payload. The views
// that show a result and hand nothing over (`proc://<id>`, the jobs sheet, and the worker wire that serves a worker's
// call) take `inspectResult`, which claims nothing. Both build the payload with `payloadOf` in async/job-manager.ts,
// so no route reads a row's result itself. The rule reads FAIL CLOSED: what it cannot read is a finding. In
// packages/coding-agent/src:
// - `payloadOf` is named only inside the members `claimResult` and `inspectResult` of `AsyncJobManager`
//   (async/job-manager.ts), and only there is a result built;
// - a read of a member named `resultText`, `errorText` or `structured` outside `payloadOf` is a finding, unless
//   RESULT_READS names its site (the class member, function, or `<holder>.<key>` of an object literal it is in) with
//   how many reads the site holds and why none hands a row's result past the claim. A read is `x.name`, `x?.name`,
//   `x["name"]`, a computed key the file shows spells the name (`row[field]` with `field: "resultText" | …`),
//   `Reflect.get(x, key)`, and a destructured key (`const { resultText } = row`, a parameter's pattern too), on any
//   receiver. A plain assignment to the member (`job.resultText = text`) is no read; a compound one (`+=`, `??=`) is;
// - on an expression that may hold a job row, three more are findings: a computed member read or a destructured
//   computed key whose key the rule cannot read as a name other than those three (lib/key-values.mjs: a call's
//   result, an untyped parameter, a `string`, a `for … in` key), a rest element of an object pattern that does not
//   name all three before it, and a copy of the whole row (`{ ...row }`, `Object.assign(…, row)`,
//   `Object.entries(row)`, `Object.values(row)`, `JSON.stringify(row)`, `structuredClone(row)`). An expression may
//   hold a row when lib/receivers.mjs reads it so: declared with a type of ROW_TYPES, given a call of a member of
//   ROW_API (`manager.getJob(id)`), or an element of one (`for (const job of jobs)`, `jobs.map(job => …)`);
// - `inspectResult` is called only in the files of INSPECTORS, directly (`x.inspectResult(`, `x?.inspectResult(`,
//   `x["inspectResult"](`, a string `"inspectResult"` handed to a call, as the worker wire's `callSync` takes it);
// - `claimResult` and `inspectResult` are only called, never taken off the manager (`.bind`, `.call`, `.apply`, a
//   destructuring, a reference): a taken method's calls cannot be read;
// - in async/job-manager.ts, the members of `AsyncJobManagerApi` that return a job row are exactly ROW_API.
// A read is counted by the member's name alone, not by the receiver's type: oxlint gives a plugin no types, and a
// job row reaches most readers through a call whose result type the file does not declare. So a read of another
// object's member of the same name is a finding too, and RESULT_READS names each such site (the browser tools' CDP
// and WebMCP `errorText`, a subagent's `structured` output).
// What it cannot see: a row whose type the file does not show. A receiver counts as a row only when the file reads it
// as one (declared AsyncJob, RemoteAsyncJob or AsyncJobWire, given a ROW_API call, or an element of one), so a computed
// key the rule cannot read, a rest element or a copy goes unseen on a row whose type is imported under another name or
// not written at all: a helper of another file that returns rows, an untyped parameter of a function that is no
// callback on rows, a collection of another file; and a cast's type (a key is read through its cast; a declared type
// is trusted). A file-local reader cannot close this: counting every receiver whose type the file cannot show reports
// thousands of option spreads and table lookups. The gap closes by type, not by this rule: the payload fields become
// unreadable by type, held where only the job manager's module reaches them and read only by `claimResult` and
// `inspectResult`, with a type test that the row type has none of them. The runtime census,
// packages/coding-agent/test/async-job-result-claim-census.test.ts, covers the routes it drives: it records every read
// of a settled row's `resultText`, `errorText` and `structured` while each route runs, and fails one the manager's
// `claimResult` or `inspectResult` did not make.
import { calledMember, FIRST_LINE, sourcePath } from "../lib/call-sites.mjs";
import { classMemberTracker, keyName, mergeVisitors, unwrap } from "../lib/class-members.mjs";
import { keyValues, spells } from "../lib/key-values.mjs";
import { receiverTracker } from "../lib/receivers.mjs";

/** The members of a job row that hold its result. */
const FIELDS = ["resultText", "errorText", "structured"];
/** The job manager's methods that hand a result over (the claim) or show it (the inspection). */
const RESULT_METHODS = ["claimResult", "inspectResult"];

/** The types of a job row (main's, a worker's copy, the wire's) and the job manager's members that return rows. */
const ROW_TYPES = ["AsyncJob", "RemoteAsyncJob", "AsyncJobWire"];
const ROW_API = ["getJob", "getRunningJobs", "getRecentJobs", "getAllJobs"];
const API_INTERFACE = "AsyncJobManagerApi";

const MANAGER_FILE = "async/job-manager.ts";
const MANAGER_CLASS = "AsyncJobManager";
/** The one function that reads a row's result, and the members that alone may call it. */
const BUILDER = "payloadOf";
const BUILDER_CALLERS = new Set(["claimResult", "inspectResult"]);

const OPTION = "a task's or an agent's `structured` option (whether a subagent answers with a schema), no job row";
const BROWSER = "a failed request's `errorText` (CDP or the page's request), no job row";

/**
 * The sites outside `payloadOf` that read a member named `resultText`, `errorText` or `structured`, by file: how many
 * reads each site holds, and why none hands a row's result past the claim.
 */
const RESULT_READS = {
	"async/job-control.ts": {
		snapshotJobs: {
			reads: 2,
			why: "the snapshot copies `structured` from the payload of the caller's claim or inspection",
		},
		buildJobResult: {
			reads: 11,
			why: "renders a job snapshot's result, which `snapshotJobs` fills only from the payload of the caller's claim or inspection",
		},
	},
	"async/job-manager.ts": {
		"AsyncJobManager.register": {
			reads: 3,
			why: "a job body's outcome and error (`outcome.structured`, `error.structured`), recorded on the row",
		},
		"AsyncJobManager.publishCompleted": {
			reads: 1,
			why: "a completed result handed in (`result.structured`), recorded on a new row",
		},
		"AsyncJobManager.backgroundJob": {
			reads: 2,
			why: "a promoted foreground job's skipped delivery is queued again; the session injects it only once its own claim on the result is won",
		},
		"AsyncJobManager.unwatchJobs": {
			reads: 2,
			why: "an unwatched job's skipped delivery is queued again; the session injects it only once its own claim on the result is won",
		},
		"AsyncJobManager.#resultRefusal": {
			reads: 2,
			why: "whether a row holds a result at all (`empty`), for `claimResult`, `inspectResult` and `consumeJobResults`: it returns no text",
		},
		"AsyncJobManager.#enqueueDelivery": {
			reads: 1,
			why: "the delivery's snapshot of the row (`jobSnapshot`), for a sink whose row is gone by delivery (`#reconstructEvictedJob`)",
		},
		"AsyncJobManager.#reconstructEvictedJob": {
			reads: 1,
			why: "a delivery's snapshot (`snapshot.structured`), to rebuild a row evicted before its delivery",
		},
	},
	"cli/agents-cli.ts": { toFrontmatter: { reads: 1, why: OPTION } },
	"discovery/helpers.ts": { parseAgentFields: { reads: 1, why: OPTION } },
	"session/agent-session.ts": {
		"AgentSession.constructor.build": {
			reads: 2,
			why:
				"the yield queue's injection: its claim's payload (`claim.payload.structured`, 2); an entry whose claim it " +
				"did not win is refused, never read from the delivery's snapshot",
		},
	},
	"session/async-job-delivery.ts": {
		buildAsyncResultBatchMessage: {
			reads: 3,
			why: "a delivery entry's `structured`, which the yield queue's injection set (`AgentSession.constructor.build`)",
		},
	},
	"task/executor.ts": {
		finalizeSubprocessOutput: { reads: 1, why: OPTION },
		driveSessionToResult: { reads: 1, why: OPTION },
		finalizeRunResult: { reads: 1, why: OPTION },
		attachIrcWakeTurnMonitor: { reads: 3, why: OPTION },
		driveFollowUpTurn: { reads: 1, why: OPTION },
		runSubprocessOnThisThread: { reads: 1, why: OPTION },
	},
	"task/index.ts": { renderDescription: { reads: 4, why: OPTION } },
	"task/spawn-spec.ts": { spawnSpecFromSpawn: { reads: 2, why: OPTION } },
	"task/structured-subagent.ts": {
		resolveEffectiveSubagentPolicy: { reads: 2, why: OPTION },
		buildExecutorOptions: { reads: 1, why: OPTION },
	},
	"task/subagent-session-options.ts": { subagentSystemPrompt: { reads: 1, why: OPTION } },
	"task/types.ts": { createTaskSchema: { reads: 1, why: OPTION }, getTaskSchema: { reads: 1, why: OPTION } },
	"thread/services/async-jobs-remote.ts": {
		"RemoteAsyncJob.constructor": {
			reads: 3,
			why: "a worker's `RemoteAsyncJob` copies the wire row; a worker's routes claim on main's row",
		},
	},
	"thread/services/async-jobs.ts": {
		toJobWire: {
			reads: 3,
			why: "the worker wire's copy of main's row; a worker's routes hand a result over only through `claimResult` on main",
		},
	},
	"tools/browser/console-capture.ts": { "PageConsoleCapture.install": { reads: 2, why: BROWSER } },
	"tools/browser/network.ts": { "BrowserNetworkManager.#onRequestFailed": { reads: 1, why: BROWSER } },
	"tools/browser/webmcp.ts": {
		"WebMcpController.invoke": { reads: 1, why: "a WebMCP invocation response's `errorText`, no job row" },
	},
	"tools/vibe.ts": {
		"VibeWaitTool.execute": {
			reads: 1,
			why: "`vibe_wait` renders a settled entry's `resultText`, which the vibe runtime fills only from its claim",
		},
	},
};

/**
 * The sites that copy a job row whole, take it apart with a rest element, or read it by a key the rule cannot read,
 * by file: how many such uses each site holds, and why none hands the row's result past the claim.
 */
const ROW_USES = {
	"async/job-manager.ts": {
		"AsyncJobManager.#deliverDelivery": {
			uses: 2,
			why:
				"a refused or dead-lettered delivery (its text, and its job snapshot's `structured`) goes to " +
				"`reportUndeliveredOwnerResult`, which reads only its id, registration and owner, and takes the " +
				"result's claim before it sends",
		},
	},
	"thread/services/async-jobs-remote.ts": {
		"RemoteAsyncJobManager.registerDeliverySink": {
			uses: 1,
			why:
				"a refused delivery's row goes to `reportUndeliveredOwnerResult`, which reads only its id, registration " +
				"and owner, and takes the result's claim on main before it sends",
		},
	},
	"tools/wait.ts": {
		"WaitTool.#blockUntilWake": {
			uses: 1,
			why:
				"the wait's own options go back to `#blockUntilWake` with the answer jobs in place of `jobs`: the copy " +
				"is of the options, whose `jobs` list holds rows, and reads no result",
		},
	},
};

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

const FUNCTION_TYPES = new Set(["FunctionExpression", "ArrowFunctionExpression"]);
const MEMBER_TYPES = new Set([
	"MethodDefinition",
	"PropertyDefinition",
	"AccessorProperty",
	"TSAbstractMethodDefinition",
]);

/** The name of the class `body` (a ClassBody) belongs to; a class expression takes its variable's name. */
function className(body) {
	const declaration = body?.parent;
	if (declaration?.id?.name) return declaration.id.name;
	const holder = declaration?.parent;
	return holder?.type === "VariableDeclarator" && holder.id.type === "Identifier" ? holder.id.name : "(class)";
}

/**
 * The site a node is in: the class member (`Class.member`, `Class.static member`), the function declaration, the
 * variable a function, class or object literal is given to, each followed by the keys of the object-literal
 * functions on the way (`serve.inspectResult`); `(module)` outside all of them.
 */
export function siteOf(node) {
	const keys = [];
	const join = name => [name, ...keys].join(".");
	for (let current = node; current.parent; current = current.parent) {
		const parent = current.parent;
		if (MEMBER_TYPES.has(parent.type) && parent.value === current) {
			const key =
				parent.kind === "constructor" ? "constructor" : (keyName(parent.key, parent.computed) ?? "(computed)");
			return join(`${className(parent.parent)}.${parent.static ? "static " : ""}${key}`);
		}
		if (parent.type === "StaticBlock") return join(`${className(parent.parent)}.static {}`);
		if (parent.type === "FunctionDeclaration" && parent.id) return join(parent.id.name);
		if (parent.type === "Property" && parent.value === current && parent.parent?.type === "ObjectExpression") {
			const key = keyName(parent.key, parent.computed);
			if (key !== undefined && (FUNCTION_TYPES.has(unwrap(current)?.type) || keys.length > 0)) keys.unshift(key);
		}
		if (parent.type === "VariableDeclarator" && parent.init === current && parent.id.type === "Identifier") {
			const init = unwrap(current);
			if (
				FUNCTION_TYPES.has(init?.type) ||
				init?.type === "ClassExpression" ||
				(init?.type === "ObjectExpression" && keys.length > 0)
			) {
				return join(parent.id.name);
			}
		}
	}
	return keys.length > 0 ? keys.join(".") : "(module)";
}

/** Whether an identifier names the value of its binding here (not a member's, a key's, a type's or its own declaration). */
function isReference(node) {
	const parent = node.parent;
	if (!parent) return true;
	if (parent.type === "MemberExpression") return parent.object === node || parent.computed;
	if (parent.type === "Property") return parent.value === node || parent.computed;
	if (MEMBER_TYPES.has(parent.type)) return parent.value === node || parent.computed;
	if (parent.type === "FunctionDeclaration" || parent.type === "FunctionExpression") return parent.id !== node;
	if (parent.type.startsWith("TS")) {
		return (
			parent.type === "TSAsExpression" ||
			parent.type === "TSSatisfiesExpression" ||
			parent.type === "TSNonNullExpression" ||
			parent.type === "TSTypeAssertion"
		);
	}
	return true;
}

/** How a finding shows what a key may be: its patterns, a gap written `…`. */
function describe(value) {
	const shown = value.strings.slice(0, 4).map(parts => `"${parts.map(part => part ?? "…").join("")}"`);
	return `${shown.join(" | ")}${value.strings.length > 4 ? " | …" : ""}`;
}

const NODE_META = new Set(["parent", "type", "start", "end", "range", "loc"]);

/** Whether a type names one of `names` anywhere in it: a type argument, a member, an element, at any depth. */
function mentionsType(node, names) {
	if (!node || typeof node !== "object") return false;
	if (Array.isArray(node)) return node.some(child => mentionsType(child, names));
	if (node.type === "TSTypeReference" || node.type === "TSInterfaceHeritage" || node.type === "TSClassImplements") {
		const name = node.typeName ?? node.expression;
		const last = name?.type === "TSQualifiedName" ? name.right : name;
		if (last?.type === "Identifier" && names.includes(last.name)) return true;
	}
	for (const key of Object.keys(node)) {
		if (!NODE_META.has(key) && mentionsType(node[key], names)) return true;
	}
	return false;
}

/** Whether a function is a callback handed to a call on a member (`jobs.map(job => …)`): the call's receiver. */
function callbackReceiver(fn) {
	const call = fn.parent;
	if (call?.type !== "CallExpression" || !call.arguments.includes(fn)) return undefined;
	const callee = unwrap(call.callee);
	return callee?.type === "MemberExpression" ? callee.object : undefined;
}

/**
 * Where the object an object pattern takes apart comes from: `expression`, an expression (or a synthetic element or
 * member of one, as lib/receivers.mjs reads them), and `annotation`, the type the pattern is declared with.
 */
function patternSource(pattern) {
	const parent = pattern.parent;
	if (!parent) return {};
	if (parent.type === "VariableDeclarator" && parent.id === pattern) {
		const loop = parent.parent?.parent;
		if (loop?.type === "ForOfStatement" && loop.left === parent.parent) {
			return { expression: { type: "ElementOf", argument: loop.right }, annotation: pattern.typeAnnotation };
		}
		return { expression: parent.init ?? undefined, annotation: pattern.typeAnnotation };
	}
	if (parent.type === "AssignmentExpression" && parent.left === pattern) return { expression: parent.right };
	if (parent.type === "ForOfStatement" && parent.left === pattern) {
		return { expression: { type: "ElementOf", argument: parent.right } };
	}
	if (parent.type === "AssignmentPattern" && parent.left === pattern) {
		const outer = patternSource(parent);
		return { expression: outer.expression, annotation: pattern.typeAnnotation ?? outer.annotation };
	}
	if (parent.type === "Property" && parent.value === pattern && parent.parent?.type === "ObjectPattern") {
		const outer = patternSource(parent.parent);
		const expression = outer.expression && {
			type: "MemberExpression",
			object: outer.expression,
			property: parent.key,
			computed: parent.computed,
		};
		return { expression, annotation: outer.annotation };
	}
	if (parent.type === "ArrayPattern") {
		const outer = patternSource(parent);
		return {
			expression: outer.expression && { type: "ElementOf", argument: outer.expression },
			annotation: outer.annotation,
		};
	}
	if (FUNCTION_TYPES.has(parent.type) || parent.type === "FunctionDeclaration") {
		const receiver = FUNCTION_TYPES.has(parent.type) ? callbackReceiver(parent) : undefined;
		return {
			expression: receiver && { type: "ElementOf", argument: receiver },
			annotation: pattern.typeAnnotation,
		};
	}
	return { annotation: pattern.typeAnnotation };
}

const COPIES = new Set(["assign", "entries", "values", "fromEntries", "stringify", "structuredClone"]);

export default {
	meta: {
		type: "problem",
		docs: {
			description:
				"A settled job's result is read only inside the job manager's claim or inspection: `payloadOf` is called " +
				"only by `claimResult` and `inspectResult`, every other read of `resultText`, `errorText` or " +
				"`structured` is at a listed site, nothing reads or copies a job row in a way the rule cannot read, and " +
				"only the listed views call `inspectResult`, directly.",
		},
		messages: {
			unlisted:
				"A read of `{{field}}` in {{site}}, a site RESULT_READS in " +
				`${RULE_FILE} does not list: a settled job's result is read only by \`payloadOf\` (async/job-manager.ts), ` +
				"for the job manager's `claimResult` (a route that hands it over) or `inspectResult` (a view that hands " +
				"nothing over). Use the payload of the claim or inspection this route takes; for another object's " +
				"member of that name, list the site with its count and why.",
			more:
				"A read of `{{field}}` in {{site}} beyond the {{expected}} RESULT_READS lists there in " +
				`${RULE_FILE}: hand over the payload of the result's claim, not the row's own field, or update the ` +
				"list with why this read hands no result past the claim.",
			fewer:
				"RESULT_READS in " +
				`${RULE_FILE} lists {{expected}} read(s) of \`resultText\`, \`errorText\` or \`structured\` in ` +
				"{{site}}, which holds {{found}}. Update the list to the reads the site holds.",
			computed:
				"A computed member, in {{site}}, of what may be a job row, whose key this rule cannot read as a name other than " +
				"`resultText`, `errorText` or `structured` (it may be {{value}}): it may read a settled job's result " +
				"past the claim. Read the member by name, or give the key a value the file shows (a string literal, a " +
				"literal-union type, an index); a use that hands no result over goes in ROW_USES with why.",
			rest:
				"A rest element, in {{site}}, of what may be a job row copies every member its pattern does not name, `resultText`, " +
				"`errorText` and `structured` among them. Name the members you need, or name those three before the rest; a " +
				"use that hands no result over goes in ROW_USES with why.",
			copy:
				"A copy, in {{site}}, of what may be a whole job row ({{how}}) carries its `resultText`, `errorText` and `structured` " +
				"past the claim. Copy the members you need by name; a settled result reaches its owner only as the " +
				"payload of `claimResult` or `inspectResult`. A copy that hands no result over goes in ROW_USES with why.",
			fewerUses:
				"ROW_USES in " +
				`${RULE_FILE} lists {{expected}} copy, rest element or unread key of a job row in {{site}}, which holds ` +
				"{{found}}. Update the list to the uses the site holds.",
			taken:
				"`{{name}}` taken off the job manager rather than called on it (`.bind`, `.call`, `.apply`, a " +
				"destructuring or a reference): this rule reads only direct calls of where a result is claimed or " +
				"inspected. Call it as `manager.{{name}}(…)`.",
			inspect:
				"`inspectResult` in a file that may not see a settled job's result without its claim: only the views of " +
				`INSPECTORS in ${RULE_FILE} (proc://, the jobs sheet, the worker wire) inspect a result. A route that ` +
				"hands the result to its owner takes `claimResult` instead; a new view goes on the list with why it " +
				"hands nothing over.",
			payload:
				"`payloadOf` outside `AsyncJobManager.claimResult` and `AsyncJobManager.inspectResult`: a settled " +
				"result's payload is built only for the route that won its claim or the view that inspects it. Call " +
				"`claimResult` or `inspectResult` and use its payload.",
			noBuilder:
				"async/job-manager.ts declares no top-level `function payloadOf`, the one reader of a settled job's " +
				`result, or no class AsyncJobManager or interface AsyncJobManagerApi: ${RULE_FILE} cannot read who ` +
				"builds a result or hands out a row. Restore them, or move the rule with them.",
			rowApi:
				"AsyncJobManagerApi.{{member}} {{what}}: ROW_API in " +
				`${RULE_FILE} lists the members that return a job row, so the rule can read who holds one. Update it.`,
		},
		schema: [],
	},
	create(context) {
		const file = sourcePath(context);
		if (file === undefined) return {};
		const isManager = file === MANAGER_FILE;
		const tracker = classMemberTracker([MANAGER_CLASS]);
		const keys = keyValues();
		const rows = receiverTracker({ types: ROW_TYPES, calls: ROW_API, elements: true });
		/** the reads, in source order: `{ node, field, site }` */
		const reads = [];
		/** the computed keys read once the walk is done: `{ node, key, receiver, callee, site }` */
		const computed = [];
		/** what may hold a row, read once the walk is done: `{ node, messageId, source, how }` */
		const rowUses = [];
		let builder;
		let api;

		const readOf = (node, name, site) => {
			if (FIELDS.includes(name)) reads.push({ node, field: name, site });
		};
		const takenOf = (node, name) => {
			if (RESULT_METHODS.includes(name)) context.report({ node, messageId: "taken", data: { name } });
		};
		const inspectionOf = node => {
			if (!Object.hasOwn(INSPECTORS, file)) context.report({ node, messageId: "inspect" });
		};
		/** A member of `source` read by `key` (a literal or not) at `node`, called when `callee`. */
		const readByKey = (node, key, source, callee) => {
			const literal = unwrap(key);
			if (literal?.type === "Literal" && typeof literal.value !== "string") return;
			if (literal?.type === "Literal") {
				readOf(node, literal.value, siteOf(node));
				if (!callee) takenOf(node, literal.value);
				return;
			}
			computed.push({ node, key, source, callee, site: siteOf(node) });
		};
		const holdsRow = source =>
			(source.expression !== undefined && rows.holds(source.expression)) ||
			(source.annotation !== undefined && mentionsType(source.annotation, ROW_TYPES));

		return mergeVisitors(isManager ? tracker.visitors : {}, keys.visitors, rows.visitors, {
			FunctionDeclaration(node) {
				const holder = node.parent?.type === "ExportNamedDeclaration" ? node.parent.parent : node.parent;
				if (isManager && node.id?.name === BUILDER && holder?.type === "Program") builder ??= node;
			},
			TSInterfaceDeclaration(node) {
				if (isManager && node.id.name === API_INTERFACE) api ??= node;
			},
			Identifier(node) {
				if (node.name !== BUILDER || !isReference(node)) return;
				const member = isManager ? tracker.current(MANAGER_CLASS) : undefined;
				if (!member || member.static || !BUILDER_CALLERS.has(member.key)) {
					context.report({ node, messageId: "payload" });
				}
			},
			MemberExpression(node) {
				if (node.property.type === "PrivateIdentifier" || isWritten(node)) return;
				const callee = isCallee(node);
				if (node.computed) {
					readByKey(node, node.property, { expression: node.object }, callee);
					return;
				}
				const name = node.property.name;
				readOf(node, name, siteOf(node));
				if (!callee) takenOf(node, name);
			},
			ObjectPattern(node) {
				if (inSignature(node)) return;
				const named = new Set();
				for (const property of node.properties) {
					if (property.type !== "Property") continue;
					const name = keyName(property.key, property.computed);
					if (name !== undefined) {
						named.add(name);
						readOf(property, name, siteOf(property));
						takenOf(property, name);
					} else readByKey(property, property.key, patternSource(node), false);
				}
				const rest = node.properties.find(property => property.type === "RestElement");
				if (rest && !FIELDS.every(field => named.has(field))) {
					rowUses.push({ node: rest, messageId: "rest", source: patternSource(node) });
				}
			},
			SpreadElement(node) {
				if (node.parent?.type === "ObjectExpression") {
					rowUses.push({ node, messageId: "copy", source: { expression: node.argument }, how: "a spread" });
				}
			},
			CallExpression(node) {
				if (calledMember(node)?.name === "inspectResult") inspectionOf(node);
				const callee = unwrap(node.callee);
				const object = callee?.type === "MemberExpression" ? unwrap(callee.object) : undefined;
				const method = callee?.type === "MemberExpression" ? keyName(callee.property, callee.computed) : undefined;
				if (object?.type === "Identifier" && object.name === "Reflect" && method === "get" && node.arguments[1]) {
					readByKey(node, node.arguments[1], { expression: node.arguments[0] }, false);
				}
				const copier =
					(object?.type === "Identifier" &&
						(object.name === "Object" || object.name === "JSON") &&
						COPIES.has(method)) ||
					(callee?.type === "Identifier" && callee.name === "structuredClone");
				if (copier) {
					const how = callee.type === "Identifier" ? "structuredClone" : `${object.name}.${method}`;
					const sources =
						object?.name === "Object" && method === "assign"
							? node.arguments.slice(1)
							: node.arguments.slice(0, 1);
					for (const argument of sources) {
						const expression =
							argument.type === "SpreadElement" ? { type: "ElementOf", argument: argument.argument } : argument;
						rowUses.push({ node, messageId: "copy", source: { expression }, how });
					}
				}
			},
			Literal(node) {
				// The worker wire calls a method by its name: `callSync("inspectResult", …)`.
				const parent = node.parent;
				if (
					node.value === "inspectResult" &&
					parent?.type === "CallExpression" &&
					parent.arguments.includes(node)
				) {
					inspectionOf(node);
				}
			},
			"Program:exit"() {
				if (isManager) {
					if (!builder || !tracker.found(MANAGER_CLASS) || !api) {
						context.report({ loc: FIRST_LINE, messageId: "noBuilder" });
					} else {
						const returning = new Map();
						for (const member of api.body.body) {
							const name = keyName(member.key, member.computed);
							// A method's return type, or a property's: a function type's return, else its own type.
							const property = member.typeAnnotation?.typeAnnotation;
							const returns =
								member.returnType ?? (property?.type === "TSFunctionType" ? property.returnType : property);
							if (name !== undefined && mentionsType(returns, ["AsyncJob"])) returning.set(name, member);
						}
						for (const [member, node] of returning) {
							if (!ROW_API.includes(member)) {
								context.report({
									node,
									messageId: "rowApi",
									data: { member, what: "returns a job row and is not listed" },
								});
							}
						}
						for (const member of ROW_API) {
							if (!returning.has(member)) {
								context.report({
									node: api.id,
									messageId: "rowApi",
									data: { member, what: "is listed but returns no job row" },
								});
							}
						}
					}
				}
				for (const { node, key, source, callee, site } of computed) {
					const value = keys.valueOf(key);
					const { exact, open } = spells(value, [...FIELDS, ...RESULT_METHODS]);
					for (const name of exact) {
						readOf(node, name, site);
						if (name === "inspectResult" && callee) inspectionOf(node);
						else if (!callee) takenOf(node, name);
					}
					if (open) rowUses.push({ node, messageId: "computed", source, value: describe(value), site });
				}
				const listedUses = ROW_USES[file] ?? {};
				const usesBySite = new Map();
				for (const use of rowUses.sort((a, b) => a.node.start - b.node.start)) {
					if (!holdsRow(use.source)) continue;
					const site = use.site ?? siteOf(use.node);
					if (!usesBySite.has(site)) usesBySite.set(site, []);
					usesBySite.get(site).push(use);
				}
				for (const [site, found] of usesBySite) {
					const expected = Object.hasOwn(listedUses, site) ? listedUses[site].uses : 0;
					for (const { node, messageId, how, value } of found.slice(expected)) {
						context.report({ node, messageId, data: { how, value, site } });
					}
				}
				for (const [site, entry] of Object.entries(listedUses)) {
					const found = usesBySite.get(site)?.length ?? 0;
					if (found < entry.uses) {
						context.report({
							loc: FIRST_LINE,
							messageId: "fewerUses",
							data: { site, found, expected: entry.uses },
						});
					}
				}
				reads.sort((a, b) => a.node.start - b.node.start);
				const inBuilder = node => {
					for (let current = node; current; current = current.parent) if (current === builder) return true;
					return false;
				};
				const listed = RESULT_READS[file] ?? {};
				const bySite = new Map();
				for (const read of reads) {
					if (builder && inBuilder(read.node)) continue;
					if (!bySite.has(read.site)) bySite.set(read.site, []);
					bySite.get(read.site).push(read);
				}
				for (const [site, found] of bySite) {
					const expected = Object.hasOwn(listed, site) ? listed[site].reads : 0;
					if (expected === 0) {
						for (const { node, field } of found)
							context.report({ node, messageId: "unlisted", data: { field, site } });
					}
					for (const { node, field } of expected > 0 ? found.slice(expected) : []) {
						context.report({ node, messageId: "more", data: { field, site, expected } });
					}
				}
				for (const [site, entry] of Object.entries(listed)) {
					const found = bySite.get(site)?.length ?? 0;
					if (found < entry.reads) {
						context.report({ loc: FIRST_LINE, messageId: "fewer", data: { site, found, expected: entry.reads } });
					}
				}
			},
		});
	},
};
