#include "builtin_intl.h"
#include "language_components.h"
#include "vm.h"

static void mal_intl_install_number_format_service(MalVm *vm) {
    mal_intl_install_number_format(vm);
    // BigInt formatting must avoid the mutable public format accessor.
    MalObject *prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_INTL_NUMBER_FORMAT_PROTOTYPE]);
    MalPropertyLookup format = mal_object_get_own(prototype, mal_intrinsic_string_key(vm, "format"));
    vm->intrinsics[MAL_INTRINSIC_INTL_NUMBER_FORMAT_GET_FORMAT] = format.desc.getter;
}

MAL_LANGUAGE_COMPONENT_UNIT(mal_host_install_intl_number_format, MAL_LANGUAGE_COMPONENT_INTL_NUMBER_FORMAT, mal_intl_install_number_format_service, &mal_intl_number_format_operations)
