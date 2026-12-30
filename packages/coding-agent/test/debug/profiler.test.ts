import { expect, it } from "bun:test";
import { startCpuProfile } from "@oh-my-pi/pi-coding-agent/debug/profiler";

// Regression (oven-sh/bun#1702): `node:v8` `setFlagsFromString` throws on Bun; the profiler must not call it.
it("starts and stops a CPU profile under Bun", async () => {
	const session = await startCpuProfile();
	let acc = 0;
	for (let i = 0; i < 10_000; i++) acc += i;
	expect(acc).toBeGreaterThan(0);

	const profile = await session.stop();
	expect((JSON.parse(profile.data) as { nodes: unknown[] }).nodes.length).toBeGreaterThan(0);
	expect(profile.markdown.length).toBeGreaterThan(0);
});

<<<<<<< HEAD
// Regression: JSC names RegExp frames by their source, and the secrets redaction pattern embeds secret values.
it("keeps RegExp sources out of the captured profile", async () => {
	const secret = "sk_live_0123456789abcdef";
	const pattern = new RegExp(`${secret}|ghp_[A-Za-z0-9]+`, "g");
	const haystack = "x".repeat(20_000);
	const session = await startCpuProfile();
	const end = performance.now() + 200;
	while (performance.now() < end) haystack.replace(pattern, "*");
	const profile = await session.stop();

	expect(profile.data).toContain("(regexp)");
	expect(profile.data).not.toContain(secret);
	expect(profile.markdown).not.toContain(secret);
||||||| 571236a1085b
=======
// If this regresses, a profile stop the inspector refuses keeps the loop sampler held for the rest of the process, so
// loop-blocked warnings stop naming the code that blocked. It runs in its own process because a leaked hold would
// otherwise stay held in this one.
it("releases the loop sampler and the inspector session when the profile stop fails", () => {
	const profilerModule = Bun.resolveSync("@oh-my-pi/pi-coding-agent/debug/profiler", import.meta.dir);
	const samplerModule = Bun.resolveSync("@oh-my-pi/pi-tui/diag/loop-sampler", import.meta.dir);
	const script = [
		'import { spyOn } from "bun:test";',
		'import * as jsc from "bun:jsc";',
		'import { Session } from "node:inspector/promises";',
		`import { startCpuProfile } from ${JSON.stringify(profilerModule)};`,
		`import { createJscLoopSampler } from ${JSON.stringify(samplerModule)};`,
		"(async () => {",
		'	const traces = spyOn(jsc, "samplingProfilerStackTraces").mockReturnValue({ traces: [] });',
		"	const sampler = createJscLoopSampler();",
		"	const profile = await startCpuProfile();",
		"	sampler.discard();",
		"	const whileHeld = traces.mock.calls.length;",
		'	const failure = new Error("stop refused");',
		"	const post = Session.prototype.post;",
		'	spyOn(Session.prototype, "post").mockImplementation(function (method, ...rest) {',
		'		return method === "Profiler.stop" ? Promise.reject(failure) : post.call(this, method, ...rest);',
		"	});",
		'	const disconnect = spyOn(Session.prototype, "disconnect");',
		"	let surfaced = false;",
		"	await profile.stop().catch(error => {",
		"		surfaced = error === failure;",
		"	});",
		"	sampler.discard();",
		"	const afterStop = traces.mock.calls.length - whileHeld;",
		"	console.log(JSON.stringify({ whileHeld, surfaced, afterStop, disconnects: disconnect.mock.calls.length }));",
		"})().catch(error => {",
		"	console.error(error);",
		"	process.exit(1);",
		"});",
	].join("\n");
	const proc = Bun.spawnSync([process.execPath, "--no-env-file", "--no-install", "--eval", script], {
		env: { ...process.env, PI_LOOP_SAMPLER: "1" },
	});
	expect(proc.exitCode, proc.stderr.toString()).toBe(0);
	expect(JSON.parse(proc.stdout.toString())).toEqual({ whileHeld: 0, surfaced: true, afterStop: 1, disconnects: 1 });
>>>>>>> 899836acd5f0
});
