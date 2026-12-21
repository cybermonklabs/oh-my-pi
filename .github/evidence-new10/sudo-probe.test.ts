import { $ } from "bun";
import { afterAll, expect, it, vi } from "bun:test";
import type { TextContent } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { executeBash } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { BASH_SESSION_ENV, bashSessionTag } from "@oh-my-pi/pi-coding-agent/exec/session-processes";
import * as services from "@oh-my-pi/pi-coding-agent/launch/services";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import * as natives from "@oh-my-pi/pi-natives";
import { assistantMessage, useSessionHarness } from "./helpers/agent-session-8";

/** What becomes of a `sudo` that a session's shell left running, and of what it runs. Prints; asserts only that it looked. */
const harness = useSessionHarness();
const user = process.getuid?.();
const MARK = /\/bin\/sleep 60\d/;

interface Row {
	pid: number;
	text: string;
	command: string;
}

/** Every process whose command holds one of the marks, whoever owns it. */
async function marked(): Promise<Row[]> {
	const out = await $`ps -axo pid=,ppid=,pgid=,ruid=,uid=,state=,command=`.nothrow().quiet();
	return out
		.text()
		.split("\n")
		.map(line => line.trim())
		.filter(line => MARK.test(line) && !/ Z/.test(line))
		.map(line => {
			const [pid, ppid, pgid, ruid, uid, state, ...command] = line.split(/\s+/);
			return {
				pid: Number(pid),
				command: command.join(" "),
				text: `pid ${pid} ppid ${ppid} pgid ${pgid} ruid ${ruid} euid ${uid} ${state} ${command.join(" ")}`,
			};
		});
}

function signalled(pid: number): string {
	try {
		process.kill(pid, 0);
		return "kill(0) ok";
	} catch (error) {
		return `kill(0) ${(error as NodeJS.ErrnoException).code}`;
	}
}

async function until(what: string, check: () => Promise<boolean>): Promise<void> {
	for (let i = 0; i < 600; i++) {
		if (await check()) return;
		await Bun.sleep(50);
	}
	throw new Error(`no ${what} within 30 s: ${(await marked()).map(row => row.text).join("; ")}`);
}

const say = (what: string) => console.log(`EVIDENCE ${process.platform} ${process.env.PROBE_TREE}: ${what}`);

afterAll(async () => {
	await $`sudo -n pkill -KILL -f ${"/bin/sleep 60[0-9]"}`.nothrow().quiet();
});

it("shows what the end of a session does to a sudo left running", async () => {
	expect((await $`sudo -n true`.nothrow().quiet()).exitCode).toBe(0);
	const manager = SessionManager.inMemory(harness.cwd);
	const settings = Settings.isolated({ "todo.enabled": false });
	const toolSession: ToolSession = {
		cwd: harness.cwd,
		settings,
		hasUI: false,
		backgroundLifecycle: "interactive",
		getSessionId: () => manager.getSessionId(),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
	};
	vi.spyOn(services, "listRegisteredServicePids").mockResolvedValue([]);
	const { session, agent, sessionManager } = harness.create({
		sessionManager: manager,
		config: { settings, evalToolSession: toolSession },
	});
	vi.spyOn(agent, "continue").mockResolvedValue();
	const id = sessionManager.getSessionId();
	const run = (script: string, timeout = 30_000) =>
		executeBash(script, {
			cwd: harness.cwd,
			sessionKey: id,
			env: { [BASH_SESSION_ENV]: bashSessionTag(id) },
			timeout,
		});
	expect((await run("sudo -n /bin/sleep 601 >/dev/null 2>&1 &")).exitCode).toBe(0);
	expect((await run(`sudo -n -u '#${user}' /bin/sleep 602 >/dev/null 2>&1 &`)).exitCode).toBe(0);
	expect((await run("/bin/sleep 603 >/dev/null 2>&1 &")).exitCode).toBe(0);
	const started = (rows: Row[]) => [601, 602, 603].every(n => rows.some(row => row.command === `/bin/sleep ${n}`));
	await until("three sleeps", async () => started(await marked()));

	const before = await marked();
	for (const row of before) {
		const [found] = natives.processInfo([row.pid]);
		say(`before: ${row.text} | ${signalled(row.pid)} | processInfo ${found ? `ppid ${found.ppid}` : "nothing"}`);
	}
	const message = assistantMessage("done");
	agent.emitExternalEvent({ type: "message_end", message });
	agent.emitExternalEvent({ type: "agent_end", messages: [message] });
	await session.waitForIdle();
	const reminders = sessionManager.getBranch().flatMap(entry => {
		if (entry.type !== "message" || entry.message.role !== "developer") return [];
		const content = Array.isArray(entry.message.content) ? (entry.message.content as TextContent[]) : [];
		return content.flatMap(item => (item.type === "text" ? [item.text] : []));
	});
	for (const row of before) {
		say(`reminder names ${row.command}: ${reminders.some(text => text.includes(`pid ${row.pid} (`)) ? "yes" : "no"}`);
	}

	await session.dispose();
	await until("end of /bin/sleep 603", async () => !(await marked()).some(row => row.command === "/bin/sleep 603"));
	await Bun.sleep(5_000);
	const after = await marked();
	for (const row of before) {
		const now = after.find(other => other.pid === row.pid);
		say(`5 s after the session's end: ${row.command}: ${now ? `runs, ${now.text}` : "gone"}`);
	}
}, 120_000);

it("shows what a command's time limit does to the sudo it runs", async () => {
	const key = "sudo-probe-limit";
	const result = await executeBash("sudo -n /bin/sleep 604", { cwd: harness.cwd, sessionKey: key, timeout: 5_000 });
	say(`a foreground sudo under a 5 s limit: exit ${result.exitCode}, cancelled ${result.cancelled}`);
	await Bun.sleep(5_000);
	const left = (await marked()).filter(row => row.command.includes("604"));
	say(`5 s after that limit: ${left.map(row => row.text).join("; ") || "nothing runs"}`);
}, 120_000);
