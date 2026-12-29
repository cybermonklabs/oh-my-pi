"""fault.py <tree> <name>: puts one fault or one helper into the tree."""
import sys

tree, name = sys.argv[1:]
SPAWN = "crates/shell/src/sys/spawn/unix.rs"
VFORK = "crates/shell/src/sys/spawn/unix/vfork.rs"
READY = "crates/shell/src/sys/ready.rs"
READY_AT = "\t\tlet dir = tempfile::tempdir().unwrap();\n\t\tfor round in 0..20 {\n"

EDITS = {
    # The child gives itself the value before its exec.
    "before-exec": (VFORK, "\t\tlibc::execve(child.path, child.argv, child.envp);\n",
                    "\t\tlibc::setpriority(libc::PRIO_PROCESS, 0, 10);\n"
                    "\t\tlibc::execve(child.path, child.argv, child.envp);\n"),
    # Nobody gives the program the value.
    "never-set": (SPAWN, "\tomp_builtins::lower_tool_priority(pid.cast_unsigned());\n",
                  "\tlet _ = pid;\n"),
    # Beside the second test, four threads that start programs all the time.
    "spawners": (READY, READY_AT,
                 "\t\tfor _ in 0..4 {\n\t\t\tthread::spawn(|| loop {\n"
                 "\t\t\t\tlet _ = std::process::Command::new(\"/bin/true\").status();\n\t\t\t});\n\t\t}\n"
                 + READY_AT),
    # Beside it, four threads that are as busy but start nothing.
    "busy": (READY, READY_AT,
             "\t\tfor _ in 0..4 {\n\t\t\tthread::spawn(|| loop {\n"
             "\t\t\t\tlet _ = std::fs::read_link(\"/proc/self/exe\");\n\t\t\t});\n\t\t}\n"
             + READY_AT),
}
if name == "map-lock":
    # Beside the nice test, two threads that hold the lock of this process's memory map most of the time: within its
    # exec, a vfork child waits for that lock after the launcher was let go and before it has the new program.
    path = "crates/shell/src/sys/spawn/unix/tests.rs"
    text = open(f"{tree}/{path}", encoding="utf-8").read()
    old = "\tlet env = EnvView::default();\n"
    at = text.index("fn check_tool_nice(")
    new = old + """\tlet ready = Arc::new(std::sync::Barrier::new(3));
	for _ in 0..2 {
		let ready = Arc::clone(&ready);
		thread::spawn(move || {
			const SIZE: usize = 256 << 20;
			// SAFETY: a private mapping of this thread's own.
			unsafe {
				let rw = libc::PROT_READ | libc::PROT_WRITE;
				let map = libc::MAP_PRIVATE | libc::MAP_ANONYMOUS;
				let at = libc::mmap(std::ptr::null_mut(), SIZE, rw, map, -1, 0);
				assert!(at != libc::MAP_FAILED);
				libc::madvise(at, SIZE, libc::MADV_NOHUGEPAGE);
				std::ptr::write_bytes(at.cast::<u8>(), 1, SIZE);
				ready.wait();
				loop {
					libc::mprotect(at, SIZE, libc::PROT_READ);
					libc::mprotect(at, SIZE, rw);
				}
			}
		});
	}
	ready.wait();
"""
    text = text[:at] + text[at:].replace(old, new, 1)
    open(f"{tree}/{path}", "w", encoding="utf-8").write(text)
    print("helper map-lock in", path)
    sys.exit(0)
path, old, new = EDITS[name]
text = open(f"{tree}/{path}", encoding="utf-8").read()
assert text.count(old) == 1, (name, text.count(old))
open(f"{tree}/{path}", "w", encoding="utf-8").write(text.replace(old, new))
print("fault", name, "in", path)
