use crate::insn::MAX_CHAR_SET_LENGTH;
use core::fmt;
extern crate memchr;

/// Facilities for searching bytes.
pub trait ByteSearcher {
    /// Search for ourselves in a slice of bytes.
    /// The length of the slice is unspecified and may be 0.
    /// \return the next index of ourselves in the slice, or None.
    fn find_in(&self, rhs: &[u8]) -> Option<usize>;
}

impl ByteSearcher for [u8; 1] {
    #[inline(always)]
    fn find_in(&self, rhs: &[u8]) -> Option<usize> {
        memchr::memchr(self[0], rhs)
    }
}

impl ByteSearcher for [u8; 2] {
    #[inline(always)]
    fn find_in(&self, rhs: &[u8]) -> Option<usize> {
        memchr::memchr2(self[0], self[1], rhs)
    }
}

impl ByteSearcher for [u8; 3] {
    #[inline(always)]
    fn find_in(&self, rhs: &[u8]) -> Option<usize> {
        memchr::memchr3(self[0], self[1], self[2], rhs)
    }
}

impl ByteSearcher for memchr::memmem::Finder<'_> {
    fn find_in(&self, rhs: &[u8]) -> Option<usize> {
        self.find(rhs)
    }
}

/// A ByteSet is any set of bytes.
pub trait ByteSet {
    /// \return whether the ByteSet contains the byte.
    fn contains(&self, b: u8) -> bool;
}

/// A ByteArraySet wraps a small array and uses linear equality.
#[derive(Copy, Clone, Debug)]
#[repr(align(4))]
pub struct ByteArraySet<ArraySet: SmallArraySet>(pub ArraySet);

/// Cover over contains() to avoid bumping into native contains call.
impl<ArraySet: SmallArraySet> ByteArraySet<ArraySet> {
    #[inline(always)]
    pub fn contains(self, b: u8) -> bool {
        self.0.contains(b)
    }
}

impl<ArraySet: SmallArraySet> ByteSearcher for ByteArraySet<ArraySet> {
    #[inline(always)]
    fn find_in(&self, rhs: &[u8]) -> Option<usize> {
        self.0.find_in(rhs)
    }
}

/// A SmallArraySet is a set implemented as a small byte array.
pub trait SmallArraySet: Copy {
    fn contains(self, b: u8) -> bool;

    fn find_in(self, rhs: &[u8]) -> Option<usize>;
}

// Beware: Rust is cranky about loop unrolling.
// Do not try to be too clever here.
impl SmallArraySet for [u8; 2] {
    #[inline(always)]
    fn contains(self, b: u8) -> bool {
        b == self[0] || b == self[1]
    }

    #[inline(always)]
    fn find_in(self, rhs: &[u8]) -> Option<usize> {
        memchr::memchr2(self[0], self[1], rhs)
    }
}
impl SmallArraySet for [u8; 3] {
    #[inline(always)]
    fn contains(self, b: u8) -> bool {
        b == self[0] || b == self[1] || b == self[2]
    }

    #[inline(always)]
    fn find_in(self, rhs: &[u8]) -> Option<usize> {
        memchr::memchr3(self[0], self[1], self[2], rhs)
    }
}
impl SmallArraySet for [u8; 4] {
    #[inline(always)]
    fn contains(self, b: u8) -> bool {
        b == self[0] || b == self[1] || b == self[2] || b == self[3]
    }

    #[inline(always)]
    fn find_in(self, rhs: &[u8]) -> Option<usize> {
        // TODO.
        for (idx, byte) in rhs.iter().enumerate() {
            if self.contains(*byte) {
                return Some(idx);
            }
        }
        None
    }
}

// CharSet helper. Avoid branching in the loop to get good unrolling.
#[allow(unused_parens)]
#[inline(always)]
pub fn charset_contains(set: &[u32; MAX_CHAR_SET_LENGTH], c: u32) -> bool {
    let mut result = false;
    for &v in set.iter() {
        result |= (v == c);
    }
    result
}

