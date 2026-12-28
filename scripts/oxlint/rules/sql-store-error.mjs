// omp/sql-store-error: every error the SQL session store authors is a StoreError, so none loses its message.
//
// `storeErrorFields` (packages/coding-agent/src/session/sql-session-storage.ts) decides an error's provenance by its
// type: a StoreError keeps its message on the store's warnings, and any other error is the driver's, whose message
// is dropped. So an error the store writes as a bare `Error` loses its message silently. This rule reports each
// error constructed or `super`-called with a message that starts `SqlSessionStorage:` whose class is not StoreError
// or a class of the same file that extends it, directly or through another such class. `AggregateError`'s message
// is its second argument.
//
// What it cannot see: a message held in a constant or starting with an interpolation (`${PREFIX}: ...`), and a
// subclass declared in another file. It is a net under the type rule, not a second decider.
const PREFIX = "SqlSessionStorage:";
const STORE_ERROR = "StoreError";

/** The text a message expression starts with, when the source says it: a string, a template's head, `"..." + x`. */
function leadingText(node) {
	switch (node?.type) {
		case "Literal":
			return typeof node.value === "string" ? node.value : undefined;
		case "TemplateLiteral":
			return node.quasis[0]?.value.cooked ?? node.quasis[0]?.value.raw;
		case "BinaryExpression":
			return node.operator === "+" ? leadingText(node.left) : undefined;
		case "TSAsExpression":
		case "TSSatisfiesExpression":
		case "TSNonNullExpression":
		case "ParenthesizedExpression":
			return leadingText(node.expression);
		default:
			return undefined;
	}
}

const isStoreMessage = node => leadingText(node)?.startsWith(PREFIX) === true;

export default {
	meta: {
		type: "problem",
		docs: {
			description:
				"An error authored with a `SqlSessionStorage:` message is a StoreError, so storeErrorFields keeps its message.",
		},
		messages: {
			notStoreError:
				"`{{name}}` authors a `SqlSessionStorage:` message but is no StoreError: storeErrorFields decides provenance by type and drops this message. Throw a StoreError, or a class of this file that extends it.",
		},
		schema: [],
	},
	create(context) {
		/** class name -> the name of the class it extends, for each class of the file with a named superclass */
		const parents = new Map();
		/** the enclosing classes, innermost last: { name, parent } */
		const classes = [];
		/** each authoring site: { node, name } where `name` is the class that must reach StoreError */
		const sites = [];

		const enterClass = node => {
			const parent = node.superClass?.type === "Identifier" ? node.superClass.name : undefined;
			const name = node.id?.name;
			if (name && parent) parents.set(name, parent);
			classes.push({ name: name ?? "(anonymous class)", parent });
		};
		const leaveClass = () => classes.pop();

		const reaches = (name, seen = new Set()) => {
			if (name === STORE_ERROR) return true;
			if (!parents.has(name) || seen.has(name)) return false;
			seen.add(name);
			return reaches(parents.get(name), seen);
		};

		return {
			ClassDeclaration: enterClass,
			"ClassDeclaration:exit": leaveClass,
			ClassExpression: enterClass,
			"ClassExpression:exit": leaveClass,
			NewExpression(node) {
				if (node.callee.type !== "Identifier") return;
				const name = node.callee.name;
				const message = name === "AggregateError" ? node.arguments[1] : node.arguments[0];
				if (isStoreMessage(message)) sites.push({ node, name });
			},
			CallExpression(node) {
				if (node.callee.type !== "Super" || !isStoreMessage(node.arguments[0])) return;
				const owner = classes.at(-1);
				sites.push({ node, name: owner?.name ?? "super", check: owner?.parent });
			},
			"Program:exit"() {
				for (const site of sites) {
					// A `super(...)` call authors through its class: it reaches StoreError when the class it extends does.
					const ok = "check" in site ? site.check !== undefined && reaches(site.check) : reaches(site.name);
					if (!ok) context.report({ node: site.node, messageId: "notStoreError", data: { name: site.name } });
				}
			},
		};
	},
};
