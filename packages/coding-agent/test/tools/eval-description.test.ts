import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Tool as AiTool } from "@oh-my-pi/pi-ai";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { JsRuntime, type RuntimeHooks } from "@oh-my-pi/pi-coding-agent/eval/js/shared/runtime";
import type { EvalPreludeDefinition } from "@oh-my-pi/pi-coding-agent/eval/preludes";
import { disposeAllKernelSessions, executePython } from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { createBrowserPreludeDefinition } from "@oh-my-pi/pi-coding-agent/tools/browser/prelude-definition";
import { EvalTool, getEvalToolDescription } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { getEvalDocTopics } from "@oh-my-pi/pi-coding-agent/tools/eval-doc-topics";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { TempDir } from "@oh-my-pi/pi-utils";

import { cfgEvalPy } from "@oh-my-pi/pi-coding-agent/eval/settings";
import { cfgTaskMaxRecursionDepth } from "@oh-my-pi/pi-coding-agent/task/settings";

function makeSession(opts: {
	cwd?: string;
	spawns?: string | null;
	backends?: Record<string, boolean>;
	settings?: Record<string, unknown>;
	preludes?: () => readonly EvalPreludeDefinition[];
	taskDepth?: number;
	maxRecursionDepth?: number;
	readActive?: boolean;
}): ToolSession {
	const settings = Settings.isolated({ ...opts.backends, ...opts.settings });
	if (opts.maxRecursionDepth !== undefined) cfgTaskMaxRecursionDepth.set(settings, opts.maxRecursionDepth);
	return {
		cwd: opts.cwd ?? "/tmp/eval-test",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => opts.spawns ?? "*",
		taskDepth: opts.taskDepth,
		isToolActive: (name: string) => name !== "read" || opts.readActive !== false,
		...(opts.preludes ? { getEvalPreludes: opts.preludes } : {}),
		settings,
	} as unknown as ToolSession;
}

/** The sorted `language` enum of the flat wire schema. */
function wireLanguages(tool: EvalTool): string[] {
	const wire = toolWireSchema(tool as unknown as AiTool) as {
		properties: { language: { enum?: string[]; const?: string } };
	};
	const { language } = wire.properties;
	return language.enum ? [...language.enum].sort() : [language.const!];
}

function fixturePrelude(documentation: string, fields: Partial<EvalPreludeDefinition> = {}): EvalPreludeDefinition {
	return {
		name: "fixture",
		documentation: `Fixture summary line.\n\n${documentation}`,
		javascript: "",
		python: "",
		exports: [],
		async invoke() {
			return { content: [] };
		},
		...fields,
	};
}

/** A prelude whose `documentation` and `firstCallDocumentation` getters count their reads, like the browser's. */
function countingPrelude(fields: Partial<EvalPreludeDefinition>) {
	const reads = { documentation: 0, firstCallDocumentation: 0 };
	const prelude: EvalPreludeDefinition = {
		...fixturePrelude("COUNTED DOCUMENTATION", fields),
		get documentation() {
			reads.documentation++;
			return "Fixture summary line.\n\nCOUNTED DOCUMENTATION";
		},
		get firstCallDocumentation() {
			reads.firstCallDocumentation++;
			return "FIRST CALL GUIDE";
		},
	};
	return { prelude, reads };
}

/** A session that lists the browser prelude and can send its first-call guide. */
function browserSession(act: "auto" | "on" | "off", modelRegistry?: ToolSession["modelRegistry"]) {
	const session = makeSession({ settings: { "act.enabled": act }, preludes: () => [browser] });
	session.modelRegistry = modelRegistry;
	session.noteEvalPreludeCall = () => {};
	const browser = createBrowserPreludeDefinition(session, { invoke: async () => ({ content: [] }) });
	return { session, browser };
}

