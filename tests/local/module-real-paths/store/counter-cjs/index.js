let count = 0;
exports.next = () => ++count;
exports.filename = __filename;
exports.stack = new Error("probe").stack;
