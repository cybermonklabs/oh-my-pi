import { expect, test } from "bun:test";
import rules from "../../src/session/request-capture-patterns.json";
import { requestCaptureSecretKind } from "../../src/session/provider-request-capture";
import cases from "../fixtures/request-capture-patterns.json";

test("each credential pattern rejects its synthetic credential but accepts its near match", () => {
	expect(cases.map(row => row[0])).toEqual(rules.patterns.map(row => row[0]));
	for (let index = 0; index < cases.length; index++) {
		const [kind, positive, negative] = cases[index]!;
		const [, source, flags] = rules.patterns[index]!;
		const pattern = new RegExp(source!, flags);
		const positiveText = Array.isArray(positive) ? positive.join("") : positive;
		if (typeof kind !== "string" || typeof positiveText !== "string" || typeof negative !== "string") {
			throw new Error(`Invalid credential fixture at row ${index}`);
		}
		expect(positiveText, kind).toMatch(pattern);
		expect(negative, kind).not.toMatch(pattern);
	}
});

test("case folding does not let non-ASCII spellings hide credential keys", () => {
	for (const spelling of ["paſſword", "apiKey", "apiKey", "authorİzation", "authorızation"]) {
		expect(requestCaptureSecretKind(`X-${spelling}-Key: fake-opaque-secret`)).toBe("named_secret");
	}
	expect(requestCaptureSecretKind("X-Settings-Name: synthetic")).toBeUndefined();
});
