"use strict";
const http2 = require("http2");
exports.connect = http2.connect;
exports.constants = require("node:http2").constants;
