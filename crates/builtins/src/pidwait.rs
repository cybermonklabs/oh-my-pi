//! `pidwait` process-waiting builtin, moved from `omp-shell`.

use clap::Parser;

use crate::{
	host::{LossyString, ProcContext, Process},
	proc_match,
};

/// Waits for processes selected by process attributes or a name pattern.
#[derive(Parser)]
#[command(disable_help_flag = true, disable_version_flag = true)]
pub(crate) struct PidwaitCommand {
	#[arg(num_args = 0.., trailing_var_arg = true, allow_hyphen_values = true, value_parser = LossyString)]
	argv: Vec<String>,
}

impl Process for PidwaitCommand {
	const USES_PATHS: bool = true;

	fn run(&self, context: &ProcContext) -> impl Future<Output = std::io::Result<i32>> + Send {
		proc_match::run(proc_match::ProcMatchMode::Wait, &self.argv, context)
	}
}

#[cfg(test)]
mod tests {
	use std::{process::Command as ProcessCommand, time::Duration};

	use super::PidwaitCommand;
	use crate::host::run_proc;

	async fn execute_bounded(argv: &[&str]) -> i32 {
		let argv: Vec<&str> = std::iter::once("pidwait").chain(argv.iter().copied()).collect();
		tokio::time::timeout(Duration::from_secs(2), run_proc::<PidwaitCommand>(&argv, None))
			.await
			.expect("pidwait exceeded its two-second test bound")
			.0
	}

	#[tokio::test]
	async fn exits_one_when_nothing_matches() {
		assert_eq!(execute_bounded(&["-p", &i32::MAX.to_string()]).await, 1);
	}

	#[tokio::test]
	async fn already_exited_pid_returns_promptly() -> anyhow::Result<()> {
		#[cfg(unix)]
		let mut child = ProcessCommand::new("sh").args(["-c", "exit 0"]).spawn()?;
		#[cfg(windows)]
		let mut child = ProcessCommand::new("cmd").args(["/C", "exit 0"]).spawn()?;
		let pid = child.id();

		// Leave the child unreaped so it remains visible in the process snapshot,
		// and wait until it has exited: `WNOWAIT` sees the exit without reaping.
		// The wait blocks in `waitid` on a thread of its own: the runtime's
		// shutdown would wait for a blocking-pool thread, and the timeout would
		// not end the test.
		#[cfg(target_os = "linux")]
		{
			use nix::{
				errno::Errno,
				sys::wait::{Id, WaitPidFlag, waitid},
				unistd::Pid,
			};
			let child_pid = Pid::from_raw(i32::try_from(pid)?);
			let (sender, exited) = tokio::sync::oneshot::channel();
			std::thread::spawn(move || {
				let done = loop {
					match waitid(Id::Pid(child_pid), WaitPidFlag::WEXITED | WaitPidFlag::WNOWAIT) {
						Err(Errno::EINTR) => {},
						done => break done,
					}
				};
				let _ = sender.send(done);
			});
			let Ok(exited) = tokio::time::timeout(Duration::from_secs(10), exited).await else {
				let _ = child.kill();
				anyhow::bail!("the child did not exit");
			};
			exited??;
		}
		// Elsewhere, give the trivial command time to reach its exited state.
		#[cfg(not(target_os = "linux"))]
		tokio::time::sleep(Duration::from_millis(100)).await;
		let code = execute_bounded(&["-p", &pid.to_string()]).await;
		let _ = child.kill();
		let _ = child.wait();

		assert!(code == 0 || code == 1, "status {code}");
		Ok(())
	}

	/// A waiting `pidwait` must not hold a blocking-pool thread: hosts cap that
	/// pool (eight threads in omp-natives on Windows) and run every utility
	/// builtin on it, so a few long waits would stall unrelated commands.
	#[test]
	fn waiting_holds_no_blocking_pool_thread() -> anyhow::Result<()> {
		let runtime = tokio::runtime::Builder::new_multi_thread()
			.max_blocking_threads(1)
			.enable_all()
			.build()?;
		runtime.block_on(async {
			#[cfg(unix)]
			let mut child = ProcessCommand::new("sleep").arg("30").spawn()?;
			#[cfg(windows)]
			let mut child = ProcessCommand::new("ping")
				.args(["-n", "30", "127.0.0.1"])
				.stdout(std::process::Stdio::null())
				.spawn()?;
			let pid = child.id().to_string();
			let argv = ["pidwait", "-p", &pid];
			let mut pidwait = std::pin::pin!(run_proc::<PidwaitCommand>(&argv, None));
			// `None`: pidwait returned while its process was still running.
			let probed = if futures::poll!(pidwait.as_mut()).is_pending() {
				// Pending: pidwait selected the process and waits for its exit,
				// its first await. Only now does a blocking task show whether
				// that wait holds the pool's one thread.
				let probe = tokio::task::spawn_blocking(|| {});
				tokio::select! {
					_ = pidwait => None,
					probed = tokio::time::timeout(Duration::from_secs(5), probe) => Some(probed),
				}
			} else {
				None
			};
			let _ = child.kill();
			let _ = child.wait();

			let probed = probed.expect("pidwait returned while its process was running");
			assert!(
				matches!(probed, Ok(Ok(()))),
				"a blocking task could not run while pidwait was waiting"
			);
			Ok(())
		})
	}

	/// A waiting `pidwait` leaves the blocking pool free all along its wait,
	/// not only at its first suspension: the pool's one thread is probed at
	/// once and then every 20 ms for about 320 ms while pidwait runs beside.
	/// A wait that takes the thread at any point leaves the next probe queued.
	#[test]
	fn waiting_leaves_the_blocking_pool_free_throughout() -> anyhow::Result<()> {
		let runtime = tokio::runtime::Builder::new_multi_thread()
			.max_blocking_threads(1)
			.enable_all()
			.build()?;
		runtime.block_on(async {
			#[cfg(unix)]
			let mut child = ProcessCommand::new("sleep").arg("30").spawn()?;
			#[cfg(windows)]
			let mut child = ProcessCommand::new("ping")
				.args(["-n", "30", "127.0.0.1"])
				.stdout(std::process::Stdio::null())
				.spawn()?;
			let pid = child.id().to_string();
			let argv = ["pidwait", "-p", &pid];
			let probes = async {
				for probe in 0..16 {
					let ran =
						tokio::time::timeout(Duration::from_secs(5), tokio::task::spawn_blocking(|| {})).await;
					if !matches!(ran, Ok(Ok(()))) {
						return Some(probe);
					}
					tokio::time::sleep(Duration::from_millis(20)).await;
				}
				None
			};
			// `None`: pidwait returned while its process was still running.
			let probed = tokio::select! {
				_ = run_proc::<PidwaitCommand>(&argv, None) => None,
				stuck = probes => Some(stuck),
			};
			let _ = child.kill();
			let _ = child.wait();
			let stuck = probed.expect("pidwait returned while its process was running");
			assert_eq!(stuck, None, "a blocking task could not run while pidwait was waiting");
			Ok(())
		})
	}
}
