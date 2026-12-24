// Stands in for the parts of LLD that compile LLVM bitcode during a link. The drivers
// reach them only through a bitcode input, which `InputFile::create` rejects.
#include "ELF/InputFiles.h"
#include "ELF/LTO.h"
#include "MachO/InputFiles.h"
#include "MachO/LTO.h"
#include "llvm/CodeGen/CommandFlags.h"
#include "llvm/LTO/LTO.h"
#include "llvm/Support/Error.h"

using namespace llvm;

codegen::RegisterCodeGenFlags::RegisterCodeGenFlags() {}

lto::InputFile::~InputFile() = default;

Expected<std::unique_ptr<lto::InputFile>> lto::InputFile::create(MemoryBufferRef) {
  return createStringError("it holds LLVM bitcode instead of machine code; compile it "
                           "without link-time optimization");
}

lto::LTO::~LTO() = default;

SmallVector<const char *> lto::LTO::getRuntimeLibcallSymbols(const Triple &) {
  return {};
}

SmallVector<StringRef> lto::LTO::getLibFuncSymbols(const Triple &, StringSaver &) {
  return {};
}

namespace lld::elf {
BitcodeCompiler::BitcodeCompiler(Ctx &ctx) : ctx(ctx) {}
BitcodeCompiler::~BitcodeCompiler() = default;
void BitcodeCompiler::add(BitcodeFile &) {}
SmallVector<std::unique_ptr<InputFile>, 0> BitcodeCompiler::compile() { return {}; }
void BitcodeCompiler::setBitcodeLibFuncs(ArrayRef<StringRef>) {}
void BitcodeCompiler::waitForLTOCleanup() {}
} // namespace lld::elf

namespace lld::macho {
BitcodeCompiler::BitcodeCompiler() {}
void BitcodeCompiler::add(BitcodeFile &) {}
std::vector<ObjFile *> BitcodeCompiler::compile() { return {}; }
} // namespace lld::macho
