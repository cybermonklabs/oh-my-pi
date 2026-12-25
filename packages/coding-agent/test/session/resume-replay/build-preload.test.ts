import { afterEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const scratch: string[] = [];
afterEach(async () => {
	for (const dir of scratch.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

const SEEN = 'Symbol.for("replay.build-preload.seen")';
const DECOY = `import "@oh-my-pi/pi-utils"`;

// The preload reads the plugin list once and installs its plugin for good, so it runs in a process of its own. Like
// the Legion tree, the fixture plugin's tree installs no `@oh-my-pi/pi-coding-agent`; it installs one `@oh-my-pi`
// package of its own that is not a host package, which the host's shim leaves to the plugin's tree.
it("hands the Legion plugin the host's own module for each host import, and leaves every other byte to the plugin", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "replay-build-preload-"));
	scratch.push(dir);
	const pluginRoot = path.join(dir, "pi-legion");
	const plugin = path.join(pluginRoot, "extensions", "legion.ts");
	await fs.mkdir(path.dirname(plugin), { recursive: true });
	const localDependency = path.join(pluginRoot, "node_modules", "@oh-my-pi", "local-dependency");
	await fs.mkdir(localDependency, { recursive: true });
	await Bun.write(
		path.join(localDependency, "package.json"),
		JSON.stringify({ name: "@oh-my-pi/local-dependency", type: "module", exports: "./index.js" }),
	);
	await Bun.write(path.join(localDependency, "index.js"), `export const origin = "plugin tree";\n`);
	await Bun.write(
		plugin,
		`import * as host from "@oh-my-pi/pi-coding-agent";
import { origin } from "@oh-my-pi/local-dependency";
// import "@oh-my-pi/not-a-host-package"
const quoted = ${JSON.stringify(DECOY)};
const template = \`${DECOY}\`;
let capabilityClaim: unknown;
let capabilityHost: (() => unknown) | undefined;
export function setLegionCapabilityHostForTests(factory: () => unknown): void {
	capabilityHost = factory;
}
export default function legion(): void {
	if (capabilityClaim !== undefined) capabilityHost?.();
	Reflect.set(globalThis, ${SEEN}, { SessionManager: host.SessionManager, origin, quoted, template });
}
`,
	);
	const src = path.resolve(import.meta.dir, "../../../src");
	const driver = path.join(dir, "driver.ts");
	await Bun.write(
		driver,
		`import { loadExtensions } from ${JSON.stringify(path.join(src, "extensibility/extensions/loader.ts"))};
import { SessionManager } from ${JSON.stringify(path.join(src, "session/session-manager.ts"))};
import { EventBus } from ${JSON.stringify(path.join(src, "utils/event-bus.ts"))};
const loaded = await loadExtensions([${JSON.stringify(plugin)}], process.cwd(), new EventBus());
const seen = Reflect.get(globalThis, ${SEEN});
console.log(JSON.stringify({
	errors: loaded.errors.map(failure => failure.error),
	hostModule: seen?.SessionManager === SessionManager,
	origin: seen?.origin,
	quoted: seen?.quoted,
	template: seen?.template,
}));
`,
	);
	const child = Bun.spawn(
		[
			process.execPath,
			"--no-env-file",
			"--no-install",
			"--preload",
			path.join(import.meta.dir, "build-preload.ts"),
			driver,
		],
		{
			cwd: dir,
			env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, OMP_TEST_RESUME_EXTENSIONS: plugin },
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect({ code, stderr: code === 0 ? "" : stderr }).toEqual({ code: 0, stderr: "" });
	expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toEqual({
		errors: [],
		hostModule: true,
		origin: "plugin tree",
		quoted: DECOY,
		template: DECOY,
	});
}, 120_000);
