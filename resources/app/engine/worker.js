'use strict';
// Runs the repair engine in an Electron utility process so the UI never blocks.
const { analyze, repair, verify, undo, driveInfo } = require('./repair');
const { makeDispatcher } = require('./dispatch');

const port = process.parentPort;
const handle = makeDispatcher({ analyze, repair, verify, undo, driveInfo }, msg => port.postMessage(msg));
port.on('message', ({ data }) => { handle(data); });
