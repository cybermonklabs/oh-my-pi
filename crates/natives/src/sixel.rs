//! JavaScript bindings for Tern's SIXEL codec.

use std::borrow::Cow;

use napi::bindgen_prelude::*;
use napi_derive::napi;
use stencil_sixel as sixel;
use zune_jpeg::{
	JpegDecoder,
	zune_core::{bytestream::ZCursor, options::DecoderOptions},
};

use crate::task;

fn sixel_error(error: sixel::Error) -> Error {
	Error::from_reason(error.to_string())
}

/// [`sixel::encode`], failing an image whose data stops short or is corrupt
/// where Tern's decoders fill the gap and succeed: made-up blocks after the
/// break in a JPEG, transparent rows missing from a BMP.
fn encode(bytes: &[u8], width: u32, height: u32, background_rgb: u32) -> Result<String> {
	if !bytes.starts_with(&[0xff, 0xd8, 0xff]) {
		let sequence = sixel::encode(bytes, width, height, background_rgb).map_err(sixel_error)?;
		if bytes.starts_with(b"BM") {
			check_bmp(bytes)?;
		}
		return Ok(sequence);
	}
	// Before the walk below, as the call off the JS thread does before its copy.
	if bytes.len() > sixel::MAX_IMAGE_BYTES {
		return Err(sixel_error(sixel::Error::ImageLimit));
	}
	// zune-jpeg, which Tern decodes with, knows APP0–2, APP13 and APP14 only.
	// Another APP segment right after a scan ends its lenient decode there,
	// the rest of the image gray, and its strict decode refuses it between
	// the scans of an image with one scan per component. A comment both skip.
	let jpeg = apps_as_comments(bytes);
	let sequence = sixel::encode(&jpeg, width, height, background_rgb).map_err(sixel_error)?;
	// After the encode, so the limits Tern checks bound the check too.
	check_jpeg(&jpeg)?;
	Ok(sequence)
}

/// Fail a JPEG whose image needs scan data the file does not hold, or whose
/// scan data does not decode. Where scan data stops short, at the end of the
/// file or at a marker, zune-jpeg reads zero bits in its place and succeeds.
/// Its strict mode refuses data that does not decode, and some of the short
/// cases; a scan that lost a restart marker shows in the count of its
/// markers, and the rest as a change when one-bits stand where data ends.
fn check_jpeg(jpeg: &[u8]) -> Result<()> {
	let incomplete = |reason: &dyn std::fmt::Display| {
		Error::from_reason(format!(
			"Failed to decode image: the JPEG data is incomplete or corrupt: {reason}"
		))
	};
	let pixels = decode_strict(jpeg).map_err(|err| incomplete(&err))?;
	let padded = with_ones_at_scan_ends(jpeg).map_err(|reason| incomplete(&reason))?;
	let with_ones = decode_strict(&padded)
		.map_err(|err| incomplete(&format_args!("with one-bits where its scan data ends: {err}")))?;
	if pixels != with_ones {
		return Err(incomplete(&"the image needs more scan data than the file holds"));
	}
	Ok(())
}

fn decode_strict(jpeg: &[u8]) -> std::result::Result<Vec<u8>, String> {
	// Tern applies its own size limits; zune's 16384 px default is not one.
	let options = DecoderOptions::default()
		.set_strict_mode(true)
		.set_max_width(usize::MAX)
		.set_max_height(usize::MAX);
	JpegDecoder::new_with_options(ZCursor::new(jpeg), options)
		.decode()
		.map_err(|err| err.to_string())
}

/// Stuffed one-bits put before a restart marker in scan data. zune-jpeg
/// skips bytes there that it does not need.
const ONES_AT_RESTART: &[u8] = &[0xff, 0x00, 0xff, 0x00];
/// Stuffed one-bits put before the marker that ends the last scan, or after
/// the last byte of a file that ends inside scan data. Fewer let some cut
/// images through.
const ONES_AT_LAST_SCAN_END: &[u8] = &[
	0xff, 0x00, 0xff, 0x00, 0xff, 0x00, 0xff, 0x00, 0xff, 0x00, 0xff, 0x00, 0xff, 0x00, 0xff, 0x00,
];

