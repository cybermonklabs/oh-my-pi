//! The libm and libutil functions the linux-gnu addon calls, linked in.
//!
//! At the addon's glibc 2.17 floor these live outside `libc.so.6`. Defining
//! them here drops `libm.so.6` and `libutil.so.1` from its `DT_NEEDED`,
//! leaving only what 2.17 keeps out of reach: `libc.so.6`, `libpthread.so.0`,
//! `libdl.so.2` and the dynamic loader. The link binds every caller in the
//! addon to these (Rust, the C dependencies, omp-shell's `libc::openpty`),
//! and nothing in the host interposes on them at load time: `BUILD.bazel`'s
//! `:exports_map` keeps them local, and `build.rs`'s `-Bsymbolic` binds them
//! in cargo builds.
//!
//! The set is exactly what the addon references. `scripts/bazel-natives.ts`
//! rejects a glibc addon that needs any other library, so code that starts
//! calling another libm function fails the build until it is added here.

use std::ffi::{c_char, c_int};

/// Defines each C math function over its port in the `libm` crate.
macro_rules! c_math {
	($($name:ident($($arg:ident: $ty:ty),+) -> $ret:ty;)+) => {$(
		#[unsafe(no_mangle)]
		extern "C" fn $name($($arg: $ty),+) -> $ret {
			libm::$name($($arg),+)
		}
	)+};
}

c_math! {
	acos(x: f64) -> f64;
	acosf(x: f32) -> f32;
	acosh(x: f64) -> f64;
	asin(x: f64) -> f64;
	asinh(x: f64) -> f64;
	atan(x: f64) -> f64;
	atan2(y: f64, x: f64) -> f64;
	atan2f(y: f32, x: f32) -> f32;
	cos(x: f64) -> f64;
	cosf(x: f32) -> f32;
	cosh(x: f64) -> f64;
	exp(x: f64) -> f64;
	exp2(x: f64) -> f64;
	exp2f(x: f32) -> f32;
	expf(x: f32) -> f32;
	expm1(x: f64) -> f64;
	hypot(x: f64, y: f64) -> f64;
	hypotf(x: f32, y: f32) -> f32;
	log(x: f64) -> f64;
	log10(x: f64) -> f64;
	log10f(x: f32) -> f32;
	log1p(x: f64) -> f64;
	log2(x: f64) -> f64;
	log2f(x: f32) -> f32;
	logf(x: f32) -> f32;
	pow(x: f64, y: f64) -> f64;
	powf(x: f32, y: f32) -> f32;
	sin(x: f64) -> f64;
	sinf(x: f32) -> f32;
	sinh(x: f64) -> f64;
	tan(x: f64) -> f64;
	tanf(x: f32) -> f32;
	tanh(x: f64) -> f64;
	tanhf(x: f32) -> f32;
}

/// GNU `sincos`, which LLVM emits for a `sin` and a `cos` of the same value.
///
/// # Safety
/// `sin` and `cos` must be valid for writes.
#[unsafe(no_mangle)]
unsafe extern "C" fn sincos(x: f64, sin: *mut f64, cos: *mut f64) {
	let (s, c) = libm::sincos(x);
	// SAFETY: the caller passes writable `sin` and `cos`.
	unsafe {
		sin.write(s);
		cos.write(c);
	}
}

/// `f32` [`sincos`].
///
/// # Safety
/// `sin` and `cos` must be valid for writes.
#[unsafe(no_mangle)]
unsafe extern "C" fn sincosf(x: f32, sin: *mut f32, cos: *mut f32) {
	let (s, c) = libm::sincosf(x);
	// SAFETY: the caller passes writable `sin` and `cos`.
	unsafe {
		sin.write(s);
		cos.write(c);
	}
}

/// `openpty(3)`, step for step as glibc 2.17's libutil implements it: errors
/// from applying `termp` and `winp` are ignored, and neither descriptor is
/// close-on-exec.
///
/// # Safety
/// `master` and `slave` must be valid for writes. `name`, when not null, must
/// have room for the slave's path (the C API leaves its size to the caller).
/// `termp` and `winp` must each be null or valid.
#[unsafe(no_mangle)]
unsafe extern "C" fn openpty(
	master: *mut c_int,
	slave: *mut c_int,
	name: *mut c_char,
	termp: *const libc::termios,
	winp: *const libc::winsize,
) -> c_int {
	// SAFETY: opens a new descriptor; no pointers involved.
	let m = unsafe { libc::posix_openpt(libc::O_RDWR | libc::O_NOCTTY) };
	if m < 0 {
		return -1;
	}
	let mut path = [0 as c_char; 64];
	// SAFETY: `m` is the master just opened, and `path` is writable for its
	// whole length, which `ptsname_r` writes a NUL-terminated name into.
	let s = unsafe {
		if libc::grantpt(m) != 0
			|| libc::unlockpt(m) != 0
			|| libc::ptsname_r(m, path.as_mut_ptr(), path.len()) != 0
		{
			-1
		} else {
			libc::open(path.as_ptr(), libc::O_RDWR | libc::O_NOCTTY)
		}
	};
	if s < 0 {
		// SAFETY: `m` is ours and handed out nowhere.
		unsafe { libc::close(m) };
		return -1;
	}
	// SAFETY: `s` is open, `termp` and `winp` are null or valid, `name` is
	// null or has room for `path`, and `master` and `slave` are writable, all
	// per the caller.
	unsafe {
		if !termp.is_null() {
			libc::tcsetattr(s, libc::TCSAFLUSH, termp);
		}
		if !winp.is_null() {
			libc::ioctl(s, libc::TIOCSWINSZ, winp);
		}
		if !name.is_null() {
			libc::strcpy(name, path.as_ptr());
		}
		master.write(m);
		slave.write(s);
	}
	0
}

