//! The generator behind node:crypto's large random draws.
//!
//! NIST SP 800-90A CTR_DRBG over AES-256 without a derivation function, the construction
//! BoringSSL's `RAND_bytes` runs: the host entropy boundary supplies full-entropy seeds, so
//! the derivation function adds nothing. The block cipher is RustCrypto's `aes`, with the
//! ARMv8 and AES-NI backends it selects at run time, which is what lifts large draws above
//! `arc4random_buf`'s rate on macOS.
//!
//! Security properties, each of which outranks speed:
//!
//! * Backtracking resistance: every request ends with the CTR_DRBG update, which replaces
//!   the key and counter with fresh generator output (fast key erasure), so state captured
//!   after a request cannot recompute that request's output. A request is at most 64 KiB,
//!   the SP 800-90A limit of 2^19 bits; larger draws are several requests.
//! * Reseeding: a state reseeds from the host after `RESEED_REQUESTS` requests or
//!   `RESEED_NANOS` since its last seed, whichever comes first.
//! * Fork safety: a child must never replay its parent's stream. A state reseeds when the
//!   process id differs from the one it was seeded in, when a `pthread_atfork` child handler
//!   has run since, or, on Linux, when a `MADV_WIPEONFORK` page reads zero, which also
//!   catches a raw `clone` that skips the atfork handlers.
//! * Isolation: one state per thread, so pool jobs and the isolate thread never share key
//!   material and no lock is taken.
//! * Erasure: the expanded key and the update and tail scratch are zeroized after each
//!   request, and a state is zeroized when its thread exits.

use aes::cipher::{BlockCipherEncrypt, KeyInit};
use aes::Aes256Enc;
use core::cell::UnsafeCell;
use core::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use zeroize::Zeroize;

const KEY_BYTES: usize = 32;
const BLOCK_BYTES: usize = 16;
const SEED_BYTES: usize = KEY_BYTES + BLOCK_BYTES;
/// SP 800-90A Table 3 caps a CTR_DRBG request at 2^19 bits.
const MAX_REQUEST_BYTES: usize = 1 << 16;
/// BoringSSL's reseed interval: at most 256 MiB of output between seeds.
const RESEED_REQUESTS: u32 = 4096;
const RESEED_NANOS: u64 = 60 * 1_000_000_000;
/// Blocks per cipher call: a multiple of the 8-block batches the ARMv8 and AES-NI backends
/// interleave, small enough to stay in L1.
const CHUNK_BLOCKS: usize = 64;

/// Fails with the host entropy boundary's errno when a seed cannot be drawn.
pub(crate) type SeedError = i32;

#[cfg(not(test))]
unsafe extern "C" {
    fn mal_host_entropy(buffer: *mut core::ffi::c_void, length: usize) -> core::ffi::c_int;
}

#[cfg(not(test))]
fn host_seed(seed: &mut [u8; SEED_BYTES]) -> Result<(), SeedError> {
    match unsafe { mal_host_entropy(seed.as_mut_ptr().cast(), seed.len()) } {
        0 => Ok(()),
        status => Err(status),
    }
}

// Unit tests link without the C runtime, so they seed from the same kernel source through ring.
#[cfg(test)]
fn host_seed(seed: &mut [u8; SEED_BYTES]) -> Result<(), SeedError> {
    ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), seed).map_err(|_| libc::EIO)
}

static FORK_GENERATION: AtomicU64 = AtomicU64::new(1);
static ATFORK_REGISTERED: AtomicBool = AtomicBool::new(false);

extern "C" fn after_fork_in_child() {
    FORK_GENERATION.fetch_add(1, Ordering::Relaxed);
}

#[cfg(target_os = "linux")]
mod wipe_on_fork {
    use core::sync::atomic::{AtomicPtr, AtomicU64, Ordering};

    static PAGE: AtomicPtr<AtomicU64> = AtomicPtr::new(core::ptr::null_mut());

    /// Maps the flag page on first use. A kernel without MADV_WIPEONFORK (before 4.14)
    /// leaves the page unmapped and the pid and atfork checks in charge.
    pub(super) fn arm() {
        if !PAGE.load(Ordering::Acquire).is_null() {
            return;
        }
        let size = 4096;
        let page = unsafe {
            libc::mmap(
                core::ptr::null_mut(),
                size,
                libc::PROT_READ | libc::PROT_WRITE,
                libc::MAP_PRIVATE | libc::MAP_ANONYMOUS,
                -1,
                0,
            )
        };
        if page == libc::MAP_FAILED {
            return;
        }
        if unsafe { libc::madvise(page, size, libc::MADV_WIPEONFORK) } != 0 {
            unsafe { libc::munmap(page, size) };
            return;
        }
        let flag = page.cast::<AtomicU64>();
        unsafe { (*flag).store(1, Ordering::Relaxed) };
        if PAGE
            .compare_exchange(core::ptr::null_mut(), flag, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            unsafe { libc::munmap(page, size) };
        }
    }

