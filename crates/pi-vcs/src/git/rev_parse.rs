//! Revision lookup for every gix rev-parse in this crate.

use gix::{
	ExnResult,
	bstr::BStr,
	hash::Prefix,
	revision::plumbing::spec::{
		self,
		parse::{Delegate, delegate},
	},
};

/// Resolve `spec` to one object, as [`gix::Repository::rev_parse_single`]
/// does, after refusing a hex object name longer than this repository's
/// object ids. Use it in place of the gix method.
///
/// gix reads 41 to 64 hex digits as a SHA-256 prefix even in a SHA-1
/// repository, and its pack lookup compares that prefix with each 20-byte id
/// through `gix_hash::Prefix::cmp_oid`, which indexes past the end of the id
/// and panics (gix-hash 0.27.0 to 0.29.0; fixed in gitoxide 38497bca, not yet
/// released). Git 2.56.1 resolves such a name by its first 40 digits; this
/// refuses it, as gix's loose-object lookup does.
pub(crate) fn rev_parse_single<'repo>(
	repo: &'repo gix::Repository,
	spec: &str,
) -> gix::Result<gix::Id<'repo>> {
	let id_len = repo.object_hash().len_in_hex();
	let hex_len = longest_object_name(spec);
	if hex_len > id_len {
		return Err(gix::Error::from_error(gix::error::Message::new(format!(
			"not a valid object name: {spec:?} names an object by {hex_len} hex digits, but object \
			 ids in this repository have {id_len}"
		))));
	}
	repo.rev_parse_single(spec)
}

/// The most hex digits of any object name that gix's own revision parser
/// asks to look up in `spec`; 0 when it asks for none.
fn longest_object_name(spec: &str) -> usize {
	let mut probe = PrefixProbe::default();
	// A spec the parser refuses is refused the same way by the lookup; a
	// name seen before the refusal is still one the lookup would reach.
	let _ = spec::parse(spec.into(), &mut probe);
	probe.longest
}

/// A parse delegate that reads no repository and accepts every step, so the
/// parser reaches each object name the real lookup can reach. It keeps the
/// most hex digits it was asked to look up.
#[derive(Default)]
struct PrefixProbe {
	longest: usize,
}

impl delegate::Revision for PrefixProbe {
	fn find_ref(&mut self, _name: &BStr) -> ExnResult {
		Ok(())
	}

	fn disambiguate_prefix(
		&mut self,
		prefix: Prefix,
		_hint: Option<delegate::PrefixHint<'_>>,
	) -> ExnResult {
		self.longest = self.longest.max(prefix.hex_len());
		Ok(())
	}

	fn reflog(&mut self, _query: delegate::ReflogLookup) -> ExnResult {
		Ok(())
	}

	fn nth_checked_out_branch(&mut self, _branch_no: usize) -> ExnResult {
		Ok(())
	}

	fn sibling_branch(&mut self, _kind: delegate::SiblingBranch) -> ExnResult {
		Ok(())
	}
}

impl delegate::Navigate for PrefixProbe {
	fn traverse(&mut self, _kind: delegate::Traversal) -> ExnResult {
		Ok(())
	}

	fn peel_until(&mut self, _kind: delegate::PeelTo<'_>) -> ExnResult {
		Ok(())
	}

	fn find(&mut self, _regex: &BStr, _negated: bool) -> ExnResult {
		Ok(())
	}

	fn index_lookup(&mut self, _path: &BStr, _stage: u8) -> ExnResult {
		Ok(())
	}
}

impl delegate::Kind for PrefixProbe {
	fn kind(&mut self, _kind: spec::Kind) -> ExnResult {
		Ok(())
	}
}

impl Delegate for PrefixProbe {
	fn done(&mut self) -> ExnResult {
		Ok(())
	}
}
