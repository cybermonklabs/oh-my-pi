// Records the marketplace state that release 1 (the fork's earlier interrupted-reinstall fix, the
// v19.9.0 line before the version path became a link) writes, for release-1-cache-takeover.test.ts.
// Run it with Bun from a tree of that release, for example an export of the fork at
// cedc0a8a47f82370916ec1bf556d148cd5c90adb with its dependencies and native addon installed:
//   FIXTURE_PRODUCED_BY=<commit> bun marketplace-release-1-cache.gen.ts <release tree> marketplace-release-1-cache.json
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const [controlTree, outFile] = process.argv.slice(2);
if (!controlTree || !outFile) throw new Error("usage: marketplace-release-1-cache.gen.ts <control-tree> <out.json>");
// The manager comes from the release tree named on the command line, not from this checkout.
const mod = await import(
	path.join(controlTree, "packages/coding-agent/src/extensibility/plugins/marketplace/index.ts")
);
const { MarketplaceManager } = mod;

const PLUGIN = "hello-plugin";
const MARKETPLACE = "test-marketplace";
const VERSION = "1.0.0";
const COMMAND = "marketplace-regression-hello";

function put(file: string, content: string | object): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
}

interface Entry {
	path: string;
	type: "dir" | "file" | "link";
	content?: string;
	target?: string;
}

function snapshot(root: string, dir: string, skip: (rel: string) => boolean, out: Entry[]): void {
	for (const name of fs.readdirSync(dir).sort()) {
		const abs = path.join(dir, name);
		const rel = path.relative(root, abs);
		if (skip(rel)) continue;
		const st = fs.lstatSync(abs);
		if (st.isSymbolicLink()) {
			out.push({ path: rel, type: "link", target: fs.readlinkSync(abs).split(root).join("<root>") });
		} else if (st.isDirectory()) {
			out.push({ path: rel, type: "dir" });
			snapshot(root, abs, skip, out);
		} else {
			out.push({ path: rel, type: "file", content: fs.readFileSync(abs, "utf8").split(root).join("<root>") });
		}
	}
}

async function scenario(name: string, steps: (ctx: Ctx) => Promise<void>): Promise<{ name: string; entries: Entry[] }> {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-release1-fixture-")));
	const home = path.join(root, "home");
	const pluginsDir = path.join(home, ".omp", "plugins");
	const project = path.join(root, "project");
	const projectPlugins = path.join(project, ".omp", "plugins");
	fs.mkdirSync(projectPlugins, { recursive: true });
	const source = path.join(root, "marketplace");
	const sourcePlugin = path.join(source, "plugins", PLUGIN);
	put(path.join(source, ".claude-plugin", "marketplace.json"), {
		name: MARKETPLACE,
		owner: { name: "Test Author" },
		plugins: [{ name: PLUGIN, source: `./plugins/${PLUGIN}`, version: VERSION }],
	});
	put(path.join(sourcePlugin, ".claude-plugin", "plugin.json"), { name: PLUGIN, version: VERSION });
	put(path.join(sourcePlugin, "package.json"), {
		name: PLUGIN,
		version: VERSION,
		omp: { extensions: ["./extension.ts"] },
	});
	put(
		path.join(sourcePlugin, "extension.ts"),
		`export default pi => pi.registerCommand(${JSON.stringify(COMMAND)}, { handler: async () => {} });\n`,
	);
	const options = {
		marketplacesRegistryPath: path.join(pluginsDir, "marketplaces.json"),
		installedRegistryPath: path.join(pluginsDir, "installed_plugins.json"),
		projectInstalledRegistryPath: path.join(projectPlugins, "installed_plugins.json"),
		marketplacesCacheDir: path.join(pluginsDir, "cache", "marketplaces"),
		pluginsCacheDir: path.join(pluginsDir, "cache", "plugins"),
	};
	const previousCwd = process.cwd();
	process.chdir(project);
	try {
		const manager = new MarketplaceManager(options);
		await manager.addMarketplace(source);
		await steps({ manager });
	} finally {
		process.chdir(previousCwd);
	}
	const entries: Entry[] = [];
	// The marketplace source, its registry and its cached catalog are re-created by the test.
	const skip = (rel: string) =>
		rel === "marketplace" ||
		rel === path.join("home", ".omp", "plugins", "marketplaces.json") ||
		rel === path.join("home", ".omp", "plugins", "cache", "marketplaces");
	snapshot(root, root, skip, entries);
	fs.rmSync(root, { recursive: true, force: true });
	return { name, entries };
}

interface Ctx {
	manager: InstanceType<typeof MarketplaceManager>;
}

const install = (ctx: Ctx, scope: "user" | "project", force = false) =>
	ctx.manager.installPlugin(PLUGIN, MARKETPLACE, { force, scope });

const scenarios = [
	// One scope, reinstalled once: the registry and runtime link name the @ copy.
	await scenario("user-reinstalled", async ctx => {
		await install(ctx, "user");
		await install(ctx, "user", true);
	}),
	// Both scopes, each reinstalled at the same version: each may name a different copy.
	await scenario("user-and-project-reinstalled", async ctx => {
		await install(ctx, "user");
		await install(ctx, "project");
		await install(ctx, "user", true);
		await install(ctx, "project", true);
	}),
];

fs.writeFileSync(
	outFile,
	`${JSON.stringify({ producedBy: process.env.FIXTURE_PRODUCED_BY ?? "unknown", plugin: PLUGIN, marketplace: MARKETPLACE, version: VERSION, scenarios }, null, "\t")}\n`,
);
for (const s of scenarios) {
	console.log(`== ${s.name}`);
	for (const e of s.entries) {
		if (e.path.includes("cache") || e.path.includes("node_modules") || e.path.endsWith(".json"))
			console.log(`${e.type.padEnd(4)} ${e.path}${e.target ? ` -> ${e.target}` : ""}`);
	}
}
