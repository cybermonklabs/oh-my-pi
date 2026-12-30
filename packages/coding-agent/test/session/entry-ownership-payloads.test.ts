import { expect, it } from "bun:test";
import { DEEP_JSON_LEVELS, TempDir } from "@oh-my-pi/pi-utils";
import { SessionManager } from "../../src/session/session-manager";
import { FileSessionStorage } from "../../src/session/session-storage";
import expectedRows from "./entry-ownership-payload-oracle.json";

const oracleArm = process.env.OMP_TEST_ENTRY_BASE_ORACLE === "1";
const secret = "synthetic-payload-matrix-secret-37";
const timestamp = "2026-01-01T00:00:00.000Z";
const image = Buffer.alloc(1600, 41).toString("base64");
const symbol = Symbol("owned");

function decorated<T extends object>(value: T): T & { extra: { text: string } } {
	return Object.assign(value, { extra: { text: secret } });
}

interface StockCase {
	name: string;
	make(): object;
	read(value: object): unknown;
	change?(value: object): void;
}

function stock<T extends object>(
	name: string,
	make: () => T,
	read: (value: T) => unknown,
	change?: (value: T) => void,
): StockCase {
	// All calls use make() or verify its prototype before reading the copy.
	return { name, make, read: value => read(value as T), change: change && (value => change(value as T)) };
}

function sharedBytes(): SharedArrayBuffer {
	const buffer = new SharedArrayBuffer(6);
	new Uint16Array(buffer).set([1, 3, 5]);
	return buffer;
}

function changeBytes(value: ArrayBufferLike) {
	new Uint8Array(value).fill(22);
}

const cases: StockCase[] = [
	stock(
		"Array",
		() => ["a", , "c"],
		value => [value[0], Object.hasOwn(value, 1), value[2]],
		value => {
			value[0] = "changed";
		},
	),
	stock(
		"Map",
		() => new Map([["key", { value: "mine" }]]),
		value => value.get("key")!.value,
		value => {
			value.get("key")!.value = "changed";
		},
	),
	stock(
		"Set",
		() => new Set([{ value: "mine" }]),
		value => [...value][0]!.value,
		value => {
			[...value][0]!.value = "changed";
		},
	),
	stock(
		"Date",
		() => new Date(0),
		value => value.toISOString(),
		value => {
			value.setTime(1_000);
		},
	),
	stock(
		"URL",
		() => new URL("https://example.test/initial"),
		value => value.href,
		value => {
			value.pathname = "/changed";
		},
	),
	stock(
		"URLSearchParams",
		() => new URLSearchParams("q=initial&q=second"),
		value => value.toString(),
		value => {
			value.set("q", "changed");
		},
	),
	stock(
		"Buffer",
		() => Buffer.from([3, 4]),
		value => [...value],
		value => {
			value[0] = 125;
		},
	),
	stock(
		"RegExp",
		() => Object.assign(/initial/gi, { lastIndex: 3 }),
		value => [value.source, value.flags, value.lastIndex],
		value => {
			value.lastIndex = 10;
		},
	),
	stock(
		"ArrayBuffer",
		() => Uint8Array.of(2, 4, 6).buffer,
		value => [...new Uint8Array(value)],
		changeBytes,
	),
	stock("SharedArrayBuffer", sharedBytes, value => [...new Uint8Array(value)], changeBytes),
	stock(
		"DataView",
		() => new DataView(Uint8Array.of(99, 11, 12, 13).buffer, 1, 2),
		view => [view.byteOffset, view.byteLength, view.getUint8(0), view.getUint8(1)],
		view => {
			view.setUint8(0, 9);
		},
	),
	stock(
		"SharedDataView",
		() => new DataView(sharedBytes(), 1, 2),
		view => [
			view.buffer instanceof SharedArrayBuffer,
			view.byteOffset,
			view.byteLength,
			view.getUint8(0),
			view.getUint8(1),
		],
		view => {
			view.setUint8(0, 25);
		},
	),
	stock(
		"SharedUint16Array",
		() => new Uint16Array(sharedBytes(), 2, 2),
		view => [view.buffer instanceof SharedArrayBuffer, view.byteOffset, [...view]],
		view => {
			view[0] = 25;
		},
	),
	stock(
		"Boolean object",
		() => Object(false) as object,
		value => Boolean.prototype.valueOf.call(value),
	),
	stock(
		"Number object",
		() => Object(12.5) as object,
		value => Number.prototype.valueOf.call(value),
	),
	stock(
		"String object",
		() => Object("word") as object,
		value => String.prototype.valueOf.call(value),
	),
];

