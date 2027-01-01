import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resolvePluginDirectory } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace/cache";
import {
	getInstalledPlugin,
	readInstalledPluginsRegistry,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace/registry";
import { isEnoent } from "@oh-my-pi/pi-utils";
import {
	control,
	controlCommand,
	extensionSource,
	fixturePaths,
	KILL_PLATFORMS,
	type KillPlatform,
	type KillReceipt,
	type LoadReceipt,
	marketplace,
	type Mode,
	newCommand,
	oldCommand,
	plugin,
	pluginId,
	type Publication,
	version,
	workerArg,
} from "../fixtures/cache-publication-worker";

const CHILD_TIMEOUT_MS = 90_000;
const worker = path.join(import.meta.dir, "..", "fixtures", "cache-publication-worker.ts");
const bunConfig = path.resolve(import.meta.dir, "../../../../bunfig.toml");
const KEY_NAME = `${marketplace}___${plugin}___${version}`;

async function createFixture(arm: string): Promise<void> {
	const { home, project, catalog } = fixturePaths(arm);
	await fs.mkdir(home, { recursive: true });
	await fs.mkdir(project);
	await fs.mkdir(path.join(arm, "tmp"));
	const entries = [];
	for (const [name, command] of [
		[plugin, oldCommand],
		[control, controlCommand],
	] as const) {
		const dir = path.join(catalog, "plugins", name);
		await Bun.write(
			path.join(dir, "package.json"),
			JSON.stringify({ name, version, omp: { extensions: ["./extension.ts"] } }),
		);
		await Bun.write(path.join(dir, "extension.ts"), extensionSource(command));
		entries.push({ name, version, source: `./plugins/${name}` });
	}
	await Bun.write(
		path.join(catalog, ".omp-plugin", "marketplace.json"),
		JSON.stringify({ name: marketplace, owner: { name: "Test" }, plugins: entries }),
	);
}

function spawnWorker(
	arm: string,
	mode: Mode,
	receipt: string,
	writer?: { phase: string; platform?: KillPlatform; ipc?: (message: unknown) => void },
) {
	const { home, project } = fixturePaths(arm);
	const env = {
		HOME: home,
		TMPDIR: path.join(arm, "tmp"),
		PATH: process.env.PATH,
		TERM: "dumb",
		// All children run the same source; only the transpiled modules are reusable.
		BUN_RUNTIME_TRANSPILER_CACHE_PATH: path.join(path.dirname(arm), "bun-transpiler"),
	};
	const child = Bun.spawn(
		[
			process.execPath,
			`--config=${bunConfig}`,
			"--no-env-file",
			"run",
			worker,
			workerArg,
			mode,
			arm,
			receipt,
			writer?.phase ?? "",
			writer?.platform ?? "",
		],
		{
			cwd: project,
			env,
			stdin: "ignore",
			stdout: "ignore",
			stderr: "pipe",
			ipc: writer?.ipc,
		},
	);
	let timedOut = false;
	// This only reaps a wedged OS child; normal execution waits for IPC and exit, not a delay.
	const watchdog = setTimeout(() => {
		if (child.exitCode === null && child.signalCode === null) {
			timedOut = true;
			child.kill("SIGKILL");
		}
	}, CHILD_TIMEOUT_MS);
	const stderr = new Response(child.stderr).text();
	const done = child.exited.then(async code => ({ code, timedOut, stderr: await stderr }));
	return {
		child,
		done,
		async close() {
			clearTimeout(watchdog);
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			await done;
		},
	};
}

async function runToCompletion(arm: string, mode: "seed" | "read", receipt: string): Promise<number> {
	const process = spawnWorker(arm, mode, receipt);
	try {
		const result = await process.done;
		if (result.code !== 0 || result.timedOut) {
			throw new Error(`${mode} child ${process.child.pid} did not complete: ${JSON.stringify(result)}`);
		}
		if (mode === "seed") {
			const seeded: { pid: number } = await Bun.file(receipt).json();
			expect(seeded.pid).toBe(process.child.pid);
		}
		return process.child.pid;
	} finally {
		await process.close();
	}
}

/** The fixture's commands a fresh session loads, each from a copy of its own plugin's cache key. */
async function loadedCommands(arm: string, receiptName: string): Promise<{ commands: string[]; errors: string[] }> {
	const receiptPath = path.join(arm, receiptName);
	const pid = await runToCompletion(arm, "read", receiptPath);
	const receipt: LoadReceipt = await Bun.file(receiptPath).json();
	expect(receipt.pid).toBe(pid);
	const cache = await fs.realpath(path.join(fixturePaths(arm).plugins, "cache", "plugins"));
	const commands: string[] = [];
	for (const extension of receipt.extensions) {
		for (const command of extension.commands) {
			if (command !== oldCommand && command !== newCommand && command !== controlCommand) continue;
			const copy = path.dirname(await fs.realpath(extension.path));
			const keyName = `${marketplace}___${command === controlCommand ? control : plugin}___${version}`;
			expect(path.dirname(copy)).toBe(cache);
			expect(path.basename(copy)).toMatch(new RegExp(`^${keyName}(@_[0-9a-f]{5})?$`));
			commands.push(command);
		}
	}
	return { commands: commands.sort(), errors: receipt.errors };
}

function isPublication(message: unknown): message is Publication {
	return (
		typeof message === "object" &&
		message !== null &&
		"pid" in message &&
		typeof message.pid === "number" &&
		"phase" in message &&
		(message.phase === "before" || message.phase === "after") &&
		"from" in message &&
		typeof message.from === "string" &&
		"to" in message &&
		typeof message.to === "string"
	);
}

type Outcome = "kill-before" | "kill-after" | "plain-kill-before" | "plain-kill-after" | "complete";

/** The command of the copy a registry's install path reads now, or what else that copy's entry holds. */
async function registryCopy(registeredPath: string): Promise<string | null> {
	try {
		const source = await Bun.file(path.join(await resolvePluginDirectory(registeredPath), "extension.ts")).text();
		return [oldCommand, newCommand].find(command => extensionSource(command) === source) ?? source;
	} catch (error) {
		if (!isEnoent(error)) throw error;
		return null;
	}
}

async function reinstall(arm: string, outcome: Outcome) {
	await createFixture(arm);
	await runToCompletion(arm, "seed", path.join(arm, "seed.json"));
	expect(await loadedCommands(arm, "before.json")).toEqual({
		commands: [oldCommand, controlCommand].sort(),
		errors: [],
	});
	const { plugins, catalog } = fixturePaths(arm);
	const registry = path.join(plugins, "installed_plugins.json");
	const before = await Bun.file(registry).text();
	const link = path.join(plugins, "node_modules", plugin);
	const oldLink = await fs.readlink(link);
	const cache = path.join(plugins, "cache", "plugins");
	const cacheKey = path.join(cache, KEY_NAME);
	const plain = outcome === "plain-kill-before" || outcome === "plain-kill-after";
	// An older omp left a plain directory at the version path, which stays; the record names the new copy.
	if (plain && (await fs.lstat(cacheKey)).isSymbolicLink()) {
		const previous = await fs.realpath(cacheKey);
		await fs.unlink(cacheKey);
		await fs.rename(previous, cacheKey);
		for (const name of await fs.readdir(cache)) if (name.startsWith(".current-")) await fs.rm(path.join(cache, name));
	}
	const originalCopy = await fs.realpath(cacheKey);
	await Bun.write(path.join(catalog, "plugins", plugin, "extension.ts"), extensionSource(newCommand));

	const phase = outcome === "kill-before" || outcome === "plain-kill-before" ? "before" : "after";
	const ready = Promise.withResolvers<unknown>();
	const writerReceipt = path.join(arm, "writer.json");
	const process = spawnWorker(arm, "replace", writerReceipt, { phase, ipc: ready.resolve });
	try {
		const event = await Promise.race([
			ready.promise,
			process.done.then(result => {
				throw new Error(`Writer exited without a publication barrier: ${JSON.stringify(result)}`);
			}),
		]);
		if (!isPublication(event) || event.pid !== process.child.pid || event.phase !== phase) {
			throw new Error("Wrong writer or phase at publication barrier");
		}
		expect(path.dirname(event.to)).toBe(cache);
		expect(path.basename(event.to)).toMatch(/^\.current-[0-9a-f]{16}$/);
		if (phase === "before") expect((await fs.lstat(event.from)).isFile()).toBe(true);
		expect(process.child.exitCode).toBeNull();
		expect(process.child.signalCode).toBeNull();
		if (outcome === "complete") process.child.send("release-publication");
		else process.child.kill("SIGKILL");
		const result = await process.done;
		if (result.timedOut) throw new Error(`Publication child hit its watchdog: ${result.stderr}`);
		if (outcome !== "complete") {
			expect(process.child.signalCode).toBe("SIGKILL");
			expect(await Bun.file(registry).text()).toBe(before);
			expect(await fs.readlink(link)).toBe(oldLink);
		} else if (result.code !== 0) {
			throw new Error(`Released publication child failed: ${JSON.stringify(result)}`);
		}
	} finally {
		await process.close();
	}
	const { commands } = await loadedCommands(arm, "fresh-after.json");
	const registeredPath = getInstalledPlugin(await readInstalledPluginsRegistry(registry), pluginId)?.[0]?.installPath;
	if (!registeredPath) throw new Error("The reinstall lost the registry entry");
	return { commands, registryCopy: await registryCopy(registeredPath), originalCopy, cacheKey };
}

// This contract observes the POSIX signal used to end the exact writer and a real runtime symlink.
it.skipIf(process.platform === "win32")(
	"keeps the installed marketplace extension loadable when same-version cache publication is killed",
	async () => {
		const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "omp-cache-publication-"));
		try {
			const root = await fs.realpath(scratch);
			await fs.mkdir(path.join(root, "bun-transpiler"));
			const beforePublish = await reinstall(path.join(root, "before-publish"), "kill-before");
			const interrupted = await reinstall(path.join(root, "interrupted"), "kill-after");
			const complete = await reinstall(path.join(root, "complete"), "complete");
			// An older omp's plain directory at the version path stays, and the record switches it too.
			const beforePlain = await reinstall(path.join(root, "before-plain"), "plain-kill-before");
			const afterPlain = await reinstall(path.join(root, "after-plain"), "plain-kill-after");
			expect({
				beforePublishDiscovery: beforePublish.commands,
				beforePublishRegistryCopy: beforePublish.registryCopy,
				interruptedDiscovery: interrupted.commands,
				interruptedRegistryCopy: interrupted.registryCopy,
				completedDiscovery: complete.commands,
				completedRegistryCopy: complete.registryCopy,
				retainedCopy: await Bun.file(path.join(complete.originalCopy, "extension.ts")).text(),
				beforePlainDiscovery: beforePlain.commands,
				beforePlainRegistryCopy: beforePlain.registryCopy,
				afterPlainDiscovery: afterPlain.commands,
				afterPlainRegistryCopy: afterPlain.registryCopy,
				plainDirectoryKept: (await fs.lstat(afterPlain.cacheKey)).isDirectory(),
			}).toEqual({
				beforePublishDiscovery: [oldCommand, controlCommand].sort(),
				beforePublishRegistryCopy: oldCommand,
				interruptedDiscovery: [newCommand, controlCommand].sort(),
				interruptedRegistryCopy: newCommand,
				completedDiscovery: [newCommand, controlCommand].sort(),
				completedRegistryCopy: newCommand,
				retainedCopy: extensionSource(oldCommand),
				beforePlainDiscovery: [oldCommand, controlCommand].sort(),
				beforePlainRegistryCopy: oldCommand,
				afterPlainDiscovery: [newCommand, controlCommand].sort(),
				afterPlainRegistryCopy: newCommand,
				plainDirectoryKept: true,
			});
		} finally {
			await fs.rm(scratch, { recursive: true, force: true });
		}
	},
	300_000,
);