/// A helper function for formatting bitmaps, using - ranges.
fn format_bitmap<Func>(name: &str, f: &mut fmt::Formatter<'_>, contains: Func) -> fmt::Result
where
    Func: Fn(u8) -> bool,
{
    write!(f, "{}[", name)?;
    let mut idx = 0;
    let mut maybe_space = "";
    while idx <= 256 {
        // Compute the next value not contained.
        let mut end = idx;
        while end <= 256 && contains(end as u8) {
            end += 1;
        }
        match end - idx {
            0 => (),
            1 => write!(f, "{}{}", maybe_space, idx)?,
            _ => write!(f, "{}{}-{}", maybe_space, idx, end - 1)?,
        };
        if end > idx {
            maybe_space = " ";
        }
        idx = end + 1
    }
    write!(f, "]")?;
    Ok(())
}

/// A bitmap covering ASCII characters.
#[derive(Default, Copy, Clone)]
#[repr(align(4))]
pub struct AsciiBitmap(pub [u8; 16]);

impl AsciiBitmap {
    /// Set a byte val in this bitmap.
    #[inline(always)]
    pub fn set(&mut self, val: u8) {
        debug_assert!(val <= 127, "Value should be ASCII");
        self.0[(val >> 3) as usize] |= 1 << (val & 0x7);
    }
}

impl fmt::Debug for AsciiBitmap {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        format_bitmap("AsciiBitmap", f, |v| self.contains(v))
    }
}

impl ByteSet for AsciiBitmap {
    /// \return whether this bitmap contains a given value.
    /// The value does NOT have to be ASCII.
    #[inline(always)]
    fn contains(&self, val: u8) -> bool {
        // Delicate tricks to avoid branches.
        // In general we want to compute the byte via /8, and then mask into the
        // byte. But if the value is not ASCII then the byte could be too large.
        // So mask off the MSB so that the byte is always in range.
        let byte = (val & 0x7F) >> 3;
        let bit = val & 0x7;

        // Now probe the bitmap. If our sign bit was set, we want the mask to be 0;
        // otherwise we want to set only the 'bit' offset.
        // Invert the sign bit and reuse it.
        let mask = ((val >> 7) ^ 1) << bit;

        // Probe the bitmap. We expect the compiler to elide the bounds check.
        (self.0[byte as usize] & mask) != 0
    }
}

impl AsciiBitmap {
    /// The length of the run of members at the start of `bytes`.
    #[inline(always)]
    pub(crate) fn run_in(&self, bytes: &[u8]) -> usize {
        let mut bits = [0; 32];
        bits[..16].copy_from_slice(&self.0);
        find_byte(&bits, false, bytes).unwrap_or(bytes.len())
    }
}

/// The index of the first of `bytes` whose bit in `bits` is `member`. Byte `b` has bit
/// `b & 7` of `bits[b >> 3]`.
#[inline(always)]
pub fn find_byte(bits: &[u8; 32], member: bool, bytes: &[u8]) -> Option<usize> {
    let found = |b: u8| (bits[usize::from(b >> 3)] >> (b & 7) & 1 != 0) == member;
    // Often the first byte decides, which is cheaper to see than to set up a vector for.
    let (&first, rest) = bytes.split_first()?;
    if found(first) {
        return Some(0);
    }
    #[cfg(all(target_arch = "aarch64", not(feature = "prohibit-unsafe")))]
    if bytes.len() >= 4 {
        return neon::find_byte(bits, member, bytes);
    }
    rest.iter().position(|&b| found(b)).map(|at| at + 1)
}

/// The index of the first of `units` whose bit in `bits` is set, where a unit past a byte
/// has the bit of 255.
#[inline(always)]
pub fn find_unit(bits: &[u8; 32], units: &[u16]) -> Option<usize> {
    let found = |unit: u16| {
        let byte = unit.min(255);
        bits[usize::from(byte >> 3)] >> (byte & 7) & 1 != 0
    };
    let (&first, rest) = units.split_first()?;
    if found(first) {
        return Some(0);
    }
    #[cfg(all(target_arch = "aarch64", not(feature = "prohibit-unsafe")))]
    if units.len() >= 4 {
        return neon::find_unit(bits, units);
    }
    rest.iter().position(|&unit| found(unit)).map(|at| at + 1)
}

#[cfg(all(target_arch = "aarch64", not(feature = "prohibit-unsafe")))]
mod neon {
    use core::arch::aarch64::*;

    /// The index in a text of `length` of the first of its first and last four whose place in
    /// `found`, in bytes, isn't zero.
    #[inline(always)]
    fn of_halves(found: u64, length: usize) -> Option<usize> {
        let at = found.trailing_zeros() as usize / 8;
        match at {
            0..4 => Some(at),
            4..8 => Some(at + length - 8),
            _ => None,
        }
    }

