// omp/writer-type-casts: no type assertion in packages/coding-agent/src gives an expression a type that holds a
// writer, outside the casts LISTED_CASTS counts.
//
// Code outside session/session-manager.ts holds views: `SessionJournalView`, `AsyncJobManagerView`, `IrcBusReads`,
// types of the same object without its writers, so `check:types` stops a writer call through them. A cast
// (`x as T`, `<T>x`, `x as unknown as T`) is the one ordinary form that undoes that, so a cast is reported when its
// target type, read syntactically (the source's type is not read), contains:
// - a FULL_TYPES name (`SessionManager`, `AsyncJobManagerApi`, `AsyncJobManager`, `IrcBusApi`, `IrcBus`), at any depth:
//   alone, in a union, as a type argument (`Pick<SessionManager, "branch">`, `Promise<IrcBus>`), in a type literal;
// - a FULL_CARRIERS name: a type of src whose own declaration names a full type or a carrier (an interface's or type
//   alias's members at any depth; a class's public properties, its methods' return types, its public parameter
//   properties, the types it extends or implements), such as `AgentSessionConfig`. FULL_CARRIERS and FULL_PROPERTIES
//   are generated from src (scripts/oxlint/gen-writer-carriers.ts into lib/writer-carriers.mjs), and its `--check`
//   (test/oxlint/writer-carriers.test.ts) fails while they differ from src;
// - an indexed access whose index is a FULL_PROPERTIES name, a property a carrier declares with a full type
//   (`Config["sessionManager"]`);
// - a type query whose path holds a full type or a FULL_PROPERTIES name (`typeof session.sessionManager`);
// - a type literal that declares a method with a writer's name (`{ branch(id: string): void }`, `{ send(…): void }`),
//   or an interface or type alias of the same file that declares one, names a full type or a carrier, or extends one;
// - an indexed access by a writer's name on a full type or a carrier (`SessionManager["branch"]`).
// A `keyof` type holds names only and is not read. An indexed access by any other literal is read by its index alone.
// The writer names are those the views leave out: `SessionWrite`, `JobEnding` and the bus's `send`.
//
// What it cannot see: a cast to a type of another file that holds a writer by its shape alone and is no carrier (a
// type of another file is read by its name only); an indexed access by a property that a carrier declares with a
// carrier's type (`Inputs["live"]`); a type built by a mapped or conditional type from a view; and code with no
// static type (`any`) or reflection, which need no cast. Writers are found by name, so a method named `send` or
// `branch` of an unrelated type is found too: such a cast is counted in LISTED_CASTS with why.
import { FULL_CARRIERS, FULL_PROPERTIES } from "../lib/writer-carriers.mjs";
import {
	enclosingMember,
	FIRST_LINE,
	FULL_TYPES,
	MANAGER_FILE,
	SCOPE,
	WRITER_FIELDS,
	WRITER_NAMES,
} from "../lib/writer-views.mjs";
import { repoPath } from "../repo-path.mjs";

const RULE_FILE = "scripts/oxlint/rules/writer-type-casts.mjs";

/** The writer fields' names: a type query through one names the full type. */
const FIELD_NAMES = new Set(Object.values(WRITER_FIELDS).flatMap(entry => entry.fields));

