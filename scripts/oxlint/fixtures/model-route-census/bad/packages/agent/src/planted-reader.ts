// Planted: a second reader of the gate, an optional call, in a file the census does not list.
declare const loopConfig: { beforeModelCall?: (context: unknown) => unknown };

export const result = loopConfig.beforeModelCall?.({});
