//! Forward the Rust `log` and `tracing` facades into omp's logger.
//!
//! The addon and the crates it links log through both facades: `log`
//! (`fontdb` when a font file it scans cannot be read, the filesystem
//! runtime's panic report) and `tracing` (`jj-lib`, `zbus`). Neither facade
//! had a logger in the omp process, so every such record was discarded.
//! [`install`] runs from the addon's `#[module_init]` and installs one
//! forwarder for both.
//!
//! A record never waits for the JavaScript thread. It goes into a bounded
//! queue, and a weak threadsafe function asks the JavaScript thread to drain
//! the queue into the callback that [`set_native_log_sink`] registered (omp's
//! logger, see `packages/utils/src/native-log.ts`). Records logged before that
//! callback exists wait in the same queue. A record that finds the queue full
//! is dropped and counted, and a count record of its own
//! ([`NativeLogRecord::dropped`]) takes the dropped records' place in the
//! stream: before the next record queued, or after the last one. A reader of
//! the log sees how many are missing, and where. omp's logger takes what is
//! still queued when it flushes ([`take_native_log_records`]). Its last flush
//! closes the log ([`close_native_log`]): a record logged after it goes to
//! stderr.
//!
//! A process that exits with no logger registered writes the queued records
//! to stderr: the addon's JS loader calls [`native_log_at_exit`] on the `exit`
//! event, and on Unix the process's own exit runs the same take once more.
//! The stderr path ([`stderr`]) never blocks the thread that logs, and omp's
//! logger writes its own stderr lines through it
//! ([`native_log_write_stderr`]). The exit's calls report the lines stderr
//! never took whole, so the exit can say output was lost.
//!
//! Limits:
//! - A process killed by a signal it does not handle (SIGKILL), or that aborts,
//!   runs no exit code: the records still queued then are lost, at most
//!   [`QUEUE_CAPACITY`] records with their attached and trailing drop counts,
//!   and so are the lines the stderr path holds: the one its writer is writing
//!   and at most [`stderr::STDERR_CAPACITY`] queued, with their attached and
//!   trailing drop counts.
//! - An exiting process waits at most [`EXIT_WAIT`] in all for stderr to take
//!   the lines the stderr path holds; the lines stderr did not take by then are
//!   lost, and the exit's calls return how many lines and bytes (the JS exit
//!   then logs them and exits 1, see `native-log.ts` and the loader's exit
//!   listener). The JS exit reads that loss once: the logger's first
//!   `flushForExit` (later calls reuse its answer), or the loader's exit
//!   listener. Only a loss in that reading can turn an exit status of 0 into 1:
//!   a line first lost after it, such as a record that a later JS exit listener
//!   logs, or one the process's own exit hook writes, cannot change the status.
//! - Elsewhere than on Unix the process's own exit runs no take and no wait: a
//!   record logged after the last JS exit listener with no logger, or after
//!   omp's logger closed the log and its exit wait ended, can die with the
//!   process, and so can every line the stderr path holds when the addon was
//!   loaded only in worker threads (no main-thread exit listener waits for
//!   stderr then): at most [`stderr::STDERR_CAPACITY`] lines and the one being
//!   written, with their attached and trailing drop counts.

mod stderr;

use std::{
	fmt::{self, Write as _},
	sync::{
		LazyLock,
		atomic::{AtomicBool, AtomicU8, AtomicU64, Ordering},
	},
	time::{Duration, SystemTime, UNIX_EPOCH},
};

use napi::{
	Status,
	bindgen_prelude::*,
	threadsafe_function::{
		ThreadsafeCallContext, ThreadsafeFunction, ThreadsafeFunctionCallMode, UnknownReturnValue,
	},
};
use napi_derive::napi;
use parking_lot::RwLock;

/// Records the queue holds while the JavaScript thread does not drain it.
pub(crate) const QUEUE_CAPACITY: usize = 1024;

/// One record a Rust crate logged through `log` or `tracing`.
#[napi(object)]
#[derive(Debug, Clone, PartialEq)]
pub struct NativeLogRecord {
	/// `error`, `warn` or `info`.
	pub level:        String,
	/// The logging crate's target, e.g. `fontdb`.
	pub target:       String,
	/// The formatted message; a `tracing` event's other fields follow it as
	/// `name=value`.
	pub message:      String,
	/// When the record was logged, in milliseconds since the Unix epoch.
	pub timestamp_ms: f64,
	/// Zero on every record but a count: how many records were logged at this
	/// point and dropped because the queue was full. A count record says so in
	/// its message.
	pub dropped:      i64,
}