for (const Ctor of [
	Int8Array,
	Uint8Array,
	Uint8ClampedArray,
	Int16Array,
	Uint16Array,
	Int32Array,
	Uint32Array,
	...(typeof Float16Array !== "undefined" ? [Float16Array] : []),
	Float32Array,
	Float64Array,
]) {
	cases.push(
		stock(
			Ctor.name,
			() => new Ctor([9, 12, 31]).subarray(1),
			view => [view.byteOffset, [...view]],
			view => {
				view[0] = 91;
			},
		),
	);
}
for (const Ctor of [BigInt64Array, BigUint64Array]) {
	cases.push(
		stock(
			Ctor.name,
			() => new Ctor([9n, 12n, 31n]).subarray(1),
			view => [view.byteOffset, [...view]],
			view => {
				view[0] = 91n;
			},
		),
	);
}

class PlainReport {
	value = secret;
	method() {
		return this.value;
	}
}
class KeyedMap extends Map<string, string> {
	toJSON(key: string) {
		return { key, value: this.get("key") };
	}
}
class MapWithThrowingIterator extends Map<string, string> {
	extra = secret;
	override [Symbol.iterator](): MapIterator<[string, string]> {
		throw new Error("Map iterator must stay unused");
	}
}
class SetWithThrowingIterator extends Set<string> {
	extra = secret;
	override [Symbol.iterator](): SetIterator<string> {
		throw new Error("Set iterator must stay unused");
	}
}
class ArraySubclass extends Array<string> {}
class UrlSubclass extends URL {
	override get href() {
		return "https://example.test/subclass";
	}
}
class ParamsSubclass extends URLSearchParams {
	extra = secret;
	override toJSON(key = "") {
		return { key, value: this.get("q")!, extra: this.extra };
	}
}
class RegExpSubclass extends RegExp {
	extra = secret;
	toJSON(key: string) {
		return { key, source: this.source, extra: this.extra };
	}
}
class SharedSubclass extends SharedArrayBuffer {
	toJSON(key: string) {
		return { key, bytes: [...new Uint8Array(this)] };
	}
}
const ArrayBufferView: new (buffer: ArrayBuffer) => DataView<ArrayBuffer> = DataView;
class ViewSubclass extends ArrayBufferView {
	toJSON(key: string) {
		return { key, value: this.getUint8(0) };
	}
}
class DateSubclass extends Date {
	override toISOString() {
		return "fixture-iso";
	}
}

function nullRecord() {
	const value = Object.create(null) as Record<PropertyKey, unknown>;
	value.__proto__ = "own data";
	value[symbol] = { value: "hidden from JSON" };
	value.sparse = ["first", , "third"];
	return value;
}

