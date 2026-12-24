// Stands in for LLVM's zlib and zstd support, which needs both libraries. Some C
// toolchains compress debugging sections, and LLD reads the header of every compressed
// section before it strips them. It never needs their contents, since Maligator links
// nothing with debugging information. LLD reports a compressed section that stays.
#include "llvm/Support/Compression.h"
#include "llvm/Support/Error.h"
#include <cstring>

using namespace llvm;

static Error decompressionUnavailable() {
  return createStringError("Maligator's linker cannot read compressed sections");
}

// A failed link looks for source lines in the sections it asked for.
static Error clear(uint8_t *Output, size_t Size) {
  std::memset(Output, 0, Size);
  return decompressionUnavailable();
}

const char *compression::getReasonIfUnsupported(Format) {
  return "Maligator's linker writes no compressed sections";
}

void compression::compress(Params, ArrayRef<uint8_t>, SmallVectorImpl<uint8_t> &) {
  llvm_unreachable("no option of the linker compresses");
}

Error compression::decompress(DebugCompressionType, ArrayRef<uint8_t>, uint8_t *Output,
                              size_t UncompressedSize) {
  return clear(Output, UncompressedSize);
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
  return clear(Output, Size);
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
  return clear(Output, Size);
}
Error compression::zstd::decompress(ArrayRef<uint8_t>, SmallVectorImpl<uint8_t> &,
                                    size_t) {
  return decompressionUnavailable();
}
