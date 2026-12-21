import * as path from "node:path";
import { loadBuildConfig } from "../../build-config.ts";
import { elfSymbol } from "../../compiler/x64/elf.ts";
import { stripDefinitionTypes } from "../../definition-module.ts";
import { ffiExportSymbol, ffiModuleName } from "../../ffi/module-contract.ts";
import type { NativeFfi } from "../../ffi/native.ts";
import { readPackManifest } from "../pack.ts";
import type { RuntimePack } from "../pack.ts";
import { StandaloneRejection } from "./application.ts";
import {
	prepareStandaloneTemplate,
	readTemplateRecord,
	standaloneTemplateRoot,
} from "./template.ts";
import type { PrepareTemplateOptions } from "./template.ts";

export interface StandaloneFfi extends Pick<
	NativeFfi,
	"identity" | "modules" | "changedInput"
> {
	readonly template: string;
	readonly host: boolean;
}

/** Compiles the configured C bindings and links them into an installer-specific template. */
export async function prepareFfiTemplate(
	pack: RuntimePack,
	manifest: string,
	configFile: string,
	options: PrepareTemplateOptions,
) {
	const project = path.dirname(configFile);
	const config = loadBuildConfig(configFile, project);
	const { prepareNativeFfi } = await import("../../ffi/native.ts");
	const native = await prepareNativeFfi(
		config,
		project,
		path.resolve(import.meta.dirname, "../../../runtime"),
		manifest,
		stripDefinitionTypes,
		options.environment ?? process.env,
	);
	if (native === undefined) throw new Error(`${configFile} configures no FFI libraries`);
	const modules = Array.from(native.modules, ([id, binding]) => ({
		id,
		source: new TextDecoder().decode(binding.source),
		exports: binding.exports,
	}));
	const imports = modules.flatMap(({ id, exports: bindingNames }) =>
		bindingNames.map((_, index) => {
			const name = `_${ffiExportSymbol(ffiModuleName(id)!, index)}`;
			return pack.target === "aarch64-apple-darwin" ? name : elfSymbol(name);
		}),
	);
	const reached = new Map(modules.map(({ id, exports }) => [id, new Set(exports)]));
	return await native.link(reached, (inputs, args, host) => {
		if (args.length > 0)
			throw new StandaloneRejection(
				"FFI template preparation supports compiled sources and the pack's own libraries. Run maligator build with the FFI configuration when extra link arguments are required.",
			);
		return Promise.resolve(
			prepareStandaloneTemplate(pack, {
				...options,
				ffi: { host, modules, inputs, imports },
			}),
		);
	});
}

/** Reads the bindings compiled into the explicitly selected template. */
export function readStandaloneFfi(pack: string, id: string): StandaloneFfi {
	if (!/^[0-9a-f]{64}$/.test(id))
		throw new StandaloneRejection("--ffi-template requires the prepared FFI template ID");
	const { identity } = readPackManifest(pack);
	const record = readTemplateRecord(path.join(standaloneTemplateRoot(), identity, id));
	if (record?.id !== id || record.ffi === undefined || record.pack.identity !== identity)
		throw new StandaloneRejection(
			`no FFI template ${id} for runtime pack ${identity}; prepare one with node src/driver/standalone/prepare.ts --ffi-config`,
		);
	return {
		identity: id,
		template: id,
		host: record.ffi.host,
		modules: new Map(
			record.ffi.modules.map(({ id, source, exports: bindingNames }) => [
				id,
				{ source: new TextEncoder().encode(source), exports: bindingNames },
			]),
		),
		changedInput: () => undefined,
	};
}