    /// True when the kernel wiped the page in a forked child; rearms it for the child.
    pub(super) fn wiped() -> bool {
        let flag = PAGE.load(Ordering::Acquire);
        if flag.is_null() {
            return false;
        }
        let flag = unsafe { &*flag };
        if flag.load(Ordering::Relaxed) != 0 {
            return false;
        }
        flag.store(1, Ordering::Relaxed);
        true
    }
}

#[cfg(not(target_os = "linux"))]
mod wipe_on_fork {
    // macOS has no VM_INHERIT_ZERO; the pid and atfork checks cover its fork.
    pub(super) fn arm() {}
    pub(super) fn wiped() -> bool {
        false
    }
}

fn register_fork_detection() {
    if ATFORK_REGISTERED
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_ok()
    {
        unsafe { libc::pthread_atfork(None, None, Some(after_fork_in_child)) };
    }
    wipe_on_fork::arm();
}

fn current_generation() -> u64 {
    if wipe_on_fork::wiped() {
        FORK_GENERATION.fetch_add(1, Ordering::Relaxed);
    }
    FORK_GENERATION.load(Ordering::Relaxed)
}

fn monotonic_nanos() -> u64 {
    let mut now = libc::timespec { tv_sec: 0, tv_nsec: 0 };
    unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC, &mut now) };
    (now.tv_sec as u64)
        .wrapping_mul(1_000_000_000)
        .wrapping_add(now.tv_nsec as u64)
}

struct CtrDrbg {
    key: [u8; KEY_BYTES],
    counter: [u8; BLOCK_BYTES],
    /// Zero until the first seed; a state with a stale generation, pid or age reseeds.
    generation: u64,
    pid: libc::pid_t,
    requests: u32,
    seeded_at: u64,
}

impl CtrDrbg {
    const UNSEEDED: Self = Self {
        key: [0; KEY_BYTES],
        counter: [0; BLOCK_BYTES],
        generation: 0,
        pid: 0,
        requests: 0,
        seeded_at: 0,
    };

    fn next_counter(&mut self) -> [u8; BLOCK_BYTES] {
        self.counter = u128::from_be_bytes(self.counter).wrapping_add(1).to_be_bytes();
        self.counter
    }

    /// CTR_Update (SP 800-90A 10.2.1.2): three blocks of keystream XOR `provided`
    /// become the next key and counter.
    fn update(&mut self, cipher: &Aes256Enc, provided: &[u8; SEED_BYTES]) {
        let mut blocks = [aes::Block::default(); SEED_BYTES / BLOCK_BYTES];
        for block in &mut blocks {
            *block = self.next_counter().into();
        }
        cipher.encrypt_blocks(&mut blocks);
        let mut temp = [0u8; SEED_BYTES];
        for (index, block) in blocks.iter().enumerate() {
            temp[index * BLOCK_BYTES..(index + 1) * BLOCK_BYTES].copy_from_slice(block);
        }
        for (byte, input) in temp.iter_mut().zip(provided) {
            *byte ^= input;
        }
        self.key.copy_from_slice(&temp[..KEY_BYTES]);
        self.counter.copy_from_slice(&temp[KEY_BYTES..]);
        temp.zeroize();
        blocks.zeroize();
    }

    /// Instantiate and Reseed without a derivation function (10.2.1.3.1 and 10.2.1.4.1):
    /// both run CTR_Update over the entropy input, from the zero state or the current one.
    fn reseed(&mut self, generation: u64, now: u64) -> Result<(), SeedError> {
        register_fork_detection();
        let mut seed = [0u8; SEED_BYTES];
        let drawn = host_seed(&mut seed);
        if drawn.is_ok() {
            if self.generation == 0 || self.pid != unsafe { libc::getpid() } {
                // A first seed, or one in a forked child, starts from the zero state rather
                // than mixing in whatever the parent left behind.
                self.key = [0; KEY_BYTES];
                self.counter = [0; BLOCK_BYTES];
            }
            let cipher = Aes256Enc::new(&self.key.into());
            self.update(&cipher, &seed);
            self.generation = generation;
            self.pid = unsafe { libc::getpid() };
            self.requests = 0;
            self.seeded_at = now;
        }
        seed.zeroize();
        drawn
    }

