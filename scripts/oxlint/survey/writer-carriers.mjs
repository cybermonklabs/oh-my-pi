// The survey that scripts/oxlint/gen-writer-carriers.ts runs to make the carrier table of omp/writer-type-casts
// (scripts/oxlint/lib/writer-carriers.mjs). It is an oxlint JS plugin of its own, `survey`, with one rule,
// `survey/carriers`, and it checks nothing: it reports one finding per interface, type alias and class of a file, whose
// message is the JSON of a `Declaration` (below). The generator reads those findings and computes the table.
//
// A `Declaration`:
// - `kind`: "interface", "alias", "class", or "keys";
// - `name`: the declared name;
// - `refs`: the type names its declaration names (an interface's or type alias's members at any depth, a class's
//   public properties, its methods' return types, its public parameter properties, the types it extends or
//   implements). A `Pick<T, K>` or `Omit<T, K>` is recorded as the JSON of `{ kind, name, keys }` instead of `T`, with
//   each key literal and `@Name` for a key given by a type name; `typeof x` as "typeof x";
// - `props`: per member with a name, `{ name, refs }`, the type names of that member alone;
// - `keys` (kind "keys", one per type alias): the alias's key literals and `@Name` references when it is a union of
//   those alone, else null. The generator reads `Omit<SessionManager, SessionWrite>` through it.
//
// Plain ESM with no import, as the `omp` plugin: oxlint runs it in whatever runtime starts its launcher.

const NOT_CHILDREN = new Set(["parent", "range", "loc", "start", "end"]);

/** Every node under `node`, `node` included, in source order. */
function* nodesOf(node) {
	if (!node || typeof node.type !== "string") return;
	yield node;
	for (const [key, value] of Object.entries(node)) {
		if (NOT_CHILDREN.has(key) || !value || typeof value !== "object") continue;
		if (Array.isArray(value)) for (const item of value) yield* nodesOf(item);
		else yield* nodesOf(value);
	}
}

/** The last segment of a type name: `X` of `X`, `Z` of `X.Y.Z`. */
function lastName(node) {
	if (node?.type === "Identifier") return node.name;
	if (node?.type === "TSQualifiedName") return lastName(node.right);
	return undefined;
}

/** A type argument list's members. */
const typeArguments = node => node.typeArguments?.params ?? node.typeParameters?.params ?? [];

/** The key literals of `node` and `@Name` for each type name in it. */
function keysOf(node) {
	const keys = [];
	for (const key of nodesOf(node)) {
		if (key.type === "TSLiteralType" && typeof key.literal?.value === "string") keys.push(key.literal.value);
		else if (key.type === "TSTypeReference") keys.push(`@${lastName(key.typeName)}`);
	}
	return keys;
}

/** `Pick<T, K>` or `Omit<T, K>` (a type reference, or a heritage clause): `{ kind, name, keys }`, else undefined. */
function pickOf(node) {
	const heritage =
		node.type === "TSInterfaceHeritage" ||
		node.type === "TSExpressionWithTypeArguments" ||
		node.type === "TSClassImplements";
	if (node.type !== "TSTypeReference" && !heritage) return undefined;
	const outer = heritage
		? node.expression?.type === "Identifier"
			? node.expression.name
			: undefined
		: lastName(node.typeName);
	if (outer !== "Pick" && outer !== "Omit") return undefined;
	const args = typeArguments(node);
	if (args.length < 2 || args[0].type !== "TSTypeReference") return undefined;
	return { kind: outer, name: lastName(args[0].typeName), keys: keysOf(args[1]) };
}

/** The nodes under `node` with each Pick or Omit pushed to `picks` and its picked type left unwalked. */
function* nodesOutsidePicks(node, picks) {
	if (!node || typeof node.type !== "string") return;
	const pick = pickOf(node);
	if (pick) {
		picks.push(pick);
		for (const arg of typeArguments(node).slice(1)) yield* nodesOutsidePicks(arg, picks);
		return;
	}
	yield node;
	for (const [key, value] of Object.entries(node)) {
		if (NOT_CHILDREN.has(key) || !value || typeof value !== "object") continue;
		if (Array.isArray(value)) for (const item of value) yield* nodesOutsidePicks(item, picks);
		else yield* nodesOutsidePicks(value, picks);
	}
}

