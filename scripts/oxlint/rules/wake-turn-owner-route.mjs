// omp/wake-turn-owner-route: the wake turn's report takes the owner's route, and only that route.
//
// When a peer's IRC message wakes a kept-alive subagent, `attachIrcWakeTurnMonitor` (task/executor.ts) registers
// one task job for the owner, bound to the conversation that asked (the owner rule, `ownerBinding()`), and settles
// that job with the owner's one report. The relay that answers the other wakers skips the owner, whose report has
// its own route: otherwise the owner gets the report twice, once as a peer message. In task/executor.ts this rule
// holds:
// - the monitor registers exactly one task job (`.register("task", …)`), and its options pass `ownerInstanceId`
//   from the owner rule: `<binding>.ownerInstanceId`, or a name destructured from `<binding>`, where
//   `const <binding> = ownerBinding()` is in the registration's function or one around it;
// - the monitor settles the wake job's outcome only by `.settle(wakeJob.outcome)`, exactly once: never by
//   `wakeJob.outcome.resolve(` or `.reject(`, nor by handing `wakeJob.outcome` to another call;
// - the file has exactly one `bus.send(`, inside the relay loop, after that loop's
//   `if (<source>.from === <args>.ownerReportedId) continue;`.
// What it cannot see: the outcome or the bus held under another name.
import {
	calledMember,
	endName,
	endOf,
	FIRST_LINE,
	isJobRegistration,
	isMemberOf,
	keyName,
	literalString,
	memberName,
	propertyOf,
	sourcePath,
	startOf,
	unwrap,
} from "../lib/call-sites.mjs";

const FILE = "task/executor.ts";
const MONITOR = "attachIrcWakeTurnMonitor";
const OWNER_RULE = "ownerBinding";

const FUNCTIONS = ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"];
const LOOPS = ["ForOfStatement", "ForInStatement", "ForStatement", "WhileStatement", "DoWhileStatement"];

/** `ownerBinding()` */
function isOwnerRuleCall(node) {
	const call = unwrap(node);
	const callee = call?.type === "CallExpression" ? unwrap(call.callee) : undefined;
	return callee?.type === "Identifier" && callee.name === OWNER_RULE;
}

/** The name a `for (const <name> of …)` loop gives each item, or undefined. */
function loopVariable(loop) {
	const declaration = loop.left;
	if (declaration?.type !== "VariableDeclaration" || declaration.declarations.length !== 1) return undefined;
	const id = declaration.declarations[0].id;
	return id.type === "Identifier" ? id.name : undefined;
}

/** `if (<item>.from === <x>.ownerReportedId) continue;`, either side first. */
function isOwnerSkip(statement, item) {
	if (statement.type !== "IfStatement" || statement.alternate) return false;
	const then = statement.consequent;
	const skips =
		(then.type === "ContinueStatement" && !then.label) ||
		(then.type === "BlockStatement" &&
			then.body.length === 1 &&
			then.body[0].type === "ContinueStatement" &&
			!then.body[0].label);
	const test = unwrap(statement.test);
	if (!skips || test?.type !== "BinaryExpression" || test.operator !== "===") return false;
	const isItemFrom = side => {
		if (memberName(side) !== "from") return false;
		const object = unwrap(unwrap(side).object);
		return item === undefined || (object?.type === "Identifier" && object.name === item);
	};
	return (
		(isItemFrom(test.left) && endName(test.right) === "ownerReportedId") ||
		(isItemFrom(test.right) && endName(test.left) === "ownerReportedId")
	);
}

/** Whether `loop` skips the owner before `send`: a top statement of its body, ending before the send starts. */
function skipsOwnerBefore(loop, send) {
	const item = loopVariable(loop);
	const body = loop.body.type === "BlockStatement" ? loop.body.body : [loop.body];
	return body.some(statement => endOf(statement) <= startOf(send) && isOwnerSkip(statement, item));
}

