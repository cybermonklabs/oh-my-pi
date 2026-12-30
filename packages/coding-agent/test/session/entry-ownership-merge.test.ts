import { expect, it } from "bun:test";
import { entryRepresentation } from "../../src/session/entry-ownership";
import type { SessionEntry, SessionEntryDraft } from "../../src/session/session-entries";
import { SessionManager } from "../../src/session/session-manager";

function custom(entry: SessionEntry | SessionEntryDraft | undefined): object {
	if (entry?.type !== "custom" || !entry.data || typeof entry.data !== "object")
		throw new Error("missing custom data");
	return entry.data;
}

function field(holder: object, key: PropertyKey, value: unknown) {
	Object.defineProperty(holder, key, { value, enumerable: true, writable: true, configurable: true });
}

function at(entryId: string, path: string) {
	return `Conflicting session entry edit for ${entryId} at ${path}`;
}

it("M1 control keeps disjoint string additions, deletions and updates in a null-prototype record", () => {
	const manager = SessionManager.inMemory();
	const record = Object.create(null) as Record<string, unknown>;
	Object.assign(record, { deleteOuter: true, deleteInner: true, inner: "old", "02": "numeric-looking" });
	field(record, "__proto__", "own data");
	const id = manager.appendCustomEntry("M1", record);
	const revision = manager.bodyRevision;
	manager.updateEntryBody(id, outer => {
		const body = custom(outer);
		field(body, "outerOnly", 7);
		field(body, "02", "outer edit");
		field(body, "__proto__", "outer own data");
		Reflect.deleteProperty(body, "deleteOuter");
		manager.updateEntryBody(id, inner => {
			const held = custom(inner);
			field(held, "inner", "inner edit");
			field(held, "liveOnly", 8);
			Reflect.deleteProperty(held, "deleteInner");
		});
	});
	const merged = custom(manager.getEntry(id));
	expect(Object.getPrototypeOf(merged)).toBeNull();
	expect(Object.hasOwn(merged, "__proto__")).toBe(true);
	expect(Object.getOwnPropertyDescriptor(merged, "__proto__")?.value).toBe("outer own data");
	expect(
		Object.entries(merged)
			.filter(([key]) => key !== "__proto__")
			.sort(),
	).toEqual([
		["02", "outer edit"],
		["inner", "inner edit"],
		["liveOnly", 8],
		["outerOnly", 7],
	]);
	expect(manager.bodyRevision).toBe(revision + 2);
});

it("M2 merges same-length indices, array extras and holes by own-key identity", () => {
	const manager = SessionManager.inMemory();
	const extra = Symbol("array extra");
	const items = ["left", , "right", undefined];
	field(items, "name", "old");
	field(items, extra, "old Symbol");
	const id = manager.appendCustomEntry("M2", { items });
	manager.updateEntryBody(id, outer => {
		const array = Reflect.get(custom(outer), "items") as unknown[];
		field(array, 1, undefined);
		field(array, "name", "outer");
		field(array, extra, "outer Symbol");
		manager.updateEntryBody(id, inner => {
			const live = Reflect.get(custom(inner), "items") as unknown[];
			live[2] = "inner";
			field(live, "liveOnly", "kept");
		});
	});
	const merged = Reflect.get(custom(manager.getEntry(id)), "items") as unknown[];
	expect(merged.length).toBe(4);
	expect(Object.hasOwn(merged, 1)).toBe(true);
	expect(Object.hasOwn(merged, 3)).toBe(true);
	expect(merged[2]).toBe("inner");
	expect(Reflect.get(merged, "name")).toBe("outer");
	expect(Reflect.get(merged, "liveOnly")).toBe("kept");
	expect(Reflect.get(merged, extra)).toBe("outer Symbol");
	const revision = manager.bodyRevision;
	manager.updateEntryBody(id, draft => {
		const array = Reflect.get(custom(draft), "items") as unknown[];
		array.length = 6;
		array[5] = "one-sided growth";
	});
	const grown = Reflect.get(custom(manager.getEntry(id)), "items") as unknown[];
	expect(grown.length).toBe(6);
	expect(Object.hasOwn(grown, 4)).toBe(false);
	expect(grown[5]).toBe("one-sided growth");
	expect(manager.bodyRevision).toBe(revision + 1);
});

it("M3 rejects a conflicting Symbol path without disturbing a same-named string or inner revision", () => {
	const manager = SessionManager.inMemory();
	const key = Symbol("x");
	const id = manager.appendCustomEntry("M3", { [key]: 1, "Symbol(x)": 2, distinct: 3 });
	const revision = manager.bodyRevision;
	expect(() =>
		manager.updateEntryBody(id, outer => {
			const body = custom(outer);
			field(body, "distinct", 4);
			field(body, key, 5);
			manager.updateEntryBody(id, inner => {
				field(custom(inner), key, 6);
				field(custom(inner), "Symbol(x)", 7);
			});
		}),
	).toThrow(at(id, "data.Symbol(x)"));
	const held = custom(manager.getEntry(id));
	expect([Reflect.get(held, key), Reflect.get(held, "Symbol(x)"), Reflect.get(held, "distinct")]).toEqual([6, 7, 3]);
	expect(manager.bodyRevision).toBe(revision + 1);
});

