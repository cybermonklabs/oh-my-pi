import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { toolSession } from "../helpers/ucodingagen7";

function sessionFor(cwd: string, overrides: Partial<ToolSession> = {}, settings: Record<string, unknown> = {}) {
	return toolSession(cwd, {
		skills: [],
		settings: Settings.isolated({ "bash.direnv": "off", "bashInterceptor.enabled": false, ...settings }),
		getClientBridge: () => undefined,
		...overrides,
	});
}

function linesOf(result: { content: Array<{ type: string; text?: string }> }): string[] {
	const text = result.content.find(entry => entry.type === "text")?.text ?? "";
	return text
		.split("\n")
		.map(line => line.trim())
		.filter(line => line.length > 0);
}

describe.skipIf(process.platform === "win32")("bash tool cwd argument", () => {
	const made: string[] = [];
	const tempDir = async (prefix: string): Promise<string> => {
		const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
		made.push(dir);
		return dir;
	};

	afterEach(async () => {
		for (const dir of made.splice(0)) await fs.rm(dir, { recursive: true, force: true });
	});

	it("advertises cwd and async in every schema variant", async () => {
		const workspace = await tempDir("bash-cwd-schema-");
		const variants = [
			new BashTool(sessionFor(workspace)),
			new BashTool(sessionFor(workspace, {}, { "launch.enabled": false })),
			new BashTool(sessionFor(workspace, { hasUI: true }, { "launch.enabled": false })),
			new BashTool(sessionFor(workspace, {}, { "tools.maxTimeout": 60 })),
		];
		for (const tool of variants) {
			const schema = tool.parameters.toJsonSchema() as { properties: Record<string, { type?: string }> };
			expect(schema.properties.cwd?.type).toBe("string");
			expect(schema.properties.async?.type).toBe("boolean");
		}
	});

	it("runs the command in the given absolute directory, not the session directory", async () => {
		const workspace = await tempDir("bash-cwd-session-");
		const other = await tempDir("bash-cwd-other-");
		const tool = new BashTool(sessionFor(workspace));

		const result = await tool.execute("cwd-absolute", { command: "pwd", cwd: other });

		expect(result.isError).toBeUndefined();
		expect(linesOf(result)).toContain(other);
		expect(linesOf(result)).not.toContain(workspace);
		expect(result.details?.cwd).toBe(other);
	});

	it("resolves a relative cwd against the session directory", async () => {
		const workspace = await tempDir("bash-cwd-relative-");
		await fs.mkdir(path.join(workspace, "sub"));
		const tool = new BashTool(sessionFor(workspace));

		const result = await tool.execute("cwd-relative", { command: "pwd", cwd: "sub" });

		expect(result.isError).toBeUndefined();
		expect(linesOf(result)).toContain(path.join(workspace, "sub"));
		expect(result.details?.cwd).toBe(path.join(workspace, "sub"));
	});

	it("refuses a missing directory instead of running in the session directory", async () => {
		const workspace = await tempDir("bash-cwd-missing-");
		const marker = path.join(workspace, "ran");
		const tool = new BashTool(sessionFor(workspace));

		await expect(tool.execute("cwd-missing", { command: `touch ${marker}`, cwd: "missing" })).rejects.toThrow(
			`Working directory does not exist: ${path.join(workspace, "missing")}`,
		);
		expect(await Bun.file(marker).exists()).toBe(false);
	});

	it("refuses a cwd that is a file", async () => {
		const workspace = await tempDir("bash-cwd-file-");
		await Bun.write(path.join(workspace, "file.txt"), "x\n");
		const tool = new BashTool(sessionFor(workspace));

		await expect(tool.execute("cwd-file", { command: "pwd", cwd: "file.txt" })).rejects.toThrow(
			`Working directory is not a directory: ${path.join(workspace, "file.txt")}`,
		);
	});

	it("keeps the workspace-root alias for cwd /", async () => {
		const workspace = await tempDir("bash-cwd-slash-");
		await Bun.write(path.join(workspace, "marker"), "x\n");
		const tool = new BashTool(sessionFor(workspace));

		const result = await tool.execute("cwd-slash", {
			command: "pwd; if test -e marker; then echo where:workspace; else echo where:root; fi",
			cwd: "/",
		});

		expect(result.isError).toBeUndefined();
		expect(result.details?.cwd).toBe(workspace);
		expect(linesOf(result)).toContain(workspace);
		expect(linesOf(result)).toContain("where:workspace");
	});

	it("runs a leading cd inside the given cwd instead of hoisting it onto the session directory", async () => {
		const workspace = await tempDir("bash-cwd-cd-session-");
		const other = await tempDir("bash-cwd-cd-other-");
		await fs.mkdir(path.join(workspace, "sub"));
		await fs.mkdir(path.join(other, "sub"));
		const tool = new BashTool(sessionFor(workspace));

		const result = await tool.execute("cwd-and-cd", { command: "cd sub && pwd", cwd: other });

		expect(result.isError).toBeUndefined();
		expect(linesOf(result)).toContain(path.join(other, "sub"));
		expect(linesOf(result)).not.toContain(path.join(workspace, "sub"));
		expect(result.details?.cwd).toBe(other);
	});

	describe("internal URL cwd", () => {
		async function skillSession(escaping: boolean): Promise<ToolSession> {
			const root = await tempDir("bash-cwd-skill-");
			const containRoot = path.join(root, "plugin");
			const baseDir = escaping ? root : path.join(containRoot, "skills", "docs");
			await fs.mkdir(path.join(containRoot, "skills", "docs"), { recursive: true });
			const filePath = path.join(baseDir, "SKILL.md");
			await Bun.write(filePath, "body\n");
			const skill: Skill = {
				name: "docs",
				description: "fixture",
				filePath,
				baseDir,
				source: escaping ? "agent-plugins:user" : "test",
				containRoot: escaping ? containRoot : undefined,
			};
			const workspace = await tempDir("bash-cwd-skill-session-");
			return sessionFor(workspace, { skills: [skill] });
		}

		it("runs the command in a skill URL directory through the embedded shell", async () => {
			const tool = new BashTool(await skillSession(false));

			const result = await tool.execute("cwd-skill", { command: "pwd; cat SKILL.md", cwd: "skill://docs" });

			expect(result.isError).toBeUndefined();
			expect(linesOf(result)).toContain("skill://docs");
			expect(linesOf(result)).toContain("body");
			expect(result.details?.cwd).toBe("skill://docs");
		});

		it("refuses a skill URL directory outside the plugin root", async () => {
			const tool = new BashTool(await skillSession(true));

			await expect(tool.execute("cwd-skill-escape", { command: "pwd", cwd: "skill://docs" })).rejects.toThrow(
				"resolves outside the plugin root",
			);
		});
	});

	it("judges an explicit cwd as a directory change: no allow rule approves it outright", () => {
		for (const compound of [false, true]) {
			const settings = Settings.isolated({
				"bash.allowCompoundCommands": compound,
				"bash.patterns": [{ match: "make *", approval: "allow" }],
			});
			spyOn(settings, "getShellConfig").mockReturnValue({
				shell: "/bin/bash",
				args: ["-c"],
				env: {},
				prefix: undefined,
			});
			const tool = new BashTool({ settings } as unknown as ConstructorParameters<typeof BashTool>[0]);
			const approve = tool.approval as (args: unknown) => unknown;

			// Control: the rule allows the command where the session runs it.
			expect(approve({ command: "make build" })).toEqual({ tier: "write", policy: "allow" });
			expect(approve({ command: "make build", cwd: "/elsewhere" })).toBe("exec");
			// The prompt names the directory, as one line or as the chain's first row.
			const details = tool.formatApprovalDetails({ command: "make build", cwd: "/else where" }).join("\n");
			expect(details).toContain("cd '/else where'");
			expect(details).toContain("make build");
		}
	});
});
