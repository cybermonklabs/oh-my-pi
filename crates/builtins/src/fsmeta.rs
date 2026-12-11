//! Formatting shared by utilities that consume filesystem-provider metadata.

#[cfg(any(feature = "util.ls", feature = "util.stat"))]
use std::time::SystemTime;

use omp_vfs::Metadata;
#[cfg(any(feature = "util.ls", feature = "util.stat"))]
use uucore::fsext::MetadataTimeField;

/// Formats provider mode bits for `ls` and `find` without requiring native metadata.
#[cfg(any(feature = "util.find", feature = "util.ls"))]
pub(crate) fn display_permissions(metadata: &Metadata, display_file_type: bool) -> String {
	uucore::fs::display_permissions_unix(metadata.mode(), display_file_type)
}

/// Selects an available provider timestamp for metadata-reporting utilities
/// (`ls`, `stat`).
#[cfg(any(feature = "util.ls", feature = "util.stat"))]
pub(crate) fn metadata_get_time(metadata: &Metadata, field: MetadataTimeField) -> Option<SystemTime> {
	match field {
		MetadataTimeField::Modification => metadata.modified().ok(),
		MetadataTimeField::Access => metadata.accessed().ok(),
		MetadataTimeField::Change => metadata.changed().ok(),
		MetadataTimeField::Birth => metadata.created().ok(),
	}
}