export default {
	meta: {
		type: "problem",
		docs: {
			description:
				"The wake monitor's one task job is bound by the owner rule and settled only with the owner's report, " +
				"and the one wake-turn relay skips the owner.",
		},
		messages: {
			noMonitor:
				"task/executor.ts declares no function `attachIrcWakeTurnMonitor`, whose task job carries the owner's " +
				"report. Restore it, or move this rule (scripts/oxlint/rules/wake-turn-owner-route.mjs) with it.",
			registrations:
				'The wake monitor registers {{found}} task job(s) (`.register("task", …)`); it must register exactly ' +
				"1, the owner's job, bound by the owner rule.",
			unbound:
				"The wake monitor's task job passes no `ownerInstanceId` in its options object: its report must go to " +
				"the conversation that asked. Pass the owner rule's binding (`ownerBinding()`).",
			notOwnerRule:
				"The wake monitor's task job takes `ownerInstanceId` from somewhere other than the owner rule. Take it " +
				"from `const binding = ownerBinding()`: `binding.ownerInstanceId`, or " +
				"`const { ownerInstanceId } = binding`.",
			settles:
				"The wake monitor settles the wake job's outcome by `.settle(wakeJob.outcome)` {{found}} time(s); it " +
				"must do so exactly once, with the owner's one report.",
			direct:
				"The wake job's outcome is settled here directly. Settle it only by " +
				"`ownerReport.settle(wakeJob.outcome)`, which takes the owner's one report.",
			handed:
				"`wakeJob.outcome` is handed to a call other than `.settle(`. Settle it only by " +
				"`ownerReport.settle(wakeJob.outcome)`, which takes the owner's one report.",
			sends:
				"task/executor.ts holds {{found}} `bus.send(` call(s); it must hold exactly 1, the wake-turn relay, " +
				"which skips the owner.",
			relaySkips:
				"This `bus.send(` is not in a loop that first skips the owner " +
				"(`if (source.from === args.ownerReportedId) continue;`): the owner's report has its own route, and a " +
				"relay to the owner reports the turn twice.",
		},
		schema: [],
	},
	create(context) {
		if (sourcePath(context) !== FILE) return {};
		/** each function's names bound to `ownerBinding()` and the names destructured from them as ownerInstanceId */
		const frames = [{ bindings: new Set(), owners: new Set() }];
		const loops = [];
		let monitor;
		let inMonitor = false;
		const registrations = [];
		const settles = [];
		const sends = [];

		const enterFunction = node => {
			frames.push({ bindings: new Set(), owners: new Set() });
			if (node.type === "FunctionDeclaration" && node.id?.name === MONITOR && !monitor) {
				monitor = node;
				inMonitor = true;
			}
		};
		const leaveFunction = node => {
			frames.pop();
			if (monitor && startOf(node) === startOf(monitor)) inMonitor = false;
		};
		const visitors = {
			VariableDeclarator(node) {
				const frame = frames.at(-1);
				if (node.id.type === "Identifier" && isOwnerRuleCall(node.init)) {
					frame.bindings.add(node.id.name);
					return;
				}
				const source = unwrap(node.init);
				if (node.id.type !== "ObjectPattern" || source?.type !== "Identifier") return;
				if (!frames.some(({ bindings }) => bindings.has(source.name))) return;
				for (const property of node.id.properties) {
					if (property.type !== "Property" || keyName(property) !== "ownerInstanceId") continue;
					const target = property.value.type === "AssignmentPattern" ? property.value.left : property.value;
					if (target.type === "Identifier") frame.owners.add(target.name);
				}
			},
			CallExpression(node) {
				const called = calledMember(node);
				if (called?.name === "send" && called.receiver?.type === "Identifier" && called.receiver.name === "bus") {
					sends.push({ node, loop: loops.at(-1) });
				}
				if (!inMonitor) return;
				if (isJobRegistration(node) && literalString(node.arguments[0]) === "task") {
					registrations.push({ node, frames: [...frames] });
				}
				if (called?.name === "settle" && isMemberOf(node.arguments[0], "wakeJob", "outcome")) {
					settles.push(node);
				} else if (
					(called?.name === "resolve" || called?.name === "reject") &&
					isMemberOf(called.receiver, "wakeJob", "outcome")
				) {
					context.report({ node, messageId: "direct" });
				} else if (node.arguments.some(argument => isMemberOf(argument, "wakeJob", "outcome"))) {
					context.report({ node, messageId: "handed" });
				}
			},
			"Program:exit"() {
				if (sends.length !== 1) {
					context.report({ loc: FIRST_LINE, messageId: "sends", data: { found: sends.length } });
				}
				for (const { node, loop } of sends) {
					if (!loop || !skipsOwnerBefore(loop, node)) context.report({ node, messageId: "relaySkips" });
				}
				if (!monitor) {
					context.report({ loc: FIRST_LINE, messageId: "noMonitor" });
					return;
				}
				const at = monitor.id ?? monitor;
				if (registrations.length !== 1) {
					context.report({ node: at, messageId: "registrations", data: { found: registrations.length } });
				}
				if (settles.length !== 1) {
					context.report({ node: at, messageId: "settles", data: { found: settles.length } });
				}
				for (const registration of registrations) {
					const options = registration.node.arguments[3];
					const property = propertyOf(options, "ownerInstanceId");
					if (!property) {
						context.report({ node: options ?? registration.node, messageId: "unbound" });
						continue;
					}
					const bindings = new Set(registration.frames.flatMap(frame => [...frame.bindings]));
					const owners = new Set(registration.frames.flatMap(frame => [...frame.owners]));
					const value = unwrap(property.value);
					const object = memberName(value) === "ownerInstanceId" ? unwrap(value.object) : undefined;
					const fromOwnerRule =
						(value?.type === "Identifier" && owners.has(value.name)) ||
						(object?.type === "Identifier" && bindings.has(object.name)) ||
						(object !== undefined && isOwnerRuleCall(object));
					if (!fromOwnerRule) context.report({ node: property, messageId: "notOwnerRule" });
				}
			},
		};
		for (const type of FUNCTIONS) {
			visitors[type] = enterFunction;
			visitors[`${type}:exit`] = leaveFunction;
		}
		for (const type of LOOPS) {
			visitors[type] = node => {
				loops.push(node);
			};
			visitors[`${type}:exit`] = () => {
				loops.pop();
			};
		}
		return visitors;
	},
};
