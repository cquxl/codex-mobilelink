#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const Module = require('module');

const runtimeFile = path.join(__dirname, '.runtime', 'decoded-server.js');
if (!fs.existsSync(runtimeFile)) {
  throw new Error(`Missing runtime source: ${runtimeFile}`);
}

// Evaluate the runtime as if it lived at the repository root.  The bridge
// resolves public/, .runtime/ and state paths relative to that root.
const source = fs.readFileSync(runtimeFile, 'utf8').replace(/^#![^\r\n]*(\r?\n)?/, '');
const script = new vm.Script(Module.wrap(source), { filename: __filename, displayErrors: true });
const compiled = script.runInThisContext();
compiled.call(module.exports, module.exports, require, module, __filename, __dirname);
