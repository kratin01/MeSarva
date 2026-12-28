import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';
import ExcelJS from 'exceljs';

process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/saarthios-test';
process.env.JWT_SECRET = 'test-secret-not-used-in-production';

const { CustomAgent } = await import('../models/CustomAgent.js');
const { CustomEntry } = await import('../models/CustomEntry.js');
const {
  coerceValues,
  listEntries,
  normaliseDateValue,
  summariseEntries,
  updateAgent,
  updateEntry
} = await import('./customAgentService.js');
const { buildCustomAgentReport } = await import('./reportService.js');
const { createSchema } = await import('../controllers/customAgentController.js');
const { buildPlannerPrompt } = await import('../ai/prompts.js');

const userId = '000000000000000000000001';
const agentId = '000000000000000000000002';

afterEach(() => {
  mock.restoreAll();
});

const ordersAgent = {
  _id: agentId,
  name: 'Orders',
  slug: 'orders',
  fields: [
    { key: 'amount', label: 'Amount', type: 'number', unit: 'INR', options: [] },
    { key: 'delivery_date', label: 'Delivery Date', type: 'date', unit: '', options: [] },
    {
      key: 'order_status',
      label: 'Order Status',
      type: 'select',
      unit: '',
      options: ['Delivered', 'To be delivered', 'Ready for pickup']
    },
    {
      key: 'payment_status',
      label: 'Payment Status',
      type: 'select',
      unit: '',
      options: ['Received', 'Advance received', 'Pending']
    }
  ]
};

test('date and select fields validate, canonicalise and reject invalid values in strict mode', () => {
  assert.equal(normaliseDateValue('2026-12-28'), '2026-12-28');
  assert.equal(normaliseDateValue('28/12/2026'), '2026-12-28');
  assert.equal(normaliseDateValue('28 Dec 2026'), '2026-12-28');
  assert.equal(normaliseDateValue('2026-02-30'), null);

  const values = coerceValues(
    ordersAgent,
    {
      amount: '1,250',
      delivery_date: '28/12/2026',
      order_status: 'to_be_delivered',
      payment_status: 'advance received'
    },
    { strict: true }
  );
  assert.deepEqual(values, {
    amount: 1250,
    delivery_date: '2026-12-28',
    order_status: 'To be delivered',
    payment_status: 'Advance received'
  });

  // Chat mode drops unknown dropdown values instead of throwing
  const relaxed = coerceValues(
    ordersAgent,
    { order_status: 'Shipped', delivery_date: 'not-a-date', amount: 500 },
    { strict: false }
  );
  assert.deepEqual(relaxed, { amount: 500 });

  // Manual/MCP strict mode rejects invalid dropdown option & invalid date
  assert.throws(
    () => coerceValues(ordersAgent, { order_status: 'Shipped' }, { strict: true }),
    /must be one of: Delivered, To be delivered, Ready for pickup/
  );
  assert.throws(
    () => coerceValues(ordersAgent, { delivery_date: '2026-02-30' }, { strict: true }),
    /must be a valid date/
  );

  // createSchema requires at least one option on select fields
  assert.equal(
    createSchema.safeParse({
      name: 'Orders',
      fields: [{ label: 'Order Status', type: 'select', options: [] }]
    }).success,
    false
  );
});

test('editing fields migrates existing entries to select options, renamed options and ISO dates', async () => {
  const agentDoc = {
    _id: agentId,
    name: 'Orders',
    slug: 'orders',
    fields: [
      { key: 'status', label: 'Status', type: 'text', unit: '', options: [] },
      { key: 'due', label: 'Due Date', type: 'text', unit: '', options: [] }
    ],
    save: async () => agentDoc
  };

  let savedCount = 0;
  const entryA = {
    values: new Map([
      ['status', 'ready for pickup'],
      ['due', '29/12/2026']
    ]),
    save: async () => { savedCount += 1; }
  };
  const entryB = {
    values: new Map([
      ['status', 'To be deliver'],
      ['due', 'Next week']
    ]),
    save: async () => { savedCount += 1; }
  };

  mock.method(CustomAgent, 'findOne', async () => agentDoc);
  mock.method(CustomEntry, 'find', async () => [entryA, entryB]);

  const { agent, migratedEntries } = await updateAgent(userId, agentId, {
    fields: [
      {
        key: 'status',
        label: 'Order Status',
        type: 'select',
        options: ['Delivered', 'To be delivered', 'Ready for pickup'],
        optionRenames: { 'To be deliver': 'To be delivered' }
      },
      { key: 'due', label: 'Delivery Date', type: 'date' }
    ]
  });

  // Key preserved even though labels changed
  assert.equal(agent.fields[0].key, 'status');
  assert.equal(agent.fields[1].key, 'due');
  assert.equal(migratedEntries, 2);
  assert.equal(savedCount, 2);
  assert.equal(entryA.values.get('status'), 'Ready for pickup');
  assert.equal(entryA.values.get('due'), '2026-12-29');
  assert.equal(entryB.values.get('status'), 'To be delivered');
  // Unparseable legacy text is preserved rather than wiped
  assert.equal(entryB.values.get('due'), 'Next week');
});

