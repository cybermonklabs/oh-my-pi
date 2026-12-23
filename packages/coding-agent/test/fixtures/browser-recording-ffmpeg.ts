// The recording tests install this as an executable named ffmpeg. It only
// implements the file outputs the controller requests, including a partial write
// followed by an encoder error. The caller does the real subprocess and file I/O.
const args = process.argv.slice(2);
const output = args.at(-1);
if (!output || !args.includes("-y")) throw new Error("Expected an ffmpeg output with overwrite enabled");

if (args.includes("-c:v")) {
	const codec = args[args.indexOf("-c:v") + 1];
	if (codec !== "libx264" && codec !== "libvpx-vp9" && codec !== "libvpx")
		throw new Error(`Unexpected codec: ${codec}`);
	const failed = await Bun.file(`${import.meta.dir}/fail-encode`).exists();
	await Bun.write(output, failed ? "partial video" : `encoded ${codec}`);
	if (failed) {
		console.error("fixture encoder failed after writing bytes");
		process.exit(1);
	}
} else if (args.includes("rawvideo")) {
	const scale = /scale=(\d+):(\d+),format=gray/.exec(args[args.indexOf("-vf") + 1] ?? "");
	if (!scale) throw new Error("Expected grayscale sample size");
	await Bun.write(output, new Uint8Array(Number(scale[1]) * Number(scale[2])));
} else if (args.includes("-frames:v") && output.endsWith(".png")) {
	await Bun.write(output, Bun.file(`${import.meta.dir}/frame.png`));
} else {
	throw new Error(`Unexpected ffmpeg arguments: ${args.join(" ")}`);
}