    /// `find_byte` for at least four bytes. A table lookup tests a whole vector of
    /// them. The last vector overlaps the one before it, whose bytes are known by then.
    #[inline(always)]
    pub(super) fn find_byte(bits: &[u8; 32], member: bool, bytes: &[u8]) -> Option<usize> {
        const BIT: [u8; 16] = [1, 2, 4, 8, 16, 32, 64, 128, 1, 2, 4, 8, 16, 32, 64, 128];
        assert!(bytes.len() >= 4);
        // SAFETY: every load reads within `bits`, `BIT` or `bytes`, and the target
        // always has these instructions.
        unsafe {
            let rows = vld1q_u8_x2(bits.as_ptr());
            let bit = vld1q_u8(BIT.as_ptr());
            let flip = if member { 0 } else { !0u64 };
            let mut at = 0;
            if bytes.len() < 16 {
                let found_in = |text| {
                    let row = vqtbl2_u8(rows, vshr_n_u8::<3>(text));
                    let own = vqtbl1_u8(bit, vand_u8(text, vdup_n_u8(7)));
                    vget_lane_u64::<0>(vreinterpret_u64_u8(vtst_u8(row, own))) ^ flip
                };
                if bytes.len() < 8 {
                    let half = |from| bytes.as_ptr().add(from).cast::<u32>().read_unaligned();
                    let text = u64::from(half(0)) | u64::from(half(bytes.len() - 4)) << 32;
                    return of_halves(found_in(vcreate_u8(text)), bytes.len());
                }
                loop {
                    let from = at.min(bytes.len() - 8);
                    let found = found_in(vld1_u8(bytes.as_ptr().add(from)));
                    if found != 0 {
                        return Some(from + found.trailing_zeros() as usize / 8);
                    }
                    at = from + 8;
                    if at == bytes.len() {
                        return None;
                    }
                }
            }
            loop {
                let from = at.min(bytes.len() - 16);
                let text = vld1q_u8(bytes.as_ptr().add(from));
                let row = vqtbl2q_u8(rows, vshrq_n_u8::<3>(text));
                let own = vqtbl1q_u8(bit, vandq_u8(text, vdupq_n_u8(7)));
                // Four bits per byte, in order.
                let half = vshrn_n_u16::<4>(vreinterpretq_u16_u8(vtstq_u8(row, own)));
                let found = vget_lane_u64::<0>(vreinterpret_u64_u8(half)) ^ flip;
                if found != 0 {
                    return Some(from + found.trailing_zeros() as usize / 4);
                }
                at = from + 16;
                if at == bytes.len() {
                    return None;
                }
            }
        }
    }

    /// `find_unit` for at least four units, of which eight narrow to one vector of bytes.
    #[inline(always)]
    pub(super) fn find_unit(bits: &[u8; 32], units: &[u16]) -> Option<usize> {
        const BIT: [u8; 16] = [1, 2, 4, 8, 16, 32, 64, 128, 1, 2, 4, 8, 16, 32, 64, 128];
        assert!(units.len() >= 4);
        // SAFETY: every load reads within `bits`, `BIT` or `units`, and the target always
        // has these instructions.
        unsafe {
            let rows = vld1q_u8_x2(bits.as_ptr());
            let bit = vld1q_u8(BIT.as_ptr());
            let found_in = |units| {
                let text = vqmovn_u16(units);
                let row = vqtbl2_u8(rows, vshr_n_u8::<3>(text));
                let own = vqtbl1_u8(bit, vand_u8(text, vdup_n_u8(7)));
                vget_lane_u64::<0>(vreinterpret_u64_u8(vtst_u8(row, own)))
            };
            if units.len() < 8 {
                let half = |from| vld1_u16(units.as_ptr().add(from));
                let text = vcombine_u16(half(0), half(units.len() - 4));
                return of_halves(found_in(text), units.len());
            }
            let mut at = 0;
            loop {
                let from = at.min(units.len() - 8);
                let found = found_in(vld1q_u16(units.as_ptr().add(from)));
                if found != 0 {
                    return Some(from + found.trailing_zeros() as usize / 8);
                }
                at = from + 8;
                if at == units.len() {
                    return None;
                }
            }
        }
    }
}

/// A bitmap covering all bytes.
#[derive(Default, Copy, Clone, PartialEq, Eq)]
#[repr(align(4))]
pub struct ByteBitmap([u16; 16]);