/// `jpeg` with each application segment [`walk_jpeg`] reports marked a
/// comment.
fn apps_as_comments(jpeg: &[u8]) -> Cow<'_, [u8]> {
	let mut out = Cow::Borrowed(jpeg);
	walk_jpeg(jpeg, |mark| {
		if let JpegMark::InterScanApp(at) = mark {
			out.to_mut()[at] = 0xfe;
		}
	});
	out
}

/// `jpeg` with one-bits before each restart marker in its scan data and
/// before the marker that ends its last scan, or after its last byte when it
/// ends inside scan data. Err names what the file lacks when it has no
/// end-of-image marker and does not end inside scan data (it stops in or
/// after its headers), or when a scan holds fewer restart markers than its
/// restart interval puts between its MCUs: zune-jpeg then reads the next
/// interval's data as the rest of the cut one, and one-bits before the
/// markers left need not change the image.
///
/// No bytes go before the marker that ends an earlier scan: zune-jpeg goes on
/// to a baseline image's next scan, and past a progressive image's first
/// scan, only if it has already read that marker. For the same reason none
/// go before the end of a progressive image's only scan.
fn with_ones_at_scan_ends(jpeg: &[u8]) -> std::result::Result<Vec<u8>, String> {
	let mut out = Vec::with_capacity(jpeg.len() + ONES_AT_LAST_SCAN_END.len());
	let mut from = 0;
	let mut last_scan_end = None;
	let end = walk_jpeg(jpeg, |mark| match mark {
		JpegMark::Restart(at) => {
			out.extend_from_slice(&jpeg[from..at]);
			out.extend_from_slice(ONES_AT_RESTART);
			from = at;
		},
		JpegMark::ScanEnd(at) => last_scan_end = Some(at),
		JpegMark::InterScanApp(_) => {},
	});
	if !end.has_eoi && !end.ends_in_scan {
		return Err("the file ends before its last scan data".to_owned());
	}
	if let Some((scan, found, needed)) = end.short_scan {
		return Err(format!(
			"scan {scan} holds {found} of the {needed} restart markers its MCUs need"
		));
	}
	if !end.ends_in_scan
		&& !(end.progressive && end.scans == 1)
		&& let Some(at) = last_scan_end.filter(|&at| at >= from)
	{
		out.extend_from_slice(&jpeg[from..at]);
		out.extend_from_slice(ONES_AT_LAST_SCAN_END);
		from = at;
	}
	out.extend_from_slice(&jpeg[from..]);
	if end.ends_in_scan {
		out.extend_from_slice(ONES_AT_LAST_SCAN_END);
	}
	Ok(out)
}

/// A marker [`walk_jpeg`] reports, by the offset of its 0xFF, or of its code
/// for an application segment.
enum JpegMark {
	/// The code of an APP3–APP12 or APP15 marker after the first scan, in a
	/// whole segment (another marker follows it).
	InterScanApp(usize),
	/// A restart marker in scan data.
	Restart(usize),
	/// The marker that ends a scan's data.
	ScanEnd(usize),
}

/// What a walk of a JPEG's markers found.
struct JpegEnd {
	/// A progressive frame header came before the end.
	progressive:  bool,
	/// Scans begun.
	scans:        usize,
	/// The file ends inside scan data.
	ends_in_scan: bool,
	/// An end-of-image marker ends the walk.
	has_eoi:      bool,
	/// The first scan, numbered from 1, with fewer restart markers than its
	/// restart interval puts between its MCUs: (scan, markers, markers needed).
	short_scan:   Option<(usize, u64, u64)>,
}

/// The sides and components of a JPEG frame header.
struct Frame {
	width:      u64,
	height:     u64,
	/// Identifier and horizontal and vertical sampling factors.
	components: Vec<(u8, u64, u64)>,
}

