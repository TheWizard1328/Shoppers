#!/usr/bin/env node
// Guards for the Dec 30 2026 reports:
//  1. a soft start time (no window END) must not act as an absolute band
//  2. a partial optimization commit must retry silently, never one WS per stop
import fs from 'node:fs';
const rules = fs.readFileSync('base44/functions/rxServerRouteOptimizer/routeRules.js', 'utf8');
const coord = fs.readFileSync('src/components/utils/routeOptimizationCoordinator.jsx', 'utf8');
let pass = 0; const fails = [];
const ok = (n, c) => { c ? pass++ : fails.push(n); };

// 1. soft bands
ok('a half-hour soft band exists', /const SOFT_BAND_MINUTES = 30;/.test(rules));
ok('soft means a start with no end', /const soft = toMin\(endOf\(s\)\) === null;/.test(rules));
ok('soft stops are quantized', /const key = soft \? Math\.floor\(m \/ SOFT_BAND_MINUTES\) \* SOFT_BAND_MINUTES : m;/.test(rules));
ok('hard windows keep their exact band', /: m;\s*\n\s*return String\(key\);/.test(rules));
ok('the reason is documented', /trying to optimize two stops that have a delivery start time for 13:30/.test(rules));

// 2. silent retry
const retryBlock = coord.slice(coord.indexOf('let _remaining = Array.isArray'), coord.indexOf('let _remaining = Array.isArray') + 2200);
ok('the retry builds a batch', /const _retryBatch = _remaining\.map/.test(retryBlock));
ok('the retry goes through the silent bulk', /bulkUpdateDeliveries', \{ updates: _retryBatch, silent: true \}/.test(retryBlock));
ok('per-record write is only the last resort', /last resort per-record write/.test(retryBlock));
ok('the owner report is documented', /sent out websockets for each stop individually/.test(coord));

console.log(`${pass}/${pass + fails.length} assertions pass`);
if (fails.length) { console.log('FAILED:'); fails.forEach((f) => console.log(' -', f)); }
process.exit(fails.length ? 1 : 0);
