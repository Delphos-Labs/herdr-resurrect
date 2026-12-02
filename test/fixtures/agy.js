'use strict';

const fs = require('node:fs');
const path = require('node:path');

process.title = 'agy';
fs.writeFileSync(path.join(process.env.AGY_TEST_READY, process.argv[2]), `${process.pid}`);
setInterval(() => {}, 1000);
