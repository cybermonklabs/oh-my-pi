export async function runEnvFixture(
	file: string,
	args: string[],
	env: Record<string, string>,
): Promise<Record<string, string>> {
	const proc = Bun.spawn([process.execPath, "--no-env-file", file, ...args], {
		env: {
			PATH: "/usr/bin:/bin",
			TMPDIR: process.env.TMPDIR,
			PI_TEST_RUNTIME: "1",
			...env,
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const [out, err, code] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
	if (code !== 0) throw new Error(`Environment fixture exited ${code}\n${err}`);
	return JSON.parse(out) as Record<string, string>;
}
