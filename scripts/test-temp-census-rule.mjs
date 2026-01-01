// The oxlint JS plugin `census` with its one rule, `census/temp-census`, which scripts/test-temp-census.ts runs
// (through scripts/test-temp-census.oxlintrc.json) to write scripts/test-temp-census.txt. It is not a lint rule
// for `oxlint .`: it reports every site in a file that names a path under the system's temporary directory or
// the home directory, an mkdtemp prefix included, so the census counts what it read as well as what it found.
// Each report's message starts with the site's kind (`literal-temp: ...`); the script counts the kinds.
//
// Plain ESM with no imports, because oxlint runs a plugin in the runtime that starts its launcher (bun here).
const TEMP_ENV = new Set(["TMPDIR", "TMP", "TEMP"]);
const HOME_ENV = new Set([
	"HOME",
	"USERPROFILE",
	"XDG_CACHE_HOME",
	"XDG_CONFIG_HOME",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
	"XDG_RUNTIME_DIR",
]);
const TEMP_LITERAL = /^(\/tmp|\/var\/tmp|\/dev\/shm|\/private\/tmp|\/private\/var\/tmp)(\/|$)/;
const HOME_LITERAL = /^(~|\$HOME|\$\{HOME\})(\/|$)/;
const PATH_FNS = new Set(["join", "resolve", "normalize", "format"]);
const OWNING_FNS = new Set(["mkdtemp", "mkdtempSync"]);
const SAVED_NAME = /^(orig|original|saved|prev|previous|old|prior)/i;

function propName(node) {
	if (!node) return undefined;
	if (node.type === "Identifier") return node.name;
	if (node.type === "Literal" && typeof node.value === "string") return node.value;
	if (node.type === "TemplateLiteral" && node.expressions.length === 0) return node.quasis[0].value.cooked;
	return undefined;
}

function calleeName(call) {
	const callee = call.callee;
	if (callee.type === "Identifier") return callee.name;
	if (callee.type === "MemberExpression") return propName(callee.property);
	return undefined;
}

/** The variable name of `process.env.X`, `Bun.env.X` or `process.env["X"]`. */
function envKey(node) {
	if (node.type !== "MemberExpression") return undefined;
	const object = node.object;
	if (object.type !== "MemberExpression") return undefined;
	if (propName(object.property) !== "env") return undefined;
	const base = object.object;
	if (base.type !== "Identifier" || (base.name !== "process" && base.name !== "Bun")) return undefined;
	return propName(node.property);
}

/** "temp" for `tmpdir()` or a TMPDIR/TMP/TEMP read, "home" for `homedir()` or a HOME/XDG_* read. */
function rootKind(node) {
	if (node.type === "CallExpression" && node.arguments.length === 0) {
		const name = calleeName(node);
		if (name === "tmpdir") return "temp";
		if (name === "homedir") return "home";
	}
	const key = envKey(node);
	if (key && TEMP_ENV.has(key)) return "temp";
	if (key && HOME_ENV.has(key)) return "home";
	return undefined;
}

/** An expression that builds a path from its parts: a template, `+`, `??`, or path.join/resolve/... */
function isPathBuilder(node) {
	if (node.type === "TemplateLiteral") return true;
	if (node.type === "BinaryExpression" && node.operator === "+") return true;
	if (node.type === "LogicalExpression" && node.operator === "??") return true;
	if (node.type === "CallExpression" && PATH_FNS.has(calleeName(node) ?? "")) return true;
	return false;
}

/** A string the source spells out in full: a literal, or a template or `+` of literals. */
function isStatic(node) {
	if (node.type === "Literal") return typeof node.value === "string";
	if (node.type === "TemplateLiteral") return node.expressions.every(isStatic);
	if (node.type === "BinaryExpression" && node.operator === "+") return isStatic(node.left) && isStatic(node.right);
	return false;
}

const rule = {
	meta: { type: "problem", docs: { description: "census of the sites that name a temporary or home path" } },
	create(context) {
		const report = (node, message) => context.report({ node, message });

		function classifyRoot(node) {
			const kind = rootKind(node);
			if (!kind) return;
			const parent = node.parent;
			// An assignment to the variable or its deletion is not a use of the path.
			if (parent?.type === "AssignmentExpression" && parent.left === node) return;
			if (parent?.type === "UnaryExpression" && parent.operator === "delete") return;
			// Climb the expression that builds a path from this root; a part that is neither a literal nor
			// another root makes the path dynamic.
			let top = node;
			let dynamic = false;
			let joined = false;
			while (top.parent && isPathBuilder(top.parent)) {
				const builder = top.parent;
				joined = true;
				const others =
					builder.type === "CallExpression"
						? builder.arguments.filter(arg => arg !== top)
						: builder.type === "TemplateLiteral"
							? builder.expressions.filter(expr => expr !== top)
							: [builder.left === top ? builder.right : builder.left];
				if (others.some(other => !isStatic(other) && !rootKind(other))) dynamic = true;
				top = builder;
			}
			const owner = top.parent;
			if (
				owner?.type === "CallExpression" &&
				owner.arguments[0] === top &&
				OWNING_FNS.has(calleeName(owner) ?? "")
			) {
				report(node, `owned-${kind}: mkdtemp prefix`);
				return;
			}
			if (!joined) {
				const declarator = parent?.type === "VariableDeclarator" && parent.init === node ? parent : undefined;
				if (declarator && SAVED_NAME.test(declarator.id?.name ?? "")) {
					report(node, `restore-${kind}: saved for restore`);
					return;
				}
				report(node, `bare-${kind}: ${context.sourceCode.getText(node)} in ${parent?.type}`);
				return;
			}
			report(node, `${dynamic ? "dynamic" : "fixed"}-${kind}: ${context.sourceCode.getText(top).slice(0, 120)}`);
		}

		return {
			CallExpression: classifyRoot,
			MemberExpression: classifyRoot,
			Literal(node) {
				if (typeof node.value !== "string") return;
				if (TEMP_LITERAL.test(node.value)) report(node, `literal-temp: ${JSON.stringify(node.value)}`);
				else if (HOME_LITERAL.test(node.value)) report(node, `literal-home: ${JSON.stringify(node.value)}`);
			},
			TemplateLiteral(node) {
				const head = node.quasis[0].value.cooked ?? "";
				if (TEMP_LITERAL.test(head)) report(node, `literal-temp: template ${JSON.stringify(head)}`);
				else if (HOME_LITERAL.test(head)) report(node, `literal-home: template ${JSON.stringify(head)}`);
			},
		};
	},
};

export default { meta: { name: "census" }, rules: { "temp-census": rule } };
