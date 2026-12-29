/**
 * Started as a Worker by test-preload.fixture.ts. A Worker has a JavaScript realm of its own,
 * where the preload runs again. It reports the marker that a child receives when the Worker
 * spawns it with no `env`.
 */
const cmd = [process.execPath, "-e", "process.stdout.write(process.env.PI_TEST_RUNTIME ?? 'unset')"];

postMessage({
	workerBunSpawn: await new Response(Bun.spawn(cmd, { stdout: "pipe" }).stdout).text(),
	workerBunSpawnSync: Bun.spawnSync(cmd).stdout.toString(),
});
