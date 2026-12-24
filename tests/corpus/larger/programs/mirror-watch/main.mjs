import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { tmpdir } from "node:os";
import { watch } from "chokidar";

function visible(name) {
  return !name.startsWith(".") && !name.endsWith(".tmp");
}

async function filesUnder(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const result = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, "en"))) {
    if (!visible(entry.name)) continue;
    const full = join(directory, entry.name);
    if (entry.isDirectory()) result.push(...await filesUnder(full));
    else if (entry.isFile()) result.push(full);
  }
  return result;
}

class Mirror extends EventEmitter {
  #source;
  #destination;
  #watcher;
  #pending = Promise.resolve();
  #limit;

  constructor(source, destination, limit) {
    super();
    this.#source = source;
    this.#destination = destination;
    this.#limit = limit;
  }

  async start() {
    await mkdir(this.#destination, { recursive: true });
    const files = await filesUnder(this.#source);
    for (const file of files) await this.#apply("initial", file);

    this.#watcher = watch(this.#source, {
      ignoreInitial: true,
      atomic: false,
      awaitWriteFinish: { stabilityThreshold: 80, pollInterval: 20 },
      followSymlinks: false,
      ignored: (file) => relative(this.#source, file).split(sep).some((name) => !visible(name)),
    });
    this.#watcher.on("all", (event, file) => {
      if (!["add", "change", "unlink"].includes(event)) return;
      this.#pending = this.#pending
        .then(() => this.#apply(event, file))
        .catch((error) => { this.emit("error", error); });
    });
    this.#watcher.on("error", (error) => this.emit("error", error));
    await once(this.#watcher, "ready");
  }

  async #apply(event, file) {
    const short = relative(this.#source, file);
    if (!short || isAbsolute(short) || short.split(sep)[0] === "..") {
      throw new Error("file must be inside source folder");
    }
    const target = join(this.#destination, short);
    if (event === "unlink") {
      await rm(target, { force: true });
      this.emit("activity", "removed", short);
      return;
    }
    const properties = await stat(file);
    if (!properties.isFile()) return;
    if (properties.size > this.#limit) {
      this.emit("activity", "skipped", short, "file too large");
      return;
    }
    await mkdir(dirname(target), { recursive: true });
    await copyFile(file, target);
    this.emit("activity", event === "change" ? "updated" : "copied", short);
  }

  async close() {
    await this.#watcher?.close();
    await this.#pending;
  }
}

async function expectActivity(mirror, action, change, file, reason) {
  const pending = once(mirror, "activity");
  await action();
  const expected = reason ? [change, file, reason] : [change, file];
  assert.deepEqual(await pending, expected);
}

async function inspect(target, name, expected) {
  const actual = await readFile(join(target, name), "utf8");
  assert.equal(actual, expected);
  console.log("replica", basename(name), actual.trim());
}

async function absent(target, name) {
  await assert.rejects(stat(join(target, name)), { code: "ENOENT" });
  console.log("missing from replica", basename(name));
}

const root = await mkdtemp(join(tmpdir(), "desk-mirror-"));
const source = join(root, "editing");
const target = join(root, "backup");
const mirror = new Mirror(source, target, 64);
mirror.on("activity", (change, file, ...details) => console.log(change, basename(file), ...details));
try {
  await mkdir(join(source, "shared"), { recursive: true });
  await writeFile(join(source, ".draft"), "private");
  await writeFile(join(source, "scratch.tmp"), "temporary");
  await writeFile(join(source, "plan.txt"), "Go east\n");
  await writeFile(join(source, "shared", "key.txt"), "north gate\n");
  await mirror.start();

  await inspect(target, "plan.txt", "Go east\n");
  await inspect(target, "shared/key.txt", "north gate\n");
  await absent(target, ".draft");
  await absent(target, "scratch.tmp");

  await expectActivity(mirror,
    () => writeFile(join(source, "shared", "labels.txt"), "blue shelf\n"),
    "copied", "shared/labels.txt");
  await inspect(target, "shared/labels.txt", "blue shelf\n");
  await expectActivity(mirror,
    () => writeFile(join(source, "plan.txt"), "Go around the gate\n"),
    "updated", "plan.txt");
  await inspect(target, "plan.txt", "Go around the gate\n");
  await expectActivity(mirror,
    () => writeFile(join(source, "plan.txt"), "oversized ".repeat(20)),
    "skipped", "plan.txt", "file too large");
  await inspect(target, "plan.txt", "Go around the gate\n");
  await expectActivity(mirror,
    () => rm(join(source, "shared", "key.txt")),
    "removed", "shared/key.txt");
  await absent(target, "shared/key.txt");
  await expectActivity(mirror,
    () => writeFile(join(source, "plan.txt"), "Go west\n"),
    "updated", "plan.txt");
  await inspect(target, "plan.txt", "Go west\n");
  const remaining = (await filesUnder(target)).map((file) => relative(target, file));
  assert.deepEqual(remaining, ["plan.txt", "shared/labels.txt"]);
  console.log("tracked files", remaining.map((file) => basename(file)).join(","));
  await inspect(target, "plan.txt", "Go west\n");
  await inspect(target, "shared/labels.txt", "blue shelf\n");
} finally {
  await mirror.close();
  await rm(root, { force: true, recursive: true });
}
console.log("watcher closed");
