import { describe, expect, it } from "bun:test";
import { ReplayDoubtOracle } from "./doubt-oracle";

function codes(value: string): number[] {
	return Array.from({ length: value.length }, (_, index) => value.charCodeAt(index));
}

function claim(id: string, operation = id, entities = [{ type: "file", text: `${id}.ts` }]): unknown {
	return {
		id,
		type: "custom",
		customType: "hindsight_append_pending",
		data: {
			version: 1,
			scopeCodes: codes("scope"),
			documentCodes: codes("doc"),
			operationCodes: codes(operation),
			lastEntryCodes: codes("position"),
			replace: false,
			parts: [id],
			entities,
		},
	};
}

function marker(id: string, operation: string, refused: boolean, coverage?: number): unknown {
	return {
		id,
		type: "custom",
		customType: "hindsight_append",
		data: {
			version: 1,
			scopeCodes: codes("scope"),
			documentCodes: codes("doc"),
			lastOperationCodes: codes(operation),
			lastEntryCodes: codes("position"),
			refused,
			replaceNext: false,
			openOperationCodes: [],
			...(coverage === undefined ? {} : { entityClaims: coverage, entities: [] }),
		},
	};
}

function displaced(): ReplayDoubtOracle {
	const oracle = new ReplayDoubtOracle();
	for (let index = 0; index < 17; index++) oracle.step(marker(`r${index}`, `op${index}`, true));
	return oracle;
}

const entitiesQuery = { scope: "scope", documentId: "doc", documentEntities: true };

describe("independent document doubt", () => {
	it("keeps pending doubt until that operation settles, not another operation's union", () => {
		const oracle = displaced();
		oracle.step(claim("repeat", "op0"));
		expect(oracle.assess(entitiesQuery).causes).toContain("pending-doubt");
		oracle.step(marker("other", "different", false, 1));
		expect(oracle.assess(entitiesQuery).causes).toContain("pending-doubt");
		oracle.step(marker("settled", "op0", true, 1));
		expect(oracle.assess(entitiesQuery).causes).not.toContain("pending-doubt");
		expect(
			oracle.request({ ...entitiesQuery, documentRequest: { replace: true, parts: [], entities: [] } }).written,
		).toBe(false);
	});

	it("does not let an accepting or equal-coverage union clear accepted entity doubt", () => {
		const oracle = displaced();
		oracle.step(claim("repeat", "op0"));
		oracle.step(marker("accept", "op0", false, 1));
		expect(oracle.assess(entitiesQuery).causes).toContain("accepted-doubt");
		oracle.step(marker("equal", "other", false, 1));
		expect(oracle.assess(entitiesQuery).causes).toContain("accepted-doubt");
		oracle.step(claim("new", "sure"));
		oracle.step(marker("later", "sure", false, 2));
		expect(oracle.assess(entitiesQuery).causes).not.toContain("accepted-doubt");
		expect(
			oracle.request({ ...entitiesQuery, documentRequest: { replace: true, parts: ["own"], entities: [] } }),
		).toEqual({
			written: true,
			text: "new\n\nown",
			entities: [{ type: "file", text: "new.ts" }],
			claim: 3,
		});
	});

	it("sure acceptance answers written state but not entity doubt, while position-only reads have neither", () => {
		const oracle = displaced();
		oracle.step(claim("sure", "sure"));
		oracle.step(marker("sure-marker", "sure", false, 1));
		oracle.step(claim("repeat", "op0"));
		expect(oracle.assess({ scope: "scope", documentId: "doc" }).causes).toEqual([]);
		expect(oracle.assess(entitiesQuery).causes).toContain("pending-doubt");
		expect(oracle.assess({ scope: "scope" }).causes).toEqual([]);
	});

	it("written acceptance remains uncertain after later union without a sure accepted claim", () => {
		const oracle = displaced();
		oracle.step(claim("repeat", "op0"));
		oracle.step(marker("accept", "op0", false, 1));
		oracle.step(claim("refused", "op1"));
		oracle.step(claim("later-refused", "op1"));
		oracle.step(marker("union", "other", false, 3));
		expect(oracle.assess({ scope: "scope", documentId: "doc" }).causes).toEqual(["written-doubt"]);
		expect(oracle.snapshot("scope", "doc").acceptedDoubt).toBe(0);
	});

	it("refusing a covered claim invalidates its union until a covering replacement arrives", () => {
		const oracle = new ReplayDoubtOracle();
		oracle.step(claim("first", "first"));
		oracle.step(marker("cover", "other", false, 1));
		oracle.step(marker("refuse", "first", true));
		expect(oracle.assess(entitiesQuery).causes).toContain("refused-covered");
		oracle.step(marker("repair", "other", false, 1));
		expect(oracle.assess(entitiesQuery).causes).not.toContain("refused-covered");
	});

	it("separates unsettled unions, older requests and replace claim streams", () => {
		const oracle = new ReplayDoubtOracle();
		oracle.step(claim("first"));
		oracle.step(marker("no-union", "first", false));
		expect(oracle.assess(entitiesQuery).causes).toContain("unsettled-claims");
		oracle.step(claim("second"));
		oracle.step(marker("union", "second", false, 2));
		expect(
			oracle.assess({
				...entitiesQuery,
				documentRequest: { before: "first", replace: false, parts: [], entities: [] },
			}).causes,
		).toContain("request-before-union");
		expect(
			oracle.assess({
				...entitiesQuery,
				documentText: true,
				documentRequest: { replace: true, parts: [], entities: [] },
			}).claimStream,
		).toBe(true);
		expect(
			oracle.assess({
				...entitiesQuery,
				documentText: true,
				documentRequest: { replace: false, parts: [], entities: [] },
			}).claimStream,
		).toBe(false);
	});

	it("touches retained refusals before eviction and never merges documents or scopes", () => {
		const oracle = new ReplayDoubtOracle();
		for (let index = 0; index < 16; index++) oracle.step(marker(`r${index}`, `op${index}`, true));
		oracle.step(claim("touch", "op0"));
		oracle.step(marker("r16", "op16", true));
		oracle.step(claim("still-retained", "op0"));
		oracle.step(claim("dropped", "op1"));
		expect(oracle.snapshot("scope", "doc").pending.map(item => item.id)).toEqual(["dropped"]);
		expect(oracle.snapshot("other", "doc").claims).toBe(0);
		expect(oracle.snapshot("scope", "other").claims).toBe(0);
	});

	it("fails malformed paired union fields instead of deriving permission from wording", () => {
		const oracle = new ReplayDoubtOracle();
		expect(() =>
			oracle.step({ id: "bad", type: "custom", customType: "hindsight_append", data: { version: 1 } }),
		).toThrow();
	});
});
