Start with [Run tasks in a pool](/guides/workers) for a complete example. See [Messages and transfers](/guides/workers/messages) for buffer ownership and [Cancel work and shut down](/guides/workers/cancellation) for lifecycle handling.

Task submissions can throw before admission: invalid task names or argument tuples (`TypeError`), a closed pool (`InvalidStateError`), saturation (`QueueFullError`), clone/transfer validation (`DataCloneError`), and an already-aborted signal's reason. Once admitted, execution and cancellation settle through the returned promise. A failed worker does not replay accepted work.

A running task must cooperate with cancellation. `close()` drains work; `terminate()` rejects outstanding work and waits for running tasks to settle and workers to be joined. Pool queue defaults differ from direct worker/channel message defaults; use the corresponding option type below.

Set `maxHeapBytes` on a direct `Worker` to limit its isolate heap. The limit covers
managed objects, heap-owned storage and private ArrayBuffer backing stores. Shared
backing stores, stacks and other native allocations are outside this limit. An
allocation can cross the limit before the worker reaches a garbage collection
safe point. If a full collection leaves the worker over its limit, it exits with
code 1 and reports an error with code `ERR_WORKER_OUT_OF_MEMORY` through the
`error` event and `closed`.
