import { expect, test } from "bun:test";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { TempDir } from "@oh-my-pi/pi-utils";
import { runEnvFixture } from "../helpers/run-env-fixture";

const fixture = fileURLToPath(new URL("../fixtures/ida-shared-env.ts", import.meta.url));

test.skipIf(process.platform !== "linux" || !Bun.which("python3"))(
	"the shared IDA host does not carry session exports in its Python spec",
	async () => {
		using dir = TempDir.createSync("@omp-ida-shared-env-");
		const env = await runEnvFixture(fixture, [dir.path()], {
			HOME: dir.path(),
			OMP_CONFIG_ROOT: dir.path(),
			PYTHONPATH: dir.path(),
			PI_TEST_IDA_ENV_FILE: path.join(dir.path(), "ida-env.json"),
		});
		expect(env.HOME).toBe(dir.path());
		expect(env.IDADIR).toBe(dir.path());
		expect(env.PI_TEST_SESSION_EXPORTED_ID).toBeUndefined();
		expect(env.FIXTURE_IDA_TOKEN_FILE).toBeUndefined();
	},
	45_000,
);