    fn fill(&mut self, out: &mut [u8]) -> Result<(), SeedError> {
        for request in out.chunks_mut(MAX_REQUEST_BYTES) {
            let generation = current_generation();
            let now = monotonic_nanos();
            if self.generation != generation
                || self.pid != unsafe { libc::getpid() }
                || self.requests >= RESEED_REQUESTS
                || now.wrapping_sub(self.seeded_at) >= RESEED_NANOS
            {
                self.reseed(generation, now)?;
            }
            self.generate(request);
        }
        Ok(())
    }

    /// CTR_DRBG_Generate (10.2.1.5.1) without additional input. Whole blocks are produced in
    /// place, counters first: like a CTR-mode nonce, a counter value reveals nothing about the
    /// key, so a concurrent reader of shared memory learns no more than the output it races.
    fn generate(&mut self, out: &mut [u8]) {
        let cipher = Aes256Enc::new(&self.key.into());
        let mut counter = u128::from_be_bytes(self.counter);
        let (blocks, tail) = aes::Block::slice_as_chunks_mut(out);
        // Batches that stay in L1 between writing the counters and encrypting them.
        for batch in blocks.chunks_mut(CHUNK_BLOCKS) {
            for block in batch.iter_mut() {
                counter = counter.wrapping_add(1);
                *block = counter.to_be_bytes().into();
            }
            cipher.encrypt_blocks(batch);
        }
        if !tail.is_empty() {
            counter = counter.wrapping_add(1);
            let mut last = aes::Block::from(counter.to_be_bytes());
            cipher.encrypt_block(&mut last);
            tail.copy_from_slice(&last[..tail.len()]);
            last.zeroize();
        }
        self.counter = counter.to_be_bytes();
        self.update(&cipher, &[0; SEED_BYTES]);
        self.requests += 1;
    }
}

impl Drop for CtrDrbg {
    fn drop(&mut self) {
        self.key.zeroize();
        self.counter.zeroize();
    }
}

struct ThreadDrbg(UnsafeCell<CtrDrbg>);

crate::thread_local! {
    static THREAD_DRBG: ThreadDrbg = const { ThreadDrbg(UnsafeCell::new(CtrDrbg::UNSEEDED)) };
}

/// Fills `out` from this thread's generator.
pub(crate) fn fill(out: &mut [u8]) -> Result<(), SeedError> {
    if out.is_empty() {
        return Ok(());
    }
    // The state is thread-local and `fill` never re-enters itself, so this is the only
    // reference to it while the request runs.
    THREAD_DRBG.with(|state| unsafe { &mut *state.0.get() }.fill(out))
}

