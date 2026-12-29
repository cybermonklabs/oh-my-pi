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
path, old, new = EDITS[name]
text = open(f"{tree}/{path}", encoding="utf-8").read()
assert text.count(old) == 1, (name, text.count(old))
open(f"{tree}/{path}", "w", encoding="utf-8").write(text.replace(old, new))
print("fault", name, "in", path)