impl Frame {
	/// The fields of a frame header's segment after its length.
	fn parse(segment: &[u8]) -> Option<Self> {
		let [_precision, h1, h0, w1, w0, count, rest @ ..] = segment else {
			return None;
		};
		let components = rest
			.chunks_exact(3)
			.take(usize::from(*count))
			.map(|c| (c[0], u64::from(c[1] >> 4), u64::from(c[1] & 0x0f)))
			.collect();
		Some(Self {
			width: u16::from_be_bytes([*w1, *w0]).into(),
			height: u16::from_be_bytes([*h1, *h0]).into(),
			components,
		})
	}

	/// The restart markers a scan holds when its restart interval is
	/// `interval` MCUs: one between each two intervals. `scan` is its header's
	/// segment after its length. None when they do not tell: no interval, a
	/// height a DNL marker gives, or a component the frame lacks.
	fn restarts(&self, interval: u64, scan: &[u8]) -> Option<u64> {
		let [count, first, ..] = scan else {
			return None;
		};
		let h_max = self.components.iter().map(|c| c.1).max()?;
		let v_max = self.components.iter().map(|c| c.2).max()?;
		if interval == 0 || self.height == 0 || h_max == 0 || v_max == 0 {
			return None;
		}
		// A scan of one component has a block for an MCU; a scan of more, the
		// blocks of each 8 h_max by 8 v_max pixel area.
		let mcus = if *count == 1 {
			let &(_, h, v) = self.components.iter().find(|c| c.0 == *first)?;
			(self.width * h).div_ceil(h_max).div_ceil(8)
				* (self.height * v).div_ceil(v_max).div_ceil(8)
		} else {
			self.width.div_ceil(8 * h_max) * self.height.div_ceil(8 * v_max)
		};
		Some(mcus.div_ceil(interval).saturating_sub(1))
	}
}

/// Note in `end` a scan that ends with fewer restart markers than it needs.
fn note_restarts(end: &mut JpegEnd, (found, needed): (u64, Option<u64>)) {
	if let Some(needed) = needed.filter(|&needed| found < needed) {
		end.short_scan.get_or_insert((end.scans, found, needed));
	}
}

/// Walk the markers of `jpeg` from after SOI to its end-of-image marker or
/// its last byte, telling `mark` of each [`JpegMark`] in order.
fn walk_jpeg(jpeg: &[u8], mut mark: impl FnMut(JpegMark)) -> JpegEnd {
	let mut end = JpegEnd {
		progressive:  false,
		scans:        0,
		ends_in_scan: false,
		has_eoi:      false,
		short_scan:   None,
	};
	let mut in_scan = false;
	let mut frame: Option<Frame> = None;
	let mut interval = 0;
	// The restart markers of the scan the walk is in, and those it needs.
	let mut restarts = (0, None);
	// 0xFF followed by 0x00 (a stuffed data byte), 0xFF (fill) or a restart
	// is no segment; TEM and SOI stand alone; every other marker starts a
	// segment with a length.
	let mut at = 2;
	loop {
		// Scan data, and stray bytes between segments, run to the next 0xFF.
		while jpeg.get(at).is_some_and(|&byte| byte != 0xff) {
			at += 1;
		}
		let Some(&[_, marker]) = jpeg.get(at..at + 2) else {
			end.ends_in_scan = in_scan;
			if in_scan {
				note_restarts(&mut end, restarts);
			}
			break;
		};
		match marker {
			0x00 => at += 2,
			0xff => at += 1,
			0xd0..=0xd7 => {
				if in_scan {
					mark(JpegMark::Restart(at));
					restarts.0 += 1;
				}
				at += 2;
			},
			_ => {
				if in_scan {
					mark(JpegMark::ScanEnd(at));
					note_restarts(&mut end, restarts);
					in_scan = false;
				}
				match marker {
					0xd9 => {
						end.has_eoi = true;
						break;
					},
					0x01 | 0xd8 => at += 2,
					_ => {
						let Some(&[high, low]) = jpeg.get(at + 2..at + 4) else {
							break;
						};
						let next = at + 2 + usize::from(u16::from_be_bytes([high, low]));
						let segment = jpeg.get(at + 4..next.min(jpeg.len())).unwrap_or_default();
						if end.scans > 0
							&& matches!(marker, 0xe3..=0xec | 0xef)
							&& jpeg.get(next) == Some(&0xff)
						{
							mark(JpegMark::InterScanApp(at + 1));
						}
						match marker {
							// Frame headers: SOF0–3, SOF5–7, SOF9–11, SOF13–15.
							0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf => {
								end.progressive |= matches!(marker, 0xc2 | 0xc6 | 0xca | 0xce);
								frame = Frame::parse(segment);
							},
							0xdd => {
								interval = segment
									.get(..2)
									.map_or(0, |b| u64::from(u16::from_be_bytes([b[0], b[1]])));
							},
							0xda => {
								end.scans += 1;
								in_scan = true;
								restarts = (
									0,
									frame
										.as_ref()
										.and_then(|frame| frame.restarts(interval, segment)),
								);
							},
							_ => {},
						}
						at = next;
					},
				}
			},
		}
	}
	end
}