/// What stderr never took whole of the lines the addon's stderr path was
/// handed since the process started.
#[napi(object)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NativeLogStderrLoss {
	/// Lines stderr did not take whole: still held when the exit stopped
	/// waiting, dropped from the full queue, or refused by a closed stderr.
	pub lines: i64,
	/// Those lines' bytes, newlines included.
	pub bytes: i64,
}

impl From<stderr::Unwritten> for NativeLogStderrLoss {
	fn from(unwritten: stderr::Unwritten) -> Self {
		Self {
			lines: i64::try_from(unwritten.lines).unwrap_or(i64::MAX),
			bytes: i64::try_from(unwritten.bytes).unwrap_or(i64::MAX),
		}
	}
}

struct Pending {
	level:          log::Level,
	target:         String,
	message:        String,
	timestamp_ms:   f64,
	/// Records dropped after the record queued before this one was queued.
	dropped_before: u64,
}

impl From<Pending> for NativeLogRecord {
	fn from(pending: Pending) -> Self {
		Self {
			level:        level_name(pending.level).to_owned(),
			target:       pending.target,
			message:      pending.message,
			timestamp_ms: pending.timestamp_ms,
			dropped:      0,
		}
	}
}

/// The callback omp's logger registered, as a weak threadsafe function: it
/// never keeps the process alive. It takes no value; its call drains the queue
/// on the JavaScript thread.
type Sink = ThreadsafeFunction<(), UnknownReturnValue, Vec<NativeLogRecord>, Status, false, true>;

/// A bounded queue of records, and how many it dropped since the last record
/// it queued.
struct LogQueue {
	sender:   flume::Sender<Pending>,
	receiver: flume::Receiver<Pending>,
	capacity: usize,
	dropped:  AtomicU64,
}

impl LogQueue {
	fn new(capacity: usize) -> Self {
		let (sender, receiver) = flume::bounded(capacity);
		Self { sender, receiver, capacity, dropped: AtomicU64::new(0) }
	}

	/// Queue `pending`, or count it as dropped when the queue is full. A
	/// queued record takes the drops counted before it along, so the count is
	/// reported where they were logged.
	fn push(&self, mut pending: Pending) {
		pending.dropped_before = self.dropped.swap(0, Ordering::AcqRel);
		if let Err(error) = self.sender.try_send(pending) {
			let carried = error.into_inner().dropped_before;
			self.dropped.fetch_add(carried + 1, Ordering::AcqRel);
		}
	}

	/// Take what the queue holds now, in the order it was logged. A record
	/// that carries drops is preceded by a count record of its own. Drops
	/// after the last record queued get a count record at the end, once the
	/// queue is empty: a record still queued was logged before them.
	fn take_batch(&self) -> Vec<NativeLogRecord> {
		let mut records = Vec::new();
		for pending in self.receiver.try_iter().take(self.capacity) {
			if pending.dropped_before > 0 {
				records.push(count_record(pending.dropped_before, pending.timestamp_ms));
			}
			records.push(pending.into());
		}
		if self.receiver.is_empty() {
			let dropped = self.dropped.swap(0, Ordering::AcqRel);
			if dropped > 0 {
				records.push(count_record(dropped, now_ms()));
			}
		}
		records
	}
}

/// The record that reports `dropped` records logged at its place in the
/// stream, stamped `timestamp_ms`.
fn count_record(dropped: u64, timestamp_ms: f64) -> NativeLogRecord {
	NativeLogRecord {
		level: level_name(log::Level::Warn).to_owned(),
		target: module_path!().to_owned(),
		message: format!(
			"{dropped} native log record(s) logged here were dropped: the queue was full"
		),
		timestamp_ms,
		dropped: i64::try_from(dropped).unwrap_or(i64::MAX),
	}
}

