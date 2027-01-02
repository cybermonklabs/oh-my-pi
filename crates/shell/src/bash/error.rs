//! Errors of the shell lifecycle calls.

use bstr::BString;

use crate::bash::{ids::UnitId, signal::Signal, store::StoreError};

/// Failure of [`Shell::create`](crate::bash::Shell::create).
#[derive(Debug, thiserror::Error)]
pub enum ShellError {
	/// Writing the initial root state failed.
	#[error("could not write the initial shell state")]
	Store(#[from] StoreError),
	/// `ShellInit::options` names an option bash does not have.
	#[error("{name}: invalid option name")]
	UnknownOption {
		/// The name.
		name: BString,
	},
	/// [`EngineConfig::vpid_base`](crate::bash::EngineConfig::vpid_base) is
	/// below the operating system's pid limit
	/// ([`os_pid_limit`](crate::bash::os_pid_limit)).
	#[error("vpid base {base} is below the system's pid limit {limit}")]
	VpidBase {
		/// The configured base.
		base:  u32,
		/// The limit.
		limit: u32,
	},
	/// [`EngineConfig::vpid_base`](crate::bash::EngineConfig::vpid_base) is
	/// at or above the last vpid
	/// ([`Vpid::CEILING`](crate::bash::Vpid::CEILING)): the shell would take it,
	/// and no child could have one.
	#[error("vpid base {base} leaves no vpid below the last one")]
	VpidBaseAtCeiling {
		/// The configured base.
		base: u32,
	},
}

/// Failure of [`Shell::restore`](crate::bash::Shell::restore).
#[derive(Debug, thiserror::Error)]
pub enum RestoreError {
	/// The store failed.
	#[error("could not read the shell state")]
	Store(#[from] StoreError),
	/// The frames blob was written by another engine build or IR version;
	/// retry with `RestoreOpts { drop_frames: true }`.
	#[error("frames blob is incompatible with this engine ({why})")]
	Incompatible {
		/// Which check failed.
		why: Incompatibility,
	},
	/// The frames blob does not decode.
	#[error("frames blob is corrupt")]
	Corrupt(#[source] postcard::Error),
	/// A unit referenced by the frames is missing from the store.
	#[error("unit {unit} referenced by the frames is missing")]
	MissingUnit {
		/// The unit.
		unit: UnitId,
	},
	/// A unit or frame references code or tables out of range.
	#[error("unit {unit} is inconsistent with its frames")]
	InvalidUnit {
		/// The unit.
		unit: UnitId,
	},
	/// A unit blob does not decode.
	#[error("unit {unit} is corrupt")]
	CorruptUnit {
		/// The unit.
		unit:   UnitId,
		/// Decoder error.
		#[source]
		source: postcard::Error,
	},
	/// A unit blob that names another IR version (`found`). Its code is
	/// never run: a function's caller lowers the function again from its
	/// text; a restore that loads a unit its frames reference from such a
	/// blob fails with this (retry with `RestoreOpts { drop_frames: true }`).
	/// A unit the engine already holds runs from the engine: the restore
	/// reads the store's blob only to decide whether the next write-out
	/// writes it again.
	#[error("unit {unit} was lowered under IR version {found}, not {}", crate::bash::ir::IR_VERSION)]
	StaleUnit {
		/// The unit.
		unit:  UnitId,
		/// The IR version its blob names.
		found: u32,
	},
	/// A unit blob whose first bytes are not the head that names an IR
	/// version (written before blobs carried it, or damaged). Handled as
	/// [`Self::StaleUnit`].
	#[error("unit {unit} names no IR version")]
	UnversionedUnit {
		/// The unit.
		unit: UnitId,
	},
	/// The host refused the OS disposition of a trapped or ignored signal
	/// ([`Host::set_signal_trap`](crate::bash::Host::set_signal_trap)).
	#[error("could not restore the trap of SIG{sig}")]
	SignalSetup {
		/// The signal.
		sig:    Signal,
		/// The host's error.
		#[source]
		source: std::io::Error,
	},
	/// [`EngineConfig::vpid_base`](crate::bash::EngineConfig::vpid_base) is
	/// below the operating system's pid limit
	/// ([`os_pid_limit`](crate::bash::os_pid_limit)).
	#[error("vpid base {base} is below the system's pid limit {limit}")]
	VpidBase {
		/// The configured base.
		base:  u32,
		/// The limit.
		limit: u32,
	},
	/// [`EngineConfig::vpid_base`](crate::bash::EngineConfig::vpid_base) is
	/// at or above the last vpid
	/// ([`Vpid::CEILING`](crate::bash::Vpid::CEILING)): the shell would take it,
	/// and no child could have one.
	#[error("vpid base {base} leaves no vpid below the last one")]
	VpidBaseAtCeiling {
		/// The configured base.
		base: u32,
	},
}

/// Which compatibility check of the frames header failed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, strum::Display)]
pub enum Incompatibility {
	/// Not a frames blob (`OBF1` magic missing).
	#[strum(to_string = "bad magic")]
	Magic,
	/// Another IR version.
	#[strum(to_string = "IR version {found}, expected {expected}")]
	IrVersion {
		/// Version in the blob.
		found:    u32,
		/// This engine's version.
		expected: u32,
	},
	/// Another engine build.
	#[strum(to_string = "engine build differs")]
	Build,
}

/// Failure of [`Shell::externalize`](crate::bash::Shell::externalize).
#[derive(Debug, thiserror::Error)]
pub enum ExtError {
	/// The store failed.
	#[error("could not write the snapshot")]
	Store(#[from] StoreError),
	/// Encoding the frames failed.
	#[error("could not encode the frames")]
	Encode(#[source] postcard::Error),
}
