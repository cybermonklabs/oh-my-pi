type Status = "wrapped" | "inert" | "unpatchable";

function group(status: Status, reason: string, names: string) {
	return { status, reason, names: names.trim().split(/\s+/) };
}

// Bun 1.4.5. This inventory describes entry points, so a lazy constructor can be
// inert even when an operation started later through one of its methods is not.
export const apiInventory = {
	globalThis: [
		group(
			"wrapped",
			"Timers and microtasks schedule actor work. The clears remove scheduled work.",
			`
			clearImmediate clearInterval clearTimeout queueMicrotask setImmediate setInterval setTimeout
		`,
		),
		group(
			"wrapped",
			"Fetch, a WebSocket handshake, and a worker each start work immediately.",
			"fetch WebSocket Worker",
		),
		group(
			"inert",
			"Constructs or converts values synchronously.",
			`
			AggregateError Array ArrayBuffer BigInt BigInt64Array BigUint64Array Blob Boolean Buffer
			ByteLengthQueuingStrategy CloseEvent CountQueuingStrategy Crypto CryptoKey CustomEvent DOMException
			DataView Date Error ErrorEvent EvalError Event File Float16Array Float32Array Float64Array FormData
			Headers Int16Array Int32Array Int8Array Iterator Map MessageEvent Number Object PerformanceEntry
			PerformanceMark PerformanceMeasure PerformanceObserverEntryList PerformanceResourceTiming
			PerformanceServerTiming PerformanceTiming Proxy RangeError ReferenceError RegExp Request ResolveError
			ResolveMessage Response Set SharedArrayBuffer String SubtleCrypto SuppressedError Symbol SyntaxError
			TextDecoder TextEncoder TypeError URIError URL URLPattern URLSearchParams Uint16Array Uint32Array
			Uint8Array Uint8ClampedArray WeakMap WeakRef WeakSet BuildError BuildMessage atob btoa decodeURI
			decodeURIComponent encodeURI encodeURIComponent escape isFinite isNaN parseFloat parseInt structuredClone unescape
		`,
		),
		group(
			"inert",
			"Creates a handle or controller. Reads, delivery, and observation are separate operations.",
			`
			AbortController AbortSignal AsyncDisposableStack BroadcastChannel CompressionStream DecompressionStream
			DisposableStack EventTarget FinalizationRegistry HTMLRewriter MessageChannel MessagePort Performance
			PerformanceObserver ReadableByteStreamController ReadableStream ReadableStreamBYOBReader
			ReadableStreamBYOBRequest ReadableStreamDefaultController ReadableStreamDefaultReader ShadowRealm
			TextDecoderStream TextEncoderStream TransformStream TransformStreamDefaultController WritableStream
			WritableStreamDefaultController WritableStreamDefaultWriter
		`,
		),
		group(
			"inert",
			"Evaluates user code synchronously. Operations invoked by user code have their own boundaries.",
			`
			Function Promise dispatchEvent eval
		`,
		),
		group(
			"inert",
			"Installs listeners or synchronously handles local console I/O and error reporting.",
			`
			addEventListener alert confirm prompt removeEventListener reportError
		`,
		),
		group("inert", "Sends a message to the parent. The Worker is counted for its entire lifetime.", "postMessage"),
	],
	Bun: [
		group(
			"wrapped",
			"Schedules a wake or starts work with an observable completion.",
			`
			build connect cron readableStreamToArray readableStreamToArrayBuffer readableStreamToBlob
			readableStreamToBytes readableStreamToFormData readableStreamToJSON readableStreamToText resolve sleep
			spawn udpSocket write zstdCompress zstdDecompress
		`,
		),
		group(
			"inert",
			"Reads, converts, allocates, or computes synchronously.",
			`
			Cookie CookieMap CryptoHasher FileSystemRouter MD4 MD5 ModuleGraph SHA1 SHA224 SHA256 SHA384 SHA512
			SHA512_256 Transpiler allocUnsafe color concatArrayBuffers deepEquals deepMatch deflateSync escapeHTML
			fileURLToPath gc generateHeapSnapshot gunzipSync gzipSync hash indexOfLine inflateSync inspect mmap
			nanoseconds pathToFileURL peek randomUUIDv5 randomUUIDv7 resolveSync sha shrink sleepSync sliceAnsi spawnSync
			stringWidth stripANSI which wrapAnsi zstdCompressSync zstdDecompressSync
		`,
		),
		group(
			"inert",
			"Creates a handle or prepares an operation. The later method starts its work.",
			`
			$ Archive ArrayBufferSink FetchSession Glob Image RedisClient S3Client SQL Terminal file postgres sql
		`,
		),
		group("inert", "Starts listening synchronously. Idle listeners only receive outside events.", "listen serve"),
		group(
			"inert",
			"Creates the test API bindings or registers a bundler macro for later invocation.",
			"jest registerMacro",
		),
		group("unpatchable", "Bun exposes a fixed alias. Use the counted global fetch.", "fetch"),
		group(
			"unpatchable",
			"Bun exposes fixed bindings for native browser work and runtime plugin setup.",
			"WebView plugin",
		),
		group(
			"unpatchable",
			"The native call delegates to an external editor and exposes no process or completion.",
			"openInEditor",
		),
	],
	scheduler: [group("wrapped", "The shared scheduler starts timers and yields to a later turn.", "wait yield")],
	"node:timers": [
		group(
			"unpatchable",
			"Bun cannot update named timer imports. Use the counted global bindings.",
			`
		active clearImmediate clearInterval clearTimeout enroll setImmediate setInterval setTimeout unenroll
	`,
		),
	],
	"node:timers/promises": [
		group(
			"unpatchable",
			"Bun cannot update these named promise timer imports. Use the shared scheduler.",
			`
		setImmediate setInterval setTimeout
	`,
		),
	],
	"node:fs/promises": [
		group(
			"unpatchable",
			"Named bindings bypass the patched default object. Use the counted filesystem boundary.",
			`
			access appendFile chmod chown close copyFile cp exists fchmod fchown fdatasync fstat fsync ftruncate futimes
			glob lchmod lchown link lstat lutimes mkdir mkdtemp mkdtempDisposable open opendir read readFile readdir
			readlink readv realpath rename rm rmdir stat statfs symlink truncate unlink utimes write writeFile writev
		`,
		),
		group("inert", "Creates a passive filesystem notification iterator.", "watch"),
	],
	"node:net": [
		group(
			"unpatchable",
			"Use the socket boundary so that the shared Socket.prototype.connect is installed first.",
			`
			connect createConnection
		`,
		),
		group(
			"inert",
			"Creates an unconnected handle or reads, parses, or sets synchronous socket configuration.",
			`
			BlockList Server Socket SocketAddress Stream _normalizeArgs _setSimultaneousAccepts createServer
			getDefaultAutoSelectFamily getDefaultAutoSelectFamilyAttemptTimeout isIP isIPv4 isIPv6
			setDefaultAutoSelectFamily setDefaultAutoSelectFamilyAttemptTimeout
		`,
		),
	],
	"node:child_process": [
		group(
			"unpatchable",
			"Bun's named Node bindings are fixed. Use Bun.spawn or the process boundary.",
			"exec execFile fork spawn",
		),
		group(
			"inert",
			"Constructs an unstarted process or waits synchronously for exit.",
			"ChildProcess execFileSync execSync spawnSync",
		),
	],
};