static QUEUE: LazyLock<LogQueue> = LazyLock::new(|| LogQueue::new(QUEUE_CAPACITY));
/// A drain is queued on the JavaScript thread and has not started yet.
static WAKE_PENDING: AtomicBool = AtomicBool::new(false);
/// The most verbose level forwarded (`log::LevelFilter as u8`). Warn until
/// omp's logger asks for more.
static MAX_LEVEL: AtomicU8 = AtomicU8::new(log::LevelFilter::Warn as u8);
static SINK: RwLock<Option<Sink>> = RwLock::new(None);
/// Set by the process's last flush ([`close_native_log`]): no drain runs after
/// it, so a record logged from then on goes to stderr.
static CLOSED: AtomicBool = AtomicBool::new(false);

/// The `log` side of the forwarder.
struct LogBridge;

impl log::Log for LogBridge {
	fn enabled(&self, metadata: &log::Metadata<'_>) -> bool {
		metadata.level() <= max_level()
	}

	fn log(&self, record: &log::Record<'_>) {
		if self.enabled(record.metadata()) {
			push(record.level(), record.target(), record.args().to_string());
		}
	}

	fn flush(&self) {}
}

static LOG_BRIDGE: LogBridge = LogBridge;

/// The `tracing` side of the forwarder: events only. Spans are never enabled,
/// so the `#[instrument]` spans of the linked crates cost a callsite check.
struct TracingBridge;

impl tracing::Subscriber for TracingBridge {
	fn register_callsite(
		&self,
		metadata: &'static tracing::Metadata<'static>,
	) -> tracing::subscriber::Interest {
		// `sometimes`, not `always`: the level omp asks for can change after a
		// callsite registered, and `enabled` reads it on every event.
		if metadata.is_event() && *metadata.level() <= tracing::Level::INFO {
			tracing::subscriber::Interest::sometimes()
		} else {
			tracing::subscriber::Interest::never()
		}
	}

	fn max_level_hint(&self) -> Option<tracing::level_filters::LevelFilter> {
		Some(tracing::level_filters::LevelFilter::INFO)
	}

	fn enabled(&self, metadata: &tracing::Metadata<'_>) -> bool {
		metadata.is_event() && tracing_level(*metadata.level()) <= max_level()
	}

	fn new_span(&self, _: &tracing::span::Attributes<'_>) -> tracing::span::Id {
		tracing::span::Id::from_u64(1)
	}

	fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}

	fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}

	fn event(&self, event: &tracing::Event<'_>) {
		let metadata = event.metadata();
		let level = tracing_level(*metadata.level());
		if level > max_level() {
			return;
		}
		let mut fields = EventFields::default();
		event.record(&mut fields);
		push(level, metadata.target(), fields.into_message());
	}

	fn enter(&self, _: &tracing::span::Id) {}

	fn exit(&self, _: &tracing::span::Id) {}
}

/// A `tracing` event's `message` field, then its other fields as `name=value`.
#[derive(Default)]
struct EventFields {
	message: String,
	fields:  String,
}

impl EventFields {
	fn field_slot(&mut self, field: &tracing::field::Field) -> &mut String {
		if field.name() == "message" {
			&mut self.message
		} else {
			if !self.fields.is_empty() {
				self.fields.push(' ');
			}
			self.fields.push_str(field.name());
			self.fields.push('=');
			&mut self.fields
		}
	}

	fn into_message(self) -> String {
		match (self.message.is_empty(), self.fields.is_empty()) {
			(_, true) => self.message,
			(true, false) => self.fields,
			(false, false) => format!("{} {}", self.message, self.fields),
		}
	}
}

impl tracing::field::Visit for EventFields {
	fn record_str(&mut self, field: &tracing::field::Field, value: &str) {
		self.field_slot(field).push_str(value);
	}

	fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn fmt::Debug) {
		let _ = write!(self.field_slot(field), "{value:?}");
	}
}

const fn level_name(level: log::Level) -> &'static str {
	match level {
		log::Level::Error => "error",
		log::Level::Warn => "warn",
		log::Level::Info => "info",
		log::Level::Debug => "debug",
		log::Level::Trace => "trace",
	}
}

const fn tracing_level(level: tracing::Level) -> log::Level {
	match level {
		tracing::Level::ERROR => log::Level::Error,
		tracing::Level::WARN => log::Level::Warn,
		tracing::Level::INFO => log::Level::Info,
		tracing::Level::DEBUG => log::Level::Debug,
		tracing::Level::TRACE => log::Level::Trace,
	}
}

