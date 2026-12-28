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
// - the file sends to the IRC bus exactly once: one `.send(` (or `.send` taken off the bus) on a receiver that holds
//   the bus, however it is reached (scripts/oxlint/lib/receivers.mjs: a name ending in `bus`/`Bus`, a name or
//   property declared with a type that names `IrcBus` or `IrcBusApi` anywhere, as `Pick<IrcBus, "send">` or an alias
//   of the file, `IrcBus.global()`, or one given such an expression); a `.send` on a receiver whose type the file
//   cannot read (a type of another file, `typeof`, `import(…)`, `any`) is reported, as it may be the bus. That send
//   is in the relay loop, after the loop's `if (<source>.from === <args>.ownerReportedId) continue;`, where `<args>`
//   is the first parameter of the function declaration around the send: that function is the relay;
// - the relay owner: the relay is called only directly, only in the monitor, is not exported, and each call passes
//   `ownerReportedId: <condition> ? <owner> : undefined` in an object literal: `<owner>` is the `ownerId` the wake
//   job is registered with, and the condition holds exactly where the owner's report may take its own route. Each
//   owner route (the `.settle(wakeJob.outcome)`, and each `sendUnconfirmedOwnerReport(` or `.publishCompleted(` in
//   the monitor) runs under `if` tests, and one of their `&&` terms is a `||` term of the condition (so the relay
//   skips the owner wherever a route reports to it); each `||` term of the condition is an `&&` term of some route's
//   tests (so the relay skips the owner only where a route may report to it). `ownerReportedId: undefined`, a bare
//   `ownerId`, another owner, or a condition no route shares are each reported.
//
// What it cannot see: the outcome held under another name; a send through a bus the file reaches only through an
// untyped call result, an untyped callback parameter, a collection, or a type that matches its shape and names no type
// (lib/receivers.mjs names those), or by a computed
// name; an owner route of another name than those three; a route guarded other than by an `if` around it (an early
// return before it); a name the relay's condition reads that is assigned again between the routes and the relay; and
// whether a route whose term the condition shares does report (its other terms, as `ownerReport`, may be false): the
// check reads terms, not values.
import {
	calledMember,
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
import { mergeVisitors } from "../lib/class-members.mjs";
import { receiverTracker } from "../lib/receivers.mjs";

const FILE = "task/executor.ts";
const MONITOR = "attachIrcWakeTurnMonitor";
const OWNER_RULE = "ownerBinding";
/** The calls of the monitor, besides `.settle(wakeJob.outcome)`, that report a turn to the owner on its own route. */
const OWNER_ROUTES = new Set(["sendUnconfirmedOwnerReport", "publishCompleted"]);
const BUS_RECEIVER = /(?:^b|B)us$/;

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

/** `if (<item>.from === <args>.ownerReportedId) continue;`, either side first, `<args>` the relay's parameter. */
function isOwnerSkip(statement, item, args) {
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
	const isCallersOwner = side => args !== undefined && isMemberOf(side, args, "ownerReportedId");
	return (
		(isItemFrom(test.left) && isCallersOwner(test.right)) || (isItemFrom(test.right) && isCallersOwner(test.left))
	);
}

/** Whether `loop` skips the owner before `send`: a top statement of its body, ending before the send starts. */
function skipsOwnerBefore(loop, send, args) {
	const item = loopVariable(loop);
	const body = loop.body.type === "BlockStatement" ? loop.body.body : [loop.body];
	return body.some(statement => endOf(statement) <= startOf(send) && isOwnerSkip(statement, item, args));
}

/** The terms of `node` joined by `operator` (`&&` or `||`), parentheses and TypeScript wrappers read through. */
function termsOf(node, operator) {
	const expression = unwrap(node);
	if (expression?.type === "LogicalExpression" && expression.operator === operator) {
		return [...termsOf(expression.left, operator), ...termsOf(expression.right, operator)];
	}
	return [expression];
}

/** Whether two expressions are written the same: names, members, literals, operators and calls. */
function sameExpression(a, b) {
	const x = unwrap(a);
	const y = unwrap(b);
	if (!x || !y || x.type !== y.type) return false;
	switch (x.type) {
		case "Identifier":
		case "PrivateIdentifier":
			return x.name === y.name;
		case "ThisExpression":
			return true;
		case "Literal":
			return x.raw === y.raw;
		case "MemberExpression":
			return (
				x.computed === y.computed && sameExpression(x.object, y.object) && sameExpression(x.property, y.property)
			);
		case "UnaryExpression":
			return x.operator === y.operator && sameExpression(x.argument, y.argument);
		case "BinaryExpression":
		case "LogicalExpression":
			return x.operator === y.operator && sameExpression(x.left, y.left) && sameExpression(x.right, y.right);
		case "CallExpression":
			return (
				sameExpression(x.callee, y.callee) &&
				x.arguments.length === y.arguments.length &&
				x.arguments.every((argument, i) => sameExpression(argument, y.arguments[i]))
			);
		default:
			return false;
	}
}

/** `undefined` or `void 0`. */
function isUndefined(node) {
	const expression = unwrap(node);
	return (
		(expression?.type === "Identifier" && expression.name === "undefined") ||
		(expression?.type === "UnaryExpression" && expression.operator === "void")
	);
}

/** Whether an identifier names a value here (not a member's or a key's name, nor a declaration's own name). */
function isReference(node) {
	const parent = node.parent;
	if (!parent) return true;
	if (parent.type === "MemberExpression") return parent.object === node || parent.computed;
	if (parent.type === "Property" || parent.type === "MethodDefinition" || parent.type === "PropertyDefinition") {
		return parent.value === node || parent.shorthand === true;
	}
	if (parent.type === "FunctionDeclaration" || parent.type === "FunctionExpression") return parent.id !== node;
	return !parent.type.startsWith("TS");
}

export default {
	meta: {
		type: "problem",
		docs: {
			description:
				"The wake monitor's one task job is bound by the owner rule and settled only with the owner's report, " +
				"and the one wake-turn relay skips the owner exactly where the owner's report has its own route.",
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
				"task/executor.ts sends to the IRC bus {{found}} time(s) (`.send(` on the bus, however it is reached); " +
				"it must send exactly once, in the wake-turn relay, which skips the owner.",
			relaySkips:
				"This send to the IRC bus is not in a loop that first skips the owner its caller names " +
				"(`if (source.from === args.ownerReportedId) continue;`, `args` the relay's first parameter): the " +
				"owner's report has its own route, and a relay to the owner reports the turn twice.",
			relayExported:
				"The wake-turn relay `{{relay}}` is exported: a caller in another file passes an owner this rule cannot " +
				"read against the monitor's routes. Keep it in task/executor.ts.",
			relayReference:
				"The wake-turn relay `{{relay}}` is used here other than as the callee of a call: every call must " +
				"pass `ownerReportedId` this rule can read against the owner's routes. Call it directly.",
			relayUncalled:
				"The wake-turn relay `{{relay}}` is called nowhere in task/executor.ts, so this rule reads no owner " +
				"it skips. Call it from the wake monitor, or move the rule with it.",
			relayOutside:
				"The wake-turn relay `{{relay}}` is called outside the wake monitor, where no owner route is read: " +
				"call it from `attachIrcWakeTurnMonitor`, after the owner's report has taken its route.",
			relayArgs:
				"This call of the wake-turn relay passes its first argument in a form this rule cannot read: an object " +
				"literal with no spread and exactly one `ownerReportedId`.",
			unresolved:
				"A `.send` on a receiver whose type this rule cannot read (`{{type}}`: a type of another file, `typeof`, " +
				"`import(…)` or `any`): it may be the IRC bus, so the file may send to it more than once. Declare the " +
				"receiver with a type this file shows (`IrcBus`, `IrcBusApi`, or one of the file that names it), or as " +
				"the class it is.",
			relayOwner:
				"`ownerReportedId` must read `<condition> ? <owner> : undefined`, with <owner> the owner the wake job " +
				"is registered with ({{owner}}) and the condition true where the owner's report takes its own route. " +
				"Anything else, `undefined` included, makes the relay message the owner whose report has its own " +
				"route, or skip it where it has none.",
			relayUncovered:
				"The owner's report takes its own route at line {{line}} (`{{route}}`) under `{{guard}}`, and no `&&` " +
				"term of that is a `||` term of this condition: there the relay would send the owner the report a " +
				"second time. Add the route's term to the condition.",
			relayNoRoute:
				"`{{term}}` is no `&&` term of the tests of any owner route: under it the relay skips the owner, but no " +
				"route may report to it. Take it out of the condition, or guard a route with it.",
		},
		schema: [],
	},
	create(context) {
		if (sourcePath(context) !== FILE) return {};
		const text = node => context.sourceCode?.getText?.(node) ?? "…";
		const buses = receiverTracker({ types: ["IrcBus", "IrcBusApi"], names: BUS_RECEIVER });
		/** each function: its node, its names bound to `ownerBinding()` and the names destructured from them */
		const frames = [{ node: undefined, bindings: new Set(), owners: new Set() }];
		const loops = [];
		/** each `if` being read, with the depth of the function it is in */
		const ifs = [];
		let monitor;
		let inMonitor = false;
		const registrations = [];
		const settles = [];
		/** the owner's routes in the monitor: each settle and route call, with the `&&` terms of the ifs around it */
		const routes = [];
		/** each `.send(` call or `.send` taken, with its receiver, loop and relay function */
		const sendSites = [];
		/** the member expressions that are a call's callee */
		const callees = new Set();
		/** each identifier read as a value, by name, with whether it is in the monitor */
		const references = new Map();

		const guardOf = node => {
			const depth = frames.length;
			return ifs
				.filter(
					entry =>
						entry.depth === depth &&
						startOf(entry.node.consequent) <= startOf(node) &&
						endOf(node) <= endOf(entry.node.consequent),
				)
				.flatMap(entry => termsOf(entry.node.test, "&&"));
		};
		const relayFunction = () => {
			for (let i = frames.length - 1; i >= 0; i--) {
				const node = frames[i].node;
				if (node?.type === "FunctionDeclaration" && node.id) return node;
			}
			return undefined;
		};
		const addSend = (node, receiver) => {
			sendSites.push({ node, receiver, loop: loops.at(-1), relay: relayFunction() });
		};

		const enterFunction = node => {
			frames.push({ node, bindings: new Set(), owners: new Set() });
			if (node.type === "FunctionDeclaration" && node.id?.name === MONITOR && !monitor) {
				monitor = node;
				inMonitor = true;
			}
		};
		const leaveFunction = node => {
			frames.pop();
			if (monitor && startOf(node) === startOf(monitor)) inMonitor = false;
		};

		const checkRelayCall = (call, owners) => {
			const object = unwrap(call.arguments[0]);
			const properties = object?.type === "ObjectExpression" ? object.properties : undefined;
			const owned = properties?.filter(
				property => property.type === "Property" && keyName(property) === "ownerReportedId",
			);
			if (!properties || properties.some(property => property.type !== "Property") || owned.length !== 1) {
				context.report({ node: call, messageId: "relayArgs" });
				return;
			}
			const property = owned[0];
			const value = unwrap(property.value);
			const isOwnerForm =
				value?.type === "ConditionalExpression" &&
				isUndefined(value.alternate) &&
				owners.some(owner => sameExpression(value.consequent, owner));
			if (!isOwnerForm) {
				const owner = owners.length > 0 ? `\`${owners.map(text).join("` or `")}\`` : "the wake job's `ownerId`";
				context.report({ node: property, messageId: "relayOwner", data: { owner } });
				return;
			}
			const terms = termsOf(value.test, "||");
			for (const route of routes) {
				if (route.guard.some(term => terms.some(other => sameExpression(term, other)))) continue;
				const data = {
					line: route.node.loc?.start.line ?? "?",
					route: text(route.node.callee),
					guard: route.guard.length > 0 ? route.guard.map(text).join(" && ") : "no test",
				};
				context.report({ node: property, messageId: "relayUncovered", data });
			}
			for (const term of terms) {
				if (routes.some(route => route.guard.some(other => sameExpression(term, other)))) continue;
				context.report({ node: property, messageId: "relayNoRoute", data: { term: text(term) } });
			}
		};

		const visitors = {
			VariableDeclarator(node) {
				const frame = frames.at(-1);
				if (node.id.type === "Identifier" && isOwnerRuleCall(node.init)) {
					frame.bindings.add(node.id.name);
					return;
				}
				const source = unwrap(node.init);
				if (node.id.type !== "ObjectPattern") return;
				for (const property of node.id.properties) {
					// `const { send } = bus` takes the send off the bus.
					if (property.type === "Property" && keyName(property) === "send" && node.init)
						addSend(property, node.init);
				}
				if (source?.type !== "Identifier") return;
				if (!frames.some(({ bindings }) => bindings.has(source.name))) return;
				for (const property of node.id.properties) {
					if (property.type !== "Property" || keyName(property) !== "ownerInstanceId") continue;
					const target = property.value.type === "AssignmentPattern" ? property.value.left : property.value;
					if (target.type === "Identifier") frame.owners.add(target.name);
				}
			},
			IfStatement(node) {
				ifs.push({ node, depth: frames.length });
			},
			"IfStatement:exit"() {
				ifs.pop();
			},
			Identifier(node) {
				if (!isReference(node)) return;
				if (!references.has(node.name)) references.set(node.name, []);
				references.get(node.name).push({ node, inMonitor });
			},
			MemberExpression(node) {
				if (!callees.has(node) && memberName(node) === "send") addSend(node, node.object);
			},
			CallExpression(node) {
				const callee = unwrap(node.callee);
				if (callee?.type === "MemberExpression") callees.add(callee);
				const called = calledMember(node);
				if (called?.name === "send") addSend(node, called.receiver);
				if (!inMonitor) return;
				const routeName = callee?.type === "Identifier" ? callee.name : called?.name;
				if (OWNER_ROUTES.has(routeName)) routes.push({ node, guard: guardOf(node) });
				if (isJobRegistration(node) && literalString(node.arguments[0]) === "task") {
					registrations.push({ node, frames: [...frames] });
				}
				if (called?.name === "settle" && isMemberOf(node.arguments[0], "wakeJob", "outcome")) {
					settles.push(node);
					routes.push({ node, guard: guardOf(node) });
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
				const sends = sendSites.filter(({ receiver }) => buses.holds(receiver));
				for (const { node, receiver } of sendSites) {
					const part = buses.unresolved(receiver);
					if (part) context.report({ node, messageId: "unresolved", data: { type: text(part) } });
				}
				if (sends.length !== 1) {
					context.report({ loc: FIRST_LINE, messageId: "sends", data: { found: sends.length } });
				}
				const relays = new Set();
				for (const { node, loop, relay } of sends) {
					const first = relay?.params[0];
					const args = first?.type === "Identifier" ? first.name : undefined;
					// The relay is the function whose loop skips the owner its caller names; a send that skips none is
					// reported, and its function is read as no relay.
					if (!loop || !skipsOwnerBefore(loop, node, args)) context.report({ node, messageId: "relaySkips" });
					else if (relay) relays.add(relay);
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
				const owners = [];
				for (const registration of registrations) {
					const options = registration.node.arguments[3];
					const ownerId = propertyOf(options, "ownerId");
					if (ownerId) owners.push(ownerId.value);
					const property = propertyOf(options, "ownerInstanceId");
					if (!property) {
						context.report({ node: options ?? registration.node, messageId: "unbound" });
						continue;
					}
					const bindings = new Set(registration.frames.flatMap(frame => [...frame.bindings]));
					const bound = new Set(registration.frames.flatMap(frame => [...frame.owners]));
					const value = unwrap(property.value);
					const object = memberName(value) === "ownerInstanceId" ? unwrap(value.object) : undefined;
					const fromOwnerRule =
						(value?.type === "Identifier" && bound.has(value.name)) ||
						(object?.type === "Identifier" && bindings.has(object.name)) ||
						(object !== undefined && isOwnerRuleCall(object));
					if (!fromOwnerRule) context.report({ node: property, messageId: "notOwnerRule" });
				}
				for (const relay of relays) {
					const data = { relay: relay.id.name };
					const parent = relay.parent?.type;
					if (parent === "ExportNamedDeclaration" || parent === "ExportDefaultDeclaration") {
						context.report({ node: relay.id, messageId: "relayExported", data });
					}
					let calls = 0;
					for (const { node, inMonitor: inside } of references.get(relay.id.name) ?? []) {
						if (node === relay.id) continue;
						const call = node.parent;
						if (call?.type !== "CallExpression" || unwrap(call.callee) !== node) {
							context.report({ node, messageId: "relayReference", data });
							continue;
						}
						calls++;
						if (!inside) context.report({ node: call, messageId: "relayOutside", data });
						else checkRelayCall(call, owners);
					}
					if (calls === 0) context.report({ node: relay.id, messageId: "relayUncalled", data });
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
		return mergeVisitors(buses.visitors, visitors);
	},
};
