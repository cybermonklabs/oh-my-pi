//! Mapping from compile-time data types to run-time data types.

use crate::{ops::Math, Error, Lut, ValR, ValT};

/// Data types that filters operate on.
///
/// Types that implement this trait allow to specify which data types a filter processes.
/// In particular, this allows native filters to operate on data types that
/// *may live only as long as the filter is executed*.
/// For example, this is required by the `inputs` filter,
/// whose global data --- namely the inputs to the main filter --- has a lifetime.
///
/// ## Motivation
///
/// If we have data types that are tied to a particular lifetime and
/// we would bake those data types into a native filter type,
/// then native filters could *only be used for data of this particular lifetime*.
/// For example, suppose that a filter operating on a value type `&'a str`
/// would have the type `Filter<&'a str>`.
/// The crucial point is that here, the `'a` is fixed,
/// so we could only run the filter with `&'a str` for one particular `'a`.
/// That would mean that if we want to execute the same filter with
/// data having different `'a` lifetimes
/// (e.g. for strings coming from different files),
/// we would need to recompile the filter every time (i.e. for every file).
///
/// This trait allows us to avoid this problem by separating the actual data from
/// the *knowledge* that a filter will operate on certain type of data.
/// That allows us to run a filter using data types with a lifetime that
/// depend on the lifetime of the filter execution.
pub trait DataT: 'static {
    /// Type of values that filters process.
    type V<'a>: ValT;
    /// Global data accessible to native filters.
    type Data<'a>: Clone + HasLut<'a, Self>;

    /// Whether filter evaluation should poll for cancellation.
    const CHECK_CANCELLATION: bool = false;

    /// Whether this invocation has been cancelled.
    fn cancelled(_data: &Self::Data<'_>) -> bool {
        false
    }

    /// Whether `[f]` reports each value it collects to [`DataT::collect`].
    const CHECK_COLLECT: bool = false;

    /// What [`DataT::collect`] keeps about one array while `[f]` collects
    /// it, such as a count of what the array holds so far. Each array
    /// starts with the default.
    type Held: Default;

    /// Called by `[f]` with each value `f` outputs, before the array keeps
    /// it. `held` is this function's own record of the array so far; an
    /// error ends the array with that error.
    fn collect<'a>(
        _data: &Self::Data<'a>,
        _held: &mut Self::Held,
        _value: &Self::V<'a>,
    ) -> Result<(), Error<Self::V<'a>>> {
        Ok(())
    }

    /// Called by `[f]` with the array it made, before it yields it: `held`
    /// is [`DataT::collect`]'s record of that array, given up here, so a
    /// host can count the array from now on as the values it keeps. An
    /// error is yielded in place of the array.
    fn collected<'a>(
        _data: &Self::Data<'a>,
        _held: Self::Held,
        _array: &Self::V<'a>,
    ) -> Result<(), Error<Self::V<'a>>> {
        Ok(())
    }

    /// Whether arithmetic goes through [`DataT::math`]: `l op r` (also as
    /// an index, `.[l op r]`) and `l op= r`.
    const CHECK_MATH: bool = false;

    /// `l op r` when [`DataT::CHECK_MATH`] is set: the host sees the
    /// operands before the result is made (such as an array that `+`
    /// grows) and can end it with an error. The default computes it as it
    /// is computed without the hook.
    fn math<'a>(_data: &Self::Data<'a>, op: Math, l: Self::V<'a>, r: Self::V<'a>) -> ValR<Self::V<'a>> {
        op.run(l, r)
    }
}

/// Types that provide an `'a`-lived LUT for the data types given in `D`.
pub trait HasLut<'a, D: DataT + ?Sized> {
    /// Return the LUT.
    fn lut(&self) -> &'a Lut<D>;
}

/// Filters that process `V` and take only LUT as data.
///
/// This restricts `V` to have a `'static` lifetime.
/// If you want to process `V` with arbitrary lifetimes instead,
/// you need to define your own data kind and implement [`DataT`] for it.
///
/// This type is mostly used for testing.
pub struct JustLut<V>(core::marker::PhantomData<V>);

impl<V: ValT + 'static> DataT for JustLut<V> {
    type V<'a> = V;
    type Data<'a> = &'a Lut<Self>;
    type Held = ();
}

impl<'a, D: DataT> HasLut<'a, D> for &'a Lut<D> {
    fn lut(&self) -> &'a Lut<D> {
        self
    }
}