fn max_level() -> log::LevelFilter {
	match MAX_LEVEL.load(Ordering::Relaxed) {
		0 => log::LevelFilter::Off,
		1 => log::LevelFilter::Error,
		2 => log::LevelFilter::Warn,
		_ => log::LevelFilter::Info,
	}
}

fn set_max_level(level: log::LevelFilter) {
	MAX_LEVEL.store(level as u8, Ordering::Relaxed);
	log::set_max_level(level);
}

fn now_ms() -> f64 {
	SystemTime::now()
		.duration_since(UNIX_EPOCH)
		.map_or(0.0, |elapsed| elapsed.as_secs_f64() * 1000.0)
}

/// Queue one record, or count it as dropped when the queue is full, and ask
/// the JavaScript thread to drain. Never blocks on the JavaScript thread.
/// Once the log is closed ([`close_native_log`]) no drain runs again, and the
/// record goes to stderr instead.
fn push(level: log::Level, target: &str, message: String) {
	let pending = Pending {
		level,
		target: target.to_owned(),
		message,
		timestamp_ms: now_ms(),
		dropped_before: 0,
	};
	if CLOSED.load(Ordering::SeqCst) {
		write_records(&[pending.into()], Unlogged::AfterClose);
		return;
	}
	QUEUE.push(pending);
	if CLOSED.load(Ordering::SeqCst) {
		// The log closed while this record was being queued, perhaps after the
		// closing take: take it back, with anything else still queued.
		write_records(&QUEUE.take_batch(), Unlogged::AfterClose);
		return;
	}
	wake();
}

/// Why a record goes to stderr rather than to a logger.
#[derive(Clone, Copy)]
enum Unlogged {
	/// Logged after omp's logger closed the native log.
	AfterClose,
	/// Still queued when the process, or the thread that loaded the addon,
	/// exited with no logger registered.
	NoLogger,
}

/// The stderr line for a record no logger takes. A count record says what it
/// counts in its own message.
fn unlogged_line(record: &NativeLogRecord, why: Unlogged) -> String {
	let reason = match why {
		Unlogged::AfterClose => "logged after the log closed",
		Unlogged::NoLogger => "that no logger took before exit",
	};
	format!(
		"omp: native log record {reason}: {} {}: {}",
		record.level, record.target, record.message
	)
}

/// Write records no drain will deliver to stderr. Never waits for stderr
/// ([`stderr::write_line`]).
fn write_records(records: &[NativeLogRecord], why: Unlogged) {
	for record in records {
		stderr::write_line(&unlogged_line(record, why));
	}
}

/// How long an exiting process waits in all for stderr to take the lines it
/// holds.
pub(crate) const EXIT_WAIT: Duration = Duration::from_millis(500);

/// Queue one drain on the JavaScript thread unless one is queued already.
/// Without a sink (none registered yet, or its environment is closing) the
/// records wait in the queue for the next registration.
fn wake() {
	if WAKE_PENDING.swap(true, Ordering::AcqRel) {
		return;
	}
	// `try_read`: a registration holds the write lock for a pointer swap and
	// wakes afterwards itself, so a push never waits for it.
	let status = SINK.try_read().map_or(Status::Closing, |sink| {
		sink
			.as_ref()
			.map_or(Status::Closing, |sink| sink.call((), ThreadsafeFunctionCallMode::NonBlocking))
	});
	if status != Status::Ok {
		WAKE_PENDING.store(false, Ordering::Release);
	}
}

/// Install the forwarder for both facades.
///
/// Called once from the addon's `#[module_init]`: it allocates and starts no
/// thread. A logger another library installed first stays, and keeps those
/// records. On Unix it also asks the process's exit to write the records still
/// queued then ([`at_process_exit`]).
pub fn install() {
	if log::set_logger(&LOG_BRIDGE).is_ok() {
		log::set_max_level(max_level());
	}
	let _ = tracing::subscriber::set_global_default(TracingBridge);
	#[cfg(unix)]
	register_exit_hooks();
}

