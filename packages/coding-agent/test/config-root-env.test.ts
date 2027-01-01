import { afterEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { storageStatePath } from "../src/tools/browser/storage-state";

const cliEntry = path.resolve(import.meta.dir, "../src/cli.ts");

/** A loopback OpenAI-compatible provider whose only turn is plain text. */
function textProvider(text: string) {
	const chunk = {
		id: "chunk",
		object: "chat.completion.chunk",
		created: 1,
		model: "loopback-model",
		choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: "stop" }],
	};
	return Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () =>
			new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" },
			}),
	});
}

/** Every file below `dir`, relative to it; empty when `dir` does not exist. */
function filesUnder(dir: string): string[] {
	if (!fs.existsSync(dir)) return [];
	return (fs.readdirSync(dir, { recursive: true, withFileTypes: true }) as fs.Dirent[])
		.filter(entry => !entry.isDirectory())
		.map(entry => path.relative(dir, path.join(entry.parentPath, entry.name)))
		.sort();
}

/**
 * Runs one `-p` turn of the CLI with `home` as its home directory and, when `configRoot` is given, as
 * `OMP_CONFIG_ROOT`. The one model is served at `baseUrl` and configured in `<config root>/agent/models.yml`.
 */
async function runTurn(temp: TempDir, baseUrl: URL, home: string, configRoot: string | undefined) {
	const loopback = {
		baseUrl: `${baseUrl.origin}/v1`,
		api: "openai-completions",
		auth: "none",
		models: [{ id: "loopback-model", reasoning: false }],
	};
	const root = configRoot ?? path.join(home, ".omp");
	await Bun.write(path.join(root, "agent", "models.yml"), JSON.stringify({ providers: { loopback } }));
	fs.mkdirSync(home, { recursive: true });
	const proc = Bun.spawn([process.execPath, cliEntry, "--no-title", "--no-lsp", "--no-extensions", "-p", "Say hi."], {
		cwd: temp.join("work"),
		env: {
			PATH: Bun.env.PATH,
			HOME: home,
			USERPROFILE: home,
			TMPDIR: Bun.env.TMPDIR,
			NO_COLOR: "1",
			...(configRoot ? { OMP_CONFIG_ROOT: configRoot } : {}),
		},
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	return { exitCode, stdout, stderr };
}

describe("OMP_CONFIG_ROOT", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		delete process.env.OMP_CONFIG_ROOT;
	});

	test("a session started with it keeps its state in the root and writes nothing under ~/.omp", async () => {
		using temp = TempDir.createSync("omp-config-root-e2e-");
		fs.mkdirSync(temp.join("work"));
		const home = temp.join("home");
		const configRoot = temp.join("root");
		const server = textProvider("hi from the loopback");
		try {
			const result = await runTurn(temp, server.url, home, configRoot);
			// One object, so a failed run also shows what it wrote under the home's .omp.
			expect(
				{ exitCode: result.exitCode, stdout: result.stdout, homeOmp: filesUnder(path.join(home, ".omp")) },
				result.stderr,
			).toEqual({ exitCode: 0, stdout: "hi from the loopback\n", homeOmp: [] });
		} finally {
			server.stop(true);
		}
		// The run wrote its state, not only the models.yml the test put there, into the root.
		expect(filesUnder(configRoot).filter(file => file !== path.join("agent", "models.yml"))).not.toEqual([]);
	}, 90_000);

	test("control: without it, the same session writes its state under ~/.omp", async () => {
		using temp = TempDir.createSync("omp-config-root-e2e-control-");
		fs.mkdirSync(temp.join("work"));
		const home = temp.join("home");
		const server = textProvider("hi from the loopback");
		try {
			const result = await runTurn(temp, server.url, home, undefined);
			expect(result, result.stderr).toMatchObject({ exitCode: 0, stdout: "hi from the loopback\n" });
		} finally {
			server.stop(true);
		}
		const written = filesUnder(path.join(home, ".omp")).filter(file => file !== path.join("agent", "models.yml"));
		expect(written).not.toEqual([]);
	}, 90_000);

	test("tab.saveState() writes its default file under the config root", () => {
		using temp = TempDir.createSync("omp-config-root-browser-state-");
		vi.spyOn(os, "homedir").mockReturnValue(temp.join("home"));
		expect(storageStatePath("main", undefined, temp.path())).toBe(
			temp.join("home", ".omp", "browser-state", "main.json"),
		);
		process.env.OMP_CONFIG_ROOT = temp.join("root");
		expect(storageStatePath("a/b", undefined, temp.path())).toBe(temp.join("root", "browser-state", "a_b.json"));
		expect(storageStatePath("main", "saved.json", temp.path())).toBe(temp.join("saved.json"));
	});
});
