/** Where every observed realm of the instrumented copy writes its record file. */
export declare const observationDirectory: string;

/** Append a barrier of fixture code to this realm's record file, in order with its reads and parses. */
export declare function mark(label: string, data?: unknown): void;
