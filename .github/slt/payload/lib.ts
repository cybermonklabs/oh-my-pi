// lib.ts: shared helpers of the payload lane (INFRA-8609, SmallLossesTester). Each tree under test is one checkout;
// the red tree is that checkout with the repair's own change to its source taken out (git apply -R of
// `git diff <commit>^ <commit> -- <src>`), and the green tree is the checkout as it is. The published release is a
// built binary. Every program runs with an explicit environment, its own HOME and agent directory.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";

export type Variant = "green" | "red" | "published";

export const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

function git(tree: string, args: string[]): string {
	const r = spawnSync("git", ["-C", tree, ...args], { encoding: "utf8", maxBuffer: 1 << 28 });
	if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
	return r.stdout;
}

/** Switches one checkout between its green and red state and names the source each run used. */
export class Trees {
	readonly diffFile: string;
	readonly shas: Record<"green" | "red", string>;
	constructor(
		readonly tree: string,
		readonly published: string,
		readonly commit: string,
		readonly src: string[],
		dir: string,
	) {
		this.diffFile = path.join(dir, "change.diff");
		writeFileSync(this.diffFile, git(tree, ["diff", `${commit}^`, commit, "--", ...src]));
		this.shas = { green: this.set("green"), red: this.set("red") };
		this.set("green");
		if (this.shas.green === this.shas.red) throw new Error("the red tree equals the green tree");
		console.log(`TREES ${JSON.stringify({ tree, commit, src, published, shas: this.shas, diffBytes: readFileSync(this.diffFile).byteLength })}`);
	}
	/** Puts the checkout in `variant`'s state; returns the sha256 of the source files (concatenated). */
	set(variant: "green" | "red"): string {
		git(this.tree, ["checkout", "--", ...this.src]);
		if (variant === "red") git(this.tree, ["apply", "-R", this.diffFile]);
		return sha256(this.src.map(f => readFileSync(path.join(this.tree, f), "utf8")).join("\0"));
	}
	variants(): Variant[] {
		return this.published ? ["green", "red", "published"] : ["green", "red"];
	}
	/** The argv that starts omp for `variant`, after putting the checkout in its state; and the source sha. */
	argv(variant: Variant): { argv: string[]; srcSha: string } {
		if (variant === "published") return { argv: [this.published], srcSha: "published-binary" };
		const srcSha = this.set(variant);
		return { argv: [process.execPath, path.join(this.tree, "packages/coding-agent/src/cli.ts")], srcSha };
	}
}

/** A new HOME (agent dir `agent`, `tmp`, `ws`) at `dir`, emptied first, so every run sees the same paths. */
export function freshHome(dir: string, modelsYml: string, configYml: string): { home: string; agent: string; ws: string; tmp: string } {
	rmSync(dir, { recursive: true, force: true });
	const home = path.join(dir, "home");
	const agent = path.join(home, "agent");
	const ws = path.join(dir, "ws");
	const tmp = path.join(home, "tmp");
	for (const d of [agent, ws, tmp]) mkdirSync(d, { recursive: true });
	writeFileSync(path.join(agent, "models.yml"), modelsYml);
	writeFileSync(path.join(agent, "config.yml"), configYml);
	return { home, agent, ws, tmp };
}

/** The explicit environment of a program under test: nothing inherited but what is named here. */
export function ompEnv(h: { home: string; agent: string; tmp: string }, extra: Record<string, string> = {}): Record<string, string> {
	return {
		HOME: h.home,
		PATH: "/usr/bin:/bin",
		TMPDIR: h.tmp,
		TERM: "dumb",
		NO_COLOR: "1",
		PI_CODING_AGENT_DIR: h.agent,
		// Bun's own cache of transpiled sources, shared by the runs so start-up time does not swamp the timings.
		BUN_RUNTIME_TRANSPILER_CACHE_PATH: process.env.SLT_BUN_CACHE ?? path.join(h.tmp, "bun-cache"),
		...extra,
	};
}

export function median(values: number[]): number | undefined {
	if (values.length === 0) return undefined;
	const s = [...values].sort((a, b) => a - b);
	const mid = Math.floor(s.length / 2);
	return s.length % 2 ? s[mid] : (s[mid - 1]! + s[mid]!) / 2;
}
