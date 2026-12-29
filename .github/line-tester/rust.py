#!/usr/bin/env python3
"""rust.py builtins|shell: two test-only commits in the Rust crates, as committed and with one thing changed at a time.

builtins: the deep-chain tests of du and find must fail for a walk that recurses once per level. du and find get such a
walk here, and the chain's depth comes from LT_DEPTH, so one build shows from which depth on the tests fail.
shell: the test of a dropped FIFO watch runs beside a test that forks children which exec late, in the form before the
commit and as committed; then with a wrong test name, and with a drop that leaves the wait running.
"""
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

TREE = Path(os.environ["SC_TREE"])
RES = Path(os.environ["SC"]) / "res"
(RES / "logs").mkdir(parents=True, exist_ok=True)
rows = []


def add(name, **k):
    rows.append({"name": name, **k})
    print("ROW", json.dumps(rows[-1]), flush=True)
    (RES / f"rust-{sys.argv[1]}.json").write_text(json.dumps(rows, indent=1))


def git(*a):
    return subprocess.run(["git", "-C", str(TREE), *a], capture_output=True, text=True, check=True).stdout


def edit(path, *changes):
    p = TREE / path
    text = p.read_text()
    for old, new in changes:
        if text.count(old) != 1:
            raise RuntimeError(f"UNKNOWN: {text.count(old)} places in {path} for {old[:80]!r}")
        text = text.replace(old, new)
    p.write_text(text)


