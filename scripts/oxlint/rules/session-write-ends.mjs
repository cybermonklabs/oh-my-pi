// omp/session-write-ends: a session manager's writes are ended only where ENDS lists it, with why.
//
// `releaseRetainedEntries` clears the transcript a session manager holds in memory and seals its writer; `seal` seals
// it alone. After either, every write of that manager is a dropped no-op, so a call on the manager of a live session
// loses every later entry of that session without an error. The session's view (`SessionJournalView`) has neither,
// so `check:types` stops a call through it; this rule holds where the full manager ends its writes. In
// packages/coding-agent/src outside session-manager.ts it reads:
// - each `releaseRetainedEntries` member, called, or taken by a read, a declared destructuring (`const {
//   releaseRetainedEntries } = manager`) or an assigned one (`({ releaseRetainedEntries: release } = manager)`), on
//   any receiver: only the session manager declares it;
// - each `seal` member, called, taken or destructured, on a receiver that holds the full manager: a name or property
//   declared with a type that names `SessionManager` (`clone: SessionManager | undefined`, `readonly #journal:
//   SessionManager`), or given one, as lib/receivers.mjs reads it; a writer field of WRITER_FIELDS (`this.#journal`);
//   a receiver named as a session manager (MANAGER_RECEIVER of lib/writer-views.mjs); or a name that takes one of
//   those (`managerAliasTracker` of the same file: `const mgr = manager; mgr.seal()`). Other classes declare a `seal`
//   of their own (the TUI's components, the collab guest's handle), so a `seal` on another receiver is theirs.
// Each such member of the file must be in a member ENDS lists for it, at most the count listed, and each listed count
// must still be there.
//
// What it cannot see: a `seal` on a receiver whose type the file cannot show (a type imported under another name
// that is no `SessionManager`, an untyped callback parameter, an element of a collection); either member reached by
// reflection or through a key built at run time; and whether the manager a listed member ends is a live session's.
import { keyName, mergeVisitors, unwrap } from "../lib/class-members.mjs";
import { receiverTracker } from "../lib/receivers.mjs";
import {
	enclosingMember,
	FIRST_LINE,
	MANAGER_FILE,
	MANAGER_RECEIVER,
	managerAliasTracker,
	ownField,
	SCOPE,
	writerFieldsOf,
} from "../lib/writer-views.mjs";
import { repoPath } from "../repo-path.mjs";

const RULE_FILE = "scripts/oxlint/rules/session-write-ends.mjs";

/** Per file, per member: how many of each ending it holds, with why the manager it ends is no live session's. */
const ENDS = {
	"packages/coding-agent/src/session/agent-session.ts": {
		"AgentSession.#doDispose": {
			seal: 1,
			why: "Disposal: the session ends, and its writer is sealed before the final close through `#journal`.",
		},
		"AgentSession.#releaseRetainedSessionMemory": {
			releaseRetainedEntries: 1,
			why: "Disposal: after the terminal flush, the ended session drops the transcript it held through `#journal`.",
		},
	},
	"packages/coding-agent/src/session/session-transfer.ts": {
		placeSession: {
			releaseRetainedEntries: 1,
			why:
				"The manager the unpack opened, which no session holds: the unpack failed, so the writes a store refused " +
				"are dropped with the files it removes.",
		},
		forkIfMovedAway: {
			releaseRetainedEntries: 1,
			why:
				"The fork the resume made, which no session holds yet: the resume failed, so the fork's refused writes are " +
				"dropped and nothing writes it later.",
		},
	},
	"packages/coding-agent/src/modes/controllers/tan-command-controller.ts": {
		removeCloneSession: {
			seal: 1,
			why: "The clone of a failed /tan dispatch, which no session holds: sealed, closed and removed.",
		},
	},
};

const ENDINGS = new Set(["releaseRetainedEntries", "seal"]);

export default {
	meta: {
		type: "problem",
		docs: {
			description:
				"A session manager's writes are ended (`releaseRetainedEntries`, `seal`) only in the members ENDS lists, " +
				"each on a manager no live session holds.",
		},
		messages: {
			unlisted:
				"`{{name}}` in {{member}} ends a full session manager's writes: every later write of that manager is a " +
				"dropped no-op, which on a live session's manager loses its entries without an error. End only a manager " +
				`no live session holds, and add the member to ENDS in ${RULE_FILE} with why.`,
			more:
				"`{{name}}` in {{member}} is an ending beyond the {{expected}} ENDS counts there in " +
				`${RULE_FILE}. End only a manager no live session holds, and raise the count with why.`,
			fewer:
				"ENDS counts {{expected}} `{{name}}` in {{member}}, which holds {{found}}. Update the count in " +
				`${RULE_FILE}.`,
		},
		schema: [],
	},
	create(context) {
		const file = repoPath(context);
		if (!file.startsWith(SCOPE) || file === MANAGER_FILE) return {};
		const fields = writerFieldsOf(file);
		const managers = receiverTracker({ types: ["SessionManager"], names: MANAGER_RECEIVER });
		/** The file's names that take a manager: an ending on one of them is the manager's too. */
		const aliases = managerAliasTracker();
		/** each ending read: its node, name and receiver */
		const candidates = [];
		/** `{ releaseRetainedEntries } = manager`, declared or assigned: the ending taken off its receiver. */
		const destructured = (pattern, value) => {
			if (pattern?.type !== "ObjectPattern" || !value) return;
			for (const property of pattern.properties) {
				const name = property.type === "Property" ? keyName(property.key, property.computed) : undefined;
				if (ENDINGS.has(name)) candidates.push({ node: property, name, receiver: unwrap(value) });
			}
		};
		return mergeVisitors(managers.visitors, aliases.visitors, {
			MemberExpression(node) {
				const name = keyName(node.property, node.computed);
				if (ENDINGS.has(name)) candidates.push({ node, name, receiver: unwrap(node.object) });
			},
			VariableDeclarator(node) {
				destructured(node.id, node.init);
			},
			AssignmentExpression(node) {
				// `({ releaseRetainedEntries: release } = manager)`: the same taking as the declared form.
				if (node.operator === "=") destructured(node.left, node.right);
			},
			"Program:exit"() {
				const byKey = new Map();
				for (const { node, name, receiver } of candidates) {
					const full =
						name === "releaseRetainedEntries" ||
						ownField(receiver, fields) !== undefined ||
						aliases.holds(receiver) ||
						managers.holds(receiver);
					if (!full) continue;
					const member = enclosingMember(node);
					const key = `${member}\u0000${name}`;
					if (!byKey.has(key)) byKey.set(key, { member, name, nodes: [] });
					byKey.get(key).nodes.push(node);
				}
				const listed = ENDS[file] ?? {};
				for (const { member, name, nodes } of byKey.values()) {
					const expected = listed[member]?.[name] ?? 0;
					for (const node of nodes.slice(expected)) {
						const messageId = expected === 0 ? "unlisted" : "more";
						context.report({ node, messageId, data: { name, member, expected } });
					}
				}
				for (const [member, counts] of Object.entries(listed)) {
					for (const name of ENDINGS) {
						const expected = counts[name] ?? 0;
						const found = byKey.get(`${member}\u0000${name}`)?.nodes.length ?? 0;
						if (found < expected) {
							context.report({ loc: FIRST_LINE, messageId: "fewer", data: { name, member, expected, found } });
						}
					}
				}
			},
		});
	},
};
