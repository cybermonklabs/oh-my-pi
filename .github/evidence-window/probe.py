#!/usr/bin/env python3
# What a Chrome with a window does with a download when a DevTools client sends the calls that omp would send to a browser
# that it only connects to: Browser.setDownloadBehavior with behavior "default" and events. Once with "Ask where to save
# each file" off and once with it on. Python's standard library and libX11 only; no omp.
#
#   xvfb-run -a -s "-screen 0 1280x1024x24" python3 probe.py
#
# CHROME names the browser (default google-chrome). Without a display Chrome runs headless, and each line says so.
# The exit code is 1 only when a run could not be made; what Chrome did with the files is in the EVIDENCE lines.
import ctypes, gzip, hashlib, http.server, json, os, pathlib, shutil, signal, subprocess, sys, tempfile, threading, time
import urllib.request, zipfile

SHELL_VERSION = "158.0.8127.107"
SHELL_SHA256 = "a471489f6d63a8bf235009d2a74f4465e9adff3c79eb8620602775a284b999af"
SHELL_URL = f"https://storage.googleapis.com/chrome-for-testing-public/{SHELL_VERSION}/linux64/chrome-headless-shell-linux64.zip"
CHROME = os.environ.get("CHROME") or shutil.which("google-chrome") or "google-chrome"
WINDOW = bool(os.environ.get("DISPLAY"))
HIDDEN_AGENT = "--user-agent=Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36"
OWN = b"the user's own file"
PLAIN = b"%PDF-1.4\n" + b"p" * 149_991
TABLE = b"".join(b"%d,a row of a table\n" % n for n in range(15_000))
PACKED = gzip.compress(TABLE)
# Short on purpose: Chrome with a window puts a socket below TMPDIR and ends when its path is longer than 107 characters.
ROOT = pathlib.Path(tempfile.mkdtemp(prefix="wp.", dir="/tmp"))


def say(run, text):
    print(f"EVIDENCE {run}: {str(text).replace(str(ROOT), 'ROOT')}", flush=True)


class Pages(http.server.BaseHTTPRequestHandler):
    """Links to two attachments, one of them gzip-encoded, and a page whose Background Fetch saves a downloads.html."""

    fetched = threading.Event()

    def do_GET(self):
        path, headers = self.path.split("?")[0], {"content-type": "text/html"}
        if path in ("/report.pdf", "/asked.pdf"):
            body, headers = PLAIN, {"content-type": "application/octet-stream", "content-disposition": f'attachment; filename="{path[1:]}"'}
        elif path == "/table.csv":
            body = PACKED
            headers = {"content-type": "text/csv", "content-encoding": "gzip", "content-disposition": 'attachment; filename="table.csv"'}
        elif path == "/downloads.html":
            body, headers = b"x" * 300_000, {"content-type": "application/octet-stream"}
        elif path == "/sw.js":
            body, headers = b"self.addEventListener('install', () => self.skipWaiting())", {"content-type": "text/javascript"}
        elif path == "/background":
            body = b"""<script>(async () => { await navigator.serviceWorker.register('/sw.js'); const r = await navigator.serviceWorker.ready;
                const f = await r.backgroundFetch.fetch('one', ['/downloads.html'], { downloadTotal: 300000 });
                f.onprogress = () => { if (f.result === 'success') fetch('/fetched'); }; })()</script>"""
        else:
            if path == "/fetched":
                self.fetched.set()
            body = b"".join(b'<a href="/%s" id="%s">x</a>' % (n, n.split(b".")[0]) for n in (b"report.pdf", b"table.csv", b"asked.pdf"))
        self.send_response(200)
        for name, value in {**headers, "content-length": str(len(body))}.items():
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_):
        pass