/// Fail an uncompressed BMP file whose pixel array ends before its last pixel,
/// read where Tern reads it, or whose pixel offset points past its end or into
/// its info header. Run-length and wrapped PNG or JPEG pixels have no size the
/// header states.
fn check_bmp(bytes: &[u8]) -> Result<()> {
	let u16_at = |at: usize| {
		bytes
			.get(at..at + 2)
			.map(|b| u64::from(u16::from_le_bytes([b[0], b[1]])))
	};
	let u32_at = |at: usize| {
		bytes
			.get(at..at + 4)
			.map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
	};
	// The info header follows the 14-byte file header: 12 bytes for OS/2 1.x
	// (16-bit sides), 16 or more for the rest (signed 32-bit sides).
	let Some(size) = u32_at(14).map(u64::from) else {
		return Ok(());
	};
	// Width, height, bits per pixel, compression, colors in the palette.
	let fields = if size == 12 {
		u16_at(18)
			.zip(u16_at(20))
			.zip(u16_at(24))
			.map(|((w, h), bpp)| (w, h, bpp, 0, 0))
	} else if size >= 16 {
		let side = |at| u32_at(at).map(|v| u64::from((v as i32).unsigned_abs()));
		let compression = if size >= 20 { u32_at(30) } else { Some(0) };
		let colors = if size >= 36 {
			u32_at(46).unwrap_or(0)
		} else {
			0
		};
		side(18)
			.zip(side(22))
			.zip(u16_at(28))
			.zip(compression)
			.map(|(((w, h), bpp), compression)| (w, h, bpp, compression, u64::from(colors)))
	} else {
		None
	};
	// BI_RGB, BI_BITFIELDS and BI_ALPHABITFIELDS store every pixel as is.
	let Some((width, height, bpp, compression @ (0 | 3 | 6), colors)) = fields else {
		return Ok(());
	};
	if width == 0 || height == 0 {
		return Ok(());
	}
	// Tern's pixel offset (stencil-image `bmp::file`): the file header's,
	// unless it is below 26 or past the end; then the end of the headers, the
	// channel masks a short header leaves out, and the palette. Past the end
	// the file stops before its pixels, and Tern reads the bytes after the
	// headers in their place. From 26 to the end of the info header and its
	// masks, Tern reads header bytes as pixels: no file stores them there.
	let mut fixed_headers_end = 14 + size;
	if compression != 0 && size < 52 {
		fixed_headers_end += if compression == 6 { 16 } else { 12 };
	}
	let mut headers_end = fixed_headers_end;
	if bpp <= 8 {
		let entries = if colors == 0 {
			1 << bpp
		} else {
			colors.min(256)
		};
		headers_end += entries * if size == 12 { 3 } else { 4 };
	}
	let len = bytes.len() as u64;
	let offset = match u32_at(10).map(u64::from).filter(|&offset| offset >= 26) {
		Some(offset) if offset >= len => {
			return Err(Error::from_reason(format!(
				"Failed to decode image: the BMP data is incomplete: its pixels start at byte \
				 {offset}, past its end at byte {len}"
			)));
		},
		Some(offset) if offset < fixed_headers_end => {
			return Err(Error::from_reason(format!(
				"Failed to decode image: the BMP data is corrupt: its pixel offset {offset} points \
				 into its headers, which end at byte {fixed_headers_end}"
			)));
		},
		Some(offset) => offset,
		None => headers_end,
	};
	// Rows pad to 4 bytes; the last needs only its pixels.
	let row_bits = width.saturating_mul(bpp);
	let needed = (row_bits.div_ceil(32) * 4)
		.saturating_mul(height - 1)
		.saturating_add(row_bits.div_ceil(8));
	let held = len.saturating_sub(offset);
	if held < needed {
		return Err(Error::from_reason(format!(
			"Failed to decode image: the BMP data is incomplete: it holds {held} of the {needed} \
			 pixel bytes its header states"
		)));
	}
	Ok(())
}

