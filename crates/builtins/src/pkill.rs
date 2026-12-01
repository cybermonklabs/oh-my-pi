//! `pkill` process-signalling builtin moved from `omp-shell`.

use clap::Parser;

use crate::{
	host::{ProcContext, Process},
	proc_match,
};

/// Selects processes by name or attributes and sends them a signal.
#[derive(Parser)]
#[command(disable_help_flag = true, disable_version_flag = true)]
pub(crate) struct PkillCommand {
	/// Arguments interpreted by the shared process-matching engine.
	#[arg(num_args = 0.., trailing_var_arg = true, allow_hyphen_values = true)]
	argv: Vec<String>,
}

impl Process for PkillCommand {
	const USES_PATHS: bool = true;

	fn run(&self, context: &ProcContext) -> impl Future<Output = std::io::Result<i32>> + Send {
		proc_match::run(proc_match::ProcMatchMode::Kill, &self.argv, context)
	}
}

#[cfg(test)]
mod tests {
	use super::PkillCommand;
	use crate::host::run_proc;

	const NO_MATCH: &str = "^__pi_pkill_test_no_such_process_6f239a1d__$";

	async fn run(args: &[&str]) -> i32 {
		let argv: Vec<&str> = std::iter::once("pkill").chain(args.iter().copied()).chain([NO_MATCH]).collect();
		run_proc::<PkillCommand>(&argv, None).await.0
	}

	#[tokio::test]
	async fn exits_one_when_no_process_matches() {
		assert_eq!(run(&[]).await, 1);
	}

	#[tokio::test]
	async fn accepts_a_signal_name() {
		assert_eq!(run(&["-TERM"]).await, 1);
	}

	#[tokio::test]
	async fn accepts_a_signal_number() {
		assert_eq!(run(&["-9"]).await, 1);
	}

	#[cfg(unix)]
	#[tokio::test]
	async fn refuses_patterns_that_match_every_process() {
		// Two processes of ours the patterns match, so the selection is never a
		// lone process however bare the machine. The pattern operands match
		// every process: an empty alternative (macOS's regcomp rejects it,
		// glibc's accepts it), a starred group, and any character.
		let children = [sleeper("31337.5"), sleeper("31337.5")];
		let mut codes = Vec::new();
		for pattern in ["__pi_pkill_test__||__never__", "(__pi_pkill_test__)*", "."] {
			codes.push((pattern, cont(&["-f", pattern]).await));
		}
		let (_, macos_error) = cont(&["-f", "a||b"]).await;
		reap(children);
		for (pattern, (code, stderr)) in codes {
			assert_eq!(code, 2, "{pattern}: {stderr}");
		}
		if cfg!(target_os = "macos") {
			assert!(macos_error.contains("Cannot compile regular expression `a||b' (empty (sub)expression)"), "{macos_error}");
		}
	}

	#[cfg(unix)]
	#[tokio::test]
	async fn refuses_every_process_beside_a_zombie() {
		// A zombie's command line is empty, and no signal reaches it: whether
		// `-f .` matches it or not, the selection is still every process this
		// shell may signal. The zombie stays unreaped until the call has
		// returned, and the cap test's sleepers stay away, as the cap would
		// refuse too.
		let _cap = CAP_SLEEPERS.lock().await;
		let mut zombie = zombie();
		let children = [sleeper("31337.5"), sleeper("31337.5")];
		let (code, stderr) = cont(&["-f", "."]).await;
		let still_zombie = is_zombie(&zombie);
		reap(children);
		zombie.wait().expect("reap the zombie");
		assert!(still_zombie, "pid {} was no zombie during the call", zombie.id());
		assert_eq!(code, 2, "{stderr}");
	}

	#[cfg(unix)]
	#[tokio::test]
	async fn full_matches_the_name_of_a_process_without_a_command_line() {
		// A zombie's command line is empty, so `-f` matches its name as the
		// system's pkill does: `[true] <defunct>` (procps), `true` (BSD). A
		// process with a command line is not matched through its name.
		let (zombie_name, sleeper_name) = if cfg!(target_os = "macos") {
			("^true$", "^sleep$")
		} else {
			(r"^\[true\] <defunct>$", r"^\[sleep\]$")
		};
		let mut zombie = zombie();
		let child = sleeper("31337.5");
		let zombie_count = count(zombie.id(), zombie_name).await;
		let sleeper_count = count(child.id(), sleeper_name).await;
		reap([child]);
		zombie.wait().expect("reap the zombie");
		assert_eq!((zombie_count.as_str(), sleeper_count.as_str()), ("1\n", "0\n"));
	}

