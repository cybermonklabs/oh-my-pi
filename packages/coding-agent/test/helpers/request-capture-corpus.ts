import cases from "../fixtures/request-capture-patterns.json";

/** A text for the credential screen and the request credentials it is read with. */
export interface SecretKindCase {
	readonly label: string;
	readonly text: string;
	readonly credentials: readonly string[];
}

/** A parsed request body for the capture refusal, with the credentials and the mask test it is read with. */
export interface RefusalCase {
	readonly label: string;
	readonly value: unknown;
	readonly credentials: readonly string[];
	readonly masked?: (value: string) => boolean;
}

const CREDENTIAL = "fixture-credential-7781";
const MASKED = "fixture-masked-value-9923";
/** Longer than the strings the screen reads at once, so a secret inside it takes the path with turns. */
const PAD = "lorem ipsum dolor sit amet ".repeat(3_000);
/** A value the screen reads as a reference to a secret, not a secret: `${REFERENCE}`. */
const REFERENCE = `\${REFERENCE}`;

function unicodeEscaped(text: string, every = 1): string {
	let out = "";
	for (let index = 0; index < text.length; index++) {
		out += index % every === 0 ? `\\u${text.charCodeAt(index).toString(16).padStart(4, "0")}` : text[index];
	}
	return out;
}

function percentEscaped(text: string): string {
	let out = "";
	for (let index = 0; index < text.length; index++) out += `%${text.charCodeAt(index).toString(16).padStart(2, "0")}`;
	return out;
}

function nested(text: string, depth: number): string {
	let out = text;
	for (let level = 0; level < depth; level++) out = JSON.stringify(out);
	return out;
}

function fixtureTexts(): Array<{ kind: string; sign: string; text: string }> {
	const out: Array<{ kind: string; sign: string; text: string }> = [];
	for (const [kind, positive, negative] of cases) {
		const positiveText = Array.isArray(positive) ? positive.join("") : positive;
		out.push({ kind: String(kind), sign: "positive", text: String(positiveText) });
		out.push({ kind: String(kind), sign: "negative", text: String(negative) });
	}
	return out;
}

/** Texts for every credential pattern, its near miss, and each way an escape can hide or split it. */
export function secretKindCases(): SecretKindCase[] {
	const out: SecretKindCase[] = [];
	for (const { kind, sign, text } of fixtureTexts()) {
		const variants: Record<string, string> = {
			raw: text,
			unicode: unicodeEscaped(text),
			unicodeHalf: unicodeEscaped(text, 2),
			percent: percentEscaped(text),
			split: `${text.slice(0, text.length >> 1)}\\n${text.slice(text.length >> 1)}`,
			// The letters a case-insensitive pattern folds, written with the non-ASCII letters that fold to them.
			folded: text.replace(/s/g, "\u017f").replace(/k/g, "\u212a").replace(/i/g, "\u0131"),
			nested2: nested(text, 2),
			nested5: nested(text, 5),
			nested7: nested(text, 7),
			long: `${PAD}${unicodeEscaped(text, 3)}${PAD}`,
		};
		for (const [variant, value] of Object.entries(variants)) {
			out.push({ label: `${kind}/${sign}/${variant}`, text: `before ${value} after`, credentials: [] });
		}
	}
	out.push({ label: "credential/raw", text: `x ${CREDENTIAL} y`, credentials: [CREDENTIAL] });
	out.push({ label: "credential/unicode", text: `x ${unicodeEscaped(CREDENTIAL)} y`, credentials: [CREDENTIAL] });
	out.push({ label: "credential/long", text: `${PAD}${CREDENTIAL}${PAD}`, credentials: ["", CREDENTIAL] });
	out.push({ label: "credential/absent", text: "x y", credentials: [CREDENTIAL] });
	out.push({ label: "credential/empty", text: "x y", credentials: [""] });
	out.push({ label: "plain", text: "nothing to see", credentials: [] });
	out.push({ label: "plain/long", text: PAD, credentials: [] });
	out.push({ label: "escape/deep", text: nested("plain words", 7), credentials: [] });
	out.push({ label: "escape/bad-percent", text: "100%zz and %e2%82", credentials: [] });
	return out;
}