/// Ask the process's exit to run [`at_process_exit`]. `exit` (Node, and Bun on
/// macOS) runs `atexit` handlers; `quick_exit` (Bun on Linux) runs only
/// `at_quick_exit` handlers.
///
/// On Linux both are looked up at run time. glibc exports `__cxa_atexit` and,
/// from 2.10, `__cxa_at_quick_exit`, but not `atexit` or `at_quick_exit`,
/// which are static stubs the glibc 2.17 link floor may lack; musl exports
/// `at_quick_exit`. The handlers name no shared object, so they would outlive
/// an unloaded addon: the addon is never unloaded.
#[cfg(target_os = "linux")]
fn register_exit_hooks() {
	use std::ptr;

	type CxaAtexit = unsafe extern "C" fn(
		extern "C" fn(*mut libc::c_void),
		*mut libc::c_void,
		*mut libc::c_void,
	) -> libc::c_int;
	type CxaAtQuickExit =
		unsafe extern "C" fn(extern "C" fn(*mut libc::c_void), *mut libc::c_void) -> libc::c_int;
	type AtQuickExit = unsafe extern "C" fn(extern "C" fn()) -> libc::c_int;

	let lookup = |name: &std::ffi::CStr| {
		// SAFETY: a process-wide symbol lookup with a NUL-terminated name.
		let symbol = unsafe { libc::dlsym(libc::RTLD_DEFAULT, name.as_ptr()) };
		(!symbol.is_null()).then_some(symbol)
	};
	if let Some(symbol) = lookup(c"__cxa_atexit") {
		// SAFETY: glibc and musl define `__cxa_atexit` with this signature.
		let cxa_atexit = unsafe { std::mem::transmute::<*mut libc::c_void, CxaAtexit>(symbol) };
		// SAFETY: the handler is a plain function that lives as long as the
		// process, and takes the null argument it is given.
		unsafe { cxa_atexit(exit_handler, ptr::null_mut(), ptr::null_mut()) };
	}
	if let Some(symbol) = lookup(c"__cxa_at_quick_exit") {
		// SAFETY: glibc defines `__cxa_at_quick_exit` with this signature.
		let cxa_at_quick_exit =
			unsafe { std::mem::transmute::<*mut libc::c_void, CxaAtQuickExit>(symbol) };
		// SAFETY: as for `__cxa_atexit` above.
		unsafe { cxa_at_quick_exit(exit_handler, ptr::null_mut()) };
	} else if let Some(symbol) = lookup(c"at_quick_exit") {
		// SAFETY: musl defines `at_quick_exit` with this signature.
		let at_quick_exit = unsafe { std::mem::transmute::<*mut libc::c_void, AtQuickExit>(symbol) };
		// SAFETY: the handler is a plain function that lives as long as the
		// process.
		unsafe { at_quick_exit(plain_exit_handler) };
	}
}

/// Elsewhere on Unix the C library exports `atexit` itself.
#[cfg(all(unix, not(target_os = "linux")))]
fn register_exit_hooks() {
	// SAFETY: the handler is a plain function that lives as long as the process.
	unsafe { libc::atexit(plain_exit_handler) };
}

#[cfg(target_os = "linux")]
extern "C" fn exit_handler(_: *mut libc::c_void) {
	at_process_exit();
}

#[cfg(unix)]
extern "C" fn plain_exit_handler() {
	at_process_exit();
}

/// The process exits: no drain will run again. Write what is still queued to
/// stderr, and give stderr the rest of the exit's bounded time to take the
/// lines it holds. The exit status is already chosen here, so a line first
/// lost now cannot change it.
#[cfg(unix)]
fn at_process_exit() {
	CLOSED.store(true, Ordering::SeqCst);
	write_records(&QUEUE.take_batch(), Unlogged::NoLogger);
	let _ = stderr::finish_at_exit();
}

