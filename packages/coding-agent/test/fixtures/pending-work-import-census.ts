import { existsSync, lstatSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

const restricted = /^(?:node:)?(?:fs\/promises|net|child_process|timers(?:\/promises)?)$/;
const transpilers = {
	js: new Bun.Transpiler({ loader: "js" }),
	ts: new Bun.Transpiler({ loader: "ts" }),
	tsx: new Bun.Transpiler({ loader: "tsx" }),
};
const runtimeDependencies = new Bun.Glob("packages/*/package.json");
const js = new Bun.Glob("**/*.{js,cjs,mjs}");
const workspaceSource = new Bun.Glob("packages/*/src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}");

function imports(file: string) {
	const source = readFileSync(file, "utf-8");
	if (!/fs\/promises|child_process|timers|net/.test(source)) return [];
	try {
		const parser = /\.[jt]sx$/.test(file)
			? transpilers.tsx
			: /\.[cm]?ts$/.test(file)
				? transpilers.ts
				: transpilers.js;
		return parser.scanImports(source.replace(/^#![^\n]*\n/, "")).filter(entry => restricted.test(entry.path));
	} catch (error) {
		throw new Error(`Cannot scan imports in ${file}`, { cause: error });
	}
}

interface Manifest {
	name: string;
	main?: string;
	dependencies?: Record<string, string>;
	optionalDependencies?: Record<string, string>;
	peerDependencies?: Record<string, string>;
	peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

function dependencyDir(name: string, manifestDir: string, root: string): string | undefined {
	for (let dir = manifestDir; ; dir = dirname(dir)) {
		const candidate = join(dir, "node_modules", name);
		if (existsSync(join(candidate, "package.json"))) return candidate;
		if (dir === root) return undefined;
	}
}

export function dependencyImports(root: string): Record<string, string[]> {
	const manifests = Array.from(runtimeDependencies.scanSync({ cwd: root, absolute: true }));
	if (manifests.length === 0) throw new Error(`No workspace manifests under ${root}`);
	const installed = new Set<string>();
	const found: Record<string, string[]> = {};
	for (const file of manifests) {
		const manifest = JSON.parse(readFileSync(file, "utf-8")) as Manifest;
		const names = Object.keys({
			...manifest.dependencies,
			...manifest.optionalDependencies,
			...manifest.peerDependencies,
		});
		for (const name of names) {
			const dependency = dependencyDir(name, dirname(file), root);
			if (!dependency) {
				if (manifest.optionalDependencies?.[name] || manifest.peerDependenciesMeta?.[name]?.optional) continue;
				throw new Error(`Missing runtime dependency ${name} declared in ${file}`);
			}
			if (installed.has(dependency) || lstatSync(dependency).isSymbolicLink()) continue;
			installed.add(dependency);
			const childManifest = join(dependency, "package.json");
			manifests.push(childManifest);
			const child = JSON.parse(readFileSync(childManifest, "utf-8")) as Manifest;
			for (const source of js.scanSync({ cwd: dependency, onlyFiles: true })) {
				if (source.split("/").includes("node_modules")) continue;
				// The published Flow sources are inputs to the package's compiled Node distribution.
				if (child.name === "global-agent" && child.main === "./dist/index.js" && source.startsWith("src/"))
					continue;
				const path = join(dependency, source);
				const names = new Set(imports(path).map(entry => entry.path));
				if (names.size) found[relative(root, path).split("\\").join("/")] = Array.from(names).sort();
			}
		}
	}
	if (installed.size === 0) throw new Error(`No installed runtime dependencies under ${root}`);
	return found;
}

export function firstPartyNonStaticImports(root: string): Record<string, string[]> {
	const files = Array.from(workspaceSource.scanSync({ cwd: root, onlyFiles: true }));
	if (files.length === 0) throw new Error(`No workspace sources under ${root}`);
	const found: Record<string, string[]> = {};
	for (const file of files) {
		const entries = imports(join(root, file))
			.filter(({ kind }) => kind === "dynamic-import" || kind === "require-call")
			.map(({ kind, path }) => `${kind}: ${path}`);
		if (entries.length) found[file] = [...new Set(entries)].sort();
	}
	return found;
}