/** The casts to a type that holds a writer, per file and member: how many, and why. */
const LISTED_CASTS = {
	"packages/coding-agent/src/irc/owner-report.ts": {
		sessionNameOf: {
			count: 1,
			why: "Adds two optional readers to the session's own view type (`typeof session.sessionManager`); it adds no writer.",
		},
	},
	"packages/coding-agent/src/launch/services.ts": {
		serviceState: {
			count: 1,
			why: "Reads the service state a ToolSession carries under a symbol key: ServiceSession is ToolSession with that key.",
		},
		hasLiveOwnedService: {
			count: 1,
			why: "Reads the service state a ToolSession carries under a symbol key: ServiceSession is ToolSession with that key.",
		},
	},
	"packages/coding-agent/src/task/executor.ts": {
		runSubprocessOnThisThread: {
			count: 1,
			why: "Passes the settings alone to `resolveEvalBackends`, which reads only them.",
		},
	},
	"packages/coding-agent/src/tools/browser/downloads.ts": {
		"DownloadManager.#savedPath": {
			count: 1,
			why: "Puppeteer's CDP session `send`, not the bus's: the relay-private method has no protocol type.",
		},
	},
	"packages/coding-agent/src/tools/browser/launch.ts": {
		resolvePageClient: {
			count: 1,
			why: "Puppeteer's CDP client `send`, not the bus's: the page's client is private to Puppeteer.",
		},
	},
	"packages/coding-agent/src/tools/browser/tab-supervisor.ts": {
		runInTabWithSnapshot: {
			count: 1,
			why: "A placeholder session for a run that has none; it holds no job manager.",
		},
		releaseTabInner: {
			count: 1,
			why: "The tab worker's message `send`, not the bus's: the cast reads the worker's exit mark.",
		},
		attachTabWorker: {
			count: 1,
			why: "The tab worker's message `send`, not the bus's: the cast sets the worker's exit mark.",
		},
	},
	"packages/coding-agent/src/tools/browser/tab-worker.ts": {
		"WorkerCore.#claimRelayTarget": {
			count: 1,
			why: "Puppeteer's CDP session `send`, not the bus's: the relay-private method has no protocol type.",
		},
	},
	"packages/coding-agent/src/tools/index.ts": {
		createTools: { count: 1, why: "Types a tool factory taken from a table by name; it gets the same ToolSession." },
	},
	"packages/coding-agent/src/tools/read.ts": {
		appendRepeatReadHint: {
			count: 1,
			why: "Reads the repeat-read tracker a ToolSession carries under a symbol key.",
		},
		"ReadTool.#executeSpeculativeRead": {
			count: 1,
			why: "A speculative read's session inherits the read tool's own ToolSession.",
		},
	},
};

/** The keys of a node that are no child of it. */
const NOT_CHILDREN = new Set(["parent", "range", "loc", "start", "end"]);

/** The child nodes of `node`. */
function* childrenOf(node) {
	for (const [key, value] of Object.entries(node)) {
		if (NOT_CHILDREN.has(key) || !value || typeof value !== "object") continue;
		if (Array.isArray(value)) {
			for (const item of value) if (item && typeof item.type === "string") yield item;
		} else if (typeof value.type === "string") yield value;
	}
}

/** Whether a type member is a method: a method signature, or a property whose type is a function type. */
function isMethod(member) {
	if (member.type === "TSMethodSignature") return true;
	return bare(member.typeAnnotation?.typeAnnotation)?.type === "TSFunctionType";
}

/** A type with its parentheses removed. */
function bare(type) {
	let node = type;
	while (node?.type === "TSParenthesizedType") node = node.typeAnnotation;
	return node;
}

/** The last name of a type name: `c` of `a.b.c`. */
function lastName(name) {
	if (name?.type === "Identifier") return name.name;
	if (name?.type === "TSQualifiedName") return lastName(name.right);
	return undefined;
}

/** Each name a type query's path holds: `a`, `b` and `c` of `typeof a.b.c`. */
function pathNames(name) {
	if (!name) return [];
	if (name.type === "Identifier") return [name.name];
	if (name.type === "PrivateIdentifier") return [`#${name.name}`];
	if (name.type === "TSQualifiedName" || name.type === "MemberExpression") {
		return [...pathNames(name.left ?? name.object), ...pathNames(name.right ?? name.property)];
	}
	if (name.type === "TSImportType") return pathNames(name.qualifier);
	return [];
}

/** A type member's key name. */
function memberName(member) {
	const key = member.key;
	if (!key || member.computed) return key?.type === "Literal" ? String(key.value) : undefined;
	if (key.type === "Identifier") return key.name;
	if (key.type === "Literal") return String(key.value);
	return undefined;
}

/** The literal an indexed access's index spells, or undefined. */
function indexLiteral(index) {
	if (index?.type === "TSLiteralType" && typeof index.literal?.value === "string") return index.literal.value;
	return undefined;
}

