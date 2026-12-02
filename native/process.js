'use strict';

const fs = require('node:fs');
const path = require('node:path');

function processStart(pid, procRoot = '/proc') {
  const stat = fs.readFileSync(path.join(procRoot, `${pid}`, 'stat'), 'utf8');
  const fields = stat.slice(stat.lastIndexOf(') ') + 2).trim().split(/\s+/);
  if (!fields[19]) throw new Error('Missing process start time.');
  return fields[19];
}

module.exports = { processStart };
