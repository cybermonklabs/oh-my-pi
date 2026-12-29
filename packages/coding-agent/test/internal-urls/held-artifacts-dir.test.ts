/**
 * Contract: `registerHeldArtifactsDir` keeps a dir in the artifacts-dir set (`artifactsDirsFromRegistry`) while
 * anything holds it, takes it out when the last hold lets go or at `end()`, and leaves no callback with a session
 * once the registration no longer needs it.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	artifactsDirsFromRegistry,
	registerHeldArtifactsDir,
	resetRegisteredArtifactDirsForTests,
} from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";

const DIR = "/sessions/held/omp-task-1";

/** A session that reports its disposal: `dispose()` runs the callbacks. */
function disposableSession(): {
	registerDisposeCallback(callback: () => void): () => void;
	dispose(): void;
	callbacks(): number;
} {
	const callbacks = new Set<() => void>();
	return {
		registerDisposeCallback: callback => {
			callbacks.add(callback);
			return () => callbacks.delete(callback);
		},
		dispose: () => {
			for (const callback of callbacks) callback();
			callbacks.clear();
		},
		callbacks: () => callbacks.size,
	};
}

describe("registerHeldArtifactsDir", () => {
	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		resetRegisteredArtifactDirsForTests();
	});
	afterEach(() => {
		AgentRegistry.resetGlobalForTests();
		resetRegisteredArtifactDirsForTests();
	});

	it("stays registered until every hold lets go, and a second release of one hold changes nothing", () => {
		const held = registerHeldArtifactsDir(DIR);
		const first = held.hold();
		const second = held.hold();
		first();
		first();
		expect(artifactsDirsFromRegistry()).toEqual([DIR]);
		second();
		expect(artifactsDirsFromRegistry()).toEqual([]);
	});

	it("leaves the set when its last session is disposed", () => {
		const held = registerHeldArtifactsDir(DIR);
		const parent = disposableSession();
		const other = disposableSession();
		held.holdUntilDisposed(parent);
		held.holdUntilDisposed(other);
		parent.dispose();
		expect(artifactsDirsFromRegistry()).toEqual([DIR]);
		other.dispose();
		expect(artifactsDirsFromRegistry()).toEqual([]);
	});

	it("takes back the callbacks it left with live sessions when it ends early, and is not held again", () => {
		const held = registerHeldArtifactsDir(DIR);
		const parent = disposableSession();
		held.holdUntilDisposed(parent);
		held.end();
		expect(artifactsDirsFromRegistry()).toEqual([]);
		expect(parent.callbacks()).toBe(0);
		held.holdUntilDisposed(parent);
		held.hold()();
		expect(parent.callbacks()).toBe(0);
		expect(artifactsDirsFromRegistry()).toEqual([]);
	});

	it("drops a disposed session's callback while another hold goes on, so its end calls nothing of that session", () => {
		// What a session hands back to take its callback back closes over that session; kept after the session is
		// disposed, it would keep the session for as long as a kept-alive child holds the dir.
		const held = registerHeldArtifactsDir(DIR);
		const releaseChild = held.hold();
		const callbacks = new Set<() => void>();
		let calledBack = 0;
		held.holdUntilDisposed({
			registerDisposeCallback: callback => {
				callbacks.add(callback);
				return () => {
					calledBack++;
					callbacks.delete(callback);
				};
			},
		});
		for (const callback of callbacks) callback();
		expect(artifactsDirsFromRegistry()).toEqual([DIR]);
		releaseChild();
		expect(artifactsDirsFromRegistry()).toEqual([]);
		expect(calledBack).toBe(0);
	});

	it("lets go at once for a session whose disposal has begun, which may already have run its callbacks", () => {
		// If this regresses, a dir registered after its session drained its disposal callbacks (a launch whose setup
		// outlasted the session's disposal) stays in the set for the life of the process.
		const held = registerHeldArtifactsDir(DIR);
		const late = disposableSession();
		late.dispose();
		held.holdUntilDisposed({ ...late, isDisposed: () => true });
		expect(late.callbacks()).toBe(0);
		expect(artifactsDirsFromRegistry()).toEqual([]);
	});

	it("keeps nothing of a session that runs the callback while taking it", () => {
		const held = registerHeldArtifactsDir(DIR);
		const releaseOther = held.hold();
		let detached = 0;
		held.holdUntilDisposed({
			registerDisposeCallback: callback => {
				callback();
				return () => {
					detached++;
				};
			},
		});
		expect(artifactsDirsFromRegistry()).toEqual([DIR]);
		releaseOther();
		expect(artifactsDirsFromRegistry()).toEqual([]);
		expect(detached).toBe(0);
	});

	it("holds for the life of the process for a session that cannot report its disposal", () => {
		const held = registerHeldArtifactsDir(DIR);
		held.holdUntilDisposed({});
		held.hold()();
		expect(artifactsDirsFromRegistry()).toEqual([DIR]);
	});
});