test('mergeValues partial update changes one status without wiping other fields', async () => {
  let saved = false;
  const entryDoc = {
    _id: '000000000000000000000009',
    agent: agentId,
    title: 'Ananya cake order',
    values: new Map([
      ['amount', 1200],
      ['delivery_date', '2026-12-30'],
      ['order_status', 'To be delivered'],
      ['payment_status', 'Advance received']
    ]),
    note: 'Chocolate truffle',
    date: new Date('2026-12-28T12:00:00Z'),
    save: async () => { saved = true; }
  };

  mock.method(CustomEntry, 'findOne', async () => entryDoc);
  mock.method(CustomAgent, 'findOne', async () => ordersAgent);

  await updateEntry(userId, entryDoc._id, {
    mergeValues: true,
    values: { order_status: 'Delivered', payment_status: 'Received' }
  });

  assert.equal(saved, true);
  assert.deepEqual(entryDoc.values, {
    amount: 1200,
    delivery_date: '2026-12-30',
    order_status: 'Delivered',
    payment_status: 'Received'
  });
});

test('listEntries filters by dropdown status and search, and summariseEntries builds breakdowns', async () => {
  const sampleRows = [
    {
      _id: '1',
      title: 'Priya Order',
      note: 'Birthday hamper',
      date: new Date('2026-12-28T10:00:00Z'),
      values: {
        amount: 1500,
        delivery_date: '2026-12-29',
        order_status: 'To be delivered',
        payment_status: 'Advance received'
      },
      source: 'manual'
    },
    {
      _id: '2',
      title: 'Rohan Order',
      note: 'Gift box',
      date: new Date('2026-12-27T10:00:00Z'),
      values: {
        amount: 800,
        delivery_date: '2026-12-27',
        order_status: 'Delivered',
        payment_status: 'Received'
      },
      source: 'chat'
    }
  ];

  mock.method(CustomEntry, 'find', () => ({
    sort: () => ({ lean: async () => sampleRows }),
    lean: async () => sampleRows
  }));

  const filtered = await listEntries(userId, agentId, {
    range: 'all',
    search: 'hamper',
    fieldFilters: { order_status: 'to be delivered' }
  });
  assert.equal(filtered.total, 1);
  assert.equal(filtered.items[0].title, 'Priya Order');

  const summary = await summariseEntries(userId, ordersAgent, 'all');
  assert.equal(summary.count, 2);
  assert.equal(summary.totals[0].total, 2300);
  assert.equal(summary.breakdowns.length, 2);
  const orderBreakdown = summary.breakdowns.find((b) => b.key === 'order_status');
  assert.deepEqual(
    orderBreakdown.counts.filter((c) => c.count > 0),
    [
      { value: 'Delivered', count: 1 },
      { value: 'To be delivered', count: 1 }
    ]
  );

  // Planner prompt advertises date & select choices
  const prompt = buildPlannerPrompt({
    today: '2026-12-28',
    currency: 'INR',
    customAgents: [ordersAgent]
  });
  assert.ok(prompt.includes('"delivery_date": date ("YYYY-MM-DD")'));
  assert.ok(prompt.includes('"Delivered" | "To be delivered" | "Ready for pickup"'));
});

test('buildCustomAgentReport exports Summary, Trend and All entries Excel workbook', async () => {
  const sampleRows = [
    {
      _id: '1',
      title: 'Priya Order',
      note: 'Express',
      date: new Date('2026-12-28T10:00:00Z'),
      values: {
        amount: 1500,
        delivery_date: '2026-12-29',
        order_status: 'To be delivered',
        payment_status: 'Advance received'
      },
      source: 'manual'
    },
    {
      _id: '2',
      title: 'Rohan Order',
      note: '',
      date: new Date('2026-12-27T10:00:00Z'),
      values: {
        amount: 800,
        delivery_date: '2026-12-27',
        order_status: 'Delivered',
        payment_status: 'Received'
      },
      source: 'manual'
    }
  ];

  mock.method(CustomEntry, 'find', () => ({
    sort: () => ({ limit: () => ({ lean: async () => sampleRows }) })
  }));

  const { filename, buffer } = await buildCustomAgentReport(
    { _id: userId, name: 'Maya', currency: 'INR' },
    ordersAgent,
    'month'
  );
  assert.ok(filename.startsWith('Orders-') && filename.endsWith('.xlsx'));

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  const sheetNames = wb.worksheets.map((ws) => ws.name);
  assert.deepEqual(sheetNames, ['Summary', 'Daily totals', 'All entries']);

  const allSheet = wb.getWorksheet('All entries');
  const headers = [];
  allSheet.getRow(5).eachCell((cell) => headers.push(cell.value));
  assert.deepEqual(headers, [
    'Date',
    'Title',
    'Amount (INR)',
    'Delivery Date',
    'Order Status',
    'Payment Status',
    'Note',
    'Added via'
  ]);
  // Row 6 is Priya Order
  assert.equal(allSheet.getRow(6).getCell(2).value, 'Priya Order');
  assert.equal(allSheet.getRow(6).getCell(3).value, 1500);
  assert.equal(allSheet.getRow(6).getCell(5).value, 'To be delivered');
  assert.equal(allSheet.getRow(6).getCell(6).value, 'Advance received');
  // Row 8 is the Total row for numeric fields
  assert.equal(allSheet.getRow(8).getCell(1).value, 'Total');
  assert.equal(allSheet.getRow(8).getCell(3).value, 2300);
});
