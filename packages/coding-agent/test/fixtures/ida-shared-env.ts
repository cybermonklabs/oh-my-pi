import * as fs from "node:fs/promises";
import * as path from "node:path";
import { refreshShellConfigCache } from "@oh-my-pi/pi-utils/procmgr";
import { Settings } from "../../src/config/settings";
import { cfgEvalEnvPassthrough } from "../../src/eval/settings";
import { loadExtensions } from "../../src/extensibility/extensions/loader";
import { acquireIdaDatabase } from "../../src/ida/client";
import { cfgIdaEnabled, cfgIdaInstallDir, cfgIdaPython } from "../../src/ida/settings";
import { closeDaemonClients, daemonClientForProject } from "../../src/launch/client";

const [dir] = process.argv.slice(2);
if (!dir) throw new Error("Expected a fixture directory");
const python = path.join(dir, "python-fixture");
const dbPath = path.join(dir, "sample.i64");
const pythonExecutable = Bun.which("python3");
if (!pythonExecutable) throw new Error("python3 is required for the IDA environment fixture");
const fixture = `#!${pythonExecutable}
import json, os, sys
if sys.argv[1] == '-c':
    os.execv(sys.executable, [sys.executable, *sys.argv[1:]])
with open(os.environ['PI_TEST_IDA_ENV_FILE'], 'w') as output:
    names = ('HOME', 'IDADIR', 'PI_TEST_SESSION_EXPORTED_ID', 'FIXTURE_IDA_TOKEN_FILE')
    json.dump({name: os.environ.get(name) for name in names if name in os.environ}, output)
for line in sys.stdin:
    request = json.loads(line)
    result = {'idb': ${JSON.stringify(dbPath)}, 'module': 'sample', 'format': 'test', 'arch': 'metapc', 'bitness': 64}
    print(json.dumps({'id': request['id'], 'ok': True, 'result': result}), flush=True)
    if request['method'] == 'close':
        break
`;
await Bun.write(python, fixture);
await fs.chmod(python, 0o700);
for (const name of ["ida_domain.py", "idapro.py", "libidalib.so", "sample.i64"])
	await Bun.write(path.join(dir, name), "");
const settings = await Settings.init({ inMemory: true, cwd: dir });
cfgIdaEnabled.set(settings, true);
cfgIdaInstallDir.set(settings, dir);
cfgIdaPython.set(settings, python);
cfgEvalEnvPassthrough.set(settings, { names: ["FIXTURE_IDA_TOKEN_FILE"] });
await loadExtensions([], dir);
process.env.PI_TEST_SESSION_EXPORTED_ID = "extension";
process.env.FIXTURE_IDA_TOKEN_FILE = "/fixture/token";
refreshShellConfigCache();
const session = { cwd: dir, settings, hasUI: false, getSessionFile: () => null, getSessionSpawns: () => "*" };
try {
	const database = await acquireIdaDatabase(session, dbPath);
	await database.close({ save: false });
	process.stdout.write(await Bun.file(path.join(dir, "ida-env.json")).text());
} finally {
	const broker = await daemonClientForProject(dir);
	await broker.request({ op: "shutdown" }).catch(() => undefined);
	await closeDaemonClients();
}