for (const key of ["hidden", Symbol("hidden")]) {
	it(`M4 rejects added and changed hidden descriptors for ${String(key)}`, () => {
		for (const present of [false, true]) {
			const manager = SessionManager.inMemory();
			const payload = { prior: 1 };
			if (present) field(payload, key, "original");
			const id = manager.appendCustomEntry("M4", payload);
			const revision = manager.bodyRevision;
			expect(() =>
				manager.updateEntryBody(id, draft => {
					const body = custom(draft);
					field(body, "prior", 7);
					Object.defineProperty(body, key, {
						value: "changed",
						enumerable: false,
						writable: true,
						configurable: true,
					});
				}),
			).toThrow(at(id, `data.${String(key)}`));
			const held = custom(manager.getEntry(id));
			expect(Reflect.get(held, "prior")).toBe(1);
			expect(Reflect.get(held, key)).toBe(present ? "original" : undefined);
			expect(manager.bodyRevision).toBe(revision);
		}
	});

	it(`M4 refuses deletion or replacement of a container with an existing hidden ${String(key)}`, () => {
		for (const replace of [false, true]) {
			const manager = SessionManager.inMemory();
			const id = manager.appendCustomEntry("M4 existing", { prior: 1, nested: { another: 2 } });
			const held = custom(manager.getEntry(id));
			const nested = entryRepresentation(Reflect.get(held, "nested") as object);
			Object.defineProperty(nested, key, { value: 3, enumerable: false, configurable: true, writable: true });
			const revision = manager.bodyRevision;
			expect(() =>
				manager.updateEntryBody(id, draft => {
					const body = custom(draft);
					field(body, "prior", 5);
					if (replace) field(body, "nested", { another: 6 });
					else Reflect.deleteProperty(Reflect.get(body, "nested") as object, key);
				}),
			).toThrow(at(id, `data.nested.${String(key)}`));
			expect(Reflect.get(held, "prior")).toBe(1);
			expect(Reflect.get(nested, "another")).toBe(2);
			expect(Reflect.get(nested, key)).toBe(3);
			expect(manager.bodyRevision).toBe(revision);
		}
	});
}

it("M5 validates descriptor changes before evaluating draft or live accessors", () => {
	let accessorCalls = 0;
	const get = () => {
		accessorCalls++;
		return "unchanged";
	};
	const set = () => {
		accessorCalls++;
	};
	const descriptors: PropertyDescriptor[] = [
		{ get },
		{ set },
		{ get, set },
		{ value: "unchanged", writable: false },
		{ value: "unchanged", writable: true, configurable: false },
	];
	for (const descriptor of descriptors) {
		const manager = SessionManager.inMemory();
		const id = manager.appendCustomEntry("M5 draft", { same: "unchanged", other: 1 });
		const revision = manager.bodyRevision;
		expect(() =>
			manager.updateEntryBody(id, draft => {
				field(custom(draft), "other", 2);
				Object.defineProperty(custom(draft), "same", { enumerable: true, configurable: true, ...descriptor });
			}),
		).toThrow(at(id, "data.same"));
		expect(Reflect.get(custom(manager.getEntry(id)), "other")).toBe(1);
		expect(manager.bodyRevision).toBe(revision);
	}
	const manager = SessionManager.inMemory();
	const id = manager.appendCustomEntry("M5 live", { same: "unchanged", other: 1 });
	Object.defineProperty(entryRepresentation(custom(manager.getEntry(id))), "same", {
		get,
		enumerable: true,
		configurable: true,
	});
	const revision = manager.bodyRevision;
	expect(() => manager.updateEntryBody(id, draft => field(custom(draft), "other", 2))).toThrow(at(id, "data.same"));
	expect(manager.bodyRevision).toBe(revision);
	expect(accessorCalls).toBe(0);
});

for (const overlap of ["class", "container kind", "cycle"] as const) {
	it(`M6 control rejects an overlapping ${overlap} change and preserves the completed inner write`, () => {
		const manager = SessionManager.inMemory();
		const original: Record<string, unknown> = { inner: 1, outer: 2 };
		if (overlap === "cycle") original.self = original;
		const id = manager.appendCustomEntry("M6", {
			target: overlap === "class" ? new Date(0) : original,
			unrelated: "held",
		});
		const revision = manager.bodyRevision;
		expect(() =>
			manager.updateEntryBody(id, outer => {
				field(custom(outer), "unrelated", "discarded");
				if (overlap === "class") field(custom(outer), "target", new Date(1_000));
				else if (overlap === "container kind") field(custom(outer), "target", ["changed type"]);
				else field(Reflect.get(custom(outer), "target") as object, "outer", 4);
				manager.updateEntryBody(id, inner => {
					if (overlap === "class") field(custom(inner), "target", new Date(2_000));
					else field(Reflect.get(custom(inner), "target") as object, "inner", 3);
				});
			}),
		).toThrow(at(id, overlap === "cycle" ? "data.target.self" : "data.target"));
		const held = custom(manager.getEntry(id));
		expect(Reflect.get(held, "unrelated")).toBe("held");
		const target = Reflect.get(held, "target");
		if (overlap === "class") expect((target as Date).getTime()).toBe(2_000);
		else {
			expect(Reflect.get(target as object, "inner")).toBe(3);
			expect(Reflect.get(target as object, "outer")).toBe(2);
		}
		expect(manager.bodyRevision).toBe(revision + 1);
	});
}