export default {
	meta: {
		type: "problem",
		docs: {
			description: "No type assertion gives an expression a type that holds a writer the views leave out.",
		},
		messages: {
			cast:
				"This cast in {{member}} gives the expression a type that holds a writer ({{why}}): the view it may come " +
				"from leaves the writer out, and a cast undoes that where no rule reads it. Keep the view's type, or " +
				`count the cast in LISTED_CASTS in ${RULE_FILE} with why.`,
			more:
				"A cast to a type that holds a writer ({{why}}) in {{member}}, beyond the {{expected}} LISTED_CASTS counts " +
				`there in ${RULE_FILE}.`,
			fewer: `LISTED_CASTS counts {{expected}} cast(s) in {{member}}, which holds {{found}}. Update ${RULE_FILE}.`,
		},
		schema: [],
	},
	create(context) {
		const file = repoPath(context);
		if (!file.startsWith(SCOPE) || file === MANAGER_FILE) return {};
		/** The file's interfaces and type aliases, by name. */
		const declarations = new Map();
		const casts = [];
		/**
		 * Why a type holds a writer, or undefined. `seen` keeps a declaration of the file from being read twice. A
		 * `keyof` type holds only names, so it is not read; an indexed access is read by its index alone when the
		 * index is a literal, so `Carrier["name"]` holds a writer only when `name` is a FULL_PROPERTIES name, or a
		 * writer's name on a full type or a carrier.
		 */
		const writerIn = (node, seen) => {
			if (!node || typeof node.type !== "string") return undefined;
			switch (node.type) {
				case "TSTypeOperator":
					if (node.operator === "keyof") return undefined;
					break;
				case "TSTypeReference":
				case "TSInterfaceHeritage":
				case "TSClassImplements":
				case "TSExpressionWithTypeArguments": {
					const name = lastName(node.typeName ?? node.expression);
					if (name === undefined) break;
					if (FULL_TYPES.has(name)) return `\`${name}\``;
					if (FULL_CARRIERS.has(name)) return `\`${name}\`, which holds a full type`;
					const declaration = declarations.get(name);
					if (declaration && !seen.has(name)) {
						seen.add(name);
						const inner = writerIn(declaration, seen);
						if (inner !== undefined) return `\`${name}\`: ${inner}`;
					}
					break;
				}
				case "TSImportType": {
					const name = lastName(node.qualifier);
					if (name !== undefined && (FULL_TYPES.has(name) || FULL_CARRIERS.has(name))) return `\`${name}\``;
					break;
				}
				case "TSPropertySignature":
				case "TSMethodSignature": {
					const name = memberName(node);
					if (name !== undefined && WRITER_NAMES.has(name) && isMethod(node)) return `a method \`${name}\``;
					break;
				}
				case "TSIndexedAccessType": {
					const name = indexLiteral(bare(node.indexType));
					if (name === undefined) break;
					if (FULL_PROPERTIES.has(name)) return `\`[${JSON.stringify(name)}]\``;
					if (WRITER_NAMES.has(name)) {
						const inner = writerIn(node.objectType, seen);
						if (inner !== undefined) return `\`[${JSON.stringify(name)}]\` of ${inner}`;
					}
					return undefined;
				}
				case "TSTypeQuery": {
					const names = pathNames(node.exprName);
					const name = names.find(
						candidate =>
							FULL_TYPES.has(candidate) || FULL_PROPERTIES.has(candidate) || FIELD_NAMES.has(candidate),
					);
					if (name !== undefined) return `\`typeof\` through \`${name}\``;
					break;
				}
			}
			for (const child of childrenOf(node)) {
				const inner = writerIn(child, seen);
				if (inner !== undefined) return inner;
			}
			return undefined;
		};

		const declare = node => {
			if (node.id?.type === "Identifier" && !declarations.has(node.id.name)) declarations.set(node.id.name, node);
		};
		const cast = node => {
			casts.push(node);
		};
		return {
			TSInterfaceDeclaration: declare,
			TSTypeAliasDeclaration: declare,
			TSAsExpression: cast,
			TSTypeAssertion: cast,
			"Program:exit"() {
				const byMember = new Map();
				for (const node of casts) {
					const why = writerIn(node.typeAnnotation, new Set());
					if (why === undefined) continue;
					const member = enclosingMember(node);
					if (!byMember.has(member)) byMember.set(member, []);
					byMember.get(member).push({ node, why });
				}
				const listed = LISTED_CASTS[file] ?? {};
				for (const [member, found] of byMember) {
					const expected = listed[member]?.count ?? 0;
					for (const { node, why } of found.slice(expected)) {
						if (expected === 0) context.report({ node, messageId: "cast", data: { why, member } });
						else context.report({ node, messageId: "more", data: { why, member, expected } });
					}
				}
				for (const [member, entry] of Object.entries(listed)) {
					const found = byMember.get(member)?.length ?? 0;
					if (found < entry.count) {
						context.report({
							loc: FIRST_LINE,
							messageId: "fewer",
							data: { member, expected: entry.count, found },
						});
					}
				}
			},
		};
	},
};
