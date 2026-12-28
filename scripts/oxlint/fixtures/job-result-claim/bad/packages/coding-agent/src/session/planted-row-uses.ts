// Uses of a job row the rule cannot read, and beside them the same shapes on what is no job row, which stay quiet.
export function plantedRowUses(manager: AsyncJobManagerApi, row: AsyncJob, key: string, remote: Remote): unknown[] {
	const byKey = row[key];
	const fromCall = manager.getAllJobs().map(job => job[key]);
	const out: unknown[] = [];
	for (const job of manager.getRecentJobs()) out.push(job[`${key}Text`]);
	const { id, ...rest } = row;
	const copy = { ...row };
	const entries = Object.entries(manager.getJob(id) ?? {});
	const claim = manager.claimResult.bind(manager);
	const error = Reflect.get(row, "errorText");
	const named = remote.callSync("inspectResult", { id }, { instanceId: undefined });
	const table: Record<string, number> = {};
	const quiet = [table[key], row["id"], row[0], { ...table }, Object.entries(table), out[out.length - 1]];
	const { status, resultText: _text, errorText: _error, structured: _structured, ...fields } = row;
	return [byKey, fromCall, rest, copy, entries, claim, error, named, quiet, status, fields];
}
