import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import time
import unittest


HERE = pathlib.Path(__file__).resolve().parent
BASH = shutil.which("bash")


@unittest.skipUnless(sys.platform == "linux" and BASH, "generated load jobs use Bash and Linux /proc")
class LoadCleanupTests(unittest.TestCase):
    def assert_bounded_identity_failure(self, fail_at_capture):
        with tempfile.TemporaryDirectory() as temporary:
            directory = pathlib.Path(temporary)
            manifest = directory / "job.json"
            subprocess.run(
                [sys.executable, str(HERE / "make-job.py"), str(manifest),
                 "--namespace", "test", "--load", "1"],
                check=True, capture_output=True, text=True, timeout=5,
            )
            generated = json.loads(manifest.read_text())["spec"]["template"]["spec"]["containers"][0]["command"][-1]
            # Execute the generated load functions and traps, not the pod's
            # package installation, /tmp writes, or FIFO benchmark phases.
            load_functions = generated[generated.index("start_of()"):generated.index("phase()")]
            instrumentation = r'''
# Give both generated infinite loops a test-owned release. A failed
# teardown may remove the directory before a loop observes the release.
# Neither exit path needs an unverified PID signal.
:() {
  if [[ ! -d "$TEST_DIR" || -e "$TEST_DIR/release" ]]; then
    printf '%s\n' "$BASHPID" 2>/dev/null > "$TEST_DIR/ended-$BASHPID" || return 1
    return 1
  fi
  return 0
}
sed() {
  if [[ -e "$TEST_DIR/refuse" ]]; then
    local pid="${2#/proc/}"
    pid="${pid%/stat}"
    command cat "$2" > "$TEST_DIR/seen-$pid"
    return 73
  fi
  command sed "$@"
}
'''
            if fail_at_capture:
                body = 'touch "$TEST_DIR/refuse"\nload_on\n'
            else:
                body = 'load_on\ntouch "$TEST_DIR/refuse"\nload_off\n'
            script = "set -euo pipefail\n" + load_functions + instrumentation + body
            script += 'printf continued > "$TEST_DIR/continued"\n'
            with (directory / "shell.log").open("w+") as log:
                process = subprocess.Popen(
                    [BASH, "-c", script], cwd=directory,
                    env={**os.environ, "TEST_DIR": str(directory)},
                    stdout=log, stderr=subprocess.STDOUT,
                )
                try:
                    result = process.wait(timeout=5)
                    log.seek(0)
                    self.assertNotEqual(result, 0, log.read())
                    self.assertFalse((directory / "continued").exists(), "identity failure did not stop the job")
                    seen = list(directory.glob("seen-*"))
                    self.assertEqual(len(seen), 1 if fail_at_capture else 2)
                    for recorded in seen:
                        pid = recorded.name.removeprefix("seen-")
                        saved = recorded.read_text().rsplit(") ", 1)[1].split()
                        current = pathlib.Path(f"/proc/{pid}/stat").read_text().rsplit(") ", 1)[1].split()
                        self.assertEqual(current[19], saved[19], "the load job identity changed")
                        self.assertNotIn(current[0], ("Z", "X"), "an unverified load job was killed")
                finally:
                    (directory / "release").touch()
                    process.wait(timeout=5)
                    # Wait for observed loops to acknowledge release before
                    # normal cleanup; directory removal also stops them.
                    deadline = time.monotonic() + 5
                    for recorded in directory.glob("seen-*"):
                        pid = recorded.name.removeprefix("seen-")
                        while not (directory / f"ended-{pid}").exists():
                            self.assertLess(time.monotonic(), deadline, "load loop did not take its release")
                            time.sleep(0.01)

    def test_failed_initial_mark_capture_exits_without_waiting_for_the_live_job(self):
        self.assert_bounded_identity_failure(fail_at_capture=True)

    def test_failed_cleanup_identity_read_exits_without_waiting_for_live_jobs(self):
        self.assert_bounded_identity_failure(fail_at_capture=False)


if __name__ == "__main__":
    unittest.main()