/// Fills `out[0..length)` from the calling thread's CTR_DRBG. Returns 0, or the host's errno
/// when a seed could not be drawn, in which case `out` holds no generator output.
#[no_mangle]
pub unsafe extern "C" fn mal_crypto_random_fill(out: *mut u8, length: usize) -> i32 {
    if length == 0 {
        return 0;
    }
    if out.is_null() {
        return libc::EFAULT;
    }
    let out = unsafe { core::slice::from_raw_parts_mut(out, length) };
    match fill(out) {
        Ok(()) => 0,
        Err(status) => {
            out.zeroize();
            if status == 0 {
                libc::EIO
            } else {
                status
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// NIST CAVP CTR_DRBG vectors for AES-256 without a derivation function, prediction
    /// resistance or additional input (the first two of BoringSSL's ctrdrbg_vectors.txt):
    /// instantiate, reseed, generate 512 bits twice and keep the second output.
    const CAVP: [(&str, &str, &str); 2] = [
        (
            "e4bc23c5089a19d86f4119cb3fa08c0a4991e0a1def17e101e4c14d9c323460a7c2fb58e0b086c6c57b55f56cae25bad",
            "fd85a836bba85019881e8c6bad23c9061adc75477659acaea8e4a01dfe07a1832dad1c136f59d70f8653a5dc118663d6",
            "b2cb8905c05e5950ca31895096be29ea3d5a3b82b269495554eb80fe07de43e193b9e7c3ece73b80e062b1c1f68202fbb1c52a040ea2478864295282234aaada",
        ),
        (
            "edfdb55e77d418a63e4414dfd42225ed257cf74e99325fba26e8f3a4524a71bc80a731af23256908cb4675a9c253ea6f",
            "a9372fea93d607fbbc75a97b7f65f2d4ae8c06bd184981572e888a35c5794d2bb380a4ae04bba27f2efcc9e7914b96dc",
            "11b1a0f0bb935ec0c54e089e0cd20832d1f00e7069f30e9ea2e35b7f15ecf0577d0e90035bf0f91ffd9e8a1fa8a507503739afbec19393e02c9b7c230cdea36f",
        ),
    ];

    fn seeded(drbg: &mut CtrDrbg, entropy: &[u8]) {
        let cipher = Aes256Enc::new(&drbg.key.into());
        drbg.update(&cipher, entropy.try_into().unwrap());
    }

    #[test]
    fn matches_the_cavp_known_answers() {
        for (entropy, reseed, expected) in CAVP {
            let mut drbg = CtrDrbg::UNSEEDED;
            seeded(&mut drbg, &hex(entropy));
            seeded(&mut drbg, &hex(reseed));
            let mut output = [0u8; 64];
            drbg.generate(&mut output);
            drbg.generate(&mut output);
            assert_eq!(output.to_vec(), hex(expected));
        }
    }

    #[test]
    fn partial_blocks_take_the_keystream_prefix() {
        let seed = [7u8; SEED_BYTES];
        let mut whole = CtrDrbg::UNSEEDED;
        let mut partial = CtrDrbg::UNSEEDED;
        seeded(&mut whole, &seed);
        seeded(&mut partial, &seed);
        let mut full = [0u8; 48];
        let mut short = [0u8; 37];
        whole.generate(&mut full);
        partial.generate(&mut short);
        assert_eq!(full[..37], short);
    }

    #[test]
    fn large_draws_span_requests_and_differ() {
        let mut first = vec![0u8; 3 * MAX_REQUEST_BYTES + 5];
        let mut second = vec![0u8; first.len()];
        fill(&mut first).unwrap();
        fill(&mut second).unwrap();
        assert_ne!(first, second);
        // Every request boundary is filled, not left at zero.
        for offset in (0..first.len()).step_by(MAX_REQUEST_BYTES) {
            assert!(first[offset..(offset + 64).min(first.len())].iter().any(|&b| b != 0));
        }
    }

    fn seeded_for_this_thread(seed: u8) -> CtrDrbg {
        let mut drbg = CtrDrbg::UNSEEDED;
        seeded(&mut drbg, &[seed; SEED_BYTES]);
        drbg.generation = current_generation();
        drbg.pid = unsafe { libc::getpid() };
        drbg.seeded_at = monotonic_nanos();
        drbg
    }

    #[test]
    fn reseeds_at_the_request_and_time_limits() {
        let draw = |drbg: &mut CtrDrbg| {
            let mut output = [0u8; 32];
            drbg.fill(&mut output).unwrap();
            output
        };
        let fresh = draw(&mut seeded_for_this_thread(1));
        assert_eq!(draw(&mut seeded_for_this_thread(1)), fresh);
        let mut exhausted = seeded_for_this_thread(1);
        exhausted.requests = RESEED_REQUESTS;
        assert_ne!(draw(&mut exhausted), fresh);
        let mut aged = seeded_for_this_thread(1);
        aged.seeded_at = aged.seeded_at.wrapping_sub(RESEED_NANOS);
        assert_ne!(draw(&mut aged), fresh);
    }

    #[test]
    fn a_forked_child_does_not_replay_the_parent_stream() {
        let mut warm = [0u8; 32];
        fill(&mut warm).unwrap();
        let mut pipe = [0; 2];
        assert_eq!(unsafe { libc::pipe(pipe.as_mut_ptr()) }, 0);
        let pid = unsafe { libc::fork() };
        assert!(pid >= 0);
        if pid == 0 {
            // The child only fills, writes and exits: nothing here allocates or locks.
            let mut child = [0u8; 64];
            let status = i32::from(fill(&mut child).is_err());
            unsafe {
                libc::write(pipe[1], child.as_ptr().cast(), child.len());
                libc::_exit(status);
            }
        }
        let mut parent = [0u8; 64];
        fill(&mut parent).unwrap();
        let mut child = [0u8; 64];
        let read = unsafe { libc::read(pipe[0], child.as_mut_ptr().cast(), child.len()) };
        let mut status = 0;
        unsafe {
            libc::waitpid(pid, &mut status, 0);
            libc::close(pipe[0]);
            libc::close(pipe[1]);
        }
        assert_eq!(read, 64);
        assert_eq!(status, 0);
        assert_ne!(parent, child);
    }

    fn hex(text: &str) -> Vec<u8> {
        (0..text.len())
            .step_by(2)
            .map(|index| u8::from_str_radix(&text[index..index + 2], 16).unwrap())
            .collect()
    }
}
