import { describe, expect, test } from "bun:test";
import { Settings } from "../../src/config/settings";
import {
	cancelDeferredDiagnostics,
	DeferredDiagnostics,
	disposeDeferredDiagnostics,
} from "../../src/lsp/deferred-diagnostics";
import type { DeferredDiagnosticsEntry, ToolSession } from "../../src/tools";

function sessionFixture(registration: "remover" | "void" | "missing") {
	const changes = new Set<() => void>();
	const disposals = new Set<() => void>();
	const queued: DeferredDiagnosticsEntry[] = [];
	let removed = 0;
	const session: ToolSession = {
		cwd: "/diagnostics-session",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "lsp.diagnosticsDeduplicate": false }),
		queueDeferredDiagnostics: entry => queued.push(entry),
		registerDisposeCallback: callback => {
			disposals.add(callback);
		},
		registerSessionChangeCallback:
			registration === "missing"
				? undefined
				: callback => {
						changes.add(callback);
						if (registration === "void") return;
						return () => {
							removed++;
							changes.delete(callback);
						};
					},
	};
	return { session, changes, disposals, queued, removed: () => removed };
}

describe("deferred diagnostics session ownership", () => {
	test("live session resets cancel stale work without unregistering; disposal removes registration once", () => {
		const fixture = sessionFixture("remover");
		const diagnostics = new DeferredDiagnostics(fixture.session);
		new DeferredDiagnostics(fixture.session);
		expect(fixture.changes.size).toBe(1);
		expect(fixture.disposals.size).toBe(1);
		const beforeChange = diagnostics.begin("target.ts");
		for (const change of fixture.changes) change();
		expect(beforeChange.signal.aborted).toBe(true);
		beforeChange.onDeferredDiagnostics({ messages: ["obsolete finding"], summary: "obsolete", errored: true });
		expect(fixture.queued).toEqual([]);
		expect(fixture.removed()).toBe(0);
		expect(fixture.changes.size).toBe(1);

		const afterChange = diagnostics.begin("target.ts");
		afterChange.onDeferredDiagnostics({ messages: ["live finding"], summary: "live", errored: true });
		expect(fixture.queued.map(entry => entry.summary)).toEqual(["live"]);
		expect(fixture.queued[0]?.isStale()).toBe(false);
		cancelDeferredDiagnostics(fixture.session);
		expect(fixture.queued[0]?.isStale()).toBe(true);
		expect(fixture.removed()).toBe(0);
		expect(fixture.changes.size).toBe(1);

		const pending = diagnostics.begin("pending.ts");
		for (const dispose of fixture.disposals) dispose();
		disposeDeferredDiagnostics(fixture.session);
		for (const dispose of fixture.disposals) dispose();
		expect(fixture.removed()).toBe(1);
		expect(fixture.changes.size).toBe(0);
		expect(pending.signal.aborted).toBe(true);
		pending.onDeferredDiagnostics({ messages: ["disposed finding"], summary: "disposed", errored: true });
		expect(fixture.queued.map(entry => entry.summary)).toEqual(["live"]);
	});

	test.each(["void", "missing"] as const)(
		"disposal cancels and suppresses late work with a %s remover",
		registration => {
			const fixture = sessionFixture(registration);
			const diagnostics = new DeferredDiagnostics(fixture.session);
			const pending = diagnostics.begin("target.ts");
			for (const dispose of fixture.disposals) dispose();
			disposeDeferredDiagnostics(fixture.session);
			expect(pending.signal.aborted).toBe(true);
			pending.onDeferredDiagnostics({ messages: ["late finding"], summary: "late", errored: true });
			expect(fixture.queued).toEqual([]);
			expect(fixture.removed()).toBe(0);
		},
	);
});
