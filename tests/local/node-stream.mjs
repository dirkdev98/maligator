import { EventEmitter } from "node:events";
import Stream, {
	Duplex,
	PassThrough,
	Readable,
	Stream as NamedStream,
	Transform,
	Writable,
	finished,
	pipeline,
	promises as streamPromises,
} from "node:stream";
import streamPromisesDefault, {
	finished as finishedPromise,
	pipeline as pipelinePromise,
} from "node:stream/promises";
import { inherits } from "node:util";

let passed = 0;
let total = 0;

function check(condition, name) {
	total++;
	if (condition) passed++;
	else console.log("FAIL: " + name);
}

function onEvent(stream, event) {
	return new Promise((resolve) => stream.once(event, resolve));
}

async function main() {
	for (const chunk of [null, undefined]) {
		const writes = [];
		const writable = new Writable({
			write(value, encoding, done) {
				writes.push(value.toString());
				done();
			},
		});
		writable.write("body");
		await new Promise((resolve, reject) => {
			writable.on("error", reject);
			writable.end(chunk, undefined, resolve);
		});
		check(
			writes.join() === "body" && writable.writableFinished,
			"nullish end finishes without an extra chunk",
		);
	}
	check(Stream === NamedStream && typeof Stream === "function", "default legacy Stream");
	check(
		Stream.Stream === Stream &&
			Stream.Readable === Readable &&
			Stream.Writable === Writable &&
			Stream.Duplex === Duplex &&
			Stream.Transform === Transform,
		"constructor properties",
	);
	check(
		Stream() instanceof Stream &&
			Readable() instanceof Readable &&
			Writable() instanceof Writable &&
			Duplex() instanceof Duplex &&
			Transform() instanceof Transform,
		"constructors callable without new",
	);
	const emitterBacked = new Readable();
	let emitterSemantics = 0;
	emitterBacked.once("native-event", () => {
		emitterSemantics++;
	});
	emitterBacked.emit("native-event");
	emitterBacked.emit("native-event");
	check(
		emitterSemantics === 1 && emitterBacked.listenerCount("native-event") === 0,
		"EventEmitter semantics",
	);
	check(emitterBacked instanceof EventEmitter, "shared EventEmitter identity");

	function SendStyle() {
		Stream.call(this);
		this.statusCode = 200;
	}
	inherits(SendStyle, Stream);
	const send = new SendStyle();
	let sent = false;
	send.on("send", () => {
		sent = true;
	});
	send.emit("send");
	check(
		sent && send.statusCode === 200 && send instanceof Stream,
		"send-style Stream.call",
	);
	send.extra = "extensible";
	check(send.extra === "extensible", "ordinary extensible properties");

	const readable = new Readable({ encoding: "utf8", read() {} });
	check(
		readable.readable === true &&
			readable.destroyed === false &&
			readable._readableState.encoding === "utf8" &&
			readable._readableState.decoder.encoding === "utf8",
		"readable state and decoder",
	);
	readable.setEncoding("latin1");
	check(
		readable._readableState.encoding === "latin1" &&
			readable._readableState.decoder.encoding === "latin1",
		"setEncoding state",
	);
	const flowing = [];
	readable.push("queued");
	readable.on("data", (chunk) => {
		flowing.push(chunk);
		if (chunk === "first") readable.pause();
	});
	check(flowing.length === 0, "initial flow waits for a tick");
	await new Promise((resolve) => process.nextTick(resolve));
	check(
		flowing.join(",") === "queued" && !readable.isPaused(),
		"data listener starts flow",
	);
	readable.push("first");
	readable.push("held");
	check(flowing.join(",") === "queued,first" && readable.isPaused(), "pause queues data");
	readable.resume();
	readable.push(null);
	await new Promise((resolve) => setImmediate(resolve));
	let lateEnd = false;
	readable.on("end", () => {
		lateEnd = true;
	});
	check(
		flowing.join(",") === "queued,first,held" &&
			readable.readableEnded &&
			!readable.readable,
		"resume drains and ends",
	);
	check(lateEnd === false, "end emitted once while flowing");

	const reentrant = new Readable({ read() {} });
	const reentrantChunks = [];
	reentrant.on("data", (chunk) => {
		reentrantChunks.push(chunk);
		if (String(chunk) === "first") {
			reentrant.pause();
			reentrant.push("second");
		}
	});
	reentrant.push("first");
	await new Promise((resolve) => process.nextTick(resolve));
	check(reentrantChunks.join(",") === "first", "reentrant push remains paused");
	reentrant.resume();
	await new Promise((resolve) => process.nextTick(resolve));
	check(
		reentrantChunks.join(",") === "first,second",
		"reentrant push survives queue drain",
	);

	const source = new Readable({ read() {} });
	const destination = new Writable();
	const piped = [];
	let pipeEvents = 0;
	let unpipeEvents = 0;
	destination.on("pipe", () => pipeEvents++);
	destination.on("unpipe", () => unpipeEvents++);
	destination.write = function (chunk) {
		piped.push(chunk);
		return false;
	};
	check(
		source.pipe(destination) === destination && pipeEvents === 1,
		"pipe return and event",
	);
	source.push("a");
	source.push("b");
	await new Promise((resolve) => process.nextTick(resolve));
	check(piped.join(",") === "a" && source.isPaused(), "write false pauses source");
	destination.emit("drain");
	await new Promise((resolve) => process.nextTick(resolve));
	check(piped.join(",") === "a,b", "drain resumes queued data");
	source.unpipe(destination);
	source.push("c");
	check(piped.join(",") === "a,b" && unpipeEvents === 1, "unpipe stops writes");
	destination.emit("drain");
	check(source.isPaused(), "stale drain does not resume unpiped source");

	const endingSource = new Readable({ read() {} });
	const endingDestination = new Writable();
	let pipeFinished = false;
	endingDestination._write = (chunk, encoding, done) => done();
	endingDestination.on("finish", () => {
		pipeFinished = true;
	});
	const pipeFinish = onEvent(endingDestination, "finish");
	endingSource.pipe(endingDestination);
	endingSource.push("last");
	endingSource.push(null);
	await pipeFinish;
	check(pipeFinished && endingDestination.writableFinished, "pipe ends destination");

	function MemoryWritable() {
		Writable.call(this);
		this.chunks = [];
	}
	inherits(MemoryWritable, Writable);
	MemoryWritable.prototype._write = function (chunk, encoding, done) {
		this.chunks.push(chunk + ":" + encoding);
		done();
	};
	const writable = new MemoryWritable();
	const writableOrder = [];
	writable.on("finish", () => writableOrder.push("finish"));
	const writableFinish = onEvent(writable, "finish");
	check(writable.write("x", () => writableOrder.push("write")) === true, "write return");
	writable.end("y", () => writableOrder.push("end"));
	check(writableOrder.length === 0, "write and end callbacks are deferred");
	await writableFinish;
	check(
		writable.chunks.join(",") === "x:buffer,y:buffer" &&
			writableOrder.join(",") === "write,end,finish" &&
			writable.writableEnded &&
			writable.writableFinished &&
			!writable.writable,
		"writable callbacks and finish",
	);

	function IconvStyle(options) {
		Transform.call(this, options);
		this.calls = [];
	}
	inherits(IconvStyle, Transform);
	IconvStyle.prototype._transform = function (chunk, encoding, done) {
		this.calls.push(chunk + ":" + encoding);
		done(null, chunk + "!");
	};
	IconvStyle.prototype._flush = function (done) {
		done(null, "flush");
	};
	const transform = new IconvStyle({ objectMode: true });
	const transformed = [];
	const transformOrder = [];
	transform.on("data", (chunk) => transformed.push(chunk));
	transform.on("end", () => transformOrder.push("end"));
	transform.on("finish", () => transformOrder.push("finish"));
	const transformFinish = onEvent(transform, "finish");
	transform.write("one", () => transformOrder.push("write"));
	transform.end("two", "latin1", () => transformOrder.push("end-callback"));
	check(
		transformed.join(",") === "one!,two!,flush" && transformOrder.length === 0,
		"synchronous transform output precedes deferred write and end callbacks",
	);
	await transformFinish;
	check(
		transform.calls.join(",") === "one:null,two:latin1" &&
			transformed.join(",") === "one!,two!,flush",
		"iconv-style inherited transform",
	);
	check(
		transformOrder.join(",") === "write,end,end-callback,finish" &&
			transform.readableEnded &&
			transform.writableFinished,
		"transform flush and lifecycle",
	);

	const deferred = new Transform();
	const deferredOutput = [];
	const deferredCallbacks = [];
	let completeFirst;
	deferred._transform = (chunk, encoding, done) => {
		if (chunk.toString() === "a") completeFirst = done;
		else done(null, chunk);
	};
	deferred.on("data", (chunk) => deferredOutput.push(chunk));
	deferred.write("a", () => deferredCallbacks.push("a"));
	const lastWrite = new Promise((resolve) => {
		deferred.write("b", () => {
			deferredCallbacks.push("b");
			resolve();
		});
	});
	check(deferredOutput.length === 0, "transform serializes pending writes");
	completeFirst(null, "a");
	await lastWrite;
	check(
		deferredOutput.join(",") === "a,b" && deferredCallbacks.join(",") === "a,b",
		"native transform callback retains queue",
	);

	const failed = new Transform();
	const failure = new Error("transform failure");
	const failureOrder = [];
	let callbackError;
	failed._transform = (chunk, encoding, done) => done(failure);
	failed.on("error", (error) => failureOrder.push(error === failure ? "error" : "wrong"));
	failed.on("close", () => failureOrder.push("close"));
	const failedClose = onEvent(failed, "close");
	failed.write("bad", (error) => {
		callbackError = error;
		failureOrder.push("callback");
	});
	check(failureOrder.length === 0, "transform errors are deferred");
	await failedClose;
	failed.destroy(failure);
	check(
		callbackError === failure &&
			failureOrder.join(",") === "callback,error,close" &&
			failed.destroyed &&
			failed.listenerCount("error") === 1,
		"transform error and idempotent destroy listener retention",
	);

	const optionTransform = new Transform({
		objectMode: true,
		transform(chunk, encoding, done) {
			done(null, chunk + "-option");
		},
		flush(done) {
			done(null, "option-flush");
		},
	});
	const optionOutput = [];
	optionTransform.on("data", (chunk) => optionOutput.push(chunk));
	const optionEnd = onEvent(optionTransform, "end");
	optionTransform.end("value");
	await optionEnd;
	check(
		optionOutput.join(",") === "value-option,option-flush",
		"constructor transform and flush options",
	);

	const duplex = new Duplex({ read() {} });
	const duplexData = [];
	duplex.on("data", (chunk) => duplexData.push(chunk));
	const duplexFinish = onEvent(duplex, "finish");
	duplex.push("read");
	duplex.end();
	await duplexFinish;
	check(
		duplexData.join(",") === "read" && duplex.writableFinished && duplex.readable,
		"duplex combines independent sides",
	);

	const pulled = [];
	const pullSizes = [];
	let pullValue = 0;
	const customReadable = new Readable({
		highWaterMark: 2,
		read(size) {
			pullSizes.push(size);
			pullValue++;
			Promise.resolve().then(() => {
				this.push(pullValue <= 3 ? String(pullValue) : null);
			});
		},
	});
	customReadable.on("data", (chunk) => pulled.push(chunk.toString()));
	await new Promise((resolve) => customReadable.on("end", resolve));
	check(
		pulled.join() === "1,2,3" &&
			pullSizes.join() === "2,2,2,2" &&
			customReadable.readableEnded,
		"custom readable schedules one bounded pull at a time",
	);

	const backpressured = new Writable({ highWaterMark: 2 });
	const backpressureOrder = [];
	let releaseBackpressure;
	backpressured._write = (chunk, encoding, done) => {
		releaseBackpressure = done;
	};
	backpressured.on("drain", () => backpressureOrder.push("drain"));
	check(
		backpressured.write("ab", () => backpressureOrder.push("callback")) === false &&
			backpressured.writableLength === 2,
		"finite highWaterMark return and buffered length",
	);
	releaseBackpressure();
	check(
		backpressureOrder.join(",") === "drain,callback" &&
			backpressured.writableLength === 0,
		"buffer drain transition",
	);

	let decodedChunk;
	let decodedEncoding;
	const decodedWritable = new Writable({
		write(chunk, encoding, done) {
			decodedChunk = chunk;
			decodedEncoding = encoding;
			done();
		},
	});
	const decodedFinish = onEvent(decodedWritable, "finish");
	decodedWritable.end("€");
	await decodedFinish;
	check(
		Buffer.isBuffer(decodedChunk) &&
			decodedChunk.toString() === "€" &&
			decodedChunk.length === 3 &&
			decodedEncoding === "buffer" &&
			decodedWritable._writableState.decodeStrings,
		"writable decodes strings to buffers by default",
	);

	let undecodedChunk;
	let undecodedEncoding;
	const undecodedWritable = new Writable({
		decodeStrings: false,
		write(chunk, encoding, done) {
			undecodedChunk = chunk;
			undecodedEncoding = encoding;
			done();
		},
	});
	const undecodedFinish = onEvent(undecodedWritable, "finish");
	undecodedWritable.end("text", "utf8");
	await undecodedFinish;
	check(
		undecodedChunk === "text" &&
			undecodedEncoding === "utf8" &&
			!undecodedWritable._writableState.decodeStrings,
		"writable preserves strings when decodeStrings is false",
	);

	let finalDone;
	let finalFinished = false;
	const finalWritable = new Writable({
		write(chunk, encoding, done) {
			done();
		},
		final(done) {
			finalDone = done;
		},
	});
	finalWritable.on("finish", () => {
		finalFinished = true;
	});
	const finalFinish = onEvent(finalWritable, "finish");
	finalWritable.end("value");
	check(
		typeof finalDone === "function" && !finalFinished,
		"end starts final and waits for its callback",
	);
	finalDone();
	await finalFinish;
	check(finalFinished, "writable final callback completes finish");

	const multiSource = new Readable({ read() {} });
	const firstDestination = new Writable();
	const secondDestination = new Writable();
	const firstChunks = [];
	const secondChunks = [];
	firstDestination.write = (chunk) => {
		firstChunks.push(chunk);
		return false;
	};
	secondDestination.write = (chunk) => {
		secondChunks.push(chunk);
		return false;
	};
	multiSource.pipe(firstDestination);
	multiSource.pipe(secondDestination);
	multiSource.push("one");
	multiSource.push("two");
	await new Promise((resolve) => process.nextTick(resolve));
	firstDestination.emit("drain");
	check(
		firstChunks.join(",") === "one" &&
			secondChunks.join(",") === "one" &&
			multiSource.isPaused(),
		"first destination drain waits for all blocked pipes",
	);
	secondDestination.emit("drain");
	await new Promise((resolve) => process.nextTick(resolve));
	check(
		firstChunks.join(",") === "one,two" && secondChunks.join(",") === "one,two",
		"last destination drain resumes source",
	);
	multiSource.unpipe(firstDestination);
	multiSource.unpipe(secondDestination);
	check(
		multiSource.isPaused() &&
			firstDestination.listenerCount("drain") === 0 &&
			secondDestination.listenerCount("drain") === 0,
		"unpipe detaches pending drain listeners and stops flow",
	);
	multiSource.push("buffered-after-unpipe");
	check(
		firstChunks.length === 2 &&
			secondChunks.length === 2 &&
			multiSource.readableLength === Buffer.byteLength("buffered-after-unpipe"),
		"unpipe buffers subsequent chunks",
	);

	const queuedFailure = new Transform();
	const queuedError = new Error("queued failure");
	const queuedErrors = [];
	let failQueued;
	queuedFailure._transform = (chunk, encoding, done) => {
		if (chunk.toString() === "first") failQueued = done;
		else done(null, chunk);
	};
	queuedFailure.on("error", () => {});
	const queuedClose = onEvent(queuedFailure, "close");
	queuedFailure.write("first", (error) => queuedErrors.push(["first", error]));
	queuedFailure.write("second", (error) => queuedErrors.push(["second", error]));
	queuedFailure.end((error) => queuedErrors.push(["end", error]));
	failQueued(queuedError);
	await queuedClose;
	check(
		queuedErrors.length === 3 &&
			queuedErrors.every((entry) => entry[1] === queuedError) &&
			queuedErrors.map((entry) => entry[0]).join(",") === "first,second,end",
		"queued write and end callbacks receive transform error",
	);

	const flushFailure = new Transform();
	const flushError = new Error("flush failure");
	let finishFlush;
	let flushCallbackError;
	flushFailure._transform = (chunk, encoding, done) => done(null, chunk);
	flushFailure._flush = (done) => {
		finishFlush = done;
	};
	flushFailure.on("error", () => {});
	const flushClose = onEvent(flushFailure, "close");
	flushFailure.end("value", (error) => {
		flushCallbackError = error;
	});
	finishFlush(flushError);
	await flushClose;
	check(
		flushCallbackError === flushError && flushFailure.destroyed,
		"end callback receives asynchronous flush error",
	);

	const syncWriteFailure = new Writable();
	const syncWriteError = new Error("sync write throw");
	let syncWriteCallbackError;
	syncWriteFailure._write = () => {
		throw syncWriteError;
	};
	syncWriteFailure.on("error", () => {});
	const syncWriteClose = onEvent(syncWriteFailure, "close");
	syncWriteFailure.write("value", (error) => {
		syncWriteCallbackError = error;
	});
	await syncWriteClose;
	check(
		syncWriteCallbackError === syncWriteError && syncWriteFailure.destroyed,
		"synchronous _write throw fails and destroys",
	);

	const syncTransformFailure = new Transform();
	const syncTransformError = new Error("sync transform throw");
	let syncTransformCallbackError;
	syncTransformFailure._transform = () => {
		throw syncTransformError;
	};
	syncTransformFailure.on("error", () => {});
	const syncTransformClose = onEvent(syncTransformFailure, "close");
	syncTransformFailure.write("value", (error) => {
		syncTransformCallbackError = error;
	});
	await syncTransformClose;
	check(
		syncTransformCallbackError === syncTransformError && syncTransformFailure.destroyed,
		"synchronous _transform throw fails and destroys",
	);

	const syncFlushFailure = new Transform();
	const syncFlushError = new Error("sync flush throw");
	let syncFlushCallbackError;
	syncFlushFailure._transform = (chunk, encoding, done) => done();
	syncFlushFailure._flush = () => {
		throw syncFlushError;
	};
	syncFlushFailure.on("error", () => {});
	const syncFlushClose = onEvent(syncFlushFailure, "close");
	syncFlushFailure.end("value", (error) => {
		syncFlushCallbackError = error;
	});
	await syncFlushClose;
	check(
		syncFlushCallbackError === syncFlushError && syncFlushFailure.destroyed,
		"synchronous _flush throw fails and destroys",
	);

	const transactionalEnd = new Writable();
	let endThrow;
	try {
		transactionalEnd.end({ length: 1 });
	} catch (error) {
		endThrow = error;
	}
	check(
		endThrow instanceof TypeError &&
			!transactionalEnd.writableEnded &&
			!transactionalEnd._writableState.ended,
		"invalid end chunk does not mark ended",
	);

	check(
		Stream.promises === streamPromises &&
			streamPromises === streamPromisesDefault &&
			streamPromises.finished === finishedPromise &&
			streamPromises.pipeline === pipelinePromise &&
			finished.length === 3 &&
			pipeline.length === 0,
		"callback and promise stream module identity",
	);
	let invalidFinishedOptions;
	try {
		finished(new Writable(), false, () => {});
	} catch (error) {
		invalidFinishedOptions = error;
	}
	let missingPipelineCallback;
	try {
		pipeline(new Readable(), new Writable());
	} catch (error) {
		missingPipelineCallback = error;
	}
	let promiseValidationThrew = false;
	let invalidPipelinePromise;
	try {
		invalidPipelinePromise = pipelinePromise();
	} catch {
		promiseValidationThrew = true;
	}
	let invalidPipelineRejection;
	try {
		await invalidPipelinePromise;
	} catch (error) {
		invalidPipelineRejection = error;
	}
	check(
		invalidFinishedOptions instanceof TypeError &&
			missingPipelineCallback instanceof TypeError &&
			!promiseValidationThrew &&
			invalidPipelineRejection instanceof TypeError,
		"stream lifecycle APIs validate arguments at the Node boundary",
	);

	const watchedWritable = new Writable({
		write(chunk, encoding, done) {
			done();
		},
	});
	let finishedSync = true;
	let finishedCalled = 0;
	let finishedArgumentCount = -1;
	const cleanupFinished = finished(watchedWritable, function () {
		finishedCalled++;
		finishedArgumentCount = arguments.length;
		check(!finishedSync, "finished callback is deferred");
	});
	check(
		typeof cleanupFinished === "function" &&
			watchedWritable.listenerCount("finish") === 1 &&
			watchedWritable.listenerCount("error") === 1 &&
			watchedWritable.listenerCount("close") === 1,
		"finished registers lifecycle listeners and returns cleanup",
	);
	const watchedFinish = onEvent(watchedWritable, "finish");
	watchedWritable.end("watched");
	finishedSync = false;
	await watchedFinish;
	check(
		finishedCalled === 1 && finishedArgumentCount === 0,
		"finished reports successful writable completion once",
	);
	cleanupFinished();
	check(
		watchedWritable.listenerCount("finish") === 0 &&
			watchedWritable.listenerCount("error") === 0 &&
			watchedWritable.listenerCount("close") === 0,
		"finished cleanup removes retained listeners",
	);
	let alreadyFinishedSync = true;
	let alreadyFinishedDeferred = false;
	let cleanupAlreadyFinished;
	const alreadyFinished = new Promise((resolve) => {
		cleanupAlreadyFinished = finished(watchedWritable, () => {
			alreadyFinishedDeferred = !alreadyFinishedSync;
			resolve();
		});
	});
	alreadyFinishedSync = false;
	check(!alreadyFinishedDeferred, "already-finished callback starts deferred");
	await alreadyFinished;
	check(alreadyFinishedDeferred, "already-finished callback remains asynchronous");
	cleanupAlreadyFinished();

	const prematurelyClosed = new PassThrough();
	let prematureError;
	finished(prematurelyClosed, (error) => {
		prematureError = error;
	});
	const prematureClose = onEvent(prematurelyClosed, "close");
	prematurelyClosed.destroy();
	await prematureClose;
	check(
		prematureError instanceof Error &&
			prematureError.code === "ERR_STREAM_PREMATURE_CLOSE",
		"finished detects premature close",
	);

	const pipelineSource = new Readable({ read() {} });
	const pipelineTransform = new Transform({
		transform(chunk, encoding, done) {
			done(null, chunk.toString().toUpperCase());
		},
	});
	const pipelineChunks = [];
	const pipelineDestination = new Writable({
		write(chunk, encoding, done) {
			pipelineChunks.push(chunk.toString());
			done();
		},
	});
	let pipelineSync = true;
	let pipelineCallbackCount = 0;
	let pipelineArgumentCount = -1;
	let completePipeline;
	const pipelineDone = new Promise((resolve) => {
		completePipeline = resolve;
	});
	const pipelineReturn = pipeline(
		pipelineSource,
		pipelineTransform,
		pipelineDestination,
		function (error, value) {
			pipelineCallbackCount++;
			pipelineArgumentCount = arguments.length;
			check(
				!pipelineSync && error === undefined && value === undefined,
				"pipeline callback success values and timing",
			);
			completePipeline();
		},
	);
	check(pipelineReturn === pipelineDestination, "pipeline returns destination");
	pipelineSource.push("hello");
	pipelineSource.push(null);
	pipelineSync = false;
	await pipelineDone;
	check(
		pipelineChunks.join(",") === "HELLO" &&
			pipelineCallbackCount === 1 &&
			pipelineArgumentCount === 2,
		"pipeline composes streams and completes once",
	);

	const promiseSource = new Readable({ read() {} });
	const promiseChunks = [];
	const promiseDestination = new Writable({
		write(chunk, encoding, done) {
			promiseChunks.push(chunk.toString());
			done();
		},
	});
	const pipelineCompletion = pipelinePromise([promiseSource, promiseDestination]);
	promiseSource.push("promise");
	promiseSource.push(null);
	check(
		(await pipelineCompletion) === undefined && promiseChunks.join(",") === "promise",
		"promise pipeline supports array form",
	);

	const promiseFinishedWritable = new Writable({
		write(chunk, encoding, done) {
			done();
		},
	});
	const finishedCompletion = finishedPromise(promiseFinishedWritable);
	promiseFinishedWritable.end();
	check(
		(await finishedCompletion) === undefined,
		"promise finished resolves on completion",
	);

	const failureSource = new Readable({ read() {} });
	const failureTransform = new Transform({
		transform(chunk, encoding, done) {
			done(pipelineFailure);
		},
	});
	const failureDestination = new Writable({
		write(chunk, encoding, done) {
			done();
		},
	});
	const pipelineFailure = new Error("pipeline failure");
	let pipelineRejection;
	const failedPipeline = pipelinePromise(
		failureSource,
		failureTransform,
		failureDestination,
	);
	failureSource.push("fail");
	failureSource.push(null);
	try {
		await failedPipeline;
	} catch (error) {
		pipelineRejection = error;
	}
	check(
		pipelineRejection === pipelineFailure &&
			failureSource.destroyed &&
			failureTransform.destroyed &&
			failureDestination.destroyed,
		"promise pipeline forwards errors and destroys unfinished stages",
	);

	const writes = [];
	class PrototypeWritable extends Writable {
		_write(chunk, encoding, done) {
			writes.push("prototype:" + chunk);
			done();
		}
	}
	const swappedWritable = new PrototypeWritable({
		decodeStrings: false,
		write(chunk, encoding, done) {
			writes.push("option:" + chunk);
			done();
		},
	});
	swappedWritable.write("a");
	swappedWritable._write = (chunk, encoding, done) => {
		writes.push("replaced:" + chunk);
		done();
	};
	swappedWritable.write("b");
	delete swappedWritable._write;
	swappedWritable.write("c");
	check(
		writes.join() === "option:a,replaced:b,prototype:c",
		"each write calls the stream's current _write",
	);

	const reads = [];
	class PrototypeReadable extends Readable {
		_read() {
			reads.push("prototype");
			this.push(null);
		}
	}
	const swappedReadable = new PrototypeReadable({
		read() {
			reads.push("option");
			this._read = function () {
				reads.push("replaced");
				delete this._read;
				this.push("b");
			};
			this.push("a");
		},
	});
	const readChunks = [];
	swappedReadable.on("data", (chunk) => readChunks.push(String(chunk)));
	await onEvent(swappedReadable, "end");
	check(
		reads.join() === "option,replaced,prototype" && readChunks.join() === "a,b",
		"each read calls the stream's current _read",
	);

	const grownReadable = new Readable({ read() {} });
	const grownReadableState = grownReadable._readableState;
	const readableHighWaterMark = grownReadableState.highWaterMark;
	for (let i = 0; i < 8; i++) grownReadableState["extra" + i] = i;
	grownReadable.push("x");
	grownReadable.push("y");
	grownReadable.push(null);
	const grownChunks = [];
	grownReadable.on("data", (chunk) => grownChunks.push(String(chunk)));
	await onEvent(grownReadable, "end");
	check(
		grownChunks.join() === "x,y" &&
			grownReadableState.extra7 === 7 &&
			grownReadableState.length === 0 &&
			grownReadableState.highWaterMark === readableHighWaterMark,
		"a readable state keeps its fields after gaining own properties",
	);

	const grownWrites = [];
	const grownWritable = new Writable({
		decodeStrings: false,
		write(chunk, encoding, done) {
			grownWrites.push(chunk);
			done();
		},
	});
	const grownWritableState = grownWritable._writableState;
	const writableHighWaterMark = grownWritableState.highWaterMark;
	for (let i = 0; i < 8; i++) grownWritableState["extra" + i] = i;
	grownWritable.write("x");
	grownWritable.end("y");
	await onEvent(grownWritable, "finish");
	check(
		grownWrites.join() === "x,y" &&
			grownWritableState.extra7 === 7 &&
			grownWritableState.length === 0 &&
			grownWritableState.highWaterMark === writableHighWaterMark,
		"a writable state keeps its fields after gaining own properties",
	);

	console.log("RESULT " + passed + "/" + total);
}

main();
