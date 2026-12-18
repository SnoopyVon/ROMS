const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const appSource = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'app.js'), 'utf8');
const helperStart = appSource.indexOf('function friendlyRpcError(error) {');
const helperEnd = appSource.indexOf('\nfunction lowStock()', helperStart);
assert.notEqual(helperStart, -1, 'friendlyRpcError must exist');
assert.notEqual(helperEnd, -1, 'friendlyRpcError must end before lowStock');

const context = {};
vm.runInNewContext(
  `${appSource.slice(helperStart, helperEnd)}\nthis.friendlyRpcError = friendlyRpcError;`,
  context
);

const dateOffsetStart = appSource.indexOf('function dateOffset(date, offset) {');
const dateOffsetEnd = appSource.indexOf('\nfunction inventoryMovementPeriods', dateOffsetStart);
assert.notEqual(dateOffsetStart, -1, 'dateOffset must exist');
assert.notEqual(dateOffsetEnd, -1, 'dateOffset must end before inventoryMovementPeriods');
const dateContext = {};
vm.runInNewContext(
  `${appSource.slice(dateOffsetStart, dateOffsetEnd)}\nthis.dateOffset = dateOffset;`,
  dateContext
);

const chartHelperStart = appSource.indexOf('const sharedChartPresentations = Object.freeze({');
const chartHelperEnd = appSource.indexOf('\nfunction dashboardReportData', chartHelperStart);
assert.notEqual(chartHelperStart, -1, 'shared report chart types must exist');
assert.notEqual(chartHelperEnd, -1, 'reportChartPanel must end before dashboardReportData');
const chartContext = { reportChartSpecs: [], esc: value => String(value) };
vm.runInNewContext(
  `${appSource.slice(chartHelperStart, chartHelperEnd)}\nthis.reportChartPanel = reportChartPanel;`,
  chartContext
);

const chartColorsStart = appSource.indexOf('function reportChartCategoryColors(rows, labelKey, palette) {');
const chartColorsEnd = appSource.indexOf('\nasync function loadRevenueDashboard', chartColorsStart);
assert.notEqual(chartColorsStart, -1, 'report chart category colors must exist');
assert.notEqual(chartColorsEnd, -1, 'report chart category colors must end before loadRevenueDashboard');
const chartColorsContext = {};
vm.runInNewContext(
  `${appSource.slice(chartColorsStart, chartColorsEnd)}\nthis.reportChartCategoryColors = reportChartCategoryColors;`,
  chartColorsContext
);

test('friendlyRpcError formats duplicate product messages', () => {
  assert.equal(
    context.friendlyRpcError({ message: 'A product with this name already exists in the selected category' }),
    'A product with this name already exists in the selected category. Please choose another name or category.'
  );
});

test('dateOffset supports dashboard date ranges across month and year boundaries', () => {
  assert.equal(dateContext.dateOffset('2026-12-02', 6), '2026-12-08');
  assert.equal(dateContext.dateOffset('2026-12-31', 1), '2027-01-01');
});

test('shared dashboard and report chart titles use consistent chart presentation', () => {
  const charts = [
    ['Closed-bill revenue by day', 'bar', 'y', 'line', 'x'],
    ['Closed Bills by Day', 'bar', 'y', 'line', 'x'],
    ['Customers served', 'bar', 'y', 'line', 'x'],
    ['Inventory valuation by category', 'line', 'x', 'bar', 'y'],
    ['Ingredients by category', 'line', 'x', 'bar', 'y'],
    ['Waste quantity by ingredient', 'line', 'x', 'bar', 'y'],
    ['Portions produced by dish', 'doughnut', 'x', 'bar', 'y'],
    ['Ingredient waste cost by reason', 'bar', 'y', 'doughnut', 'x'],
    ['Combined waste entries', 'bar', 'y', 'line', 'x']
  ];

  charts.forEach(([title, requestedType, requestedAxis, expectedType, expectedAxis]) => {
    chartContext.reportChartSpecs.length = 0;
    chartContext.reportChartPanel(
      'chart',
      title,
      'Description',
      [{ label: 'Item', value: 1 }],
      'value',
      'label',
      requestedType,
      '',
      false,
      'No data',
      '',
      '',
      false,
      requestedAxis
    );
    assert.equal(chartContext.reportChartSpecs[0].type, expectedType, title);
    assert.equal(chartContext.reportChartSpecs[0].indexAxis, expectedAxis, title);
  });
});

test('doughnut category colors are distinct and stable when row order changes', () => {
  const rows = [
    { reason: 'Spillage' },
    { reason: 'Dropped / contaminated' },
    { reason: 'Burned' }
  ];
  const palette = ['brand orange', 'system green', 'espresso', 'system red', 'accent hover', 'muted', 'accent pressed'];
  const colors = chartColorsContext.reportChartCategoryColors(rows, 'reason', palette);
  const reversedColors = chartColorsContext.reportChartCategoryColors([...rows].reverse(), 'reason', palette);
  const colorByReason = new Map(rows.map((item, index) => [item.reason, colors[index]]));

  assert.equal(new Set(Array.from(colors)).size, rows.length);
  assert.deepEqual(
    Array.from(reversedColors).reverse(),
    Array.from(colors)
  );
  assert.deepEqual(
    rows.map(item => colorByReason.get(item.reason)),
    Array.from(colors)
  );
});

test('friendlyRpcError returns database errors without throwing', () => {
  const message = 'Recipe id, name, category, menu_price, and wastage are required';
  assert.equal(context.friendlyRpcError({ message }), message);
});
