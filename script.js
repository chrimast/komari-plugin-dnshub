"use strict";

const dnshub = require("./dnshub/index");

function load() { return dnshub.load(); }
function unload() { return dnshub.unload(); }