/** A small deterministic generator, so a failing mix can be rebuilt from its label. */
function mixer(seed: number): () => number {
	let state = seed >>> 0 || 1;
	return () => {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		return (state >>> 0) / 0x1_0000_0000;
	};
}

/** Parsed bodies for every refusal: credentials in values and keys, named secrets, masked values, attachments, mixes. */
export function refusalCases(): RefusalCase[] {
	const out: RefusalCase[] = [];
	const masked = (value: string): boolean => value.includes(MASKED);
	const unavailable = (): boolean => {
		throw new Error("mask unavailable");
	};
	for (const { kind, sign, text } of fixtureTexts()) {
		const label = `${kind}/${sign}`;
		out.push({
			label: `${label}/value`,
			value: { messages: [{ role: "user", content: [{ type: "text", text: `a ${text}` }] }] },
			credentials: [],
		});
		out.push({ label: `${label}/key`, value: { [text]: 1 }, credentials: [] });
		out.push({
			label: `${label}/long`,
			value: { content: `${PAD}${unicodeEscaped(text, 2)}${PAD}` },
			credentials: [],
		});
		out.push({ label: `${label}/after-image`, value: [{ type: "image" }, text], credentials: [] });
	}
	const keys = [
		"api_key",
		"apiKey",
		"signature",
		"sig",
		"token",
		"pa\u017f\u017fword",
		"x-authorization",
		"max_tokens",
		"signal",
	];
	const values: unknown[] = [
		"synthetic",
		"",
		null,
		REFERENCE,
		"$REFERENCE",
		"[REDACTED:env]",
		0,
		{ nested: "value" },
		false,
	];
	for (const key of keys) {
		for (const value of values)
			out.push({ label: `named/${key}/${JSON.stringify(value)}`, value: { [key]: value }, credentials: [] });
	}
	out.push({ label: "masked/value", value: { content: `x ${MASKED}` }, credentials: [], masked });
	out.push({ label: "masked/key", value: { [MASKED]: "v" }, credentials: [], masked });
	out.push({ label: "masked/long", value: { content: `${PAD}${MASKED}${PAD}` }, credentials: [], masked });
	out.push({ label: "masked/absent", value: { content: "x" }, credentials: [], masked });
	out.push({ label: "masked/unavailable", value: { content: "x" }, credentials: [], masked: unavailable });
	out.push({
		label: "masked/unavailable-after-secret",
		value: ["ghp_0123456789AbCdEfGhIj0123456789AbCdEf"],
		credentials: [],
		masked: unavailable,
	});
	out.push({ label: "credential/value", value: { content: `a ${CREDENTIAL}` }, credentials: [CREDENTIAL] });
	out.push({ label: "credential/long", value: { content: `${PAD}${CREDENTIAL}${PAD}` }, credentials: [CREDENTIAL] });
	const opaque: Record<string, unknown> = {
		image: { type: "image", source: { data: "AAAA" } },
		inputFile: { type: "input_file", file_id: "f" },
		base64: { type: "base64" },
		dataUrl: "data:image/png;base64,AAAA",
		textDataUrl: "data:text/plain;base64,AAAA",
		inlineData: { inlineData: { mimeType: "image/png" } },
		bytes: { bytes: "AAAA" },
		fileData: { file_data: "AAAA" },
		plainText: { type: "text", text: "hello" },
	};
	for (const [name, value] of Object.entries(opaque))
		out.push({ label: `opaque/${name}`, value: [value], credentials: [] });
	const fragments: unknown[] = [
		...fixtureTexts().map(({ text }) => text),
		...Object.values(opaque),
		{ signature: "abc" },
		{ api_key: REFERENCE },
		`x ${CREDENTIAL}`,
		`x ${MASKED}`,
		"plain words",
		nested("plain words", 3),
	];
	for (let seed = 1; seed <= 300; seed++) {
		const next = mixer(seed);
		const pick = (): unknown => fragments[Math.floor(next() * fragments.length)];
		const value: unknown[] = [];
		const count = 1 + Math.floor(next() * 6);
		for (let index = 0; index < count; index++)
			value.push(next() < 0.5 ? pick() : { content: [pick(), { text: pick() }] });
		out.push({
			label: `mix/${seed}`,
			value,
			credentials: next() < 0.5 ? [CREDENTIAL] : [],
			masked: next() < 0.5 ? masked : undefined,
		});
	}
	return out;
}
