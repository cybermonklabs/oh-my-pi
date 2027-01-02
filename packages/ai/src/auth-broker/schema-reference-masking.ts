/**
 * Masking of credential-file bearers in the JSON Schema keywords whose value names another part of a schema: a URI
 * reference (`$ref`, `$id`) can spell a field name percent-encoded and, in a JSON Pointer fragment, with `~0`/`~1`
 * escapes, and an anchor name (`$anchor`) has a grammar of its own. The bearers are found in the whole value, as
 * written and decoded ({@link observedAuthBrokerFileBearerRuns}). Where each lies inside one piece of the URI or one
 * token of its pointer, each piece is masked in its decoded form, with the aliases the field names it names take
 * ({@link AuthBrokerBearerAliases}), and encoded again by its own grammar, so a reference to a renamed definition,
 * property or anchor still resolves.
 */
import { formatLocalRefPointer, parseLocalRefPointer } from "@oh-my-pi/omptype";
import {
	type AuthBrokerBearerAliases,
	holdsObservedAuthBrokerFileBearer,
	observedAuthBrokerFileBearerRuns,
	replaceAuthBrokerFileBearers,
} from "./credential-file-bearers";

/**
 * The keywords whose string value is a URI reference, and those whose string value is an anchor name, which a URI
 * reference names as its fragment.
 */
const KIND_BY_KEYWORD: Record<string, SchemaStringKind> = {
	$ref: "reference",
	$dynamicRef: "reference",
	$recursiveRef: "reference",
	$id: "reference",
	$schema: "reference",
	$anchor: "anchor",
	$dynamicAnchor: "anchor",
};
/** The delimiters of a URI without its fragment that a piece of it is masked between. */
const URI_DELIMITERS = /([/?&=])/;
/** How many `mask<n>` anchor names there are before the shorter `m<n in base 36>` form. */
const SHORT_ANCHOR_NAMES = 999;

/** What the string value of the field `key` of an object is to {@link maskReference} and {@link anchorNameAliases}. */
export type SchemaStringKind = "reference" | "anchor" | "text";

/** The kind of the string value of the field `key`: a URI reference, an anchor name, or other text. */
export function schemaStringKind(key: string): SchemaStringKind {
	return Object.hasOwn(KIND_BY_KEYWORD, key) ? KIND_BY_KEYWORD[key] : "text";
}

/** `text` percent-decoded, or `undefined` when it does not decode. */
function percentDecoded(text: string): string | undefined {
	try {
		return decodeURIComponent(text);
	} catch {
		return undefined;
	}
}

/** The part of `reference` before its `#`, and its fragment after it, if it has one. */
function splitReference(reference: string): { base: string; fragment: string | undefined } {
	const hash = reference.indexOf("#");
	return hash === -1
		? { base: reference, fragment: undefined }
		: { base: reference.slice(0, hash), fragment: reference.slice(hash + 1) };
}

/** The anchor name `reference`'s fragment gives, decoded, when the fragment is a name, not a JSON Pointer. */
export function referencedAnchorName(reference: string): string | undefined {
	const { fragment } = splitReference(reference);
	if (fragment === undefined || fragment === "" || parseLocalRefPointer(`#${fragment}`) !== undefined)
		return undefined;
	return percentDecoded(fragment);
}

/**
 * The decoded texts of `reference` that can name a field: each piece of its URI between delimiters, percent-decoded,
 * and each token of its JSON Pointer fragment, or its anchor name. One that holds a credential-file bearer takes that
 * bearer's alias ({@link maskReference}).
 */
export function referenceTexts(reference: string): string[] {
	const { base, fragment } = splitReference(reference);
	const texts: string[] = [];
	for (const piece of base.split(URI_DELIMITERS)) {
		const decoded = percentDecoded(piece);
		if (decoded !== undefined && decoded !== piece) texts.push(decoded);
	}
	if (fragment !== undefined) {
		const tokens = parseLocalRefPointer(`#${fragment}`);
		if (tokens !== undefined) texts.push(...tokens);
		else {
			const name = percentDecoded(fragment);
			if (name !== undefined) texts.push(name);
		}
	}
	return texts;
}

/** Whether `reference`, as written or decoded ({@link referenceTexts}), holds an observed credential-file bearer. */
export function referenceHoldsBearer(reference: string): boolean {
	return (
		holdsObservedAuthBrokerFileBearer(reference) || referenceTexts(reference).some(holdsObservedAuthBrokerFileBearer)
	);
}

/**
 * Where each piece of `reference` lies in it, as `[start, end)`: each part of its URI between delimiters, and each
 * token of its JSON Pointer fragment as written, or its whole fragment when that is an anchor name.
 */
