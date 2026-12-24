import { readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import type { EmbeddedAsset } from "../../src/assets.ts";
import {
	hostImportSlot,
	NODE_HOST_MODULES,
	PLATFORM_HOST_MODULES,
	PROCESS_HOST_MODULE,
	WORKERS_HOST_MODULE,
} from "../../src/compiler/node-host.ts";

type EmbeddedRoots = Readonly<Record<string, Pick<EmbeddedAsset, "kind" | "name">>>;

const HOST_MODULES = [
	PROCESS_HOST_MODULE,
	...NODE_HOST_MODULES,
	WORKERS_HOST_MODULE,
	...PLATFORM_HOST_MODULES,
];

/** The runtime function behind an installer row, which names the module's roots. */
function hostInstaller(installer: string): string {
	return `mal_host_install_${installer === WORKERS_HOST_MODULE.installer ? "maligator_internal_workers" : installer}`;
}

/** The entries of the runtime's intrinsic enum, each behind the feature it requires. */
function intrinsicRoots(): Array<string> {
	const header = readFileSync("runtime/src/intrinsics.h", "utf8");
	const enumeration = header
		.split("typedef enum MalIntrinsic {")[1]
		?.split("} MalIntrinsic;")[0];
	if (enumeration === undefined) throw new Error("Missing intrinsic enum");
	return enumeration.split("\n").flatMap((line) => {
		const requires = /^\s*\/\* requires (MAL_\w+) \*\/$/.exec(line)?.[1];
		if (requires !== undefined) return [`#if ${requires}`];
		if (/^\s*\/\* end requires \*\/$/.test(line)) return ["#endif"];
		const name = /^\s*(MAL_INTRINSIC_\w+)(?:\s*=\s*[^,]+)?,/.exec(line)?.[1];
		return name === undefined || name === "MAL_INTRINSIC_COUNT"
			? []
			: [`{ "${name}", ${name} },`];
	});
}

/**
 * `inventory_host_roots`, which prints what the host modules the program selected bind to
 * the slots compiled imports read, and the handles of its embedded files. A handle has no
 * slot: the program's code asks for it with its declaration.
 */
function hostRoots(assets: EmbeddedRoots): string {
	const modules = HOST_MODULES.map(({ specifier, installer, named }) => {
		const slots = (specifier.startsWith("node:") ? ["default", ...named] : named)
			.toSorted()
			.map((name) => `{${JSON.stringify(name)}, ${hostImportSlot(specifier, name)}}`);
		return `{"${installer}", "${hostInstaller(installer)}", ${slots.length}, (const MalHostInstallSlot[]) {${slots.join(", ")}}},`;
	});
	const handles = Object.entries(assets).map(
		([root, { kind, name }]) =>
			`{"${root}", ${JSON.stringify(JSON.stringify({ kind, name }))}},`,
	);
	return `#include "mal_poc.h"
#include "mal_bridge.h"

extern const int32_t mal_poc_installer_count;
extern const MalPocInstaller *const mal_poc_installer_rows[];

static const struct { const char *row; const char *installer; i32 count; const MalHostInstallSlot *slots; } inventory_modules[] = {
${modules.join("\n")}
};

static const struct { const char *root; const char *declaration; } inventory_assets[] = {
${handles.join("\n")}
{nullptr, nullptr},
};

static bool inventory_selected(const char *name) {
    for (i32 row = 0; row < mal_poc_installer_count; row++) {
        if (strcmp(mal_poc_installer_rows[row]->name, name) == 0) return true;
    }
    return false;
}

static void inventory_host_roots(MalVm *vm, bool installed) {
    for (usize i = 0; i < countof(inventory_modules); i++) {
        if (!inventory_selected(inventory_modules[i].row)) continue;
        for (i32 j = 0; j < inventory_modules[i].count; j++) {
            const MalHostInstallSlot *slot = &inventory_modules[i].slots[j];
            printf("{\\"type\\":\\"root\\",\\"name\\":\\"%s:%s\\",\\"value\\":", inventory_modules[i].installer, slot->name);
            inventory_value(vm, vm->globals[slot->slot]);
            puts("}");
        }
    }
    for (usize i = 0; inventory_assets[i].root != nullptr; i++) {
        MalValue handle = mal_value_new_undefined();
        if (installed) {
            MalValue declaration = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) inventory_assets[i].declaration));
            handle = mal_poc_asset_handle(vm, 0, &declaration, 1);
            if (vm->completion.kind == MAL_COMPLETION_THROW) abort();
        }
        printf("{\\"type\\":\\"root\\",\\"name\\":\\"mal_host_install_maligator_assets:%s\\",\\"value\\":", inventory_assets[i].root);
        inventory_value(vm, handle);
        puts("}");
    }
}

`;
}

function substitute(source: string, marked: RegExp, replacement: string): string {
	if (source.match(new RegExp(marked, "gm"))?.length !== 1)
		throw new Error(`The inventory driver needs one place for ${marked}`);
	return source.replace(marked, () => replacement);
}

/**
 * Writes the C entry of an inventory program into `outDir`: the runtime's inventory
 * driver, given the intrinsics, host module slots and embedded files, by the name of
 * their root, that it lists.
 */
export function writePrimordialInventoryDriver(
	outDir: string,
	assets: EmbeddedRoots = {},
): string {
	let source = readFileSync("runtime/primordial_inventory_test_main.c", "utf8");
	source = substitute(source, /^ {4}MAL_INVENTORY_ROOTS$/m, intrinsicRoots().join("\n"));
	source = substitute(
		source,
		/^(?=static void inventory_snapshot\()/m,
		hostRoots(assets),
	);
	// The image of a pack lists its installers without the slots they fill.
	source = substitute(
		source,
		/^ {4}for \(i32 i = 0; i < vm->runtime_image->host_install_count; i\+\+\) \{\n[\s\S]*?^ {4}\}$/m,
		'    inventory_host_roots(vm, strcmp(phase, "host-installed") == 0);',
	);
	// A profiling product installs `globalThis.mal` from its own start, not from the image.
	source = substitute(
		source,
		/^(?= {4}inventory_snapshot\(&vm, "host-installed"\);$)/m,
		"#if MAL_PROFILE\n    mal_host_install_maligator(&vm, nullptr, 0, &launch);\n#endif\n",
	);
	const driver = path.join(outDir, "primordial-inventory.c");
	writeFileSync(driver, source);
	return driver;
}
