import { describe, expect, it } from "bun:test";
import { stringifyDeepJson } from "@oh-my-pi/pi-utils/json";
import { nestsDeeperThan } from "@oh-my-pi/pi-utils/nested-walk";
import { nestedChain } from "../../ai/test/helpers/deep-nesting";

describe("nestsDeeperThan", () => {
	it("walks data-valued toJSON keys but not callable own or inherited serializers", () => {
		const deep = nestedChain();
		class Wrapped {
			toJSON(): string {
				return "wrapped";
			}
		}
		const cases: Record<string, unknown> = {
			dataKey: { toJSON: null, next: deep },
			inheritedDataKey: Object.assign(Object.create({ toJSON: "inherited" }), { next: deep }),
			getter: {
				get toJSON(): never {
					throw new Error("toJSON getter called");
				},
				next: deep,
			},
			shallowDataKey: { toJSON: null, next: { leaf: "bottom" } },
			callable: { toJSON: () => "own", next: deep },
			inheritedCallable: Object.assign(new Wrapped(), { next: deep }),
			callableInArray: [{ toJSON: () => "own", next: deep }],
		};
		expect(Object.entries(cases).map(([name, value]) => [name, nestsDeeperThan(value, 10_000)])).toEqual([
			["dataKey", true],
			["inheritedDataKey", true],
			["getter", true],
			["shallowDataKey", false],
			["callable", false],
			["inheritedCallable", false],
			["callableInArray", false],
		]);
	});

	it("leaves proxies with throwing has and getPrototypeOf traps to the writer", () => {
		const throwingTraps = <T extends object>(target: T): T =>
			new Proxy(target, {
				has() {
					throw new Error("has trap called");
				},
				getPrototypeOf() {
					throw new Error("getPrototypeOf trap called");
				},
			});
		const value = { input: throwingTraps({ path: "a.ts", lines: [1, 2] }), list: throwingTraps([{ a: 1 }]) };
		expect(nestsDeeperThan(value, 1)).toBe(false);
		expect(nestsDeeperThan({ input: { path: "a.ts" } }, 1)).toBe(true);
		expect(stringifyDeepJson(value, { probeDepth: true })).toBe(
			'{"input":{"path":"a.ts","lines":[1,2]},"list":[{"a":1}]}',
		);
		expect(stringifyDeepJson(value, { space: 2 })).toBe(JSON.stringify(value, undefined, 2));
	});

	it("does not read getters twice, read behind toJSON, or call an array iterator", () => {
		for (const options of [{ probeDepth: true }, { space: 2 }]) {
			let reads = 0;
			const value = {
				get x() {
					return ++reads;
				},
			};
			expect(stringifyDeepJson(value, options)).toBe(JSON.stringify({ x: 1 }, undefined, options.space));
			expect(reads).toBe(1);

			const hidden = {
				toJSON: () => ({ shown: true }),
				get hidden(): never {
					throw new Error("hidden getter");
				},
			};
			expect(stringifyDeepJson(hidden, options)).toBe(JSON.stringify({ shown: true }, undefined, options.space));

			const list = [1, { a: 2 }];
			Object.defineProperty(list, Symbol.iterator, {
				value: () => {
					throw new TypeError("iterator called");
				},
			});
			expect(stringifyDeepJson(list, options)).toBe(JSON.stringify([1, { a: 2 }], undefined, options.space));
		}
	});
});