/// Write the records still queued to stderr when no logger is registered to
/// take them: the process, or the worker thread that loaded the addon, exits.
///
/// The addon's JS loader calls this on the `exit` event. With a logger
/// registered it does nothing: the logger's own exit flush takes the queue and
/// calls [`finish_native_log_stderr`]. When `main_thread` is set the process
/// exits, so no drain runs again: records logged from then on go to stderr at
/// once, stderr gets a bounded time to take the lines it holds, and the result
/// says what stderr never took whole (all zero otherwise).
#[napi(js_name = "__ompNativeLogAtExit")]
pub fn native_log_at_exit(main_thread: bool) -> NativeLogStderrLoss {
	if SINK.read().is_some() {
		return stderr::Unwritten::default().into();
	}
	if main_thread {
		CLOSED.store(true, Ordering::SeqCst);
	}
	write_records(&QUEUE.take_batch(), Unlogged::NoLogger);
	if main_thread {
		stderr::finish_at_exit().into()
	} else {
		stderr::Unwritten::default().into()
	}
}

/// Write `line` and a newline to stderr without waiting for stderr.
///
/// The line joins the addon's bounded stderr queue, whose writer thread waits
/// for stderr instead. For omp's logger, whose stderr lines must not hold the
/// JavaScript thread on a full stderr pipe.
#[napi(js_name = "__ompNativeLogWriteStderr")]
pub fn native_log_write_stderr(line: String) {
	stderr::write_line(&line);
}

/// Give stderr the exit's bounded time to take the lines the addon holds.
///
/// The process exits: wait at most [`EXIT_WAIT`] in all (one deadline shared
/// by every exit path) for stderr to take them. Returns what stderr did not
/// take whole since the process started, as this call or an earlier exit path
/// counted it: the figure never falls, so a line lost after an earlier counted
/// line drained still adds to it. For omp's logger, after its last flush.
#[napi(js_name = "__ompFinishNativeLogStderr")]
pub fn finish_native_log_stderr() -> NativeLogStderrLoss {
	stderr::finish_at_exit().into()
}

/// Deliver the `log` and `tracing` records of every crate in the addon to
/// `callback`.
///
/// The records arrive on the JavaScript thread, in batches. `level` is the
/// most verbose level forwarded: `error`, `warn` or `info`. Records logged
/// before this call (up to the queue's capacity) are delivered first. A later
/// call replaces the callback.
///
/// # Errors
/// Returns an error for an unknown `level`, or when the threadsafe function
/// cannot be created.
#[napi(
	js_name = "__ompSetNativeLogSink",
	ts_args_type = "callback: (records: NativeLogRecord[]) => void, level: \"error\" | \"warn\" | \
	                \"info\""
)]
pub fn set_native_log_sink(
	callback: Function<'_, Vec<NativeLogRecord>, UnknownReturnValue>,
	level: String,
) -> Result<()> {
	let level = match level.as_str() {
		"error" => log::LevelFilter::Error,
		"warn" => log::LevelFilter::Warn,
		"info" => log::LevelFilter::Info,
		other => {
			return Err(Error::from_reason(format!(
				"native log level must be error, warn or info, not {other:?}"
			)));
		},
	};
	let sink: Sink = callback
		.build_threadsafe_function::<()>()
		.callee_handled::<false>()
		.weak::<true>()
		.build_callback(|_: ThreadsafeCallContext<()>| {
			// Cleared before the queue is read: a record pushed from now on queues
			// another drain rather than waiting for one that has started.
			WAKE_PENDING.store(false, Ordering::Release);
			Ok(QUEUE.take_batch())
		})?;
	set_max_level(level);
	let previous = SINK.write().replace(sink);
	drop(previous);
	// A drain the previous sink had queued may never run; queue a new one.
	WAKE_PENDING.store(false, Ordering::Release);
	wake();
	Ok(())
}

/// Take the records queued now, without waiting for a drain.
///
/// For omp's logger when it flushes: a reader of the log file then finds the
/// records logged before the flush. Drops come as count records in their
/// place, as in a drain.
#[napi(js_name = "__ompTakeNativeLogRecords")]
pub fn take_native_log_records() -> Vec<NativeLogRecord> {
	QUEUE.take_batch()
}

/// Take the records queued now and close the log: the process's last flush.
///
/// The drain the threadsafe function asks for runs on an event loop turn that
/// an exiting process never reaches, so every record logged from now on is
/// written to stderr at once, as a line that says it was logged after the log
/// closed.
#[napi(js_name = "__ompCloseNativeLog")]
pub fn close_native_log() -> Vec<NativeLogRecord> {
	CLOSED.store(true, Ordering::SeqCst);
	QUEUE.take_batch()
}