describe("eval tool description", () => {
	it("drops the agents topic but keeps wait() when spawning is forbidden or recursion depth is exhausted", () => {
		const options = { py: true, js: true, spawns: false };
		expect(getEvalToolDescription(options)).not.toContain("workpool(");
		expect(getEvalDocTopics(options).agents).toBeUndefined();
		expect(new EvalTool(makeSession({ spawns: "*" })).docTopics().agents).toContain("agent(prompt");
		expect(new EvalTool(makeSession({ taskDepth: 1, maxRecursionDepth: 2 })).docTopics().agents).toContain(
			"agent(prompt",
		);
		for (const session of [
			makeSession({ spawns: "" }),
			makeSession({ taskDepth: 2, maxRecursionDepth: 2 }),
			makeSession({ taskDepth: 0, maxRecursionDepth: 0 }),
		]) {
			const tool = new EvalTool(session);
			expect(tool.docTopics().agents).toBeUndefined();
			expect(tool.description).not.toContain("help://eval/agents");
			expect(tool.description).toContain("wait(handles");
		}
	});

	it("gates only tool-definition guidance, not budget or completion", () => {
		const enabled = getEvalDocTopics({ evalTools: true });
		const disabled = getEvalDocTopics({ evalTools: false });
		expect(getEvalToolDescription({ evalTools: true })).toContain("@tool");
		expect(enabled.helpers).toContain("tool(fn");
		expect(enabled.agents).toContain("tools?=None");
		expect(getEvalToolDescription({ evalTools: false })).not.toContain("@tool");
		expect(disabled.helpers).not.toContain("tool(fn");
		expect(disabled.helpers).toContain("budget.total");
		expect(disabled.judge).toContain("completion(prompt");
		expect(disabled.agents).not.toContain("tools?=None");
	});

	// Advertisement content is covered through the task tool (task-schema.test.ts); this pins the eval gate.
	it("advertises approved agent()/workpool() selectors only while task.perCallModel is not off", () => {
		for (const mode of ["off", "on", "eval"] as const) {
			const tool = new EvalTool(
				makeSession({
					readActive: false,
					settings: {
						"task.perCallModel": mode,
						modelRoles: { smol: "anthropic/claude-haiku-4-5", slow: "openai/gpt-5.5" },
						"task.perCallModelAllow": ["openai/gpt-5.5"],
					},
				}),
			);
			const texts = [tool.docTopics().agents ?? "", tool.description];
			if (mode === "off") {
				for (const text of texts) {
					for (const guidance of ["model?=None", "anthropic/claude-haiku-4-5", "openai/gpt-5.5"]) {
						expect(text).not.toContain(guidance);
					}
				}
				continue;
			}
			expect(texts[0].match(/model\?=None/g)).toHaveLength(2);
			for (const text of texts) {
				// The allowlist admits only slow's model; smol's would be refused at dispatch.
				expect(text).toContain("`openai/gpt-5.5` (slow)");
				expect(text).not.toContain("anthropic/claude-haiku-4-5");
			}
		}
	});

	it("renders helper syntax only for available runtimes", () => {
		const jsOnly = getEvalDocTopics({ py: false, js: true });
		expect(jsOnly.helpers).toContain("%bun add");
		expect(jsOnly.helpers).not.toContain("%pip install");
		expect(jsOnly.helpers).toContain("await budget.total()");
		expect(jsOnly.helpers).toContain("tool(fn, {");
		const pyOnly = getEvalDocTopics({ py: true, js: false });
		expect(pyOnly.helpers).toContain("%pip install");
		expect(pyOnly.helpers).not.toContain("%bun add");
		expect(pyOnly.helpers).toContain("@tool / tool(fn");
		expect(pyOnly.helpers).not.toContain("await budget.total()");
	});

	it("inlines every topic when the session cannot open help:// links", () => {
		const settings = { "eval.tools.enabled": true };
		const linked = new EvalTool(makeSession({ settings })).description;
		const inlined = new EvalTool(makeSession({ readActive: false, settings })).description;
		for (const uri of ["help://eval/judge", "help://eval/helpers", "help://eval/agents"]) {
			expect(linked).toContain(uri);
			expect(inlined).not.toContain(uri);
		}
		for (const api of [
			"completion(prompt",
			"judge(state, questions",
			"budget.total",
			"tool(fn, name=",
			"agent(prompt",
		]) {
			expect(linked).not.toContain(api);
			expect(inlined).toContain(api);
		}
	});

	it("read help://eval topics returns the moved API documentation", async () => {
		const session = makeSession({});
		const evalTool = new EvalTool(session);
		session.getToolByName = name => (name === "eval" ? (evalTool as unknown as AgentTool) : undefined);
		const readTool = new ReadTool(session);
		for (const [topic, signature] of [
			["judge", "completion(prompt"],
			["helpers", "budget.total"],
			["helpers", "%load <path>"],
		]) {
			const result = await readTool.execute("read-eval-topic", { path: `help://eval/${topic}` });
			expect(result.content.some(part => part.type === "text" && part.text.includes(signature))).toBe(true);
		}
	});

	it("links only current enabled prelude documentation", () => {
		let enabled = true;
		const prelude = fixturePrelude("CURRENT PRELUDE DOCUMENTATION", { enabled: () => enabled });
		const tool = new EvalTool(makeSession({ preludes: () => [prelude] }));
		expect(tool.description).toContain("`fixture`: Fixture summary line. → help://eval/fixture");
		expect(tool.description).not.toContain("CURRENT PRELUDE DOCUMENTATION");
		expect(tool.docTopics().fixture).toContain("CURRENT PRELUDE DOCUMENTATION");
		enabled = false;
		expect(tool.description).not.toContain("help://eval/fixture");
		expect(tool.docTopics().fixture).toBeUndefined();
	});

	it("inlines a prelude's documentation when it asks to, without the link", () => {
		const prelude = fixturePrelude("INLINE PRELUDE DOCUMENTATION", { inlineDocumentation: true });
		const tool = new EvalTool(makeSession({ preludes: () => [prelude] }));
		expect(tool.description).toContain("<fixture>");
		expect(tool.description).toContain("INLINE PRELUDE DOCUMENTATION");
		expect(tool.description).not.toContain("help://eval/fixture");
		expect(tool.docTopics().fixture).toContain("INLINE PRELUDE DOCUMENTATION");
		const withoutRead = new EvalTool(makeSession({ preludes: () => [prelude], readActive: false }));
		expect(withoutRead.description.split("INLINE PRELUDE DOCUMENTATION")).toHaveLength(2);
		expect(withoutRead.description).not.toContain("<fixture>");
		expect(withoutRead.description).not.toContain("help://eval/fixture");
	});

	it("keeps first-call guides out of a session without a guide delivery channel", () => {
		const prelude = fixturePrelude("FULL PRELUDE DOCUMENTATION", { firstCallDocumentation: "FIRST CALL GUIDE" });
		const session = makeSession({ preludes: () => [prelude] });
		expect(new EvalTool(session).description).not.toContain("No `read` needed");
		session.noteEvalPreludeCall = () => {};
		expect(new EvalTool(session).description).toContain("No `read` needed");
	});

	it("lists a prelude without reading its documentation or first-call guide", () => {
		const { prelude, reads } = countingPrelude({ summary: "Fixture summary line.", hasFirstCallGuide: true });
		const session = makeSession({ preludes: () => [prelude] });
		session.noteEvalPreludeCall = () => {};
		const tool = new EvalTool(session);
		const texts = Array.from({ length: 5 }, () => tool.description);
		expect(reads).toEqual({ documentation: 0, firstCallDocumentation: 0 });
		expect(new Set(texts).size).toBe(1);
		expect(texts[0]).toContain("No `read` needed");
		// A guide flag lists the prelude exactly as a nonblank guide does.
		const plain = fixturePrelude("COUNTED DOCUMENTATION", {
			summary: "Fixture summary line.",
			firstCallDocumentation: "FIRST CALL GUIDE",
		});
		const plainSession = makeSession({ preludes: () => [plain] });
		plainSession.noteEvalPreludeCall = () => {};
		expect(new EvalTool(plainSession).description).toBe(texts[0]);
	});

	// Each act gate resolves the judge role over the full catalog; a request reads the description 4 times.
	it("lists the browser prelude without running its act gate, as its rendered documentation would", () => {
		let getAvailableCalls = 0;
		const registry = {
			getAvailable: () => {
				getAvailableCalls++;
				return [];
			},
		} as unknown as ToolSession["modelRegistry"];
		const tool = new EvalTool(browserSession("auto", registry).session);
		const texts = Array.from({ length: 5 }, () => tool.description);
		expect(getAvailableCalls).toBe(0);
		expect(new Set(texts).size).toBe(1);

		const on = browserSession("on");
		const off = browserSession("off");
		expect(on.browser.documentation).not.toBe(off.browser.documentation);
		expect(new EvalTool(on.session).description).toBe(texts[0]);
		expect(new EvalTool(off.session).description).toBe(texts[0]);

		// A definition without a summary or a guide flag is listed from its rendered documentation.
		const rendered = fixturePrelude("", {
			name: "browser",
			documentation: off.browser.documentation,
			firstCallDocumentation: off.browser.firstCallDocumentation,
		});
		const renderedSession = makeSession({ settings: { "act.enabled": "off" }, preludes: () => [rendered] });
		renderedSession.noteEvalPreludeCall = () => {};
		expect(new EvalTool(renderedSession).description).toBe(texts[0]);
	});

	it("renders the listing again when a summary, a guide, an inline doc or the prelude set changes", () => {
		const linked = fixturePrelude("LINKED DOCUMENTATION", { summary: "First summary." });
		const derived = fixturePrelude("DERIVED DOCUMENTATION", { name: "derived" });
		const inline = fixturePrelude("FIRST INLINE DOC", { name: "inline", inlineDocumentation: true });
		const preludes = [linked, derived, inline];
		const session = makeSession({ preludes: () => preludes });
		session.noteEvalPreludeCall = () => {};
		const tool = new EvalTool(session);
		expect(tool.description).toContain("`fixture`: First summary.");
		expect(tool.description).toContain("FIRST INLINE DOC");
		expect(tool.description).not.toContain("No `read` needed");

		linked.summary = "Second summary.";
		expect(tool.description).toContain("`fixture`: Second summary.");
		expect(tool.description).not.toContain("First summary.");
		derived.documentation = "Derived first line.\n\nDERIVED DOCUMENTATION";
		expect(tool.description).toContain("`derived`: Derived first line.");
		linked.firstCallDocumentation = "FIRST CALL GUIDE";
		expect(tool.description).toContain("No `read` needed");
		inline.documentation = "Fixture summary line.\n\nSECOND INLINE DOC";
		expect(tool.description).toContain("SECOND INLINE DOC");
		expect(tool.description).not.toContain("FIRST INLINE DOC");

		const changed = tool.description;
		preludes.push(fixturePrelude("ADDED DOCUMENTATION", { name: "added" }));
		expect(tool.description).toContain("help://eval/added");
		preludes.pop();
		expect(tool.description).toBe(changed);
	});
});

