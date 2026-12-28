export function plantedReader(row: AsyncJob): string | undefined {
	const text = row.resultText;
	const error = row?.errorText;
	row.resultText ??= "none";
	const structured = row.structured;
	return text ?? error ?? row["resultText"] ?? structured?.status;
}