const customCases: Array<[string, () => unknown]> = [
	["ordinary class", () => new PlainReport()],
	["Map subclass receiver", () => ({ map: new KeyedMap([["key", secret]]) })],
	["Map subclass with no serializer", () => new MapWithThrowingIterator()],
	["Set subclass with no serializer", () => new SetWithThrowingIterator()],
	[
		"Array subclass and its inherited index",
		() => {
			const values = new ArraySubclass();
			values.length = 3;
			values[0] = "first";
			const proto = Object.create(ArraySubclass.prototype, { "1": { value: "inherited index" } });
			return Object.setPrototypeOf(values, proto);
		},
	],
	[
		"Array subclass with own serializer",
		() =>
			Object.assign(new ArraySubclass("value"), {
				toJSON(this: ArraySubclass, key: string) {
					return { key, item: this[0] };
				},
			}),
	],
	[
		"exact Array with own serializer",
		() =>
			Object.assign(["value"], {
				toJSON(this: string[], key: string) {
					return { key, item: this[0] };
				},
			}),
	],
	["Date subclass override", () => new DateSubclass(0)],
	["exact Date with own override", () => Object.assign(new Date(0), { toISOString: () => "own-iso" })],
	["URL subclass without own serializer", () => new UrlSubclass("https://example.test/base")],
	[
		"exact URL with own href",
		() => Object.defineProperty(new URL("https://example.test/base"), "href", { value: "https://example.test/own" }),
	],
	["URLSearchParams subclass serializer", () => new ParamsSubclass("q=value")],
	[
		"exact URLSearchParams with own serializer",
		() =>
			Object.assign(new URLSearchParams("q=value"), {
				toJSON(this: URLSearchParams, key: string) {
					return { key, value: this.get("q") };
				},
			}),
	],
	[
		"exact Buffer with own serializer",
		() =>
			Object.assign(Buffer.of(3, 4), {
				toJSON(this: Buffer, key: string) {
					return { key, byte: this[1] };
				},
			}),
	],
	["exact Buffer with serializer backing override", () => Object.assign(Buffer.of(3, 4), { _arr: [5, 6] })],
	["RegExp subclass serializer", () => new RegExpSubclass("pattern")],
	[
		"exact RegExp with own serializer",
		() =>
			Object.assign(/pattern/, {
				toJSON(this: RegExp, key: string) {
					return { key, source: this.source };
				},
			}),
	],
	[
		"SharedArrayBuffer subclass",
		() => {
			const buffer = new SharedSubclass(2);
			new Uint8Array(buffer).set([4, 8]);
			return buffer;
		},
	],
	[
		"exact SharedArrayBuffer with own serializer",
		() =>
			Object.assign(new SharedArrayBuffer(2), {
				toJSON(this: SharedArrayBuffer, key: string) {
					return { key, size: this.byteLength };
				},
			}),
	],
	["DataView subclass", () => new ViewSubclass(Uint8Array.of(12).buffer)],
	[
		"exact Shared DataView with own serializer",
		() =>
			Object.assign(new DataView(new SharedArrayBuffer(2)), {
				toJSON(this: DataView, key: string) {
					return { key, size: this.byteLength };
				},
			}),
	],
	[
		"exact Shared typed array with own serializer",
		() =>
			Object.assign(new Uint8Array(new SharedArrayBuffer(2)), {
				toJSON(this: Uint8Array, key: string) {
					return { key, size: this.length };
				},
			}),
	],
	["null-prototype plain record", nullRecord],
	[
		"null-prototype original receiver",
		() => {
			const value = nullRecord();
			value.toJSON = function (this: typeof value, key: string) {
				return { receiver: this === value, key, label: this.__proto__ };
			};
			return value;
		},
	],
	[
		"exact plain record original receiver",
		() => {
			const value = {
				text: secret,
				toJSON(key: string): object {
					return { key, text: this.text, receiver: this === value };
				},
			};
			return value;
		},
	],
	[
		"function original receiver",
		() => {
			const value = Object.assign(() => undefined, {
				toJSON(key: string): object {
					return { key, receiver: this === value };
				},
			});
			return value;
		},
	],
	["Number conversion", () => Object.assign(Object(9), { [Symbol.toPrimitive]: () => 32 })],
	["String conversion", () => Object.assign(Object("original"), { toString: () => "coerced" })],
	["Boolean unboxing", () => Object.assign(Object(false), { valueOf: () => true })],
	["boxed BigInt", () => Object(15n)],
	["boxed Symbol", () => decorated(Object(Symbol("x")))],
	["spoofed built-in tag", () => ({ [Symbol.toStringTag]: "Map", marker: secret })],
	["clone-rejected WeakMap", () => decorated(new WeakMap())],
	[
		"image projection",
		() => ({
			images: [{ type: "image", data: image, mimeType: "image/png" }],
			image_url: `data:image/png;base64,${image}`,
			free: secret,
		}),
	],
	[
		"serializer returning an image",
		() => ({
			toJSON() {
				return { images: [{ type: "image", data: image, mimeType: "image/png" }], free: secret };
			},
		}),
	],
	[
		"deep writer",
		() => {
			let node: unknown = {
				omitted: undefined,
				scalar: 3n,
				values: [, Symbol("x"), 4n],
				keyed: {
					toJSON(key: string) {
						return { key, text: secret, toJSON: () => "second call forbidden" };
					},
				},
			};
			for (let index = 0; index <= DEEP_JSON_LEVELS; index++) node = { next: node };
			return node;
		},
	],
];

