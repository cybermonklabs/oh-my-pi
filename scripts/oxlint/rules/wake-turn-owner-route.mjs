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
// - the file sends to the IRC bus exactly once, through the one sender the bus gives it. executor.ts holds the bus as
//   `IrcBusReads` (`ircBusReads()`, irc/bus.ts: the bus without `send`), so `check:types` stops a send through it, and
//   the rule reads syntax, not types: the file has no `.send` access at all (a call, a member taken, a destructured
//   `send`), and no reference to `IrcBus`, `IrcBusApi`, `RemoteIrcBus` or `createAgentHubRuntime`, the names that
//   reach the full bus. `wakeRelaySender` (irc/bus.ts) occurs once in the file's import, not renamed, and once more as
//   the initializer of `const sendToWaker = wakeRelaySender()` in the relay. Each send is a direct call
//   `sendToWaker(…)`, and any other reference to `sendToWaker` is reported. That one send is in the relay loop, after
//   the loop's `if (<source>.from === <args>.ownerReportedId) continue;`, where `<args>` is the first parameter of the
//   function declaration around the send: that function is the relay;
// - the relay owner: the relay is called only directly, only in the monitor, is not exported, and each call passes
//   `ownerReportedId: <condition> ? <owner> : undefined` in an object literal: `<owner>` is the `ownerId` the wake
//   job is registered with, and the condition holds exactly where the owner's report may take its own route. Each
//   owner route (the `.settle(wakeJob.outcome)`, and each `sendUnconfirmedOwnerReport(` or `.publishCompleted(` in
//   the monitor) runs under `if` tests, and one of their `&&` terms is a `||` term of the condition (so the relay
//   skips the owner wherever a route reports to it); each `||` term of the condition is an `&&` term of some route's
//   tests (so the relay skips the owner only where a route may report to it). `ownerReportedId: undefined`, a bare
//   `ownerId`, another owner, or a condition no route shares are each reported.
// In every other file of packages/coding-agent/src but irc/bus.ts, the name `wakeRelaySender` (an identifier, an
// import or export specifier, a property) is reported, and so is an `export *` from irc/bus: the sender is
// executor.ts's alone.
//
// What it cannot see: the outcome held under another name; a send through a full bus that another file's function
// returns (typed as a view, or not at all) or through reflection or a key built at run time (`bus[key](…)`); an owner
// route of another name than those three; a route guarded other than by an `if` around it (an early return before
// it); a name the relay's condition reads that is assigned again between the routes and the relay; and whether a
// route whose term the condition shares does report (its other terms, as `ownerReport`, may be false): the check
// reads terms, not values.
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
import { BUS_FILE, identifierUse, namesModule } from "../lib/writer-views.mjs";
import { repoPath } from "../repo-path.mjs";

