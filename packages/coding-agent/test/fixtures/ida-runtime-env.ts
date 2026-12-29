import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveIdaRuntime } from "@oh-my-pi/pi-coding-agent/ida/runtime";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { refreshShellConfigCache } from "@oh-my-pi/pi-utils/procmgr";

const [, , installDir, python, liveVenv, livePath] = process.argv;
const liveInstall = process.env.IDA_PROBE_LIVE_IDADIR;
const liveUser = process.env.IDA_PROBE_LIVE_IDAUSR;
const settings = Settings.isolated({
	"ida.installDir": liveInstall || liveUser ? "" : installDir,
	"ida.python": python,
});
const keys = ["PYTHONPATH", "VIRTUAL_ENV", "GH_CONFIG_DIR"];
if (!process.env.IDA_PROBE_PRESERVE_ENV) {
	for (const key of keys) process.env[key] = `session-${key}`;
}
if (liveInstall) process.env.IDADIR = liveInstall;
if (liveUser) process.env.IDAUSR = liveUser;
if (liveVenv) process.env.VIRTUAL_ENV = liveVenv;
if (livePath) process.env.PATH = livePath;
refreshShellConfigCache();
const runtime = await resolveIdaRuntime({ cwd: process.cwd(), settings } as ToolSession);
const env = Object.fromEntries(keys.map(key => [key, runtime.env[key] ?? null]));
const { IDADIR, SHELL, CI, GIT_EDITOR } = runtime.env;
process.stdout.write(JSON.stringify({ pythonPath: runtime.pythonPath, env, IDADIR, SHELL, CI, GIT_EDITOR }));