	#[cfg(unix)]
	#[tokio::test]
	async fn refuses_more_processes_than_the_cap() {
		// One process of ours the pattern spares, so only the cap can refuse.
		let _cap = CAP_SLEEPERS.lock().await;
		let mut children = vec![sleeper("31337.75")];
		children.extend(std::iter::repeat_with(|| sleeper("31337.25")).take(32));
		let at_cap = cont(&["-f", "sleep 31337[.]25"]).await;
		children.push(sleeper("31337.25"));
		let over_cap = cont(&["-f", "sleep 31337[.]25"]).await;
		reap(children);
		assert_eq!(at_cap.0, 0, "{}", at_cap.1);
		assert_eq!(over_cap.0, 2, "{}", over_cap.1);
		assert!(over_cap.1.contains("refusing to signal 33 processes"), "{}", over_cap.1);
	}

	#[cfg(unix)]
	#[tokio::test]
	async fn refuses_an_inverted_selection_but_still_probes() {
		let (code, stderr) = cont(&["-v", NO_MATCH]).await;
		assert_eq!(code, 2, "{stderr}");
		assert_eq!(run_proc::<PkillCommand>(&["pkill", "-0", "-v", NO_MATCH], None).await.0, 0);
	}

	/// Held while `refuses_more_processes_than_the_cap` runs its 34 sleepers,
	/// which would carry another test's `-f .` past the cap, a refusal of its
	/// own.
	#[cfg(unix)]
	static CAP_SLEEPERS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

	/// `pkill -CONT ARGS`: the guards skip only `-0` probes, and a regressed
	/// guard must not take the machine down.
	#[cfg(unix)]
	async fn cont(args: &[&str]) -> (i32, String) {
		let argv: Vec<&str> = ["pkill", "-CONT"].into_iter().chain(args.iter().copied()).collect();
		let (code, _, stderr) = run_proc::<PkillCommand>(&argv, None).await;
		(code, stderr)
	}

	/// How many processes `pkill -0 -f PATTERN` selects among `pid`, as `-c`
	/// prints it.
	#[cfg(unix)]
	async fn count(pid: u32, pattern: &str) -> String {
		let pid = pid.to_string();
		run_proc::<PkillCommand>(&["pkill", "-0", "-c", "-f", "-p", &pid, pattern], None).await.1
	}

	#[cfg(unix)]
	fn sleeper(seconds: &str) -> std::process::Child {
		std::process::Command::new("sleep").arg(seconds).spawn().expect("spawn sleep")
	}

	#[cfg(unix)]
	fn reap(children: impl IntoIterator<Item = std::process::Child>) {
		for mut child in children {
			child.kill().expect("kill sleep");
			child.wait().expect("reap sleep");
		}
	}

	/// A child that has exited and is not reaped yet.
	#[cfg(unix)]
	fn zombie() -> std::process::Child {
		use std::time::{Duration, Instant};

		let child = std::process::Command::new("true").spawn().expect("spawn true");
		let deadline = Instant::now() + Duration::from_secs(5);
		while !is_zombie(&child) {
			assert!(Instant::now() < deadline, "pid {} did not become a zombie", child.id());
			std::thread::sleep(Duration::from_millis(10));
		}
		child
	}

	#[cfg(unix)]
	fn is_zombie(child: &std::process::Child) -> bool {
		let pid = i32::try_from(child.id()).expect("pid fits i32");
		crate::proc_snapshot::ProcInfo::all()
			.iter()
			.any(|process| process.pid() == pid && process.state() == 'Z')
	}

	#[test]
	fn signal_operands_resolve_to_numbers() {
		use crate::proc_match::signal_number;

		assert_eq!(signal_number("TERM"), Some(15));
		assert_eq!(signal_number("SIGKILL"), Some(9));
		assert_eq!(signal_number("sigint"), Some(2));
		assert_eq!(signal_number("hup"), Some(1));
		assert_eq!(signal_number("0"), Some(0));
		assert_eq!(signal_number("EXIT"), Some(0));
		assert_eq!(signal_number("NOPE"), None);
		assert_eq!(signal_number("-1"), None);
	}
}