const FILE = "task/executor.ts";
const MONITOR = "attachIrcWakeTurnMonitor";
const OWNER_RULE = "ownerBinding";
/** The calls of the monitor, besides `.settle(wakeJob.outcome)`, that report a turn to the owner on its own route. */
const OWNER_ROUTES = new Set(["sendUnconfirmedOwnerReport", "publishCompleted"]);
/** The names that reach the full bus, whose `send` the file must not hold. */
const FULL_BUS_NAMES = new Set(["IrcBus", "IrcBusApi", "RemoteIrcBus", "createAgentHubRuntime"]);
/** The bus's one sender (irc/bus.ts), and the name the relay binds it to. */
const SENDER_FACTORY = "wakeRelaySender";
const SENDER = "sendToWaker";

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
				"task/executor.ts sends to the IRC bus {{found}} time(s) (`sendToWaker(`, the sender `wakeRelaySender()` " +
				"gives); it must send exactly once, in the wake-turn relay, which skips the owner.",
			sendAccess:
				"`.send` in task/executor.ts: the file sends to the IRC bus only through `sendToWaker`, the one sender " +
				"`wakeRelaySender()` gives the relay. Hold the bus as `ircBusReads()`, which has no `send`.",
			fullBus:
				"`{{name}}` in task/executor.ts reaches the full IRC bus, whose `send` the relay's one sender stands " +
				"for. Read the bus through `ircBusReads()`, and send only through `sendToWaker`.",
			senderFactory:
				"`wakeRelaySender` occurs here beyond its import and the relay's `const sendToWaker = wakeRelaySender()`: " +
				"a second sender, or one held another way, sends to the IRC bus where no owner skip is read.",
			senderRenamed:
				"`wakeRelaySender` is imported or exported under another name: the rule reads the sender by its name. " +
				"Import it as `wakeRelaySender`.",
			senderReference:
				"`sendToWaker` is used here other than as the callee of a call: a sender handed on sends to the IRC bus " +
				"where no owner skip is read. Call it directly in the relay loop.",
			senderBinding:
				"The relay's sender must be bound once, as `const sendToWaker = wakeRelaySender()` in the relay that " +
				"calls it: {{what}}.",
			senderElsewhere:
				"`wakeRelaySender` outside task/executor.ts and irc/bus.ts: the bus's one sender is the wake relay's " +
				"alone, so a send through it elsewhere is a second send the owner rule does not read.",
			busExportAll:
				"`export *` from irc/bus re-exports the bus's one sender under this module's name. Export the names " +
				"this module needs one by one, without `wakeRelaySender`.",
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
		const file = repoPath(context);
		const source = sourcePath(context);
		if (source === undefined || file === BUS_FILE) return {};
		/** `export * from` irc/bus. */
		const exportAll = node => {
			if (namesModule(file, node.source?.value, BUS_FILE)) context.report({ node, messageId: "busExportAll" });
		};
		if (source !== FILE) {
			/** the starts of the sites reported, so an import's imported and local name report once */
			const reported = new Set();
			return {
				Identifier(node) {
					if (node.name !== SENDER_FACTORY) return;
					const parent = node.parent;
					const at = parent?.type === "ImportSpecifier" || parent?.type === "ExportSpecifier" ? parent : node;
					if (reported.has(startOf(at))) return;
					reported.add(startOf(at));
					context.report({ node: at, messageId: "senderElsewhere" });
				},
				Literal(node) {
					if (node.value === SENDER_FACTORY && node.parent?.type === "MemberExpression") {
						context.report({ node, messageId: "senderElsewhere" });
					}
				},
				ExportAllDeclaration: exportAll,
			};
		}
		const text = node => context.sourceCode?.getText?.(node) ?? "…";
		/** the starts of the full-bus names reported, so an import's imported and local name report once */
		const reportedNames = new Set();
		/** each `const sendToWaker = wakeRelaySender()`, with the relay function it is in */
		const bindings = [];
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
		const addSend = node => {
			sendSites.push({ node, loop: loops.at(-1), relay: relayFunction() });
		};
		/** Whether `node` (the factory's name) is the initializer call of a `const sendToWaker`. */
		const senderDeclarator = node => {
			const call = node.parent;
			if (call?.type !== "CallExpression" || call.callee !== node || call.arguments.length !== 0) return undefined;
			const declarator = call.parent;
			if (declarator?.type !== "VariableDeclarator" || declarator.init !== call) return undefined;
			if (declarator.id.type !== "Identifier" || declarator.id.name !== SENDER) return undefined;
			return declarator.parent?.type === "VariableDeclaration" && declarator.parent.kind === "const"
				? declarator
				: undefined;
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
					if (property.type === "Property" && keyName(property) === "send") {
						context.report({ node: property, messageId: "sendAccess" });
					}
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
			ExportAllDeclaration: exportAll,
			Identifier(node) {
				if (FULL_BUS_NAMES.has(node.name) && !reportedNames.has(startOf(node))) {
					reportedNames.add(startOf(node));
					context.report({ node, messageId: "fullBus", data: { name: node.name } });
				}
				if (node.name === SENDER_FACTORY) {
					const parent = node.parent;
					if (parent?.type === "ImportSpecifier") {
						// `import { wakeRelaySender as other }`: its imported name is read here, its local name nowhere.
						if (parent.local.name !== SENDER_FACTORY && !reportedNames.has(startOf(parent))) {
							reportedNames.add(startOf(parent));
							context.report({ node: parent, messageId: "senderRenamed" });
						}
					} else if (parent?.type === "ExportSpecifier") {
						context.report({ node, messageId: "senderFactory" });
					} else {
						const declarator = senderDeclarator(node);
						if (declarator && bindings.length === 0) bindings.push({ declarator, relay: relayFunction() });
						else context.report({ node, messageId: "senderFactory" });
					}
				}
				if (node.name === SENDER) {
					const parent = node.parent;
					if (parent?.type === "VariableDeclarator" && parent.id === node) {
						if (
							!(parent.init?.type === "CallExpression" && unwrap(parent.init.callee)?.name === SENDER_FACTORY)
						) {
							context.report({
								node,
								messageId: "senderBinding",
								data: { what: "this one is bound otherwise" },
							});
						}
					} else if (parent?.type === "CallExpression" && parent.callee === node) {
						addSend(parent);
					} else if (identifierUse(node) === "value") {
						context.report({ node, messageId: "senderReference" });
					}
				}
				if (!isReference(node)) return;
				if (!references.has(node.name)) references.set(node.name, []);
				references.get(node.name).push({ node, inMonitor });
			},
			MemberExpression(node) {
				if (memberName(node) === "send") context.report({ node, messageId: "sendAccess" });
			},
			CallExpression(node) {
				const callee = unwrap(node.callee);
				const called = calledMember(node);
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
				const sends = sendSites;
				if (bindings.length === 0) {
					context.report({ loc: FIRST_LINE, messageId: "senderBinding", data: { what: "the file binds none" } });
				}
				for (const { declarator, relay } of bindings) {
					if (sends.some(send => send.relay !== relay)) {
						context.report({
							node: declarator,
							messageId: "senderBinding",
							data: { what: "this binding is not in the relay that sends" },
						});
					}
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
		return visitors;
	},
};