def build(crate, name):
    """The crate's lib test binary."""
    s = time.time()
    p = subprocess.run(["cargo", "test", "--locked", "-p", crate, "--lib", "--no-run", "--message-format=json-render-diagnostics"],
                       cwd=TREE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    (RES / "logs" / f"build-{name}.log").write_text(p.stderr[-200000:])
    if p.returncode:
        raise RuntimeError(f"UNKNOWN: {name} does not build: " + "\n".join(re.findall(r"^error.*(?:\n.+){0,8}", p.stderr, re.M))[:1500])
    exe = [m["executable"] for m in map(json.loads, p.stdout.splitlines()) if m.get("reason") == "compiler-artifact" and m.get("executable")]
    print(f"built {name} in {time.time() - s:.0f} s: {exe}", flush=True)
    return exe[-1]


def run(exe, crate_dir, *args, env=None, limit=900):
    p = subprocess.run([exe, *args], cwd=TREE / crate_dir, env={**os.environ, **(env or {})}, stdin=subprocess.DEVNULL,
                       stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace", timeout=limit)
    m = re.findall(r"test result: \w+\. (\d+) passed; (\d+) failed; (\d+) ignored", p.stdout)
    return {"exit": p.returncode, "passed": sum(int(x[0]) for x in m), "failed": sum(int(x[1]) for x in m), "ignored": sum(int(x[2]) for x in m),
            "failures": sorted(set(re.findall(r"^test (\S+) \.\.\. FAILED", p.stdout, re.M)))[:12]}, p.stdout


DU = "du::tests::sums_a_directory_chain_deeper_than_the_stack"
FIND = "find::tests::walks_a_directory_chain_deeper_than_the_stack"


def builtins():
    crate, d = "omp-builtins", "crates/builtins"
    exe = build(crate, "builtins as committed")
    listed = subprocess.run([exe, "--list"], cwd=TREE / d, capture_output=True, text=True).stdout
    global DU, FIND
    DU, FIND = (next(x[:-len(": test")] for x in listed.splitlines() if x.endswith(n.split("::")[-1] + ": test") and n.split("::")[0] in x) for n in (DU, FIND))
    for name, args in ((DU, ["--exact", DU]), (FIND, ["--exact", FIND]), ("all of du, find and deep_tree", ["du::", "find::", "deep_tree::"])):
        r, out = run(exe, d, *args)
        (RES / "logs" / f"builtins-{re.sub('[^a-z]+', '-', name.lower())}.log").write_text(out[-300000:])
        add(f"as committed: {name}", **r)
    depth = ("let depth = 200;", 'let depth = std::env::var("LT_DEPTH").unwrap().parse::<usize>().unwrap();')
    edit("crates/builtins/src/du.rs", depth, ("""	fn visit(&mut self, display: &[u8], path: &Path) {
		let separate_dirs""", """	fn visit(&mut self, display: &[u8], path: &Path) {
		self.visit_level(display, path, 0);
	}

	fn visit_level(&mut self, display: &[u8], path: &Path, level: usize) -> Option<Counted> {
		let separate_dirs = self.cfg.separate_dirs;
		let mut frame = match self.enter(display, path, level) {
			Entered::Leaf(counted) => return counted,
			Entered::Dir(frame) => frame,
		};
		while let Some((name, child_path)) = frame.children.next() {
			let mut shown = display.to_vec();
			if shown.last() != Some(&b'/') {
				shown.push(b'/');
			}
			shown.extend_from_slice(&os_bytes_lossy(&name));
			if let Some(child) = self.visit_level(&shown, &child_path, level + 1) {
				frame.add(&child, separate_dirs);
			}
		}
		self.leave(display, frame)
	}

	#[allow(dead_code)]
	fn visit_with_a_stack_of_its_own(&mut self, display: &[u8], path: &Path) {
		let separate_dirs"""))
    edit("crates/builtins/src/find.rs", depth,
         ("	let tree_options = find_tree_options(config);\n	match omp_xfs::walk::Tree::new(&layer, resolved_root, &tree_options).await {",
          "	let mut tree_options = find_tree_options(config);\n	tree_options.max_depth = Some(0);\n	match omp_xfs::walk::Tree::new(&layer, resolved_root, &tree_options).await {"),
         ("	process_dir_walk_request(config, deps, host, matcher, quit, &resolved_root, operand).await\n}\n",
          """	walk_level(config, deps, host, matcher, quit, resolved_root.to_path_buf(), operand.to_path_buf()).await
}

/// One entry, and one call of itself for each entry of a directory.
fn walk_level<'a>(
	config: &'a Config,
	deps: &'a dyn Dependencies,
	host: &'a mut Host,
	matcher: &'a dyn matchers::Matcher,
	quit: &'a mut bool,
	path: PathBuf,
	shown: PathBuf,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = i32> + Send + 'a>> {
	Box::pin(async move {
		let mut ret = 0;
		if !config.depth_first {
			ret |= process_dir_walk_request(config, deps, host, matcher, quit, &path, &shown).await;
		}
		if path.is_dir() {
			for entry in std::fs::read_dir(&path).unwrap() {
				let name = entry.unwrap().file_name();
				ret |= walk_level(config, deps, host, matcher, quit, path.join(&name), shown.join(&name)).await;
			}
		}
		if config.depth_first {
			ret |= process_dir_walk_request(config, deps, host, matcher, quit, &path, &shown).await;
		}
		ret
	})
}
"""))
    exe = build(crate, "a walk that recurses once per level")
    for name in (DU, FIND):
        each = {}
        for depth in (5, 20, 40, 55, 70, 100, 130, 160, 200, 300, 600, 1000):
            r, out = run(exe, d, "--exact", name, env={"LT_DEPTH": str(depth)})
            each[depth] = "pass" if r["exit"] == 0 and r["passed"] == 1 else "stack overflow" if "overflowed its stack" in out else f"exit {r['exit']}"
            (RES / "logs" / f"recursive-{name.split('::')[-1]}-{depth}.log").write_text(out[-20000:])
        add(f"a walk that recurses once per level: {name}", by_depth=each)


READY = "crates/shell/src/sys/ready.rs"
FIFO = "sys::ready::tests::a_dropped_watch_leaves_the_wait_before_its_descriptor_closes"
FORKS = """	/// Children that hold a copy of every descriptor for 3 ms before their exec, as on a busy machine.
	#[cfg(target_os = "linux")]
	#[test]
	fn lt_forks_children_that_exec_late() {
		use std::os::unix::process::CommandExt as _;
		let until = Instant::now() + Duration::from_secs(2);
		while Instant::now() < until {
			let mut command = std::process::Command::new("/bin/true");
			// SAFETY: usleep is async-signal-safe.
			unsafe {
				command.pre_exec(|| {
					libc::usleep(3000);
					Ok(())
				})
			};
			assert!(command.status().unwrap().success());
		}
	}

	/// A watch dropped while the readiness thread waits on its descriptor
	/// ends that wait before the drop returns: `poll(2)`"""
FORKS_AT = """	/// A watch dropped while the readiness thread waits on its descriptor
	/// ends that wait before the drop returns: `poll(2)`"""


def shell():
    crate, d, before = "omp-shell", "crates/shell", os.environ["LT_BEFORE"]
    exe = build(crate, "shell as committed")
    r, out = run(exe, d, "--exact", FIFO)
    add("as committed: the FIFO test", **r)
    r, out = run(exe, d, "sys::", "--test-threads=1")
    (RES / "logs" / "shell-sys.log").write_text(out[-300000:])
    add("as committed: all of sys, one at a time", **r)

    def beside(name):
        exe = build(crate, name)
        bad, seen = 0, ""
        for _ in range(20):
            r, out = run(exe, d, "--exact", FIFO, FIFO.rsplit("::", 1)[0] + "::lt_forks_children_that_exec_late", "--test-threads=2")
            if r["passed"] + r["failed"] != 2:
                raise RuntimeError(f"UNKNOWN: {name}: not two tests: {out[-600:]}")
            if FIFO in r["failures"]:
                bad += 1
                seen = next((x for x in out.splitlines() if "a writer paired" in x), "")
        add(name, runs=20, the_fifo_test_failed=bad, says=seen[:300])

    edit(READY, (FORKS_AT, FORKS))
    beside("as committed, beside late execs")
    git("checkout", "-q", before, "--", READY)
    edit(READY, (FORKS_AT, FORKS))
    beside("the form before the commit, beside late execs")
    git("checkout", "-q", "HEAD", "--", READY)
    edit(READY, ('"sys::ready::tests::a_dropped_watch_leaves_the_wait_before_its_descriptor_closes";', '"sys::ready::tests::a_dropped_watch_that_is_not_there";'))
    r, out = run(build(crate, "a wrong test name"), d, "--exact", FIFO)
    add("a wrong test name", **r, says=next((x for x in out.splitlines() if "ran no test" in x), "")[:200])
    git("checkout", "-q", "HEAD", "--", READY)
    edit(READY, ("		POLLER.forget(self.0);\n	}\n}\n\n/// Wake `waker` once `fd` is ready for `events`.\npub fn watch(",
                 "		let _ = self.0;\n	}\n}\n\n/// Wake `waker` once `fd` is ready for `events`.\npub fn watch("))
    r, out = run(build(crate, "a drop that leaves the wait running"), d, "--exact", FIFO)
    add("a drop that leaves the wait running", **r, says=next((x for x in out.splitlines() if "a writer paired" in x), "")[:300])
    git("checkout", "-q", "HEAD", "--", READY)


try:
    {"builtins": builtins, "shell": shell}[sys.argv[1]]()
except Exception as e:
    add("stopped", error=f"{type(e).__name__}: {e}"[:3000])
    sys.exit(1)