/// Decode one complete SIXEL control string into a PNG on the calling thread.
///
/// Raster declarations, repeats, and row advances are bounded before allocating
/// the decoded RGBA buffer.
#[napi]
pub fn decode_sixel_to_png(bytes: Uint8Array) -> Result<Uint8Array> {
	sixel::decode_to_png(bytes.as_ref())
		.map(Uint8Array::from)
		.map_err(sixel_error)
}

/// Same result as [`decode_sixel_to_png`], but the decode runs on the native
/// blocking pool instead of the JS thread.
#[napi]
pub fn decode_sixel_to_png_async(bytes: Uint8Array) -> task::Promise<Uint8Array> {
	// Reject oversized inputs before copying them off the JS heap.
	let bytes = (bytes.len() <= sixel::MAX_SIXEL_BYTES)
		.then(|| bytes.to_vec())
		.ok_or(sixel::Error::PayloadLimit);
	task::blocking("sixel.decode", (), move |_| {
		bytes
			.and_then(|bytes| sixel::decode_to_png(&bytes))
			.map(Uint8Array::from)
			.map_err(sixel_error)
	})
}

/// Encode image bytes into a SIXEL escape sequence for terminal rendering, on
/// the calling thread.
///
/// The input image is decoded and resized to the requested pixel dimensions
/// (not resampled when it already has them), then partial alpha is composited
/// against `background_rgb` (packed `0xRRGGBB`). Fully transparent pixels
/// remain transparent. Encoding uses whole 6-pixel bands: a partial last band
/// is dropped unless the entire image is shorter than one band. Prefer
/// [`encode_sixel_async`] unless the caller cannot wait: the decode, resize
/// and dither block the JS thread.
///
/// # Errors
/// Returns an error if decoding, resizing, or SIXEL encoding fails, or if a
/// JPEG or uncompressed BMP stops short or is corrupt (its decoder would fill
/// the gap and succeed).
#[napi]
pub fn encode_sixel(
	bytes: Uint8Array,
	target_width_px: u32,
	target_height_px: u32,
	background_rgb: u32,
) -> Result<String> {
	encode(bytes.as_ref(), target_width_px, target_height_px, background_rgb)
}

/// Same result as [`encode_sixel`], but the decode, resize and dither run on
/// the native blocking pool, so they never stall the JavaScript event loop.
///
/// # Errors
/// Rejects if decoding, resizing, or SIXEL encoding fails, or if a JPEG or
/// uncompressed BMP stops short or is corrupt.
#[napi]
pub fn encode_sixel_async(
	bytes: Uint8Array,
	target_width_px: u32,
	target_height_px: u32,
	background_rgb: u32,
) -> task::Promise<String> {
	let bytes = (bytes.len() <= sixel::MAX_IMAGE_BYTES)
		.then(|| bytes.to_vec())
		.ok_or(sixel::Error::ImageLimit);
	task::blocking("sixel.encode", (), move |_| {
		let bytes = bytes.map_err(sixel_error)?;
		encode(&bytes, target_width_px, target_height_px, background_rgb)
	})
}
