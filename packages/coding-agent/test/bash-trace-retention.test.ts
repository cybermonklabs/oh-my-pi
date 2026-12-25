/**
 * A finished bash result keeps its shell trace in `details.trace` for as long as the tool result stays in the
 * session (in memory, for the life of the context; on disk, in the transcript). The native run trace retains up
 * to 2 MiB of the run's output in its replay history, while the model sees only the inline-capped output, so an
 * unbounded copy multiplied a large output's memory by up to twenty. The result keeps a bounded replay history
 * (the newest records) and none of the values the run expanded.
 */
import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import type { BashToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/bash";
import {
	defaultShellVizPreferences,
	readShellPresentation,
	restoreShellVisualization,
} from "@oh-my-pi/pi-coding-agent/tools/shell-viz";
import { TempDir } from "@oh-my-pi/pi-utils";
import { makeAssistantMessage } from "./session-manager/helpers";

/** The serialized replay history a finished result keeps (`PERSISTED_HISTORY_BYTES`). */
const PERSISTED_HISTORY_BYTES = 256 * 1024;

function makeSession(): ToolSession {
	return {
		cwd: "/tmp",
		hasUI: false,
		skills: [],
		getSessionFile: () => null,
		settings: Settings.isolated({
			"async.enabled": false,
			"bash.autoBackground.enabled": false,
			"bash.autoBackground.thresholdMs": 60_000,
			"bashInterceptor.enabled": false,
			"astGrep.enabled": false,
			"astEdit.enabled": false,
			"grep.enabled": false,
			"glob.enabled": false,
		}),
		getClientBridge: () => undefined,
	} as unknown as ToolSession;
}

describe("bash result trace retention", () => {
	it("keeps at most the persisted history budget of a 1 MB output, newest records last", async () => {
		const tool = new BashTool(makeSession());
		const result = await tool.execute("call-big-output", { command: "printf '%01000000d' 7" }, undefined, () => {});
		const trace = result.details?.trace;
		expect(trace).toBeDefined();
		const history = trace?.history ?? [];
		const historyBytes = history.reduce((sum, event) => sum + Buffer.byteLength(JSON.stringify(event)), 0);
		expect(historyBytes).toBeLessThanOrEqual(PERSISTED_HISTORY_BYTES);
		expect(trace?.historyTruncated).toBe(true);
		// The run's end survives the cut: the newest records are the ones kept.
		const outputs = history.filter(event => event.kind === "Output");
		const lastText = outputs.at(-1)?.text;
		expect(typeof lastText === "string" && lastText.endsWith("7")).toBe(true);
	});

	it("keeps no value the run expanded", async () => {
		const tool = new BashTool(makeSession());
		const marker = "omp-trace-value-1b7f";
		const result = await tool.execute(
			"call-values",
			{ command: `v=${marker}; for w in ${marker}-loop; do :; done; true "$v" > /dev/null` },
			undefined,
			() => {},
		);
		const trace = result.details?.trace;
		expect(trace).toBeDefined();
		const text = JSON.stringify({ units: trace?.units, history: trace?.history });
		// The script itself names the marker; only expanded values (argv, assignments, loop values) must go.
		const expanded = text.replaceAll(JSON.stringify(trace?.script ?? "").slice(1, -1), "");
		expect(trace?.history?.some(event => event.kind === "Assign")).toBe(false);
		expect(trace?.history?.some(event => event.kind === "CmdExpanded" && (event.argv?.length ?? 0) > 0)).toBe(false);
		expect(expanded.includes(`${marker}-loop"`)).toBe(false);
		// The engine still restores the trace with those values emptied.
		if (trace) expect(await restoreShellVisualization(trace)).toBeDefined();
	});

	it("keeps no script text an eval built at run time, in the result or the transcript file", async () => {
		const tool = new BashTool(makeSession());
		// The value exists only once the run joins its halves: neither the script nor the output holds it.
		const value = "omp-runtime-e7c1";
		const result = await tool.execute(
			"call-eval",
			{ command: `eval "$(printf 'true %s%s' omp-runtime- e7c1)"` },
			undefined,
			() => {},
		);
		expect(JSON.stringify(result.details?.trace ?? {}).includes(value)).toBe(false);

		using tempDir = TempDir.createSync("@pi-bash-trace-eval-");
		const session = SessionManager.create(tempDir.path(), tempDir.path());
		session.appendMessage({ role: "user", content: "run it", timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		session.appendMessage({
			role: "toolResult",
			toolCallId: "call-eval",
			toolName: "bash",
			content: result.content,
			details: result.details,
			isError: false,
			timestamp: 2,
		});
		await session.flush();
		const file = session.getSessionFile();
		if (!file) throw new Error("Expected a session file");
		const transcript = await Bun.file(file).text();
		expect(transcript.includes('"toolName":"bash"')).toBe(true);
		expect(transcript.includes(value)).toBe(false);
	});

	it("keeps no trap body expanded at run time", async () => {
		const tool = new BashTool(makeSession());
		const value = "omp-trap-7a1c";
		const result = await tool.execute(
			"call-trap",
			{ command: `trap "true $(printf '%s%s' omp-trap- 7a1c)" EXIT; true` },
			undefined,
			() => {},
		);
		expect(JSON.stringify(result.details?.trace ?? {}).includes(value)).toBe(false);
	});

	it("keeps no function body an earlier call loaded from a file", async () => {
		using tempDir = TempDir.createSync("@pi-bash-trace-sourced-");
		const tool = new BashTool(makeSession());
		const value = "omp-sourced-3e9d";
		const file = `${tempDir.path()}/lib.sh`;
		await tool.execute(
			"call-load",
			{ command: `printf 'zz() { true %s%s; }\\n' omp-sourced- 3e9d > '${file}'; source '${file}'` },
			undefined,
			() => {},
		);
		const result = await tool.execute("call-run", { command: "zz" }, undefined, () => {});
		expect(JSON.stringify(result.details?.trace ?? {}).includes(value)).toBe(false);
	});

	it("keeps no trace of a script whose text alone passes the structure budget", async () => {
		const tool = new BashTool(makeSession());
		const command = `#${"x".repeat(1024 * 1024)}`;
		const result = await tool.execute("call-long-comment", { command }, undefined, () => {});
		expect(result.details?.trace).toBeUndefined();
	});

	it("counts the script as it serializes: a script that doubles under JSON escaping keeps no trace", async () => {
		const tool = new BashTool(makeSession());
		// 614,401 raw bytes, about 1.2 MB once each backslash is escaped.
		const command = `#${"\\".repeat(614_400)}`;
		const result = await tool.execute("call-escaped-comment", { command }, undefined, () => {});
		expect(result.details?.trace).toBeUndefined();
	});

	it("keeps no alias body read at run time, in plain JSON or a decoded syntax archive", async () => {
		const tool = new BashTool(makeSession());
		const value = "omp-alias-9d2b";
		const command = [
			"shopt -s expand_aliases",
			`d=$(mktemp -d); printf 'true %s%s' omp-alias- 9d2b > "$d/body"`,
			`alias zz="$(cat "$d/body")"`,
			"zz",
			'rm -r "$d"',
		].join("\n");
		const result = await tool.execute("call-alias", { command }, undefined, () => {});
		const trace = result.details?.trace;
		expect(JSON.stringify(trace ?? {}).includes(value)).toBe(false);
		for (const unit of trace?.units ?? []) {
			const archive = typeof unit.syntax === "string" ? Buffer.from(unit.syntax, "base64").toString("latin1") : "";
			expect(archive.includes(value)).toBe(false);
		}
	});

	it("keeps no diagnostic text, which names expanded values even when stderr is suppressed", async () => {
		const tool = new BashTool(makeSession());
		const command = [
			`"$(printf '%s%s' omp-diag- 51c0)" 2>/dev/null`,
			// The group's redirect applies before the inner one fails, so its message never reaches the output.
			`{ true > "$(printf '%s%s' /nonexistent/omp-diag- 51c1)/x"; } 2>/dev/null`,
			"true",
		].join("\n");
		const result = await tool.execute("call-diags", { command }, undefined, () => {});
		const output = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		// Control: the suppressed stderr never reached the output.
		expect(output.includes("omp-diag-51c")).toBe(false);
		expect(JSON.stringify(result.details?.trace ?? {}).includes("omp-diag-51c")).toBe(false);

		using tempDir = TempDir.createSync("@pi-bash-trace-diags-");
		const session = SessionManager.create(tempDir.path(), tempDir.path());
		session.appendMessage({ role: "user", content: "run it", timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		session.appendMessage({
			role: "toolResult",
			toolCallId: "call-diags",
			toolName: "bash",
			content: result.content,
			details: result.details,
			isError: false,
			timestamp: 2,
		});
		await session.flush();
		const file = session.getSessionFile();
		if (!file) throw new Error("Expected a session file");
		const transcript = await Bun.file(file).text();
		expect(transcript.includes('"toolName":"bash"')).toBe(true);
		expect(transcript.includes("omp-diag-51c")).toBe(false);

		// The reopened transcript still draws both failing commands' cards: the engine needs each replay record whole.
		const reopened = await SessionManager.open(file);
		const restored = reopened
			.getEntries()
			.flatMap(entry => (entry.type === "message" && entry.message.role === "toolResult" ? [entry.message] : []))
			.find(message => message.toolCallId === "call-diags")?.details as BashToolDetails | undefined;
		const trace = restored?.trace;
		if (!trace) throw new Error("Expected the reopened result to keep its trace");
		expect(trace.history?.filter(event => event.kind === "Diag").length).toBe(2);
		const visualization = await restoreShellVisualization(trace);
		expect(visualization).toBeDefined();
		if (!visualization) return;
		const presentation = readShellPresentation(visualization, defaultShellVizPreferences(), trace);
		const text = JSON.stringify(presentation);
		expect(text.includes("printf")).toBe(true);
		expect(text.includes("omp-diag-51c")).toBe(false);
	});
});
