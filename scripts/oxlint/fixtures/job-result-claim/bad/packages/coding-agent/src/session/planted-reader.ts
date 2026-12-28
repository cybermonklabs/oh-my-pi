export function plantedReader(row: AsyncJob): string | undefined {
	const text = row.resultText;
	const error = row?.errorText;
	row.resultText ??= "none";
	return text ?? error ?? row["resultText"];
}