class Browser:
    """A browser on a DevTools pipe, with its own home, profile and download folder."""

    def __init__(self, name, binary, switches=(), ask=False):
        self.home = ROOT / name.replace(" ", "-").replace(",", "")
        self.downloads, self.tab_folder = self.home / "own-downloads", self.home / "tab-folder"
        for folder in (self.downloads, self.tab_folder, self.home / "profile/Default"):
            folder.mkdir(parents=True)
        for folder in (self.downloads, self.tab_folder):
            for file in ("report.pdf", "downloads.html"):
                (folder / file).write_bytes(OWN)
        preferences = {"download": {"default_directory": str(self.downloads), "prompt_for_download": ask}}
        (self.home / "profile/Default/Preferences").write_text(json.dumps(preferences))
        to_read, self.to = os.pipe()
        self.out, from_write = os.pipe()

        def pipe_on_3_and_4():
            a, b = os.dup(to_read), os.dup(from_write)
            os.dup2(a, 3)
            os.dup2(b, 4)

        env = {k: os.environ[k] for k in ("PATH", "DISPLAY", "XAUTHORITY", "LD_LIBRARY_PATH", "LD_PRELOAD") if k in os.environ}
        self.log = open(self.home / "browser.log", "wb")
        self.started = time.time()
        self.process = subprocess.Popen(
            [binary, "--no-sandbox", "--no-first-run", "--no-default-browser-check", "--password-store=basic", "--remote-debugging-pipe",
             f"--user-data-dir={self.home}/profile", *switches, "about:blank"],
            preexec_fn=pipe_on_3_and_4, close_fds=False, start_new_session=True, stdin=subprocess.DEVNULL, stdout=self.log, stderr=self.log,
            env={**env, "HOME": str(self.home), "TMPDIR": str(ROOT), "LANG": "C.UTF-8", "NO_PROXY": "*"})
        os.close(to_read)
        os.close(from_write)
        self.answers, self.events, self.changed, self.last, self.gone = {}, [], threading.Condition(), 0, False
        threading.Thread(target=self.read, daemon=True).start()

    def read(self):
        rest = b""
        while chunk := os.read(self.out, 1 << 16):
            *messages, rest = (rest + chunk).split(b"\0")
            with self.changed:
                for message in map(json.loads, messages):
                    if "id" in message:
                        self.answers[message["id"]] = message
                    elif message["method"].startswith("Browser.download"):
                        self.events.append((time.time(), message["method"], message["params"]))
                self.changed.notify_all()
        with self.changed:
            self.gone = True
            self.changed.notify_all()

    def call(self, method, session=None, **params):
        self.last += 1
        number = self.last
        message = json.dumps({"id": number, "method": method, "params": params, **({"sessionId": session} if session else {})})
        try:
            os.write(self.to, message.encode() + b"\0")
        except BrokenPipeError:
            pass
        with self.changed:
            self.changed.wait_for(lambda: number in self.answers or self.gone, 30)
            if number not in self.answers:
                lines = (self.home / "browser.log").read_text(errors="replace").splitlines()
                said = [line for line in lines if ":FATAL:" in line] or lines[-3:]
                raise RuntimeError(f"no answer to {method}, the browser {'has ended' if self.gone else 'still runs'}; it said: {' | '.join(said)[:900]}")
            answer = self.answers.pop(number)
        if "error" in answer:
            raise RuntimeError(f"{method}: {answer['error']}")
        return answer["result"]

    def listen(self, **behavior):
        """As omp does it: on a session attached to the browser's own target."""
        target = self.call("Target.getTargetInfo")["targetInfo"]["targetId"]
        session = self.call("Target.attachToTarget", targetId=target, flatten=True)["sessionId"]
        self.listening = time.time()
        self.call("Browser.setDownloadBehavior", session, eventsEnabled=True, **behavior)

    def open(self, url):
        target = self.call("Target.createTarget", url=url)["targetId"]
        session = self.call("Target.attachToTarget", targetId=target, flatten=True)["sessionId"]
        for _ in range(100):
            if self.evaluate(session, "document.readyState === 'complete' && location.href !== 'about:blank'"):
                return session
            time.sleep(0.1)
        raise RuntimeError(f"{url} did not load")

    def evaluate(self, session, expression):
        return self.call("Runtime.evaluate", session, expression=expression, userGesture=True)["result"].get("value")

    def ended(self, since, seconds):
        """The final event of the download that began after event number `since`, or None."""
        final = lambda: next((e for e in self.events[since:] if e[2].get("state") in ("completed", "canceled")), None)
        with self.changed:
            self.changed.wait_for(lambda: final() or self.gone, seconds)
            return final()

    def say_events(self, run, since):
        for at, method, params in self.events[since:]:
            say(run, f"+{at - self.started:.2f} s {method} {json.dumps(params)}")

    def say_folders(self, run):
        for folder in (self.downloads, self.tab_folder):
            holds = {f.name: "the user's, intact" if f.read_bytes() == OWN else f"{f.stat().st_size} bytes" for f in sorted(folder.iterdir())}
            say(run, f"{folder.name} holds {json.dumps(holds)}")

    def close(self):
        try:
            os.killpg(self.process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        self.process.wait(10)


def say_file(run, browser, final, content):
    at, _, params = final
    path = params.get("filePath")
    if not path or not os.path.isfile(path):
        say(run, f"final state {params['state']}, path {path!r}, no file there")
        return
    stat = os.stat(path)
    say(run, f"final path {path}; on disk {stat.st_size} bytes, receivedBytes {params['receivedBytes']}, totalBytes {params['totalBytes']}, "
        f"same size {stat.st_size == params['receivedBytes']}; the content is what the page offered: {pathlib.Path(path).read_bytes() == content}")
    say(run, f"the file changed {stat.st_ctime - browser.listening:+.3f} s after listening began and {stat.st_ctime - at:+.3f} s from the final event")


class Display:
    """The windows of the X display, by libX11 alone, since a runner need not have xwininfo or xdotool."""

    class Attributes(ctypes.Structure):
        _fields_ = [(n, ctypes.c_int) for n in ("x", "y", "width", "height", "border", "depth")] + [("visual", ctypes.c_void_p), ("root", ctypes.c_ulong)] + \
            [(n, ctypes.c_int) for n in ("c_class", "bit_gravity", "win_gravity", "backing_store")] + [("planes", ctypes.c_ulong), ("pixel", ctypes.c_ulong)] + \
            [("save_under", ctypes.c_int), ("colormap", ctypes.c_ulong), ("map_installed", ctypes.c_int), ("map_state", ctypes.c_int)] + \
            [(n, ctypes.c_long) for n in ("all_events", "your_events", "no_propagate")] + [("override", ctypes.c_int), ("screen", ctypes.c_void_p)]

    class Message(ctypes.Structure):
        _fields_ = [("type", ctypes.c_int), ("serial", ctypes.c_ulong), ("send_event", ctypes.c_int), ("display", ctypes.c_void_p),
                    ("window", ctypes.c_ulong), ("message_type", ctypes.c_ulong), ("format", ctypes.c_int), ("data", ctypes.c_long * 5), ("pad", ctypes.c_long * 24)]

    def __init__(self):
        self.x = x = ctypes.CDLL("libX11.so.6")
        x.XOpenDisplay.restype = ctypes.c_void_p
        x.XInternAtom.restype = x.XDefaultRootWindow.restype = ctypes.c_ulong
        self.on_error = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p)(lambda *_: 0)
        # A window can go between the list and the question about it; libX11's own handler would end this process.
        x.XSetErrorHandler(self.on_error)
        self.display = ctypes.c_void_p(x.XOpenDisplay(None))
        if not self.display:
            raise RuntimeError("DISPLAY is set, but no X server answers")

    def windows(self):
        root, parent, children, count = ctypes.c_ulong(), ctypes.c_ulong(), ctypes.POINTER(ctypes.c_ulong)(), ctypes.c_uint()
        top = ctypes.c_ulong(self.x.XDefaultRootWindow(self.display))
        self.x.XQueryTree(self.display, top, ctypes.byref(root), ctypes.byref(parent), ctypes.byref(children), ctypes.byref(count))
        found = {}
        for window in [children[i] for i in range(count.value)]:
            a, name = self.Attributes(), ctypes.c_char_p()
            if not self.x.XGetWindowAttributes(self.display, ctypes.c_ulong(window), ctypes.byref(a)) or a.map_state != 2 or a.width < 50:
                continue
            self.x.XFetchName(self.display, ctypes.c_ulong(window), ctypes.byref(name))
            found[window] = f"{(name.value or b'').decode(errors='replace')!r} {a.width}x{a.height}"
        return found

    def ask_to_close(self, window):
        atom = lambda name: self.x.XInternAtom(self.display, name, 0)
        message = self.Message(type=33, window=window, message_type=atom(b"WM_PROTOCOLS"), format=32)
        message.data[0] = atom(b"WM_DELETE_WINDOW")
        self.x.XSendEvent(self.display, ctypes.c_ulong(window), 0, ctypes.c_long(0), ctypes.byref(message))
        self.x.XFlush(self.display)

    def press_return(self, window):
        test = ctypes.CDLL("libXtst.so.6")
        self.x.XSetInputFocus(self.display, ctypes.c_ulong(window), 1, ctypes.c_ulong(0))
        self.x.XSync(self.display, 0)
        time.sleep(0.5)
        code = self.x.XKeysymToKeycode(self.display, ctypes.c_ulong(0xFF0D))
        for down in (1, 0):
            test.XTestFakeKeyEvent(self.display, code, down, ctypes.c_ulong(0))
        self.x.XFlush(self.display)


