import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { CommandProgress } from "../src/command-progress.ts";
import { ElfTables, SectionType } from "../src/compiler/elf.ts";
import { generateSite } from "./generate-site.ts";
import { prepareContainerDocumentation } from "./prepare-site-container.ts";
import { formatSiteFiles, SITE_META_FILE, updateSite } from "./site-data.ts";
import type { SiteMeta } from "./site-data.ts";
import { writeSiteDeployment } from "./site-deployment.ts";

const CONTAINER_CONTEXT = ".cache/site-container/current";
/** The section the driver links a program's embedded files into. */
const ASSET_SECTION = "mal_poc_assets";
/** What the x86-64 server measured, plus 5%. */
const LINUX_X64_SERVER_BYTE_LIMIT = 6_190_000;

const { values } = parseArgs({
	options: { container: { type: "boolean", default: false }, target: { type: "string" } },
});
const { container } = values;
const target = values.target ?? (container ? "x86_64-unknown-linux-gnu" : undefined);
if (container && !target!.includes("-linux-"))
	throw new Error(`The website container runs Linux, not ${target}`);

function build(): string {
	const environment = { ...process.env };
	if (container) environment.MALIGATOR_SITE_CONTAINER = "1";
	else delete environment.MALIGATOR_SITE_CONTAINER;
	return execFileSync(
		process.execPath,
		[
			path.resolve(import.meta.dirname, "../src/index.ts"),
			"build",
			"--production",
			"--config",
			"website/maligator.build.ts",
			...(target === undefined ? [] : ["--target", target]),
		],
		{ encoding: "utf8", env: environment, stdio: ["ignore", "pipe", "inherit"] },
	).trim();
}

/**
 * The bytes of a Linux server without the files it embeds. Section sizes rather than the
 * file's, whose padding moves with the embedded files, so that recording the size in a
 * page the server embeds doesn't change it.
 */
function measureServer(binary: string): number {
	const { sections } = new ElfTables(readFileSync(binary));
	if (!sections.some(({ name }) => name === ASSET_SECTION))
		throw new Error(`${binary} has no ${ASSET_SECTION} section`);
	return sections
		.filter(({ name, type }) => name !== ASSET_SECTION && type !== SectionType.nobits)
		.reduce((total, { size }) => total + size, 0);
}

/** Builds the server with its own size in the Overview page, and returns both. */
function buildMeasured(binaryPlatform: string): { binary: string; serverBytes: number } {
	const meta = JSON.parse(readFileSync(SITE_META_FILE, "utf8")) as SiteMeta;
	const binary = build();
	const serverBytes = measureServer(binary);
	if (meta.serverBytes === serverBytes && meta.binaryPlatform === binaryPlatform)
		return { binary, serverBytes };
	writeFileSync(
		SITE_META_FILE,
		JSON.stringify({ ...meta, serverBytes, binaryPlatform } satisfies SiteMeta),
	);
	formatSiteFiles([SITE_META_FILE]);
	updateSite();
	const rebuilt = build();
	if (measureServer(rebuilt) !== serverBytes)
		throw new Error("The size of the website server changed with the page that shows it");
	return { binary: rebuilt, serverBytes };
}

const progress = new CommandProgress("site-build");
progress.stage(1, 2, "generate the site");
writeSiteDeployment();
await generateSite();
if (container) await prepareContainerDocumentation();
progress.stagePassed(1, 2, "generate the site");
progress.stage(2, 2, "build the native server");
if (container) {
	const { binary, serverBytes } = buildMeasured(target!);
	if (target === "x86_64-unknown-linux-gnu" && serverBytes > LINUX_X64_SERVER_BYTE_LIMIT)
		throw new Error(
			`Linux website server is ${serverBytes} bytes. The budget is ${LINUX_X64_SERVER_BYTE_LIMIT} bytes.`,
		);
	mkdirSync(CONTAINER_CONTEXT, { recursive: true });
	copyFileSync(binary, `${CONTAINER_CONTEXT}/maligator-site`);
	copyFileSync("website/container.Dockerfile", `${CONTAINER_CONTEXT}/Dockerfile`);
	progress.stagePassed(2, 2, "build the native server", `${serverBytes} bytes of server`);
	progress.complete();
	console.log(`[site-container] Docker context: ${CONTAINER_CONTEXT}`);
	console.log(binary);
} else {
	const binary = build();
	progress.stagePassed(2, 2, "build the native server");
	progress.complete();
	console.log(binary);
}
