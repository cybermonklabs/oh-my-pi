import {
	launchHeadlessBrowser,
	loadPuppeteer,
	resolveSharedBrowserLaunchSpec,
} from "@oh-my-pi/pi-coding-agent/tools/browser/launch";

process.env.PUPPETEER_EXECUTABLE_PATH = "/test/live-chromium";
process.env.PUPPETEER_PROXY = "http://127.0.0.1:3199";
process.env.PUPPETEER_PROXY_BYPASS_LOOPBACK = "yes";
process.env.PUPPETEER_PROXY_IGNORE_CERT_ERRORS = "true";

const shared = await resolveSharedBrowserLaunchSpec({ headless: true, userDataDir: process.cwd() });
if (!shared) throw new Error("Shared browser launch did not resolve");

const puppeteer = await loadPuppeteer();
const stop = new Error("Captured private Puppeteer launch arguments");
let privateArgs: string[] | undefined;
let privateExecutable: string | undefined;
puppeteer.launch = async options => {
	privateArgs = options?.args;
	privateExecutable = options?.executablePath;
	throw stop;
};
try {
	await launchHeadlessBrowser({ headless: true, args: [`--user-data-dir=${process.cwd()}`] });
} catch (error) {
	if (error !== stop) throw error;
}
if (!privateArgs) throw new Error("Private browser did not pass arguments to Puppeteer");

function proxyArgs(args: string[]): string[] {
	return args.filter(
		arg =>
			arg.startsWith("--proxy-server=") ||
			arg.startsWith("--proxy-bypass-list=") ||
			arg === "--ignore-certificate-errors",
	);
}
process.stdout.write(
	JSON.stringify({
		shared: proxyArgs(shared.args),
		private: proxyArgs(privateArgs),
		sharedArgs: shared.args,
		sharedExecutable: shared.executablePath,
		privateExecutable,
	}),
);
