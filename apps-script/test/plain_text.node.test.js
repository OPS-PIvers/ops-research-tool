/**
 * Node-side tests for the plain-text student tabs (03_utils.js):
 * ensurePlainTextTab_, plainTextCell_, setPlainTextValues_, upsertTextRowByKey_.
 *
 * The fake tab models the Sheets behavior that caused the bug: a date-looking
 * string written to a cell that isn't '@' formatted is stored as a Date, and
 * a Date cell switched to '@' reads back as its date serial number.
 *
 *   node apps-script/test/plain_text.node.test.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const sandbox = {
  Utilities: { formatDate: (d) => d.toISOString().slice(0, 10), getUuid: () => 'u' },
  Session: { getScriptTimeZone: () => 'UTC' },
};
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', '03_utils.js'), 'utf8'), sandbox);
const S = sandbox;

let failures = 0;
function check(label, cond) {
  if (!cond) { failures++; console.error('  ✗ ' + label); }
  else console.log('  ✓ ' + label);
}
const isDate = (v) => Object.prototype.toString.call(v) === '[object Date]';

const DATEY = /^(\d{4}-\d{2}-\d{2}|[A-Z][a-z]+ \d{1,2}, \d{4})$/;
function fakeTab(maxRows, width) {
  const cells = [];   // cells[r][c] = { v, f }
  const cell = (r, c) => {
    cells[r] = cells[r] || [];
    cells[r][c] = cells[r][c] || { v: '', f: '' };
    return cells[r][c];
  };
  const store = (r, c, v) => {
    const x = cell(r, c);
    x.v = (x.f !== '@' && typeof v === 'string' && DATEY.test(v)) ? new Date(v + (v.length === 10 ? 'T00:00:00Z' : ' UTC')) : v;
  };
  const read = (r, c) => {
    const x = cell(r, c);
    if (isDate(x.v) && x.f === '@') return Math.round(x.v.getTime() / 864e5) + 25569;  // serial
    return x.v;
  };
  const shown = (r, c) => {
    const v = read(r, c);
    if (isDate(v)) return (v.getUTCMonth() + 1) + '/' + v.getUTCDate() + '/' + v.getUTCFullYear();
    return String(v);
  };
  let rows = maxRows;
  const tab = {
    formatCalls: 0,
    getMaxRows: () => rows,
    getLastRow: () => { for (let r = rows; r >= 1; r--) if ((cells[r] || []).some((x) => x && x.v !== '')) return r; return 0; },
    appendRow: (vals) => {
      let r = tab.getLastRow() + 1;
      if (r > rows) { rows++; for (let c = 1; c <= width; c++) cell(r, c).f = cell(r - 1, c).f; }
      vals.forEach((v, i) => store(r, i + 1, v));
    },
    getRange: (r0, c0, nr = 1, nc = 1) => {
      const each = (fn) => { const out = []; for (let i = 0; i < nr; i++) { const row = []; for (let j = 0; j < nc; j++) row.push(fn(r0 + i, c0 + j)); out.push(row); } return out; };
      const range = {
        getValues: () => each(read),
        getDisplayValues: () => each(shown),
        getNumberFormat: () => cell(r0, c0).f,
        setNumberFormat: (f) => { tab.formatCalls++; each((r, c) => { cell(r, c).f = f; }); return range; },
        setValues: (m) => { m.forEach((row, i) => row.forEach((v, j) => store(r0 + i, c0 + j, v))); return range; },
      };
      return range;
    },
  };
  return tab;
}

const HEADERS = ['id', 'text', 'createdAt'];

console.log('without the fix (control):');
{
  const tab = fakeTab(5, 3);
  tab.getRange(1, 1, 1, 3).setValues([HEADERS]);
  S.upsertByKey_(tab, HEADERS, 'id', { id: 'h1', text: 'June 6, 1944', createdAt: '2026-10-02T01:00:00Z' });
  check('plain upsertByKey_ stores a date-looking highlight as a Date', isDate(tab.getRange(2, 2).getValues()[0][0]));
}

console.log('upsertTextRowByKey_ on a fresh tab:');
{
  const tab = fakeTab(5, 3);
  tab.getRange(1, 1, 1, 3).setValues([HEADERS]);
  S.upsertTextRowByKey_(tab, HEADERS, 'id', { id: 'h1', text: 'June 6, 1944', createdAt: '2026-10-02T01:00:00Z' });
  S.upsertTextRowByKey_(tab, HEADERS, 'id', { id: 'h2', text: '2020-04-16', createdAt: '2026-10-02T02:00:00Z' });
  check('highlight text kept as typed', tab.getRange(2, 2).getValues()[0][0] === 'June 6, 1944');
  check('ISO-looking text kept as typed', tab.getRange(3, 2).getValues()[0][0] === '2020-04-16');
  const before = tab.formatCalls;
  S.upsertTextRowByKey_(tab, HEADERS, 'id', { id: 'h1', text: 'June 6, 1944 (edited)', createdAt: '2026-10-02T01:00:00Z' });
  check('second write does not reformat the tab', tab.formatCalls === before);
  check('update in place still text', tab.getRange(2, 2).getValues()[0][0] === 'June 6, 1944 (edited)');
}

console.log('a full tab grows by appendRow and stays text:');
{
  const tab = fakeTab(2, 3);
  tab.getRange(1, 1, 1, 3).setValues([HEADERS]);
  S.upsertTextRowByKey_(tab, HEADERS, 'id', { id: 'h1', text: 'a', createdAt: 'x' });
  S.upsertTextRowByKey_(tab, HEADERS, 'id', { id: 'h2', text: 'May 1, 2020', createdAt: 'y' });
  check('row 3 (added by appendRow) is text', tab.getRange(3, 2).getValues()[0][0] === 'May 1, 2020');
}

console.log('healing a tab that already holds Dates:');
{
  const tab = fakeTab(6, 3);
  tab.getRange(1, 1, 1, 3).setValues([HEADERS]);
  S.upsertByKey_(tab, HEADERS, 'id', { id: 'h1', text: 'June 6, 1944', createdAt: 'x' });   // pre-fix write
  S.upsertByKey_(tab, HEADERS, 'id', { id: 'h2', text: 'plain words', createdAt: 'y' });
  check('precondition: cell holds a Date', isDate(tab.getRange(2, 2).getValues()[0][0]));
  S.ensurePlainTextTab_(tab, 3);
  const v = tab.getRange(2, 2).getValues()[0][0];
  check('old Date cell becomes the text it displayed, not a serial (' + JSON.stringify(v) + ')', v === '6/6/1944');
  check('other cells untouched', tab.getRange(3, 2).getValues()[0][0] === 'plain words');
  check('tab is now plain text to the last row', tab.getRange(6, 3).getNumberFormat() === '@');
}

console.log('setPlainTextValues_ / plainTextCell_:');
{
  const tab = fakeTab(5, 3);
  S.setPlainTextValues_(tab.getRange(2, 1, 2, 3), [['h1', '2020-04-16', null], ['h2', new Date('1944-06-06T00:00:00Z'), undefined]]);
  check('string stays text', tab.getRange(2, 2).getValues()[0][0] === '2020-04-16');
  check('Date written as yyyy-MM-dd text', tab.getRange(3, 2).getValues()[0][0] === '1944-06-06');
  check('null/undefined become blank', tab.getRange(2, 3).getValues()[0][0] === '' && tab.getRange(3, 3).getValues()[0][0] === '');
}

if (failures) { console.error('\n' + failures + ' failure(s)'); process.exit(1); }
console.log('\nall passed');