def ask_off(site, switches):
    run = "ask off"
    browser = Browser(run, CHROME, switches)
    try:
        browser.listen(behavior="default")
        page = browser.open(f"{site}/")
        for link, content in (("report", PLAIN), ("table", TABLE)):
            since = len(browser.events)
            browser.evaluate(page, f"document.querySelector('#{link}').click()")
            final = browser.ended(since, 20)
            browser.say_events(run, since)
            if not final:
                raise RuntimeError(f"no final event for {link} in 20 s")
            say_file(run, browser, final, content)
        say(run, f"sent for table.csv with content-encoding gzip: {len(PACKED)} bytes, unpacked {len(TABLE)}")
        since = len(browser.events)
        browser.open(f"{site.replace('localhost', '127.0.0.1')}/background")
        fetched = Pages.fetched.wait(20)
        say(run, f"a page's Background Fetch of a downloads.html: completed {fetched}, download events {len(browser.events) - since}")
        # Google Chrome fetches its own models about 12 s after its start.
        time.sleep(max(0, browser.started + 22 - time.time()))
        store = browser.home / "profile/optimization_guide_model_store"
        say(run, f"22 s after Chrome's start: its own model store holds {len([f for f in store.rglob('*') if f.is_file()]) if store.exists() else 'nothing'} files")
        browser.say_folders(run)
    finally:
        browser.close()


