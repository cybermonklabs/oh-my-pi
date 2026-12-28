import { expect, it } from "bun:test";
import * as childProcess from "node:child_process";
import * as fsPromises from "node:fs/promises";
import * as net from "node:net";
import * as timers from "node:timers";
import * as promiseTimers from "node:timers/promises";
import { IpcConnection } from "@oh-my-pi/pi-natives";
import { hostWorkWrappers, installHostWork, runHostOperation } from "@oh-my-pi/pi-utils/host-work";
import { apiInventory } from "../fixtures/pending-work-api-inventory";
import { finiteStarts } from "../fixtures/pending-work-finite-starts";
import { starts } from "../fixtures/pending-work-host-starts";

const scopes = {
	globalThis,
	Bun,
	scheduler: promiseTimers.scheduler,
	"node:child_process": childProcess,
	"node:fs/promises": fsPromises,
	"node:net": net,
	"node:timers": timers,
	"node:timers/promises": promiseTimers,
};

function drift(): string[] {
	const issues: string[] = [];
	for (const [scope, target] of Object.entries(scopes)) {
		const seen = new Set(
			Object.getOwnPropertyNames(target).filter(name => typeof Reflect.get(target, name) === "function"),
		);
		if (!seen.size) issues.push(`${scope}: runtime enumeration returned no callables`);
		const classified = new Set<string>();
		for (const group of apiInventory[scope as keyof typeof scopes]) {
			for (const name of group.names) {
				if (!seen.has(name)) issues.push(`${scope}.${name}: missing from runtime`);
				if (classified.has(name)) issues.push(`${scope}.${name}: classified more than once`);
				classified.add(name);
			}
		}
		for (const name of seen) {
			if (!classified.has(name)) issues.push(`${scope}.${name}: requires classification`);
		}
	}
	return issues.sort();
}

it("classifies every callable exposed by the reviewed runtime surfaces", () => {
	expect(drift()).toEqual([]);
});

it("flags a new callable on the actual Bun object and ignores a non-callable", () => {
	Object.defineProperty(Bun, "__pendingWorkNewData", { value: 42, configurable: true });
	Object.defineProperty(Bun, "__pendingWorkNewStart", { value: async () => {}, configurable: true });
	try {
		expect(drift()).toEqual(["Bun.__pendingWorkNewStart: requires classification"]);
	} finally {
		Reflect.deleteProperty(Bun, "__pendingWorkNewStart");
		Reflect.deleteProperty(Bun, "__pendingWorkNewData");
	}
});

it("installs each reviewed wrapper and requires an operation fixture for every start", () => {
	installHostWork();
	const expected = new Map<string, unknown>();
	for (const [scope, target] of Object.entries(scopes)) {
		for (const group of apiInventory[scope as keyof typeof scopes]) {
			if (group.status !== "wrapped") continue;
			for (const name of group.names) {
				const entry = scope === "globalThis" ? name : `${scope}.${name}`;
				expected.set(entry, Reflect.get(target, name));
			}
		}
	}
	for (const method of ["text", "json", "arrayBuffer"]) {
		expected.set(`Response.${method}`, Reflect.get(Response.prototype, method));
	}
	for (const method of ["then", "run"]) {
		expected.set(`Bun.$.ShellPromise.${method}`, Reflect.get(Bun.$.ShellPromise.prototype, method));
	}
	const names = Array.from(expected.keys()).sort();
	expect(Array.from(hostWorkWrappers.keys()).sort()).toEqual(names);
	for (const [name, value] of expected) expect(hostWorkWrappers.get(name)).toBe(value);
	expect(Reflect.get(globalThis, Symbol.for("@oh-my-pi/pi-natives/actor-work"))).toBe(runHostOperation);
	const cancellations = new Set(["clearTimeout", "clearInterval", "clearImmediate"]);
	expect([...Object.keys(starts), ...Object.keys(finiteStarts)].sort()).toEqual(
		[...names.filter(name => !cancellations.has(name)), "pi-natives"].sort(),
	);
});

it("preserves native class identity at the work boundary", () => {
	expect(IpcConnection.prototype.constructor).toBe(IpcConnection);
});