describe("eval tool dynamic schema", () => {
	// resolveEvalBackends lets PI_* env flags override settings; neutralize them so the schema follows settings.
	let savedEnv: Array<[string, string | undefined]>;
	beforeEach(() => {
		savedEnv = ["PI_PY", "PI_JS"].map(flag => [flag, Bun.env[flag]]);
		for (const [flag] of savedEnv) delete Bun.env[flag];
	});
	afterEach(() => {
		for (const [flag, prior] of savedEnv) {
			if (prior === undefined) delete Bun.env[flag];
			else Bun.env[flag] = prior;
		}
	});

	it("follows eval.py changes made after construction on the next schema read", () => {
		const session = makeSession({});
		const tool = new EvalTool(session);
		expect(wireLanguages(tool)).toEqual(["js", "py"]);
		cfgEvalPy.set(session.settings, false);
		expect(wireLanguages(tool)).toEqual(["js"]);
		expect(tool.examples.some(example => "call" in example && example.call.language === "py")).toBe(false);
		cfgEvalPy.set(session.settings, true);
		expect(wireLanguages(tool)).toEqual(["js", "py"]);
	});
});

// The description tells the model which prelude helpers need `await` by prefixing their
// signatures. A wrong marker makes the model print a pending Promise (missing `await` in JS)
// or await a plain value, so every documented marker must match whether calling that helper
// returns an awaitable. Each helper is called with side-effect-free arguments inside a temp dir.
describe("eval tool description await markers", () => {
	let tempDir: TempDir;

	beforeAll(async () => {
		tempDir = TempDir.createSync("@eval-description-await-");
		await Bun.write(path.join(tempDir.path(), "in.txt"), "probe\n");
		await Bun.write(path.join(tempDir.path(), "probe.md"), "probe\n");
	});

	afterAll(() => {
		tempDir.removeSync();
	});

	/**
	 * Helper name → whether its documented `lang` signature is prefixed with `await`, read from the prelude's
	 * `lang` block and its untagged block. A line is `signatures — note`; with both runtimes enabled the untagged
	 * block writes `python signatures; JS: js signatures`, and a line without `; JS: ` applies to both.
	 */
	function documentedAwaits(description: string, lang: "py" | "js"): Map<string, boolean> {
		const prelude = description.slice(description.indexOf("<prelude>"), description.indexOf("</prelude>"));
		const awaits = new Map<string, boolean>();
		for (const [, tag, body] of prelude.matchAll(/```(\w*)\n([\s\S]*?)\n```/g)) {
			if (tag !== lang && tag !== "") continue;
			for (const line of body.split("\n")) {
				const [signatures] = line.split(" — ");
				const [pySignatures, jsSignatures = pySignatures] = signatures.split("; JS: ");
				const langSignatures = lang === "py" ? pySignatures : jsSignatures;
				for (const match of langSignatures.matchAll(/(await\s+)?(tool\.<name>|[A-Za-z_]\w*)\(/g)) {
					awaits.set(match[2], match[1] !== undefined);
				}
			}
		}
		if (awaits.size === 0) throw new Error(`no ${lang} helper signatures in eval description`);
		return awaits;
	}

	describe("JS", () => {
		const hooks: RuntimeHooks = { onText: () => {}, onDisplay: () => {}, callTool: async () => undefined };
		let runtime: JsRuntime;

		beforeAll(() => {
			runtime = new JsRuntime({ initialCwd: tempDir.path(), sessionId: "eval-description-await-js" });
		});

		afterAll(() => {
			runtime.dispose();
		});

		for (const [mode, options] of [
			["JS only", { py: false, js: true }],
			["Python and JS", { py: true, js: true }],
		] as const) {
			it(`marks exactly the JS helpers that return awaitables with await (${mode})`, async () => {
				const documented = documentedAwaits(getEvalToolDescription(options), "js");
				const cell = `
					const dir = ${JSON.stringify(tempDir.path())};
					const probes = {
						print: () => print(),
						log: () => log("probe"),
						phase: () => phase("probe"),
						env: () => env("HOME"),
						read: () => read(dir + "/in.txt"),
						write: () => write(dir + "/out.txt", "probe"),
						output: () => output("probe"),
						wait: () => wait([]),
						"tool.<name>": () => tool.read({ path: dir + "/in.txt" }),
						sh: () => sh("true"),
					};
					const probe = name => {
						if (!(name in probes)) return "no probe for " + name;
						let value;
						try {
							value = probes[name]();
						} catch (error) {
							return "threw " + error;
						}
						const awaitable = (typeof value === "object" || typeof value === "function") && typeof value?.then === "function";
						if (awaitable) Promise.resolve(value).catch(() => {});
						return awaitable;
					};
					JSON.stringify(Object.fromEntries(${JSON.stringify([...documented.keys()])}.map(name => [name, probe(name)])));
				`;
				const actual = JSON.parse((await runtime.run(cell, undefined, hooks)) as string);
				expect(actual).toEqual(Object.fromEntries(documented));
			});
		}
	});

	describe("Python", () => {
		afterAll(async () => {
			await disposeAllKernelSessions();
		});

		for (const [mode, options] of [
			["Python only", { py: true, js: false }],
			["Python and JS", { py: true, js: true }],
		] as const) {
			it(`marks exactly the Python helpers that return awaitables with await (${mode})`, async () => {
				const documented = documentedAwaits(getEvalToolDescription(options), "py");
				const code = [
					"import inspect, json, os",
					`dir = ${JSON.stringify(tempDir.path())}`,
					"probes = {",
					'    "print": lambda: print(end=""),',
					'    "log": lambda: log("probe"),',
					'    "phase": lambda: phase("probe"),',
					'    "env": lambda: env("HOME"),',
					'    "read": lambda: read(os.path.join(dir, "in.txt")),',
					'    "write": lambda: write(os.path.join(dir, "out.txt"), "probe"),',
					'    "output": lambda: output("probe"),',
					'    "wait": lambda: wait([]),',
					'    "tool.<name>": lambda: tool.read({"path": os.path.join(dir, "in.txt")}),',
					'    "sh": lambda: sh("true"),',
					"}",
					"def probe(name):",
					"    if name not in probes:",
					'        return f"no probe for {name}"',
					"    try:",
					"        value = probes[name]()",
					"    except Exception as error:",
					'        return f"raised {type(error).__name__}: {error}"',
					"    if inspect.iscoroutine(value):",
					"        value.close()",
					"        return True",
					"    return inspect.isawaitable(value)",
					'saved_artifacts_dir = os.environ.get("PI_ARTIFACTS_DIR")',
					'os.environ["PI_ARTIFACTS_DIR"] = dir',
					"try:",
					`    res = {name: probe(name) for name in ${JSON.stringify([...documented.keys()])}}`,
					"finally:",
					"    if saved_artifacts_dir is None:",
					'        os.environ.pop("PI_ARTIFACTS_DIR", None)',
					"    else:",
					'        os.environ["PI_ARTIFACTS_DIR"] = saved_artifacts_dir',
					"print(json.dumps(res))",
				].join("\n");
				const result = await executePython(code, {
					sessionId: "eval-description-await-py",
					toolSession: makeSession({ cwd: tempDir.path() }),
					cwd: tempDir.path(),
				});
				expect(result.exitCode).toBe(0);
				expect(JSON.parse(result.output.trim())).toEqual(Object.fromEntries(documented));
			});
		}
	});
});
