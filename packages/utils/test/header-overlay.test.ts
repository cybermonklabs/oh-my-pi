import { describe, expect, it } from "bun:test";
import { overlayHeaders } from "@oh-my-pi/pi-utils/header-overlay";

describe("overlayHeaders", () => {
	it("keeps a plain object a plain object with untouched names, casing and order", () => {
		const headers = { "Content-Type": "application/json", authorization: "Bearer old", "X-Trace": "t-1" };

		const result = overlayHeaders(headers, { Authorization: "Bearer new", "X-Added": "a" });

		expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
		expect(Object.entries(result)).toEqual([
			["Content-Type", "application/json"],
			["Authorization", "Bearer new"],
			["X-Trace", "t-1"],
			["X-Added", "a"],
		]);
		expect(headers).toEqual({ "Content-Type": "application/json", authorization: "Bearer old", "X-Trace": "t-1" });
	});

	it("removes every casing of a removed name and collapses every casing of a set name into one field", () => {
		const result = overlayHeaders(
			{ "x-api-key": "a", Accept: "b", "X-Api-Key": "c", authorization: "d", AUTHORIZATION: "e" },
			{ Authorization: "f" },
			["X-API-KEY"],
		);

		expect(Object.entries(result)).toEqual([
			["Accept", "b"],
			["Authorization", "f"],
		]);
	});

	it("returns new Headers for Headers and leaves the given Headers unchanged", () => {
		const headers = new Headers({ authorization: "Bearer old", "x-api-key": "k", accept: "a" });

		const result = overlayHeaders(headers, { Authorization: "Bearer new" }, ["X-Api-Key"]);

		expect(result).toBeInstanceOf(Headers);
		expect(Object.fromEntries(result)).toEqual({ accept: "a", authorization: "Bearer new" });
		expect(Object.fromEntries(headers)).toEqual({ accept: "a", authorization: "Bearer old", "x-api-key": "k" });
	});

	it("returns pairs for pairs, replacing in place, removing every casing and appending new names", () => {
		const pairs = [
			["Accept", "a"],
			["authorization", "Bearer old"],
			["X-Api-Key", "k"],
			["x-api-key", "k2"],
		];

		const result = overlayHeaders(pairs, { Authorization: "Bearer new", "X-Added": "n" }, ["x-API-key"]);

		expect(result).toEqual([
			["Accept", "a"],
			["Authorization", "Bearer new"],
			["X-Added", "n"],
		]);
		expect(pairs).toHaveLength(4);
	});

	it("builds a plain object when the request had no headers", () => {
		const result = overlayHeaders(undefined, { "X-Api-Key": "k" });

		expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
		expect(Object.entries(result)).toEqual([["X-Api-Key", "k"]]);
	});
});