async function journalRow(name: string, make: () => unknown, masking: boolean) {
	using dir = TempDir.createSync("@omp-entry-payload-oracle-");
	await Bun.write(dir.join("secrets.yml"), `- type: plain\n  content: ${secret}\n`);
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir.path(), dir.path(), storage);
	manager.setStoreMasking({ enabled: () => masking, agentDir: dir.path() });
	const id = "ab12cd34";
	let failure: unknown;
	try {
		manager.ingestReplicatedEntry({ type: "custom", customType: name, id, parentId: null, timestamp, data: make() });
		await manager.ensureOnDisk();
		await manager.flush();
		const file = manager.getSessionFile();
		if (!file) throw new Error("missing journal path");
		const line = (await storage.readText(file)).split("\n").find(row => row.includes(`"id":"${id}"`));
		if (!line) throw new Error("missing admitted row");
		return { line };
	} catch (error) {
		failure = error;
		if (name !== "boxed BigInt") throw error;
		return { refusal: /bigint/i.test(String(error)) ? "boxed BigInt" : String(error) };
	} finally {
		await manager.close().catch(error => {
			if (!failure) throw error;
		});
	}
}

for (const masking of [false, true]) {
	it(`matches the real base journal writer across Appendix B with masking ${masking ? "on" : "off"}`, async () => {
		const results: { name: string; line?: string; refusal?: string; error?: string }[] = [];
		for (const [name, make] of [
			...cases.map(({ name, make }): [string, () => unknown] => [name, () => decorated(make())]),
			...customCases,
		]) {
			try {
				results.push({ name, ...(await journalRow(name, make, masking)) });
			} catch (error) {
				results.push({ name, error: String(error) });
			}
		}
		const output = process.env.OMP_TEST_ENTRY_PAYLOAD_ROWS;
		if (output)
			await Bun.write(
				`${output}-${Number(masking)}.jsonl`,
				results.map(row => JSON.stringify(row)).join("\n") + "\n",
			);
		expect(results.filter(row => "error" in row)).toEqual([]);
		expect(results).toHaveLength(cases.length + customCases.length);
		expect(results.find(row => row.name === "image projection")?.line).toContain("blob:sha256:");
		expect(results.find(row => row.name === "ordinary class")?.line).toContain(
			masking ? "[REDACTED:secrets.yml:global#1]" : secret,
		);
		if (!oracleArm) {
			const expected: Record<string, string> = expectedRows[masking ? "masked" : "unmasked"];
			const differences = results.flatMap(row => {
				const actual = row.line ? new Bun.CryptoHasher("sha256").update(row.line).digest("hex") : row.refusal;
				return actual === expected[row.name] ? [] : [{ name: row.name, actual, expected: expected[row.name] }];
			});
			expect(differences).toEqual([]);
		}
	}, 30_000);
}

it.skipIf(oracleArm)("keeps every stock built-in detached at admission and on detached reads", async () => {
	const { snapshotEntryDraft } = await import("../../src/session/entry-ownership");
	const manager = SessionManager.inMemory();
	const failed: string[] = [];
	for (const { name, make, read, change } of cases) {
		try {
			const supplied = decorated(make());
			const expected = read(supplied);
			const id = manager.appendCustomEntry(name, supplied);
			change?.(supplied);
			supplied.extra.text = "caller changed";
			const row = manager.getEntry(id);
			if (row?.type !== "custom") throw new Error("missing custom entry");
			const held = row.data as typeof supplied;
			expect(held).not.toBe(supplied);
			expect(Object.getPrototypeOf(held)).toBe(Object.getPrototypeOf(supplied));
			expect(held.extra.text).toBe(secret);
			expect(read(held)).toEqual(expected);
			const copy = snapshotEntryDraft(row);
			if (copy.type !== "custom") throw new Error("missing custom snapshot");
			const detached = copy.data as typeof supplied;
			expect(detached).not.toBe(held);
			change?.(detached);
			detached.extra.text = "reader changed";
			const selectedAgain = manager.getEntry(id);
			if (selectedAgain?.type !== "custom") throw new Error("missing held custom data");
			expect((selectedAgain.data as typeof supplied).extra.text).toBe(secret);
			expect(read(selectedAgain.data as object)).toEqual(expected);
		} catch (error) {
			failed.push(`${name}: ${String(error)}`);
		}
	}
	expect(failed).toEqual([]);
});

