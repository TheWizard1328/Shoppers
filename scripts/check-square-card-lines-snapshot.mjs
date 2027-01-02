#!/usr/bin/env node
// OWNER (Jan 2 2027): "this is the type of line data that Square has for the
// Activity page on each card. Card Spends, Sales & Transfers. The Sales can also
// be opened to reveal multiple items with in each sometimes." + "yes that's what
// I need" to saving those lines per card.
import fs from 'node:fs';
const read = (p) => fs.readFileSync(p, 'utf8');
const entity = JSON.parse(read('base44/entities/SquareCardItemsSnapshot.jsonc').replace(/^\s*\/\/.*$/gm, ''));
const comp = read('src/components/square/SquareCardActivitySnapshot.jsx');
const page = read('src/pages/SquareBalancesShadow.jsx');
let fail = 0;
const ok = (c, l) => { console.log(`  ${c ? 'ok  ' : 'FAIL'} ${l}`); if (!c) fail++; };

const lines = entity.properties?.lines;
ok(!!lines && lines.type === 'array', 'the snapshot stores Square lines');
const ip = lines?.items?.properties || {};
['line_kind', 'counterparty', 'description', 'line_date', 'amount', 'running_balance', 'square_line_key', 'inner_items'].forEach((f) =>
  ok(!!ip[f], `a line keeps ${f}`));
ok(/card_spend/.test(JSON.stringify(ip.line_kind)) && /transfer_out/.test(JSON.stringify(ip.line_kind)), 'the line kinds name spends, sales and transfers');
ok(/Sales line, the items inside it/.test(JSON.stringify(ip.inner_items)), 'a Sales line can hold the items inside it');
ok(!!entity.properties?.source, 'the snapshot records where its lines came from');
ok(/SquareCardItemsSnapshot\.list\("-captured_at", 60\)/.test(comp), 'the block reads the saved snapshots');
ok(!/SquareCardItemsSnapshot\.(create|update|delete)/.test(comp), 'the block never writes');
ok(/running_balance != null &&/.test(comp), 'each line prints the balance Square showed after it');
ok(/newest first/.test(comp), 'the lines print newest first');
ok(/import SquareCardActivitySnapshot from "@\/components\/square\/SquareCardActivitySnapshot"/.test(page), 'the shadow page renders the block');
ok(/SquareBalancesView[\s\S]{0,200}<SquareCardActivitySnapshot \/>/.test(page), 'the block sits under the shadow cards');
ok(!/SquareCardActivitySnapshot/.test(read('src/pages/SquareBalances.jsx')), 'the live page never renders it');
console.log(fail ? `\n${fail} failed` : '\nAll Square card-lines checks passed.');
process.exit(fail ? 1 : 0);