/** The type names `node` names (see `refs` in the header). */
function typeNames(node) {
	const names = new Set();
	const picks = [];
	for (const n of nodesOutsidePicks(node, picks)) {
		let name;
		if (n.type === "TSTypeReference") name = lastName(n.typeName);
		else if (
			n.type === "TSInterfaceHeritage" ||
			n.type === "TSClassImplements" ||
			n.type === "TSExpressionWithTypeArguments"
		) {
			name = lastName(n.expression ?? n.typeName);
		} else if (n.type === "TSImportType") name = lastName(n.qualifier);
		else if (n.type === "TSTypeQuery") {
			let root = n.exprName;
			while (root?.type === "TSQualifiedName") root = root.left;
			if (root?.type === "Identifier") name = `typeof ${root.name}`;
		}
		if (name) names.add(name);
	}
	for (const pick of picks) names.add(JSON.stringify(pick));
	return [...names];
}

/** A member's own name: an identifier or a literal key; undefined for a private or computed key. */
function keyOf(member) {
	const key = member.key;
	if (!key || key.type === "PrivateIdentifier") return undefined;
	if (key.type === "Identifier" && !member.computed) return key.name;
	if (key.type === "Literal") return String(key.value);
	return undefined;
}

/** A class's `refs` and `props` (see the header). */
function classSurface(node) {
	const refs = new Set();
	const props = [];
	for (const heritage of node.implements ?? []) for (const name of typeNames(heritage)) refs.add(name);
	if (node.superClass?.type === "Identifier") refs.add(node.superClass.name);
	for (const member of node.body.body) {
		// Only the public surface: no private, protected or `#` member, and no static block.
		if (member.accessibility === "private" || member.accessibility === "protected") continue;
		if (member.key?.type === "PrivateIdentifier" || member.type === "StaticBlock") continue;
		let found = [];
		if (member.type === "PropertyDefinition" || member.type === "AccessorProperty") {
			found = typeNames(member.typeAnnotation);
		} else if (member.type === "MethodDefinition" || member.type === "TSAbstractMethodDefinition") {
			if (member.kind === "constructor") {
				for (const param of member.value?.params ?? []) {
					if (param.type !== "TSParameterProperty" || param.parameter?.type !== "Identifier") continue;
					if (param.accessibility === "private" || param.accessibility === "protected") continue;
					const names = typeNames(param.parameter);
					props.push({ name: param.parameter.name, refs: names });
					for (const name of names) refs.add(name);
				}
				continue;
			}
			found = typeNames(member.value?.returnType);
		}
		for (const name of found) refs.add(name);
		const key = keyOf(member);
		if (key !== undefined) props.push({ name: key, refs: found });
	}
	return { refs: [...refs], props };
}

/** A type alias's key list: its literals and `@Name` references when it is a union of those alone, else null. */
function aliasKeys(node) {
	const keys = [];
	for (const n of nodesOf(node.typeAnnotation)) {
		if (n.type === "TSLiteralType" && typeof n.literal?.value === "string") keys.push(n.literal.value);
		else if (n.type === "TSTypeReference") keys.push(`@${lastName(n.typeName)}`);
		else if (
			n.type !== "TSUnionType" &&
			n.type !== "TSLiteralType" &&
			n.type !== "Literal" &&
			n.type !== "Identifier"
		) {
			return null;
		}
	}
	return keys;
}

export default {
	meta: { name: "survey" },
	rules: {
		carriers: {
			create(context) {
				const emit = (node, declaration) => context.report({ node, message: JSON.stringify(declaration) });
				return {
					TSInterfaceDeclaration(node) {
						const props = [];
						for (const member of node.body.body) {
							const key = keyOf(member);
							if (key !== undefined) props.push({ name: key, refs: typeNames(member) });
						}
						emit(node, { kind: "interface", name: node.id.name, refs: typeNames(node), props });
					},
					TSTypeAliasDeclaration(node) {
						const props = [];
						for (const n of nodesOf(node.typeAnnotation)) {
							if (n.type !== "TSPropertySignature" && n.type !== "TSMethodSignature") continue;
							const key = keyOf(n);
							if (key !== undefined) props.push({ name: key, refs: typeNames(n) });
						}
						emit(node, { kind: "keys", name: node.id.name, refs: [], props: [], keys: aliasKeys(node) });
						emit(node, { kind: "alias", name: node.id.name, refs: typeNames(node.typeAnnotation), props });
					},
					"ClassDeclaration, ClassExpression"(node) {
						const name =
							node.id?.name ?? (node.parent?.type === "VariableDeclarator" ? node.parent.id.name : undefined);
						if (name) emit(node, { kind: "class", name, ...classSurface(node) });
					},
				};
			},
		},
	},
};
