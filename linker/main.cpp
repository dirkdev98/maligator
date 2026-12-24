// LLD with only the drivers of Maligator's targets, selected with `-flavor`.
#include "lld/Common/Driver.h"
#include "llvm/ADT/ArrayRef.h"
#include "llvm/Support/raw_ostream.h"

LLD_HAS_DRIVER(elf)
LLD_HAS_DRIVER(macho)

namespace lld {
int unsafeLldMain(llvm::ArrayRef<const char *> args, llvm::raw_ostream &stdoutOS,
                  llvm::raw_ostream &stderrOS, llvm::ArrayRef<DriverDef> drivers,
                  bool exitEarly);
} // namespace lld

int main(int argc, char **argv) {
  const lld::DriverDef drivers[] = {{lld::Gnu, &lld::elf::link},
                                    {lld::Darwin, &lld::macho::link}};
  return lld::unsafeLldMain(llvm::ArrayRef<const char *>(argv, argc), llvm::outs(),
                            llvm::errs(), drivers, /*exitEarly=*/true);
}
