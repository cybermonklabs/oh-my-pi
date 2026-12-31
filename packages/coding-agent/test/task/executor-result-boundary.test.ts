import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { errorText } from "@oh-my-pi/pi-utils";
import { executorOptions, fakeSession, mockCreateAgentSession, yieldEnd } from "../helpers/ucodingagen9";

/** A step the run takes after its child yielded; each row fails one of them. */
type Step = "accept" | "reap" | "unregister" | "history" | "release";

let scratch: string;

beforeEach(async () => {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	scratch = await fs.mkdtemp(path.join(os.tmpdir(), "omp-result-boundary-"));
});

afterEach(async () => {
	vi.restoreAllMocks();
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	await fs.rm(scratch, { recursive: true, force: true });
});

/** A thrown value `String()` cannot convert: a step that formats it with `String()` throws again. */
function unprintable(): unknown {
	return Object.create(null);
}

/**
 * Runs one one-shot child that yields `{ answer: "child answer 42" }`. Records, in order, each registry and job
 * manager step the run takes for the child's id, with whether the child had yielded by then; the step named `fault`
 * throws an unprintable value (the first reap rejects with one).
 */
async function runChild(id: string, fault: Step | undefined) {
	const registry = AgentRegistry.global();
	const manager = new AsyncJobManager({});
	let yielded = false;
	const fake = fakeSession({
		onPrompt: session => {
			session.emit(yieldEnd({ answer: "child answer 42" }));
			yielded = true;
		},
	});
	mockCreateAgentSession(() => {
		// Session creation registers the spawned agent.
		registry.register({ id, displayName: id, kind: "sub", session: fake.session, status: "running" });
		return fake.session;
	});
	const steps: Array<{ step: Step; yielded: boolean; detail?: unknown }> = [];
	const reach = (step: Step, detail?: unknown): boolean => {
		steps.push({ step, yielded, ...(detail === undefined ? {} : { detail }) });
		return fault === step;
	};

	const markResultAccepted = registry.markResultAccepted.bind(registry);
	vi.spyOn(registry, "markResultAccepted").mockImplementation((agentId, expected, responseAt) => {
		if (agentId === id && reach("accept")) throw unprintable();
		return markResultAccepted(agentId, expected, responseAt);
	});
	const setHistory = registry.setHistory.bind(registry);
	vi.spyOn(registry, "setHistory").mockImplementation((agentId, history, expectedSessionFile) => {
		if (agentId === id && history.outputPath !== undefined && reach("history", history.outputPath)) {
			throw unprintable();
		}
		return setHistory(agentId, history, expectedSessionFile);
	});
	const unregister = registry.unregister.bind(registry);
	vi.spyOn(registry, "unregister").mockImplementation((agentId, expected) => {
		if (agentId === id && reach("unregister")) throw unprintable();
		return unregister(agentId, expected);
	});
	const granted: string[] = [];
	const reserveLaunch = registry.reserveLaunch.bind(registry);
	vi.spyOn(registry, "reserveLaunch").mockImplementation((agentId, token) => {
		const reserved = reserveLaunch(agentId, token);
		if (agentId === id && token === undefined && reserved !== undefined) granted.push(reserved);
		return reserved;
	});
	const launchReleased = Promise.withResolvers<void>();
	const releaseLaunch = registry.releaseLaunch.bind(registry);
	vi.spyOn(registry, "releaseLaunch").mockImplementation((agentId, token) => {
		if (agentId !== id) return releaseLaunch(agentId, token);
		launchReleased.resolve();
		if (reach("release", token)) throw unprintable();
		releaseLaunch(agentId, token);
	});
	let reaps = 0;
	const reapOwnerJobs = manager.cancelAndReapOwnerJobs.bind(manager);
	vi.spyOn(manager, "cancelAndReapOwnerJobs").mockImplementation((ownerId, deadlineAt) => {
		if (ownerId === id && reach("reap") && ++reaps === 1) return Promise.reject(unprintable());
		return reapOwnerJobs(ownerId, deadlineAt);
	});
	let releases = 0;

	const run = await runSubprocess(
		executorOptions({
			id,
			// A schema makes the child's `yield` its result, which the run then stamps as accepted.
			outputSchema: {},
			artifactsDir: scratch,
			keepAlive: false,
			asyncJobManager: manager,
			onRelease: async () => {
				releases += 1;
			},
		}),
	).then(
		result => ({
			settled: "resolved",
			exitCode: result.exitCode,
			error: result.error,
			aborted: result.aborted === true,
			answered: result.output.includes("child answer 42"),
			outputPath: result.outputPath,
		}),
		(error: unknown) => ({ settled: `rejected: ${errorText(error)}` }),
	);
	// The launch reservation goes once the run's late cleanups settle, which may be after the run returned; every
	// path through the run reaches it.
	await launchReleased.promise;
	await manager.dispose();
	return { run, steps, token: granted[0], disposes: fake.disposes, releases };
}

describe("a subagent run's result after its child yielded", () => {
	it.each<{ fault?: Step }>([
		{ fault: "accept" },
		{ fault: "reap" },
		{ fault: "unregister" },
		{ fault: "history" },
		{ fault: "release" },
		{ fault: undefined },
	])("stays the child's when step $fault fails, and every cleanup step still runs", async ({ fault }) => {
		const id = `${fault ?? "healthy"}Child`;
		const { run, steps, token, disposes, releases } = await runChild(id, fault);
		const outputPath = path.join(scratch, `${id}.md`);

		expect({ run, steps, disposes, releases }).toEqual({
			run: {
				settled: "resolved",
				exitCode: 0,
				error: undefined,
				aborted: false,
				answered: true,
				outputPath,
			},
			// Each step ran once for this child, after it yielded, the failing one included.
			steps: [
				{ step: "accept", yielded: true },
				{ step: "reap", yielded: true },
				{ step: "unregister", yielded: true },
				{ step: "reap", yielded: true },
				{ step: "history", yielded: true, detail: outputPath },
				{ step: "release", yielded: true, detail: token },
			],
			disposes: 1,
			releases: 1,
		});
		expect(token).toBeString();
	});
});
