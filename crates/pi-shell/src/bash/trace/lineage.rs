//! The ids of the processes and runs a trace's lineage tables dropped
//! ([`Ranges`]).

use std::collections::VecDeque;

/// A bounded set of ids that only grow (vpids and run ids: none is given
/// twice), held as sorted, disjoint, inclusive ranges. An id next to a range
/// extends it, so ids inserted in the order they are given take one range
/// however many there are. At most `cap` ranges: one more merges the two
/// lowest, so from then on the set also holds the ids between them, which
/// were never inserted. It never loses an id it was given.
#[derive(Debug)]
pub(super) struct Ranges {
	ranges: VecDeque<(u64, u64)>,
	cap:    usize,
}

impl Ranges {
	/// An empty set of at most `cap` ranges (at least one).
	pub(super) fn new(cap: usize) -> Self {
		Self { ranges: VecDeque::new(), cap: cap.max(1) }
	}

	/// Whether the set holds `id`.
	pub(super) fn contains(&self, id: u64) -> bool {
		let above = self.ranges.partition_point(|&(lo, _)| lo <= id);
		above > 0 && self.ranges[above - 1].1 >= id
	}

	/// Add `id`; whether the set did not hold it.
	pub(super) fn insert(&mut self, id: u64) -> bool {
		// `above` is the first range that starts past `id`; the one before it
		// starts at or below `id`.
		let above = self.ranges.partition_point(|&(lo, _)| lo <= id);
		let next = id.checked_add(1);
		if above > 0 {
			let hi = self.ranges[above - 1].1;
			if hi >= id {
				return false;
			}
			if hi + 1 == id {
				self.ranges[above - 1].1 = id;
				if self
					.ranges
					.get(above)
					.is_some_and(|&(lo, _)| Some(lo) == next)
					&& let Some((_, upper)) = self.ranges.remove(above)
				{
					self.ranges[above - 1].1 = upper;
				}
				return true;
			}
		}
		if let Some(range) = self.ranges.get_mut(above)
			&& Some(range.0) == next
		{
			range.0 = id;
			return true;
		}
		self.ranges.insert(above, (id, id));
		if self.ranges.len() > self.cap
			&& let Some((lo, _)) = self.ranges.pop_front()
			&& let Some(lowest) = self.ranges.front_mut()
		{
			lowest.0 = lo;
		}
		true
	}

	/// Hold no id.
	pub(super) fn clear(&mut self) {
		self.ranges.clear();
	}
}

#[cfg(test)]
mod tests {
	use super::Ranges;

	#[test]
	fn ids_in_order_take_one_range() {
		let mut set = Ranges::new(4);
		for id in 10..20_010 {
			assert!(set.insert(id));
		}
		assert_eq!(set.ranges.len(), 1);
		assert!(!set.insert(15));
		assert!(set.contains(10) && set.contains(20_009));
		assert!(!set.contains(9) && !set.contains(20_010));
	}

	#[test]
	fn an_id_between_two_ranges_joins_them() {
		let mut set = Ranges::new(8);
		for id in [1, 2, 4, 5, 9] {
			assert!(set.insert(id));
		}
		assert_eq!(set.ranges, [(1, 2), (4, 5), (9, 9)]);
		assert!(!set.contains(3) && !set.contains(6));
		assert!(set.insert(3));
		assert_eq!(set.ranges, [(1, 5), (9, 9)]);
		assert!(set.insert(8));
		assert_eq!(set.ranges, [(1, 5), (8, 9)]);
		assert!(set.insert(0));
		assert_eq!(set.ranges, [(0, 5), (8, 9)]);
	}

	#[test]
	fn past_the_cap_the_lowest_two_ranges_merge_and_keep_every_id() {
		let mut set = Ranges::new(3);
		let ids = [10, 20, 30, 40, 50];
		for id in ids {
			assert!(set.insert(id));
		}
		assert_eq!(set.ranges, [(10, 30), (40, 40), (50, 50)]);
		assert!(ids.iter().all(|&id| set.contains(id)));
		// The merge holds the ids between the two lowest ranges too.
		assert!(set.contains(15) && set.contains(25));
		assert!(!set.contains(35) && !set.contains(45) && !set.contains(9));
	}

	#[test]
	fn the_largest_id_is_held() {
		let mut set = Ranges::new(2);
		assert!(set.insert(u64::MAX));
		assert!(set.insert(u64::MAX - 1));
		assert_eq!(set.ranges, [(u64::MAX - 1, u64::MAX)]);
		assert!(set.contains(u64::MAX) && !set.contains(u64::MAX - 2));
		set.clear();
		assert!(!set.contains(u64::MAX));
	}
}
