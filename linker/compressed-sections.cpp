// Stands in for LLVM's zlib and zstd support, which needs both libraries. Some C
// toolchains compress debugging sections, the only ones a C toolchain compresses, and
// Maligator links with `--strip-debug`. LLD still reads sections it stripped: it splits
// the strings of every file before it looks at what stays. So such a link gets
// placeholder contents, and a link that keeps debugging information fails.
#include "llvm/Support/Compression.h"
#include "llvm/Support/Error.h"
#include <algorithm>
#include <cstring>

using namespace llvm;

bool stripsDebugging = false;

static Error decompressionUnavailable() {
  return createStringError("Maligator's linker cannot read compressed sections");
}

// One string as long as the section, because LLD records every string it splits off.
static Error standIn(uint8_t *Output, size_t Size) {
  const size_t Terminator = std::min<size_t>(Size, sizeof(uint32_t));
  std::memset(Output, 1, Size - Terminator);
  std::memset(Output + Size - Terminator, 0, Terminator);
  return stripsDebugging ? Error::success() : decompressionUnavailable();
}

const char *compression::getReasonIfUnsupported(Format) {
  return "Maligator's linker writes no compressed sections";
}

void compression::compress(Params, ArrayRef<uint8_t>, SmallVectorImpl<uint8_t> &) {
  llvm_unreachable("no option of the linker compresses");
}

Error compression::decompress(DebugCompressionType, ArrayRef<uint8_t>, uint8_t *Output,
                              size_t UncompressedSize) {
  return standIn(Output, UncompressedSize);
}
Error compression::decompress(Format, ArrayRef<uint8_t>, SmallVectorImpl<uint8_t> &,
                              size_t) {
  return decompressionUnavailable();
}
Error compression::decompress(DebugCompressionType, ArrayRef<uint8_t>,
                              SmallVectorImpl<uint8_t> &, size_t) {
  return decompressionUnavailable();
}

bool compression::zlib::isAvailable() { return true; }
void compression::zlib::compress(ArrayRef<uint8_t>, SmallVectorImpl<uint8_t> &, int) {
  llvm_unreachable("no option of the linker compresses");
}
Error compression::zlib::decompress(ArrayRef<uint8_t>, uint8_t *Output, size_t &Size) {
  return standIn(Output, Size);
}
Error compression::zlib::decompress(ArrayRef<uint8_t>, SmallVectorImpl<uint8_t> &,
                                    size_t) {
  return decompressionUnavailable();
}

bool compression::zstd::isAvailable() { return true; }
void compression::zstd::compress(ArrayRef<uint8_t>, SmallVectorImpl<uint8_t> &, int,
                                 bool) {
  llvm_unreachable("no option of the linker compresses");
}
Error compression::zstd::decompress(ArrayRef<uint8_t>, uint8_t *Output, size_t &Size) {
  return standIn(Output, Size);
}
Error compression::zstd::decompress(ArrayRef<uint8_t>, SmallVectorImpl<uint8_t> &,
                                    size_t) {
  return decompressionUnavailable();
}