#[cfg(test)]
mod tests {
	use std::ffi::CStr;

	type F32Fn = extern "C" fn(f32) -> f32;

	/// glibc's `name`, looked up in `libm.so.6` itself: an implementation
	/// independent of the `libm` crate. A call to `f32::exp2` would bind to the
	/// wrapper under test, which this binary defines.
	fn glibc(name: &CStr) -> F32Fn {
		// SAFETY: both names are NUL-terminated, and glibc declares `name` as a
		// function from one `float` to `float`.
		unsafe {
			let lib = libc::dlopen(c"libm.so.6".as_ptr(), libc::RTLD_NOW | libc::RTLD_LOCAL);
			assert!(!lib.is_null(), "libm.so.6 does not load");
			let f = libc::dlsym(lib, name.as_ptr());
			assert!(!f.is_null(), "libm.so.6 defines no {name:?}");
			std::mem::transmute::<*mut libc::c_void, F32Fn>(f)
		}
	}

	/// `f` behind an opaque pointer. LLVM treats a call to a C math name as a
	/// call into the C library: it folds such calls at constant arguments and
	/// rewrites them (`exp2f` of an integer into `ldexpf`), so a direct call can
	/// skip the wrapper under test.
	fn opaque(f: F32Fn) -> F32Fn {
		std::hint::black_box(f)
	}

	fn exp2f(x: f32) -> f32 {
		opaque(super::exp2f)(x)
	}

	fn log2f(x: f32) -> f32 {
		opaque(super::log2f)(x)
	}

	/// 2^k for k in -149..=127, built from its bits.
	fn pow2(k: i32) -> f32 {
		if k >= -126 {
			f32::from_bits(((k + 127) as u32) << 23)
		} else {
			f32::from_bits(1 << (k + 149))
		}
	}

	/// The number of floats from `a` to `b`, counted across zero.
	fn ulps(a: f32, b: f32) -> u64 {
		let ordered = |x: f32| {
			let bits = i64::from(x.to_bits() as i32);
			if bits < 0 {
				i64::from(i32::MIN) - bits
			} else {
				bits
			}
		};
		ordered(a).abs_diff(ordered(b))
	}

	#[test]
	fn exp2f_is_exact_at_integers_zeros_and_the_infinities() {
		for k in -149..=127 {
			assert_eq!(exp2f(k as f32).to_bits(), pow2(k).to_bits(), "exp2f({k})");
		}
		for (x, want) in [
			(-0.0, 1.0),
			(f32::from_bits(1), 1.0),
			(-f32::from_bits(1), 1.0),
			(128.0, f32::INFINITY),
			(f32::MAX, f32::INFINITY),
			(f32::INFINITY, f32::INFINITY),
			(-151.0, 0.0),
			(f32::MIN, 0.0),
			(f32::NEG_INFINITY, 0.0),
		] {
			assert_eq!(exp2f(x).to_bits(), f32::to_bits(want), "exp2f({x:e})");
		}
		assert!(exp2f(f32::NAN).is_nan());
	}

	#[test]
	fn log2f_is_exact_at_powers_of_two_and_the_edges() {
		for k in -149..=127 {
			assert_eq!(log2f(pow2(k)), k as f32, "log2f(2^{k})");
		}
		assert_eq!(log2f(1.0).to_bits(), 0.0f32.to_bits(), "log2f(1) is +0");
		for (x, want) in
			[(0.0, f32::NEG_INFINITY), (-0.0, f32::NEG_INFINITY), (f32::INFINITY, f32::INFINITY)]
		{
			assert_eq!(log2f(x).to_bits(), f32::to_bits(want), "log2f({x:e})");
		}
		for x in [-1.0, -f32::from_bits(1), -f32::MIN_POSITIVE, f32::MIN, f32::NEG_INFINITY, f32::NAN]
		{
			assert!(log2f(x).is_nan(), "log2f({x:e}) is NaN");
		}
	}

	#[test]
	fn exp2f_and_log2f_are_within_one_ulp_of_glibc() {
		let checks: [(&str, F32Fn, F32Fn); 2] = [
			("exp2f", opaque(super::exp2f), glibc(c"exp2f")),
			("log2f", opaque(super::log2f), glibc(c"log2f")),
		];
		// Every 4099th bit pattern: both signs, subnormals, normals and NaNs.
		for bits in (0..=u32::MAX).step_by(4099) {
			let x = f32::from_bits(bits);
			for (name, ours, theirs) in checks {
				let (got, want) = (ours(x), theirs(x));
				let close = if want.is_nan() {
					got.is_nan()
				} else if want.is_infinite() {
					got == want
				} else {
					ulps(got, want) <= 1
				};
				assert!(close, "{name}({x:e}, bits {bits:#010x}) = {got:e}; glibc gives {want:e}");
			}
		}
	}
}
