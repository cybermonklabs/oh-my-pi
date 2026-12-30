import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const git = Bun.which("git");
if (!git) throw Error("UNKNOWN: Git executable unavailable");
const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const fixture = path.join(import.meta.dir, "fixtures/status-line-child-reads-probe.ts");

const statusCallers = [
	"gitStatusSummary",
	"gitStatusPorcelain",
	"portableStatusSummary",
	"portableStatusPorcelain",
	"gitModelRefresh",
];
const cases = [
	...statusCallers.map(caller => ({ caller, reftable: false, summary: "during the stat-cache refresh" })),
	{ caller: "gitModelRefresh", reftable: true, summary: "while reftable commit metadata is read" },
];
for (const { caller, reftable, summary } of cases) {
	test(`${caller} rejects Canceled ${summary}`, async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-git-refresh-cancel-"));
		const checkout = path.join(root, "repo");
		const pids = path.join(root, "pids");
		const bin = path.join(root, "bin");
		fs.mkdirSync(checkout);
		fs.mkdirSync(bin);
		const realGit = (...args: string[]) => {
			const result = Bun.spawnSync([git, ...args], { cwd: checkout, stdout: "pipe", stderr: "pipe" });
			if (result.exitCode !== 0) throw Error(`UNKNOWN: fixture Git ${args[0]} failed: ${result.stderr}`);
			return result.stdout.toString();
		};
		try {
			realGit("init", "-q", "-b", "main", ...(reftable ? ["--ref-format=reftable"] : []));
			fs.writeFileSync(path.join(checkout, "tracked"), "one\n");
			realGit("add", "tracked");
			realGit("-c", "user.email=probe@example.invalid", "-c", "user.name=Probe", "commit", "-qm", "seed");
			fs.unlinkSync(path.join(checkout, ".git/index"));
			realGit("read-tree", "HEAD");
			fs.writeFileSync(path.join(checkout, "untracked"), "dirty control\n");
			expect(realGit("--no-optional-locks", "status", "--porcelain")).toBe("?? untracked\n");
			const slowCommand = reftable ? "*' show -s '*" : "*' update-index '*' --refresh '*";
			fs.writeFileSync(
				path.join(bin, "git"),
				`#!/bin/sh
case " $* " in
  ${slowCommand})
    printf '%s\\n' "$$" > ${shellQuote(pids)}
    exec sleep 20
    ;;
esac
exec ${shellQuote(git)} "$@"
`,
				{ mode: 0o755 },
			);
			const result = await Bun.spawn([process.execPath, fixture, checkout, pids, "wait", "1200", `call:${caller}`], {
				env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
				stdout: "pipe",
				stderr: "pipe",
			});
			const [exit, output, errors] = await Promise.all([result.exited, result.stdout.text(), result.stderr.text()]);
			expect({ exit, errors }).toEqual({ exit: 0, errors: "" });
			const prefix = "STATUS-LINE-CHILD-READS ";
			const evidence = output.split("\n").find(line => line.startsWith(prefix));
			if (!evidence) throw Error(`UNKNOWN: fixture produced no refresh report: ${output}`);
			const report = JSON.parse(evidence.slice(prefix.length));
			expect(report.started).toBe(true);
			expect(report.tracked[0]?.aliveBefore).toBe(true);
			console.log("GIT-REFRESH-CANCEL", JSON.stringify({ caller, reftable, report }));
			expect(report.callResult).toEqual({ rejected: true, name: "VcsError", code: "Canceled" });
		} finally {
			if (fs.existsSync(pids)) {
				const pid = Number(fs.readFileSync(pids, "utf8").trim());
				if (pid > 1) {
					try {
						process.kill(pid, "SIGKILL");
					} catch {
						/* The fixture already reaped the child. */
					}
				}
			}
			fs.rmSync(root, { recursive: true, force: true });
		}
	}, 35_000);
}
