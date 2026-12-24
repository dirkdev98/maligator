import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import PQueue from "p-queue";

class ThumbnailQueue {
  #queue;
  #active = new Map();
  #trace;
  #totals = { completed: 0, rejected: 0, cancelled: 0 };

  constructor({ concurrency, trace }) {
    this.#queue = new PQueue({ concurrency, autoStart: false });
    this.#trace = trace;
  }

  enqueue(name, request, priority = 0) {
    if (this.#active.has(name)) throw new Error("job names must be unique");
    const controller = new AbortController();
    const completion = this.#queue.add(async ({ signal }) => {
      this.#trace("started", name);
      return this.#run(request, signal);
    }, { id: name, priority, signal: controller.signal }).then(
      (result) => {
        if (result.error) {
          this.#totals.rejected++;
          throw new Error(result.error);
        }
        this.#totals.completed++;
        return result;
      },
      (error) => {
        if (controller.signal.aborted) this.#totals.cancelled++;
        else this.#totals.rejected++;
        throw error;
      },
    ).finally(() => {
      this.#active.delete(name);
    });
    this.#active.set(name, controller);
    this.#trace("queued", name);
    return completion;
  }

  #run(request, signal) {
    return new Promise((resolve, reject) => {
      const worker = new Worker(new URL("./worker.mjs", import.meta.url), { workerData: request });
      let result;
      const stop = () => { void worker.terminate(); };
      signal.addEventListener("abort", stop, { once: true });
      worker.on("message", (value) => { result = value; });
      worker.once("error", reject);
      worker.once("exit", (code) => {
        signal.removeEventListener("abort", stop);
        if (code !== 0 || !result) {
          reject(new Error("worker did not produce a result"));
        } else {
          resolve(result);
        }
      });
    });
  }

  cancel(name) {
    const controller = this.#active.get(name);
    if (!controller) return false;
    controller.abort(new Error("cancelled by operator"));
    this.#trace("cancelled", name);
    return true;
  }

  start() {
    this.#queue.start();
  }

  pauseAfterCurrent() {
    this.#queue.pause();
    return this.#queue.onPendingZero();
  }

  async drain() {
    await this.#queue.onIdle();
    return { ...this.#totals };
  }

  get waiting() {
    return this.#queue.size;
  }
}

function inspect(name, outcome) {
  if (outcome.status === "rejected") {
    console.log("rejected", name, outcome.reason.message);
    return;
  }
  console.log("completed", name, outcome.value.outputs
    .map(({ width, height }) => `${width}x${height}`).join(","));
}

const starts = [];
const thumbs = new ThumbnailQueue({
  concurrency: 2,
  trace(event, name) {
    if (event === "started") starts.push(name);
    console.log(event, name);
  },
});
const requests = {
  park: { image: "park", width: 1200, height: 800, sizes: [200, 400, 400] },
  tower: { image: "tower", width: 300, height: 900, sizes: [120, 600] },
  broken: { image: "broken", width: 0, height: 600, sizes: [100] },
  abandoned: { image: "abandoned", width: 400, height: 300, sizes: [80] },
  stamp: { image: "stamp", width: 32, height: 32, sizes: [50, 100] },
};
const jobs = [
  ["park", 5],
  ["tower", 9],
  ["broken", 2],
  ["abandoned", 1],
];
const initial = jobs.map(([name, priority]) => thumbs.enqueue(name, requests[name], priority));
const firstOutcomes = Promise.allSettled(initial);
assert.throws(() => thumbs.enqueue("tower", requests.tower), /unique/);
console.log("duplicate refused");
assert.equal(thumbs.cancel("abandoned"), true);
assert.equal(thumbs.cancel("unknown"), false);
console.log("absent job ignored");
thumbs.start();
assert.deepEqual(starts, ["tower", "park"]);
await thumbs.pauseAfterCurrent();
assert.deepEqual(starts, ["tower", "park"]);
assert.equal(thumbs.waiting, 1);
console.log("paused with", thumbs.waiting, "waiting");
const stamp = Promise.allSettled([thumbs.enqueue("stamp", requests.stamp, 4)]);
thumbs.start();
const outcomes = await firstOutcomes;
const [stampOutcome] = await stamp;
assert.deepEqual(starts, ["tower", "park", "stamp", "broken"]);
assert.deepEqual(outcomes[0].value.outputs, [{ width: 200, height: 133 }, { width: 400, height: 267 }]);
assert.deepEqual(outcomes[1].value.outputs, [{ width: 40, height: 120 }, { width: 200, height: 600 }]);
assert.equal(outcomes[2].reason.message, "invalid image dimensions or sizes");
assert.equal(outcomes[3].reason.message, "cancelled by operator");
assert.deepEqual(stampOutcome.value.outputs, [{ width: 32, height: 32 }]);
for (const [index, [name]] of jobs.entries()) inspect(name, outcomes[index]);
inspect("stamp", stampOutcome);
const totals = await thumbs.drain();
assert.deepEqual(totals, { completed: 3, rejected: 1, cancelled: 1 });
console.log("queue drained", JSON.stringify(totals));
console.log("jobs started", starts.join(","));