#[cfg(test)]
mod tests {
	use super::*;

	fn pending(message: String) -> Pending {
		Pending {
			level: log::Level::Warn,
			target: "test_target".to_owned(),
			message,
			timestamp_ms: 0.0,
			dropped_before: 0,
		}
	}

	fn summary(batch: &[NativeLogRecord]) -> Vec<(String, i64)> {
		batch
			.iter()
			.map(|record| (record.message.clone(), record.dropped))
			.collect()
	}

	const COUNT_TEXT: &str = "native log record(s) logged here were dropped: the queue was full";

	#[test]
	fn a_drop_count_follows_the_records_logged_before_the_drops() {
		let queue = LogQueue::new(4);
		for index in 0..9 {
			queue.push(pending(format!("record {index}")));
		}
		// Records 4 to 8 were logged after record 3 and dropped: the count
		// comes after record 3, at the end of the batch.
		assert_eq!(summary(&queue.take_batch()), [
			("record 0".to_owned(), 0),
			("record 1".to_owned(), 0),
			("record 2".to_owned(), 0),
			("record 3".to_owned(), 0),
			(format!("5 {COUNT_TEXT}"), 5),
		]);
		assert!(queue.take_batch().is_empty());
	}

	#[test]
	fn a_drop_count_precedes_the_first_record_queued_after_the_drops() {
		let queue = LogQueue::new(2);
		queue.push(pending("record 0".to_owned()));
		queue.push(pending("record 1".to_owned()));
		queue.push(pending("dropped 2".to_owned()));
		queue.push(pending("dropped 3".to_owned()));
		// A drain takes record 0 alone; record 4 then fits.
		let _ = queue.receiver.try_recv();
		queue.push(pending("record 4".to_owned()));
		assert_eq!(summary(&queue.take_batch()), [
			("record 1".to_owned(), 0),
			(format!("2 {COUNT_TEXT}"), 2),
			("record 4".to_owned(), 0),
		]);
		assert!(queue.take_batch().is_empty());
	}

	#[test]
	fn drops_after_records_still_queued_wait_for_them() {
		// The channel holds two records, and a batch takes one.
		let (sender, receiver) = flume::bounded(2);
		let queue = LogQueue { sender, receiver, capacity: 1, dropped: AtomicU64::new(0) };
		queue.push(pending("record 0".to_owned()));
		queue.push(pending("record 1".to_owned()));
		queue.push(pending("dropped 2".to_owned()));
		assert_eq!(summary(&queue.take_batch()), [("record 0".to_owned(), 0)]);
		assert_eq!(summary(&queue.take_batch()), [
			("record 1".to_owned(), 0),
			(format!("1 {COUNT_TEXT}"), 1),
		]);
	}

	#[test]
	fn tracing_fields_follow_the_message() {
		let mut fields = EventFields::default();
		fields.message.push_str("tier-1 conversion bailed");
		fields.fields.push_str("reason=too deep");
		assert_eq!(fields.into_message(), "tier-1 conversion bailed reason=too deep");
		assert_eq!(EventFields::default().into_message(), "");
	}

	#[test]
	fn a_record_no_logger_takes_names_why() {
		let record = NativeLogRecord::from(pending("watch failed".to_owned()));
		assert_eq!(
			unlogged_line(&record, Unlogged::AfterClose),
			"omp: native log record logged after the log closed: warn test_target: watch failed"
		);
		assert_eq!(
			unlogged_line(&record, Unlogged::NoLogger),
			"omp: native log record that no logger took before exit: warn test_target: watch failed"
		);
	}

	#[test]
	fn a_tracing_event_reaches_the_queue_as_a_record() {
		// The subscriber's own path, without a global default: a `tracing::warn!`
		// with a message and a field.
		let dispatch = tracing::Dispatch::new(TracingBridge);
		tracing::dispatcher::with_default(&dispatch, || {
			tracing::warn!(target: "native_log_test", reason = "probe", "tracing record");
		});
		let records: Vec<_> = QUEUE
			.take_batch()
			.into_iter()
			.filter(|record| record.target == "native_log_test")
			.collect();
		assert_eq!(records.len(), 1);
		assert_eq!(records[0].level, "warn");
		assert_eq!(records[0].message, "tracing record reason=probe");
	}
}