def ask_on(site, switches):
    run = "ask on"
    browser = Browser(run, CHROME, switches, ask=True)
    display = Display() if WINDOW else None
    try:
        browser.listen(behavior="default")
        page = browser.open(f"{site}/")
        time.sleep(1)
        for link, how in (("report", "closed"), ("asked", "Return")):
            before = display.windows() if display else {}
            since, clicked = len(browser.events), time.time()
            browser.evaluate(page, f"document.querySelector('#{link}').click()")
            final = browser.ended(since, 10)
            new = {w: title for w, title in (display.windows() if display else {}).items() if w not in before}
            browser.say_events(run, since)
            say(run, f"{link}: {time.time() - clicked:.1f} s after the click the final event has come: {final is not None}; new windows: {list(new.values()) if display else 'no display'}")
            if final or not new:
                continue
            since_answer = len(browser.events)
            window = next(iter(new))
            try:
                display.ask_to_close(window) if how == "closed" else display.press_return(window)
            except OSError as error:
                say(run, f"{link}: Return could not be pressed: {error}")
                display.ask_to_close(window)
            final = browser.ended(since_answer, 10)
            browser.say_events(run, since_answer)
            say(run, f"{link}: the window was answered ({how}); it is gone: {window not in display.windows()}")
            if final:
                say_file(run, browser, final, PLAIN)
        browser.say_folders(run)
    finally:
        browser.close()


def say_agent(name, binary, switches=()):
    browser = Browser(f"agent {name}", binary, switches)
    try:
        version = browser.call("Browser.getVersion")
        say("agents", f"{name}: product {version['product']}; userAgent {version['userAgent']}")
    finally:
        browser.close()


def agents(site):
    if WINDOW:
        say_agent("Chrome with a window", CHROME)
    say_agent("Chrome headless", CHROME, ("--headless=new",))
    say_agent("Chrome headless, agent hidden", CHROME, ("--headless=new", HIDDEN_AGENT))
    archive = ROOT / "shell.zip"
    try:
        with urllib.request.urlopen(SHELL_URL, timeout=60) as answer:
            archive.write_bytes(answer.read())
    except OSError as error:
        say("agents", f"chrome-headless-shell: could not be fetched: {error}")
        return
    if (found := hashlib.sha256(archive.read_bytes()).hexdigest()) != SHELL_SHA256:
        raise RuntimeError(f"{SHELL_URL} has SHA-256 {found}")
    zipfile.ZipFile(archive).extractall(ROOT / "shell-build")
    archive.unlink()
    binary = ROOT / "shell-build/chrome-headless-shell-linux64/chrome-headless-shell"
    for file in binary.parent.iterdir():
        file.chmod(0o755) if file.is_file() else None
    say_agent("chrome-headless-shell", str(binary))
    say_agent("chrome-headless-shell, agent hidden", str(binary), (HIDDEN_AGENT,))
    browser = Browser("shell", str(binary))
    run = "chrome-headless-shell, allowAndName"
    try:
        browser.listen(behavior="allowAndName", downloadPath=str(browser.tab_folder))
        page = browser.open(f"{site}/")
        browser.evaluate(page, "document.querySelector('#report').click()")
        final = browser.ended(0, 20)
        browser.say_events(run, 0)
        if not final:
            raise RuntimeError("the shell sent no final event in 20 s")
        say_file(run, browser, final, PLAIN)
        browser.say_folders(run)
    finally:
        browser.close()


def main():
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Pages)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    site = f"http://localhost:{server.server_address[1]}"
    version = subprocess.run([CHROME, "--version"], capture_output=True, text=True).stdout.strip()
    say("host", f"{version}; display {os.environ.get('DISPLAY', 'none')}: Chrome runs {'with a window' if WINDOW else 'HEADLESS'}")
    switches = () if WINDOW else ("--headless=new",)
    failed = 0
    for step, arguments in ((ask_off, (site, switches)), (ask_on, (site, switches)), (agents, (site,))):
        try:
            step(*arguments)
        except Exception as error:
            failed = 1
            say(step.__name__.replace("_", " "), f"FAILED: {error}")
    shutil.rmtree(ROOT, ignore_errors=True)
    return failed


sys.exit(main())