// TODO: the codegen here is pretty horrible; LLVM is emitting a sequence of
// halfword instructions. Consider using a union?
impl ByteBitmap {
    /// Construct from a sequence of bytes.
    pub fn new(bytes: &[u8]) -> ByteBitmap {
        let mut bb = ByteBitmap::default();
        for &b in bytes {
            bb.set(b)
        }
        bb
    }

    /// \return whether this bitmap contains a given byte val.
    #[inline(always)]
    pub fn contains(&self, val: u8) -> bool {
        let byte = val >> 4;
        let bit = val & 0xF;
        (self.0[byte as usize] & (1 << bit)) != 0
    }

    pub(crate) fn is_ascii(&self) -> bool {
        self.0[8..].iter().all(|&word| word == 0)
    }

    /// Set a bit in this bitmap.
    #[inline(always)]
    pub fn set(&mut self, val: u8) {
        let byte = val >> 4;
        let bit = val & 0xF;
        self.0[byte as usize] |= 1 << bit;
    }

    /// Update ourselves from another bitmap, in place.
    pub fn bitor(&mut self, rhs: &ByteBitmap) {
        for idx in 0..self.0.len() {
            self.0[idx] |= rhs.0[idx];
        }
    }

    /// Invert our bits, in place.
    pub fn bitnot(&mut self) -> &mut Self {
        for val in self.0.iter_mut() {
            *val = !*val;
        }
        self
    }

    /// Count number of set bits.
    pub fn count_bits(&self) -> u32 {
        self.0.iter().map(|v| v.count_ones()).sum()
    }

    /// Return ourselves as an array of a fixed length.
    /// Panics if the array is not large enough.
    #[allow(clippy::wrong_self_convention)]
    #[inline(always)]
    pub fn as_array<const N: usize>(&self) -> [u8; N] {
        let mut array = [0u8; N];
        let mut idx = 0;
        for byte in 0..=255 {
            if self.contains(byte) {
                array[idx] = byte;
                idx += 1;
            }
        }
        array
    }

    /// The bits as `find_byte` reads them.
    #[inline(always)]
    fn bits(&self) -> [u8; 32] {
        let mut bits = [0; 32];
        for (pair, word) in bits.chunks_exact_mut(2).zip(self.0) {
            pair.copy_from_slice(&word.to_le_bytes());
        }
        bits
    }
}

impl ByteSearcher for ByteBitmap {
    #[inline(always)]
    fn find_in(&self, bytes: &[u8]) -> Option<usize> {
        find_byte(&self.bits(), true, bytes)
    }
}

impl fmt::Debug for ByteBitmap {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        format_bitmap("ByteBitmap", f, |v| self.contains(v))
    }
}

/// A trivial ByteSearcher corresponding to the empty string.
#[derive(Debug, Copy, Clone)]
pub struct EmptyString {}

impl ByteSearcher for EmptyString {
    #[inline(always)]
    fn find_in(&self, _bytes: &[u8]) -> Option<usize> {
        Some(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_bitmap(bytes: &[u8]) -> ByteBitmap {
        let mut bm = ByteBitmap::default();
        for &b in bytes {
            bm.set(b)
        }
        bm
    }

    #[test]
    fn empty_search() {
        assert_eq!(EmptyString {}.find_in(&[1, 2, 3]), Some(0));
        assert_eq!(EmptyString {}.find_in(&[]), Some(0));
    }

    #[test]
    fn bitmap_search() {
        assert_eq!(make_bitmap(&[]).find_in(&[1, 2, 3]), None);
        assert_eq!(make_bitmap(&[]).bitnot().find_in(&[1, 2, 3]), Some(0));
        assert_eq!(make_bitmap(&[1]).bitnot().find_in(&[1, 2, 3]), Some(1));
        assert_eq!(make_bitmap(&[2]).bitnot().find_in(&[1, 2, 3]), Some(0));
        assert_eq!(
            make_bitmap(&[4, 5, 6, 7]).find_in(&[8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]),
            None
        );
        assert_eq!(
            make_bitmap(&[4, 5, 6, 7]).find_in(&[8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]),
            None
        );
        assert_eq!(
            make_bitmap(&[4, 5, 6, 7])
                .find_in(&[8, 9, 10, 11, 12, 13, 4, 14, 6, 15, 7, 16, 17, 18, 19, 20]),
            Some(6)
        );
    }

    #[test]
    fn literal_search() {
        assert_eq!([0, 1, 2, 3].find_in(&[4, 5, 6, 7]), None);
        assert_eq!([0, 1, 2, 3].find_in(&[]), None);
    }
}
