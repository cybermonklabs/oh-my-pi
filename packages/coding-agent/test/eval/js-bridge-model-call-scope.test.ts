import { afterEach, describe, expect, it } from "bun:test";
import { modelCallScopeOwner, runInModelCallScope } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	disposeAllVmContexts,
	invokeJsTool,
	setJsEvalWorkerFactoriesForTests,
} from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { executeJs } from "@oh-my-pi/pi-coding-agent/eval/js/executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { toolSession } from "../helpers/ucodingagen7";

/**
 * Sessions with the same JS eval key share one runtime, whose messages reach the host in the context of the session
 * that spawned its subprocess, or in no context in the Bun Worker fallback. A bridged call must run in the model-call
 * scope of the run that made it, so a subagent's `completion()`, cooldown guard and logs are its own, not the parent's.
 */

let restoreFactories: (() => void) | undefined;
afterEach(async () => {
	restoreFactories?.();
	restoreFactories = undefined;
	await disposeAllVmContexts();
});

/**
 * A session whose `probe` tool records the scope owner on entry, after a sleep, and after a promise another scope
 * resolves. The 5 ms real timers are the point: the scope must survive a hop through the platform's timer queue,
 * which fake timers would skip.
 */
function probeSession(owners: string[], run: string): ToolSession {
	const probe = {
		name: "probe",
		label: "probe",
		description: "probe",
		parameters: { type: "object", properties: {} },
		async execute() {
			const seen = [modelCallScopeOwner()];
			await Bun.sleep(5);
			seen.push(modelCallScopeOwner());
			const elsewhere = Promise.withResolvers<void>();
			runInModelCallScope({ ownerSessionId: () => "elsewhere" }, () => setTimeout(() => elsewhere.resolve(), 5));
			await elsewhere.promise;
			seen.push(modelCallScopeOwner());
			owners.push(`${run}:${seen.join(",")}`);
			return { content: [{ type: "text", text: "ok" }] };
		},
	};
	return toolSession(process.cwd(), {
		settings: Settings.isolated({ "bash.direnv": "off", "bashInterceptor.enabled": false }),
		getToolByName: name => (name === "probe" ? (probe as never) : (undefined as never)),
	});
}

async function parentThenSubagent(): Promise<string[]> {
	const key = `shared-${crypto.randomUUID()}`;
	const owners: string[] = [];
	const run = (owner: string) =>
		runInModelCallScope({ ownerSessionId: () => owner }, () =>
			executeJs("await tool.probe({});", {
				cwd: process.cwd(),
				sessionId: key,
				session: probeSession(owners, owner),
				timeoutMs: 30_000,
			}),
		);
	expect((await run("parent")).exitCode).toBe(0);
	expect((await run("subagent")).exitCode).toBe(0);
	return owners;
}

const EACH_RUN_OWN_SCOPE = ["parent:parent,parent,parent", "subagent:subagent,subagent,subagent"];

describe("JS eval bridge", () => {
	it("runs a cell's call in its run's scope, not the scope of the session that spawned the shared subprocess", async () => {
		expect(await parentThenSubagent()).toEqual(EACH_RUN_OWN_SCOPE);
	}, 60_000);

	it("runs a cell's call in its run's scope on the Bun Worker fallback, whose messages carry no scope", async () => {
		restoreFactories = setJsEvalWorkerFactoriesForTests({
			spawnProcess() {
				throw new Error("force the Bun Worker fallback");
			},
		});
		expect(await parentThenSubagent()).toEqual(EACH_RUN_OWN_SCOPE);
	}, 60_000);

	it("runs a kernel tool's call in the invoker's scope, not the scope of the session that defined it", async () => {
		const key = `shared-${crypto.randomUUID()}`;
		const owners: string[] = [];
		const defined = await runInModelCallScope({ ownerSessionId: () => "parent" }, () =>
			executeJs('tool(async function kt() { await tool.probe({}); return "ok"; });', {
				cwd: process.cwd(),
				sessionId: key,
				session: probeSession(owners, "parent"),
				timeoutMs: 30_000,
			}),
		);
		expect(defined.exitCode).toBe(0);
		const result = await runInModelCallScope({ ownerSessionId: () => "subagent" }, () =>
			invokeJsTool(
				{ op: "call", name: "kt", args: {} },
				{ sessionKey: key, session: probeSession(owners, "subagent") },
			),
		);
		expect(result).toEqual({ ok: true, value: "ok" });
		expect(owners).toEqual(["subagent:subagent,subagent,subagent"]);
	}, 60_000);
});