it.skipIf(oracleArm)("normalizes a plain class while keeping null records, Symbols and holes readable", () => {
	const manager = SessionManager.inMemory();
	const report = new PlainReport();
	const record = nullRecord();
	const id = manager.appendCustomEntry("ownership shapes", { report, record });
	report.value = "changed";
	Reflect.set(record, "__proto__", "changed");
	const row = manager.getEntry(id);
	if (row?.type !== "custom") throw new Error("missing ownership shapes");
	const held = row.data as { report: { value: string; method?: unknown }; record: typeof record };
	expect(Object.getPrototypeOf(held.report)).toBe(Object.prototype);
	expect(held.report.method).toBeUndefined();
	expect(held.report.value).toBe(secret);
	expect(Object.getPrototypeOf(held.record)).toBeNull();
	expect(Object.hasOwn(held.record, "__proto__")).toBe(true);
	expect(held.record.__proto__).toBe("own data");
	expect(held.record[symbol]).toEqual({ value: "hidden from JSON" });
	expect(Object.hasOwn(held.record.sparse as object, 1)).toBe(false);
});

it("owns array subclass Symbol data and writes only the array items", async () => {
	using dir = TempDir.createSync("@omp-array-subclass-symbol-");
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir.path(), dir.path(), storage);
	class Items extends Array<string> {}
	const input = new Items("item");
	const marker = { value: "admitted" };
	Reflect.set(input, symbol, marker);
	try {
		const id = manager.appendCustomEntry("array subclass", input);
		marker.value = "caller mutation";
		const held = manager.getEntry(id);
		if (held?.type !== "custom") throw new Error("missing admitted array");
		expect(Reflect.get(held.data as object, symbol)).toEqual({ value: "admitted" });
		await manager.ensureOnDisk();
		await manager.flush();
		expect(await storage.readText(manager.getSessionFile()!)).toContain('"data":["item"]');
	} finally {
		await manager.close();
	}
});

for (const enabled of [false, true]) {
	it(`externalizes images inside an array subclass with masking ${enabled ? "on" : "off"}`, async () => {
		using dir = TempDir.createSync("@omp-array-subclass-image-");
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		await Bun.write(dir.join("secrets.yml"), `- type: plain\n  content: ${secret}\n`);
		manager.setStoreMasking({ enabled: () => enabled, agentDir: dir.path() });
		const picture = { type: "image", mimeType: "image/png", data: image };
		class Images extends Array<typeof picture> {}
		try {
			const plain = manager.appendCustomEntry("plain images", { images: [picture] });
			const subclass = manager.appendCustomEntry("subclass images", { images: new Images(picture) });
			await manager.ensureOnDisk();
			await manager.flush();
			const rows = (await storage.readText(manager.getSessionFile()!))
				.trim()
				.split("\n")
				.map(line => JSON.parse(line));
			const reference = rows.find(row => row.id === plain)?.data.images[0].data;
			expect(reference).toStartWith("blob:sha256:");
			expect(rows.find(row => row.id === subclass)?.data.images[0].data).toBe(reference);
		} finally {
			await manager.close();
		}
	});
}

it("owns object-valued RegExp.lastIndex in both the journal and managed reads", () => {
	const manager = SessionManager.inMemory();
	const cursor = { value: "admitted" };
	const input = /pattern/g;
	Object.defineProperty(input, "lastIndex", { value: cursor });
	Object.freeze(input);
	const id = manager.appendCustomEntry("regexp state", input);
	cursor.value = "caller mutation";
	const read = () => {
		const entry = manager.getEntry(id);
		if (entry?.type !== "custom") throw new Error("missing admitted RegExp");
		return (entry.data as RegExp).lastIndex as unknown as typeof cursor;
	};
	expect(read()).toEqual({ value: "admitted" });
	read().value = "mutation through a read";
	expect(read()).toEqual({ value: "admitted" });
});

for (const trap of ["ownKeys", "getOwnPropertyDescriptor"] as const) {
	it(`reports the Proxy ${trap} trap failure before admission with its cause and path`, () => {
		const manager = SessionManager.inMemory();
		const previous = manager.appendCustomEntry("previous");
		const cause = new Error("payload descriptor unavailable");
		const value = new Proxy(
			{ property: "content" },
			{
				[trap]() {
					throw cause;
				},
			},
		);
		const hooks: string[] = [];
		manager.onEntryAppended = entry => hooks.push(entry.id);
		let caught: unknown;
		try {
			manager.appendCustomEntry("proxy value", { nested: value });
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(TypeError);
		expect((caught as Error).cause).toBe(cause);
		const location = trap === "ownKeys" ? "data.nested" : "data.nested.property";
		expect((caught as Error).message).toContain(`at ${location}:`);
		expect(manager.getLeafId()).toBe(previous);
		expect(manager.getEntries().map(entry => entry.id)).toEqual([previous]);
		expect(hooks).toEqual([]);
	});
}
