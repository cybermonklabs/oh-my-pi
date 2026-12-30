import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { collect, normalizeId } from "./census.mjs";
import { compare, readRegistry } from "./registry.mjs";

const [mode = "check", ...args] = process.argv.slice(2);
const root = fileURLToPath(new URL("../../", import.meta.url));
try {
	if (mode === "check" && args.length === 0) {
		const registry = readRegistry();
		const { sites, stats } = await collect(root);
		const problems = compare(sites, registry);
		if (problems.length) throw new Error(problems.join("\n"));
		const excluded = [...registry.values()].filter(row => row.kind === "excluded").length;
		console.log(
			`Listener fan-out census: ${stats.files} files, ${sites.length} candidates, ${sites.length - excluded} fan-outs, ${excluded} reviewed exclusions.`,
		);
	} else if (mode === "scan" && args.length <= 1) {
		console.log(JSON.stringify(await collect(args.length ? resolve(args[0]) : root), null, 2));
	} else if (mode === "compare" && args.length === 2) {
		const before = await collect(resolve(args[0]));
		const after = await collect(resolve(args[1]));
		const previous = new Map(before.sites.map(site => [normalizeId(site.id), site]));
		const added = [],
			changed = [];
		for (const site of after.sites) {
			const key = normalizeId(site.id);
			const old = previous.get(key);
			if (!old) added.push(site);
			else if (old.fingerprint !== site.fingerprint) changed.push({ before: old, after: site });
			previous.delete(key);
		}
		console.log(JSON.stringify({ added, changed, removed: [...previous.values()] }, null, 2));
	} else if (mode === "table" && args.length === 0) {
		const registry = readRegistry();
		const { sites } = await collect(root);
		const reviewed = new Map([...registry].map(([id, row]) => [normalizeId(id), row]));
		console.log("| Source site | ID | Shape | Disposition |\n| --- | --- | --- | --- |");
		for (const site of sites) {
			const row = reviewed.get(normalizeId(site.id));
			const policy = row?.kind === "excluded" ? row.reason : (row?.policy ?? "Unreviewed");
			const cells = [`${site.file}:${site.line}`, site.id, site.shape, policy];
			console.log(`| ${cells.map(cell => cell.replaceAll("|", "\\|").replaceAll("\n", " ")).join(" | ")} |`);
		}
	} else {
		throw new Error(
			"Usage: node scripts/listener-fanout/check.mjs [check | scan [tree] | compare before after | table]",
		);
	}
} catch (error) {
	console.error(error.message);
	process.exitCode = 1;
}
