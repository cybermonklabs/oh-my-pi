// omp/owner-report-publish-sites: an owner's report reaches the conversation that asked for it, never another
// conversation as its task result.
//
// A wake turn's report is published as a completed job (`.publishCompleted(`) bound to the asking conversation by
// its `ownerInstanceId`, or it goes by IRC marked as a message that asks nothing (`wakeRelay: true`), so that the
// recipient's turn does not answer it. In packages/coding-agent/src this rule holds:
// - every `.publishCompleted(` call passes `ownerInstanceId` in its options object, except a wire forwarder whose
//   arguments are exactly `(type, label, result, options)`: it passes its caller's options on;
// - the files with such calls, and how many each holds, are exactly PUBLISH_SITES below;
// - an object literal sets `wakeRelay: true` only in the files of WAKE_RELAY_SENDERS, and each of them still does.
//   An object that copies the flag of a message it received (`msg.wakeRelay ? { wakeRelay: true } : {}`) sets no
//   flag of its own.
// What it cannot see: a flag set from a variable, and a listed file that is deleted (task/executor.ts imports the
// owner report's send from irc/owner-report.ts, so the type check fails first).
import {
	calledMember,
	FIRST_LINE,
	keyName,
	memberName,
	propertyOf,
	reportCensus,
	sourcePath,
	startOf,
	unwrap,
} from "../lib/call-sites.mjs";

/** The files that publish a completed job, with how many calls each holds and what each publishes. */
const PUBLISH_SITES = {
	"task/executor.ts": {
		sites: 1,
		why: "the wake monitor's report of a message result, bound by the owner rule, when no wake job carries it",
	},
};

/** The files that send a wake relay, with why. */
const WAKE_RELAY_SENDERS = {
	"task/executor.ts": "the wake-turn relay answers the peer that woke the agent, and asks nothing back",
	"irc/owner-report.ts": "the owner report by IRC asks nothing, so the owner's turn does not answer it",
};

const FORWARDED = ["type", "label", "result", "options"];

/** `(type, label, result, options)`: a forwarder that passes its caller's arguments on unchanged. */
function isForwarder(call) {
	return (
		call.arguments.length === FORWARDED.length &&
		call.arguments.every((argument, i) => argument.type === "Identifier" && argument.name === FORWARDED[i])
	);
}

/** `x.wakeRelay`, or `x.wakeRelay === true`: a test that reads a received message's flag. */
function readsWakeRelay(test) {
	const expression = unwrap(test);
	if (memberName(expression) === "wakeRelay") return true;
	return (
		expression?.type === "BinaryExpression" &&
		(expression.operator === "===" || expression.operator === "==") &&
		(memberName(expression.left) === "wakeRelay" || memberName(expression.right) === "wakeRelay")
	);
}

const RULE_FILE = "scripts/oxlint/rules/owner-report-publish-sites.mjs";

export default {
	meta: {
		type: "problem",
		docs: {
			description:
				"Every published owner report names the conversation it is for, and only the listed files publish one " +
				"or send a wake relay.",
		},
		messages: {
			unbound:
				"This `.publishCompleted(` call passes no `ownerInstanceId` in its options object: a published report " +
				"must name the conversation it is for. Pass the owner rule's binding inline, or forward the caller's " +
				"arguments unchanged as `(type, label, result, options)`.",
			unlisted:
				"`.publishCompleted(` in a file that may not publish an owner's report: the wake monitor in " +
				"task/executor.ts publishes it, bound by the owner rule. Publish through it, or add this file to " +
				`PUBLISH_SITES in ${RULE_FILE} with why its report reaches the conversation that asked.`,
			more:
				"`.publishCompleted(` beyond the {{expected}} call(s) PUBLISH_SITES lists for this file in " +
				`${RULE_FILE}. Bind the new call to its conversation and update the list with why.`,
			fewer:
				`This file holds {{found}} \`.publishCompleted(\` call(s); PUBLISH_SITES in ${RULE_FILE} lists ` +
				"{{expected}}. Update the list to the calls the file holds.",
			relay:
				"`wakeRelay: true` in a file that may not send a wake relay: a wake relay asks nothing, so the " +
				"recipient's turn does not answer it. Send through task/executor.ts or irc/owner-report.ts, or add " +
				`this file to WAKE_RELAY_SENDERS in ${RULE_FILE} with why.`,
			staleRelay:
				`WAKE_RELAY_SENDERS in ${RULE_FILE} lists this file, but it sets no \`wakeRelay: true\`. Remove it from ` +
				"the list, or restore its relay.",
		},
		schema: [],
	},
	create(context) {
		const file = sourcePath(context);
		if (file === undefined) return {};
		const publishes = [];
		/** each `wakeRelay: true` property, with the start of its object literal */
		const relays = [];
		/** the starts of the object literals that copy a received message's flag */
		const copied = new Set();
		return {
			CallExpression(node) {
				if (calledMember(node)?.name !== "publishCompleted" || isForwarder(node)) return;
				publishes.push(node);
				if (!propertyOf(node.arguments[3], "ownerInstanceId")) {
					context.report({ node: node.arguments[3] ?? node, messageId: "unbound" });
				}
			},
			ObjectExpression(node) {
				for (const property of node.properties) {
					if (property.type !== "Property" || keyName(property) !== "wakeRelay") continue;
					const value = unwrap(property.value);
					if (value?.type === "Literal" && value.value === true) relays.push({ property, object: node });
				}
			},
			ConditionalExpression(node) {
				const copy = unwrap(node.consequent);
				if (copy?.type === "ObjectExpression" && readsWakeRelay(node.test)) copied.add(startOf(copy));
			},
			"Program:exit"() {
				reportCensus(context, publishes, PUBLISH_SITES[file]?.sites ?? 0, {
					unlisted: "unlisted",
					more: "more",
					fewer: "fewer",
				});
				const own = relays.filter(({ object }) => !copied.has(startOf(object)));
				if (file in WAKE_RELAY_SENDERS) {
					if (own.length === 0) context.report({ loc: FIRST_LINE, messageId: "staleRelay" });
				} else {
					for (const { property } of own) context.report({ node: property, messageId: "relay" });
				}
			},
		};
	},
};
