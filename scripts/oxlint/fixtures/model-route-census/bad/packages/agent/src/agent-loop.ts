// Planted: the loop no longer reads the gate the census lists here.
declare const config: { beforeModelCall?: (context: unknown) => unknown };

export function hasGate(): boolean {
	return config.beforeModelCall !== undefined;
}