/** Copy an arm to `to` as it is, its links unchanged: the runtime links name absolute paths inside it. */
async function copyArm(from: string, to: string): Promise<void> {
	await fs.rm(to, { recursive: true, force: true });
	await fs.cp(from, to, { recursive: true, verbatimSymlinks: true });
}

// A real SIGKILL right after each filesystem change of a same-version reinstall, then a fresh session: it
// loads the plugin every time, from the old copy or the new one. With win32 the writer takes the Windows
// branches on this system's filesystem; win32-refused also has its first current-copy record rename
// refused (EPERM), so the kills land around the retry in place as well.
it.skipIf(process.platform === "win32").each(KILL_PLATFORMS)(
	"a fresh session loads the plugin after a SIGKILL at every write of a same-version reinstall, with %s rules",
	async platform => {
		const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "omp-cache-publication-kill-"));
		try {
			const root = await fs.realpath(scratch);
			await fs.mkdir(path.join(root, "bun-transpiler"));
			const arm = path.join(root, "arm");
			const seeded = path.join(root, "seeded");
			await createFixture(arm);
			await runToCompletion(arm, "seed", path.join(arm, "seed.json"));
			await Bun.write(
				path.join(fixturePaths(arm).catalog, "plugins", plugin, "extension.ts"),
				extensionSource(newCommand),
			);
			await copyArm(arm, seeded);
			// The reader can fail: with the runtime link gone it finds no plugin.
			await fs.rm(path.join(fixturePaths(arm).plugins, "node_modules", plugin));
			expect(await loadedCommands(arm, "control.json")).toEqual({ commands: [controlCommand], errors: [] });

			const outcomes: Array<{ after: string; commands: string[]; errors: string[] }> = [];
			let writes: string[] = [];
			for (let killAt = 1; ; killAt++) {
				if (killAt > 200) throw new Error("The reinstall never finished");
				await copyArm(seeded, arm);
				const receipt = path.join(arm, "kill.json");
				const writer = spawnWorker(arm, "kill-at", receipt, { phase: String(killAt), platform });
				const result = await writer.done.finally(() => writer.close());
				const killed: KillReceipt = await Bun.file(receipt).json();
				if (result.timedOut) throw new Error(`The writer hit its watchdog: ${result.stderr}`);
				if (killed.complete) {
					if (result.code !== 0) throw new Error(`The reinstall failed: ${JSON.stringify(result)}`);
					writes = killed.writes;
					outcomes.push({ after: "completion", ...(await loadedCommands(arm, "read.json")) });
					break;
				}
				expect(writer.child.signalCode).toBe("SIGKILL");
				expect(killed.writes).toHaveLength(killAt);
				outcomes.push({ after: killed.writes.at(-1) ?? "", ...(await loadedCommands(arm, "read.json")) });
			}
			const unloadable = outcomes.filter(
				({ commands, errors }) =>
					errors.length > 0 ||
					(commands.join() !== [oldCommand, controlCommand].sort().join() &&
						commands.join() !== [newCommand, controlCommand].sort().join()),
			);
			const switchedAt = outcomes.findIndex(({ commands }) => commands.includes(newCommand));
			const recordRename = writes.findIndex(write => /^rename \.current-[0-9a-f]{16}$/.test(write));
			expect({
				unloadable,
				// The sessions switch to the new copy exactly when the record's rename lands.
				switchedAt: outcomes[switchedAt]?.after,
				recordRename: writes[recordRename],
				oldUntilThen: outcomes.slice(0, switchedAt).every(({ commands }) => commands.includes(oldCommand)),
				newFromThen: outcomes.slice(switchedAt).every(({ commands }) => commands.includes(newCommand)),
				refused: writes.some(write => write.startsWith("refused rename .current-")),
			}).toEqual({
				unloadable: [],
				switchedAt: writes[recordRename],
				recordRename: expect.stringMatching(/^rename \.current-/),
				oldUntilThen: true,
				newFromThen: true,
				refused: platform === "win32-refused",
			});
		} finally {
			await fs.rm(scratch, { recursive: true, force: true });
		}
	},
	600_000,
);
