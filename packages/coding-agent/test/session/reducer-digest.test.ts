import { afterEach, expect, it, vi } from "bun:test";
import type { CompactionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	registerSessionReducer,
	type SessionReducer,
	sessionReducerIdentities,
	sessionReducersDigest,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { isRecord } from "@oh-my-pi/pi-utils";
import { assistantMsg } from "../utilities";

afterEach(() => vi.restoreAllMocks());

function countingReducer(id: string): SessionReducer<{ count: number }, number> {
	return {
		id,
		version: 1,
		scope: "path",
		retains: "the count of entries",
		init: () => ({ count: 0 }),
		step(state) {
			state.count++;
		},
		read: state => state.count,
		validate: (state): state is { count: number } => isRecord(state) && typeof state.count === "number",
	};
}

it("reads each settings function once per reducer read and hashes only when the digest's inputs change", () => {
	let limit = 1;
	let settingsReads = 0;
	const reducer = countingReducer("digest-cost.settings");
	registerSessionReducer(reducer, {
		settings: () => {
			settingsReads++;
			return { limit };
		},
	});
	const session = SessionManager.inMemory();
	session.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
	expect(session.readReducer(reducer)).toBe(1);

	const hashes = vi.spyOn(Bun.CryptoHasher.prototype, "update");
	settingsReads = 0;
	for (let read = 0; read < 20; read++) expect(session.readReducer(reducer)).toBe(1);
	expect(settingsReads).toBe(20);
	expect(hashes).not.toHaveBeenCalled();

	const before = sessionReducersDigest();
	limit = 2;
	const changed = sessionReducersDigest();
	expect(changed).not.toBe(before);
	expect(sessionReducersDigest()).toBe(changed);
	registerSessionReducer(countingReducer("digest-cost.registered"));
	expect(sessionReducersDigest()).not.toBe(changed);
});

it("follows a settings object given at registration when it changes in place", () => {
	const settings = { window: 3 };
	registerSessionReducer(countingReducer("digest-cost.object-settings"), { settings });
	const before = sessionReducersDigest();
	settings.window = 4;
	expect(sessionReducersDigest()).not.toBe(before);
});

it("takes the digest again when a reducer is registered again with another module hash", () => {
	const reducer = countingReducer("digest-cost.rebound");
	registerSessionReducer(reducer, { owner: "digest-cost.extension", moduleHash: "one" });
	const before = sessionReducersDigest();
	registerSessionReducer(reducer, { owner: "digest-cost.extension", moduleHash: "two" });
	expect(sessionReducersDigest()).not.toBe(before);
});

it("takes the digest again when a registered declaration changes in place", () => {
	const reducer = countingReducer("digest-cost.declaration");
	const declaration = reducer as { scope: "path" | "file"; version: number; retains: string };
	registerSessionReducer(reducer);
	const session = SessionManager.inMemory();
	const root = session.appendMessage({ role: "user", content: "root", timestamp: Date.now() });
	session.appendMessage({ role: "user", content: "active branch", timestamp: Date.now() });
	session.appendMessageToBranch({ role: "user", content: "other branch", timestamp: Date.now() }, root);
	expect(session.readReducer(reducer)).toBe(2);
	const digests = [sessionReducersDigest()];
	declaration.scope = "file";
	digests.push(sessionReducersDigest());
	expect(session.readReducer(reducer)).toBe(3);
	declaration.version = 2;
	digests.push(sessionReducersDigest());
	declaration.retains = "the count of entries, and more";
	digests.push(sessionReducersDigest());
	expect(new Set(digests).size).toBe(4);
});

it("compares a settings value as the digest serializes it, under its key", () => {
	let limit = 1;
	// A value's toJSON sees the key it is serialized under; the digest serializes settings under "settings".
	const settings = { toJSON: (key: string) => (key === "settings" ? limit : "constant") };
	registerSessionReducer(countingReducer("digest-cost.keyed-settings"), { settings: () => settings });
	const before = sessionReducersDigest();
	limit = 2;
	expect(sessionReducersDigest()).not.toBe(before);
});

it("calls a settings function with no receiver, as sessionReducerIdentities does", () => {
	const receivers: unknown[] = [];
	registerSessionReducer(countingReducer("digest-cost.receiver"), {
		settings: function (this: unknown) {
			receivers.push(this);
			return 1;
		},
	});
	sessionReducerIdentities();
	sessionReducersDigest();
	expect(receivers).toEqual([undefined, undefined]);
});

/** The digest as session-reducers.ts took it before the memo: SHA-256 of the identities' canonical JSON. */
function unmemoizedDigest(): string {
	const text = JSON.stringify(sessionReducerIdentities(), (_key, item) =>
		isRecord(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : item,
	);
	return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

it("serializes the settings only after every settings function ran, as the digest without a memo does", () => {
	const shared = { limit: 1 };
	let desired = 1;
	registerSessionReducer(countingReducer("digest-cost.shared.a"), {
		settings: () => {
			shared.limit = 1;
			return shared;
		},
	});
	// Read after the first in id order, it changes the value the first returned.
	registerSessionReducer(countingReducer("digest-cost.shared.z"), {
		settings: () => {
			shared.limit = desired;
			return null;
		},
	});
	const before = sessionReducersDigest();
	expect(before).toBe(unmemoizedDigest());
	desired = 2;
	const after = sessionReducersDigest();
	expect(after).not.toBe(before);
	expect(after).toBe(unmemoizedDigest());
});

it("runs a settings value's toJSON once per digest and hashes what it returned", () => {
	let calls = 0;
	let counting = true;
	// While counting, each call returns another value, as a stateful serializer does.
	registerSessionReducer(countingReducer("digest-cost.serializer"), {
		settings: { toJSON: () => (counting ? ++calls : 0) },
	});
	try {
		const digest = sessionReducersDigest();
		expect(calls).toBe(1);
		calls = 0;
		expect(digest).toBe(unmemoizedDigest());
	} finally {
		counting = false;
	}
});

it("reads the settings functions in id order, as sessionReducerIdentities does", () => {
	const reads: string[] = [];
	let limit = 0;
	registerSessionReducer(countingReducer("digest-cost.order.z"), {
		settings: () => {
			reads.push("z");
			return limit;
		},
	});
	registerSessionReducer(countingReducer("digest-cost.order.a"), {
		settings: () => {
			reads.push("a");
			limit = 2;
			return limit;
		},
	});
	const digest = sessionReducersDigest();
	expect(reads).toEqual(["a", "z"]);
	limit = 0;
	expect(digest).toBe(unmemoizedDigest());
});

it("hashes each settings value as the digest without a memo does", () => {
	// An own "__proto__" key, integer-like keys, -0, 1e21, a lone surrogate, a Date and a toJSON given its key.
	const settings: Record<string, unknown> = JSON.parse('{"__proto__": {"own": true}}');
	Object.assign(settings, {
		b: [-0, 1e21, "\ud800", "é", null],
		10: "ten",
		9: "nine",
		when: new Date(0),
		nested: { toJSON: (key: string) => `under ${key}` },
	});
	registerSessionReducer(countingReducer("digest-cost.json"), { settings });
	expect(sessionReducersDigest()).toBe(unmemoizedDigest());
	settings.b = [1];
	expect(sessionReducersDigest()).toBe(unmemoizedDigest());
});

it("takes the digest again when an object in a declaration field changes in place", () => {
	const reducer = countingReducer("digest-cost.object-field");
	registerSessionReducer(reducer);
	// Outside its declared type, a live field can hold an object, which the digest serializes by its contents.
	const scope = { kind: "path" };
	Reflect.set(reducer, "scope", scope);
	try {
		const before = sessionReducersDigest();
		scope.kind = "file";
		const after = sessionReducersDigest();
		expect(after).not.toBe(before);
		expect(after).toBe(unmemoizedDigest());
	} finally {
		Reflect.set(reducer, "scope", "path");
	}
});

it("serializes a declaration field before the settings after it, as the digest without a memo does", () => {
	const settings = { limit: 1 };
	const calls: string[] = [];
	const reducer = countingReducer("digest-cost.declaration-order");
	registerSessionReducer(reducer, {
		settings: {
			toJSON: () => {
				calls.push(`settings ${settings.limit}`);
				return settings.limit;
			},
		},
	});
	// Outside its type, a scope whose toJSON changes the settings, which the digest serializes after the scope.
	Reflect.set(reducer, "scope", {
		toJSON: () => {
			calls.push("scope");
			settings.limit = 2;
			return "path";
		},
	});
	try {
		const digest = sessionReducersDigest();
		expect(calls).toEqual(["scope", "settings 2"]);
		calls.length = 0;
		settings.limit = 1;
		expect(digest).toBe(unmemoizedDigest());
		expect(calls).toEqual(["scope", "settings 2"]);
	} finally {
		Reflect.set(reducer, "scope", "path");
	}
});

it("takes the digest again when a callable declaration field serializes otherwise", () => {
	const reducer = countingReducer("digest-cost.callable-field");
	registerSessionReducer(reducer);
	let scope = "path";
	// Outside its type, a function with a toJSON, which the digest serializes as toJSON returns.
	Reflect.set(
		reducer,
		"scope",
		Object.assign(() => {}, { toJSON: () => scope }),
	);
	try {
		const before = sessionReducersDigest();
		scope = "file";
		const after = sessionReducersDigest();
		expect(after).not.toBe(before);
		expect(after).toBe(unmemoizedDigest());
	} finally {
		Reflect.set(reducer, "scope", "path");
	}
});

it("serializes the settings once under an inherited toJSON, as the digest without a memo does", () => {
	registerSessionReducer(countingReducer("digest-cost.inherited-to-json"), { settings: [1] });
	let calls = 0;
	// An inherited toJSON that appends to an array it serializes under the key "settings".
	Object.defineProperty(Array.prototype, "toJSON", {
		configurable: true,
		value(this: unknown[], key: string) {
			if (key !== "settings") return this;
			calls++;
			return [...this, 2];
		},
	});
	try {
		const digest = sessionReducersDigest();
		expect(calls).toBe(1);
		calls = 0;
		expect(digest).toBe(unmemoizedDigest());
	} finally {
		Reflect.deleteProperty(Array.prototype, "toJSON");
	}
});

it("takes the digest as defined under an inherited toJSON that serializes the identities otherwise", () => {
	registerSessionReducer(countingReducer("digest-cost.identities-to-json"));
	const before = sessionReducersDigest();
	let digest = "";
	let reference = "";
	// An inherited toJSON that adds an entry to the array the digest serializes at its root.
	Object.defineProperty(Array.prototype, "toJSON", {
		configurable: true,
		value(this: unknown[], key: string) {
			return key === "" ? [...this, "added"] : this;
		},
	});
	try {
		digest = sessionReducersDigest();
		reference = unmemoizedDigest();
	} finally {
		Reflect.deleteProperty(Array.prototype, "toJSON");
	}
	expect(digest).toBe(reference);
	expect(digest).not.toBe(before);
	expect(sessionReducersDigest()).toBe(before);
});

it("lists a reducer whose id changes while it registers", () => {
	registerSessionReducer(countingReducer("digest-cost.inserted.a"));
	const inserted = () =>
		sessionReducerIdentities()
			.map(({ id }) => id)
			.filter(id => id.startsWith("digest-cost.inserted."));
	expect(inserted()).toEqual(["digest-cost.inserted.a"]);
	const incoming = countingReducer("digest-cost.inserted.a");
	registerSessionReducer(incoming, {
		// Read after the registry looked the id up, it moves the registration to an id the registry does not hold yet.
		get settings() {
			Reflect.set(incoming, "id", "digest-cost.inserted.b");
			return undefined;
		},
	});
	expect(inserted()).toEqual(["digest-cost.inserted.a", "digest-cost.inserted.b"]);
});

it("gives an identity only the fields the memo compares", () => {
	registerSessionReducer(countingReducer("digest-cost.fields"), { settings: 1 });
	const identity = sessionReducerIdentities().find(({ id }) => id === "digest-cost.fields");
	// The memo names each field but the settings: a field added to the identities must be added to it too.
	expect(Object.keys(identity ?? {}).sort()).toEqual([
		"id",
		"moduleHash",
		"owner",
		"retains",
		"scope",
		"settings",
		"version",
	]);
});

it("takes the digest again when a registration's owner changes", () => {
	const reducer = countingReducer("digest-cost.owner");
	registerSessionReducer(reducer, { owner: "extension-a" });
	const before = sessionReducersDigest();
	let reads = 0;
	// An owner read twice: as the owner the registry holds, for the check, then as another, for the registration.
	registerSessionReducer(reducer, {
		get owner() {
			return ++reads === 1 ? "extension-a" : "extension-b";
		},
	});
	expect(sessionReducerIdentities().find(({ id }) => id === "digest-cost.owner")?.owner).toBe("extension-b");
	const after = sessionReducersDigest();
	expect(after).not.toBe(before);
	expect(after).toBe(unmemoizedDigest());
});

it("takes the hash once for a declaration field that is not a number", () => {
	const reducer = countingReducer("digest-cost.nan");
	registerSessionReducer(reducer);
	// Outside its type, a live version that is NaN, which the digest serializes as null.
	Reflect.set(reducer, "version", Number.NaN);
	try {
		const digest = sessionReducersDigest();
		const hashes = vi.spyOn(Bun.CryptoHasher.prototype, "update");
		expect(sessionReducersDigest()).toBe(digest);
		expect(hashes).not.toHaveBeenCalled();
		expect(digest).toBe(unmemoizedDigest());
	} finally {
		Reflect.set(reducer, "version", 1);
	}
});

/** A session with `compactions` compactions, each with a resume record, and turns before, between and after them. */
function compactedSession(compactions: number): SessionManager {
	const session = SessionManager.inMemory();
	for (let round = 0; round <= compactions; round++) {
		let kept = "";
		for (let turn = 0; turn < 3; turn++) {
			const id = session.appendMessage({ role: "user", content: `request ${round}.${turn}`, timestamp: Date.now() });
			if (turn === 1) kept = id;
			session.appendMessage(assistantMsg(`answer ${round}.${turn}`));
		}
		if (round < compactions) {
			const compaction = session.appendCompaction(`Summary ${round}`, undefined, kept, 1_000);
			expect((session.getEntry(compaction) as CompactionEntry).resume).toBeDefined();
		}
	}
	return session;
}

function countedSettings(id: string): { reducer: SessionReducer<{ count: number }, number>; reads: () => number } {
	let reads = 0;
	const reducer = countingReducer(id);
	registerSessionReducer(reducer, {
		settings: () => {
			reads++;
			return { limit: 1 };
		},
	});
	return { reducer, reads: () => reads };
}

it("reads each settings function once on a first read that starts from a resume record", () => {
	const { reducer, reads } = countedSettings("digest-cost.record-start");
	const session = compactedSession(1);
	const before = reads();
	expect(session.readReducer(reducer)).toBe(session.getLoadedBranch().length);
	expect(reads() - before).toBe(1);
});

it("reads each settings function once on a first read that refuses two resume records", () => {
	const { reducer, reads } = countedSettings("digest-cost.record-refused");
	const session = compactedSession(2);
	const before = reads();
	// A clock behind both records' build times refuses each after admitting it.
	expect(session.readReducer(reducer, undefined, Date.now() - 60_000)).toBe(session.getLoadedBranch().length);
	expect(reads() - before).toBe(1);
});

// The tests below register reducers whose ids are objects, outside the declared type. The registry keeps every id, so
// they come last.

it("serializes an id outside its type under its key, as the digest without a memo does", () => {
	const keys: string[] = [];
	const reducer = countingReducer("placeholder");
	Reflect.set(reducer, "id", {
		toJSON(key: string) {
			keys.push(key);
			return "digest-cost.object-id";
		},
	});
	registerSessionReducer(reducer);
	const digest = sessionReducersDigest();
	expect(keys).toEqual(["id"]);
	keys.length = 0;
	expect(digest).toBe(unmemoizedDigest());
});

it("orders an id outside its type by its string conversion at each call, as the registry's sort does", () => {
	let name = "digest-cost.object-order.a";
	const reducer = countingReducer("placeholder");
	Reflect.set(reducer, "id", { toString: () => name });
	registerSessionReducer(reducer);
	registerSessionReducer(countingReducer("digest-cost.object-order.m"));
	const order = () =>
		sessionReducerIdentities()
			.map(({ id }) => String(id))
			.filter(id => id.startsWith("digest-cost.object-order."));
	expect(order()).toEqual(["digest-cost.object-order.a", "digest-cost.object-order.m"]);
	name = "digest-cost.object-order.z";
	expect(order()).toEqual(["digest-cost.object-order.m", "digest-cost.object-order.z"]);
});