function referencePieces(reference: string): Array<[start: number, end: number]> {
	const pieces: Array<[start: number, end: number]> = [];
	const hash = reference.indexOf("#");
	const baseEnd = hash === -1 ? reference.length : hash;
	let from = 0;
	for (let at = 0; at <= baseEnd; at++) {
		if (at < baseEnd && !URI_DELIMITERS.test(reference[at])) continue;
		pieces.push([from, at]);
		from = at + 1;
	}
	if (hash === -1) return pieces;
	const pointer = parseLocalRefPointer(reference.slice(hash)) !== undefined;
	from = hash + 1;
	for (let at = from; at <= reference.length; at++) {
		if (at < reference.length && !(pointer && reference[at] === "/")) continue;
		pieces.push([from, at]);
		from = at + 1;
	}
	return pieces;
}

/** `reference` with each piece that holds a bearer masked in its decoded form and encoded again ({@link maskReference}). */
function renamePieces(
	reference: string,
	aliases: AuthBrokerBearerAliases,
	anchors: ReadonlyMap<string, string>,
): string {
	const { base, fragment } = splitReference(reference);
	let masked = base
		.split(URI_DELIMITERS)
		.map((piece, index) => {
			if (index % 2 === 1) return piece;
			const decoded = percentDecoded(piece);
			if (decoded === undefined || !holdsObservedAuthBrokerFileBearer(decoded)) return piece;
			return encodeURIComponent(replaceAuthBrokerFileBearers(decoded, aliases));
		})
		.join("");
	if (fragment !== undefined) {
		const tokens = parseLocalRefPointer(`#${fragment}`);
		if (tokens !== undefined) {
			masked += tokens.some(holdsObservedAuthBrokerFileBearer)
				? formatLocalRefPointer(tokens.map(token => replaceAuthBrokerFileBearers(token, aliases)))
				: `#${fragment}`;
		} else {
			const name = percentDecoded(fragment);
			masked += `#${(name === undefined ? undefined : anchors.get(name)) ?? fragment}`;
		}
	}
	return masked;
}

/**
 * `reference` with the observed bearers it holds masked. The bearers are found in the whole value, as written and in
 * every reading through escapes, the whole reference percent-decoded and its pointer unescaped included
 * ({@link observedAuthBrokerFileBearerRuns}); bearers that overlap, such as an old bearer and a rotated one that begins
 * with its end, are one run.
 *
 * When every run lies inside one piece of the URI or one token of its pointer ({@link referencePieces}), each piece
 * that holds a bearer is masked in its decoded form with its alias in `aliases` and encoded again by the grammar of its
 * part: a piece of the URI percent-encoded ({@link encodeURIComponent}), a JSON Pointer fragment by
 * {@link formatLocalRefPointer}, the same encoding its parser reverses, and an anchor name by its alias in `anchors`.
 * So a `$ref` to a renamed definition or property, or to a renamed anchor, resolves to it, and a part that holds no
 * bearer keeps its text.
 *
 * Otherwise, when a run spans a delimiter, such as `/`, or holds part of the syntax, such as `#/$defs/`, or the pieces
 * masked alone would still hold a bearer, each run is masked where it is written in the original value
 * ({@link replaceAuthBrokerFileBearers}), and that reference no longer resolves. The result holds no observed bearer,
 * as written or decoded.
 */
export function maskReference(
	reference: string,
	aliases: AuthBrokerBearerAliases,
	anchors: ReadonlyMap<string, string>,
): string {
	const pieces = referencePieces(reference);
	const inPieces = observedAuthBrokerFileBearerRuns(reference).every(run =>
		pieces.some(([start, end]) => start <= run.start && run.end <= end),
	);
	if (inPieces) {
		const renamed = renamePieces(reference, aliases, anchors);
		if (!referenceHoldsBearer(renamed)) return renamed;
	}
	return replaceAuthBrokerFileBearers(reference, aliases);
}

/** The `n`th anchor name alias (from 1): `mask1` to `mask999`, then `m` and `n` in base 36, all at most 7 characters. */
function anchorNameAlias(n: number): string {
	return n <= SHORT_ANCHOR_NAMES ? `mask${n}` : `m${n.toString(36)}`;
}

/**
 * An alias for each anchor name in `named`, the anchor names of one walk that hold an observed credential-file
 * bearer, assigned in sorted order, so the same names get the same aliases whatever the order of the document. An
 * alias is a valid anchor name in every JSON Schema draft (a letter, then letters and digits), at most 7 characters,
 * so no bearer a credential file may hold fits in it. No string of `texts`, the walk's field names and values, holds
 * it, so it is no other anchor name of the walk and equals no other string, and it is no other name's alias.
 */
export function anchorNameAliases(named: ReadonlySet<string>, texts: readonly string[]): Map<string, string> {
	const anchors = new Map<string, string>();
	let n = 1;
	for (const name of [...named].sort()) {
		while (texts.some(text => text.includes(anchorNameAlias(n)))) n++;
		anchors.set(name, anchorNameAlias(n));
		n++;
	}
	return anchors;
}
