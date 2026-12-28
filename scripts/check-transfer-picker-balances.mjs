// Guard: the Card Transfers picker shows each option's balance, and the transfer
// amount fields use the app's auto-decimal money entry.
// Owner request Dec 28 2026: "when this selection box pops up for the card
// transfers can you show me the balances of each item on each row" and "on the
// amount to transfer field can we have the same Auto decimal fill in like we do
// for other money areas in the app."
import fs from 'fs';

const view = fs.readFileSync('src/components/square/SquareBalancesView.jsx', 'utf8');

let failed = 0;
const ok = (name, cond) => {
  if (cond) console.log(`  ok  ${name}`);
  else { console.log(`  FAIL ${name}`); failed++; }
};

// ── balances on every picker row ────────────────────────────────────────────
ok('a per-option balance reader exists',
  /const optionBalanceOf = useCallback\(\(id\) => \{/.test(view));
ok('Folder shows the shared folder total',
  /if \(String\(id\) === String\(FOLDER_KEY\)\) return Number\(folderTotal \|\| 0\);/.test(view));
ok('a card shows its own estimate',
  /return Number\(loc\?\.cardEstimate \|\| 0\);/.test(view));
ok('the option label carries the balance',
  /const locationOptionLabel = useCallback\(\s*\(o\) => `\$\{o\.name\}[^`]*\$\{fmtMoney\(optionBalanceOf\(o\.id\)\)\}/.test(view));
ok('BOTH the From and To pickers use the labelled option',
  (view.match(/\{locationOptions\.map\(\(o\) => <option key=\{o\.id\} value=\{o\.id\}>\{locationOptionLabel\(o\)\}<\/option>\)\}/g) || []).length === 2);
ok('no picker still renders a bare name',
  !/\{locationOptions\.map\(\(o\) => <option key=\{o\.id\} value=\{o\.id\}>\{o\.name\}<\/option>\)\}/.test(view));

// ── auto-decimal money entry ────────────────────────────────────────────────
ok('a shared auto-decimal helper exists',
  /const autoDecimalAmount = \(raw\) => \{/.test(view));
ok('the helper strips to digits and places the decimal itself',
  /\.replace\(\/\[\^0-9\]\/g, ''\)[\s\S]{0,80}?\(Number\(digits\) \/ 100\)\.toFixed\(2\)/.test(view));
ok('the card-transfer amount uses it',
  /setTransferDraft\(\(d\) => \(\{ \.\.\.d, amount: _v \}\)\)/.test(view));
ok('the folder-transfer amount uses it',
  /setFolderTransferAmount\(autoDecimalAmount\(e\.target\.value\)\)/.test(view));
ok('the funds-transfer amount uses it',
  /setTransferAmount\(autoDecimalAmount\(e\.target\.value\)\)/.test(view));
ok('no transfer amount field is still a raw number input',
  !/value=\{folderTransferAmount\}[\s\S]{0,120}?type="number"/.test(view));

// ── the existing money guards survive the change ────────────────────────────
ok('a transfer still rejects zero and non-numeric amounts',
  (view.match(/!Number\.isFinite\(amt\) \|\| amt <= 0/g) || []).length >= 2);
ok('the folder overdraw guard is intact',
  /if \(amt > folderTotal \+ 0\.001\)/.test(view));

console.log(`\ncheck:transfer-picker-balances — ${failed === 0 ? 'all passed' : `${failed} failed`}`);
process.exit(failed === 0 ? 0 : 1);
