// The census's one reader: the loop's call before each provider request.
declare const config: {
	beforeModelCall?: (context: unknown, signal: unknown, call: { model: unknown; turnBoundary: boolean }) => unknown;
};

export async function beforeRequest(context: unknown, signal: unknown, model: unknown, turnBoundary: boolean) {
	return (await config.beforeModelCall?.(context, signal, { model, turnBoundary })) || undefined;
}
