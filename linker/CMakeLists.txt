# Maligator's linker: LLD's ELF and Mach-O drivers, configured as an external project of
# LLVM by `scripts/linker.ts`. Everything it links is machine code, so LLD's link-time
# optimizer, and with it most of LLVM, stays out; see `machine-code-only.cpp`.
set(LLD ${LLVM_MAIN_SRC_DIR}/../lld)
set(LLVM_LINK_COMPONENTS
  BinaryFormat BitReader CGData Core DebugInfoDWARF Demangle MC Object Option
  ProfileData Support TargetParser TextAPI)

file(GLOB elf ${LLD}/ELF/*.cpp ${LLD}/ELF/Arch/*.cpp)
file(GLOB macho ${LLD}/MachO/*.cpp ${LLD}/MachO/Arch/*.cpp)
file(GLOB common ${LLD}/Common/*.cpp)
list(REMOVE_ITEM elf ${LLD}/ELF/LTO.cpp)
list(REMOVE_ITEM macho ${LLD}/MachO/LTO.cpp)
list(REMOVE_ITEM common ${LLD}/Common/TargetOptionsCommandFlags.cpp)

set(LLD_VERSION ${LLVM_VERSION_MAJOR}.${LLVM_VERSION_MINOR}.${LLVM_VERSION_PATCH})
configure_file(${LLD}/include/lld/Common/Version.inc.in include/lld/Common/Version.inc)
file(WRITE ${CMAKE_CURRENT_BINARY_DIR}/include/VCSVersion.inc "")

# Both drivers include their options as "Options.inc".
foreach(driver ELF MachO)
  file(MAKE_DIRECTORY ${CMAKE_CURRENT_BINARY_DIR}/${driver})
  set(LLVM_TARGET_DEFINITIONS ${LLD}/${driver}/Options.td)
  tablegen(LLVM ${driver}/Options.inc -gen-opt-parser-defs)
  add_public_tablegen_target(MaligatorLd${driver}Options)
endforeach()

include_directories(
  ${CMAKE_CURRENT_BINARY_DIR}/include ${LLD} ${LLD}/include ${LLD}/../libunwind/include)
add_llvm_executable(maligator-ld PARTIAL_SOURCES_INTENDED
  main.cpp machine-code-only.cpp compressed-sections.cpp ${common} ${elf} ${macho}
  ${LLVM_MAIN_SRC_DIR}/lib/Transforms/Utils/CodeLayout.cpp
  DEPENDS intrinsics_gen MaligatorLdELFOptions MaligatorLdMachOOptions)
set_source_files_properties(${elf} PROPERTIES INCLUDE_DIRECTORIES
  "${CMAKE_CURRENT_BINARY_DIR}/ELF;${LLD}/ELF")
set_source_files_properties(${macho} PROPERTIES INCLUDE_DIRECTORIES
  "${CMAKE_CURRENT_BINARY_DIR}/MachO;${LLD}/MachO")
