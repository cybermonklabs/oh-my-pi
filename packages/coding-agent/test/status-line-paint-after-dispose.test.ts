/**
 * A status line painted after its dispose starts no git child. Each row runs
 * `fixtures/status-line-paint-after-dispose-probe.ts` in a child process with a `git` shim first on PATH.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const PROBE = path.join(import.meta.dir, "fixtures", "status-line-paint-after-dispose-probe.ts");
const MARKER = "STATUS-LINE-PAINT-AFTER-DISPOSE";

function realGit(): string {
	const git = Bun.which("git");
	if (!git) throw new Error("UNKNOWN: no git on PATH");
	return git;
}

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

function git(cwd: string, ...args: string[]): void {
	const r = Bun.spawnSync([realGit(), "-c", "user.name=r", "-c", "user.email=r@r", ...args], {
		cwd,
		stdout: "pipe",
		stderr: "pipe",
	});
	if (r.exitCode !== 0) throw new Error(`UNKNOWN: git ${args.join(" ")} failed: ${r.stderr.toString()}`);
}

function repository(dir: string, reftable: boolean): string {
	const repo = path.join(dir, "repo");
	fs.mkdirSync(repo);
	git(dir, "init", "-q", "-b", "main", ...(reftable ? ["--ref-format=reftable"] : []), repo);
	fs.writeFileSync(path.join(repo, "a"), "a\n");
	git(repo, "add", "a");
	git(repo, "commit", "-qm", "a");
	git(repo, "checkout", "-q", "-b", "feature");
	return repo;
}

/** A `git` that records its pid and sleeps when its arguments contain `words`; anything else is real git. */
function slowGit(bin: string, pidsFile: string, words: string): void {
	fs.writeFileSync(
		path.join(bin, "git"),
		[
			"#!/bin/sh",
			'case " $* " in',
			`*${quote(` ${words} `)}*) echo $$ >> ${quote(pidsFile)}; exec sleep 60 ;;`,
			"esac",
			`exec ${quote(realGit())} "$@"`,
			"",
		].join("\n"),
		{ mode: 0o755 },
	);
}

function alive(pid: number): boolean {
	try {
		const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat[stat.lastIndexOf(")") + 2] !== "Z";
	} catch {
		return false;
	}
}

async function runProbe(args: string[], bin: string) {
	const child = Bun.spawn([process.execPath, PROBE, ...args], {
		env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` },
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	const exitedAt = Date.now();
	const line = stdout.split("\n").find(text => text.startsWith(`${MARKER} `));
	const report = line ? (JSON.parse(line.slice(MARKER.length + 1)) as Record<string, unknown>) : undefined;
	return { exitCode, stderr: exitCode === 0 ? "" : stderr.slice(-2000), report, exitedAt };
}

describe.skipIf(process.platform !== "linux")("a status line painted after its dispose", () => {
	async function paintRow(mode: string, reftable: boolean, words: string) {
		using dir = TempDir.createSync("@omp-status-line-paint-after-dispose-");
		const repo = repository(dir.path(), reftable);
		const bin = path.join(dir.path(), "bin");
		const pids = path.join(dir.path(), "git.pids");
		fs.mkdirSync(bin);
		slowGit(bin, pids, words);
		fs.writeFileSync(path.join(bin, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
		const { exitCode, stderr, report } = await runProbe([repo, pids, mode, "3000"], bin);
		return { exitCode, stderr, pids: report?.pids };
	}

	it("control: a live paint of a reftable repository starts the HEAD read the shim records", async () => {
		expect(await paintRow("live-paint", true, "symbolic-ref HEAD")).toEqual({ exitCode: 0, stderr: "", pids: 1 });
	}, 60_000);

	it("a status line disposed before its paint starts no reftable HEAD read", async () => {
		expect(await paintRow("dispose-then-paint", true, "symbolic-ref HEAD")).toEqual({
			exitCode: 0,
			stderr: "",
			pids: 0,
		});
	}, 60_000);

	it("contrast: a status line disposed before its paint starts no git status read", async () => {
		expect(await paintRow("dispose-then-paint", false, "status")).toEqual({ exitCode: 0, stderr: "", pids: 0 });
	}, 60_000);
});
