const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { mergeOffers, isRetryableGmailError, createGmailReader, collectOfferMessages } = require('../ingestor/ingest');
const { readMessageCache, writeMessageCache } = require('../ingestor/message-cache');

function offer(percentBack, expiresAt, emailDate, overrides = {}) {
  return {
    merchant: 'CVS',
    percentBack,
    dollarBack: null,
    expiresAt,
    emailDate,
    ...overrides,
  };
}

test('keeps the newest active percentage when a later email lowers the rate', () => {
  const now = new Date('2026-07-23T12:00:00.000Z');
  const high = offer(35, '2026-07-25T07:00:00.000Z', '2026-07-21T23:02:43.000Z');
  const lower = offer(14, '2026-07-26T07:00:00.000Z', '2026-07-22T05:14:52.000Z');

  assert.equal(mergeOffers([high, lower], now)[0], lower);
  assert.equal(mergeOffers([lower, high], now)[0], lower);
});

test('falls back to the lower active percentage after the higher offer expires', () => {
  const now = new Date('2026-07-25T08:00:00.000Z');
  const expiredHigh = offer(35, '2026-07-25T07:00:00.000Z', '2026-07-21T23:02:43.000Z');
  const activeLower = offer(14, '2026-07-26T07:00:00.000Z', '2026-07-22T05:14:52.000Z');

  assert.deepEqual(mergeOffers([expiredHigh, activeLower], now), [activeLower]);
});

test('uses later expiry only when competing records have the same email date', () => {
  const now = new Date('2026-07-23T12:00:00.000Z');
  const earlierExpiry = offer(20, '2026-07-25T07:00:00.000Z', '2026-07-22T03:00:00.000Z');
  const laterExpiry = offer(20, '2026-07-26T07:00:00.000Z', '2026-07-22T03:00:00.000Z');

  assert.deepEqual(mergeOffers([earlierExpiry, laterExpiry], now), [laterExpiry]);
});

test('keeps the newest active flat-dollar offer', () => {
  const now = new Date('2026-07-23T12:00:00.000Z');
  const high = offer(null, '2026-07-25T07:00:00.000Z', '2026-07-21T23:02:43.000Z', { dollarBack: 24 });
  const lower = offer(null, '2026-07-26T07:00:00.000Z', '2026-07-22T05:14:52.000Z', { dollarBack: 10 });

  assert.deepEqual(mergeOffers([high, lower], now), [lower]);
});

test('retries Gmail quota and transient service errors, but not authentication errors', () => {
  assert.equal(isRetryableGmailError({ code: 429, message: 'Quota exceeded' }), true);
  assert.equal(isRetryableGmailError({ response: { status: 503 } }), true);
  assert.equal(isRetryableGmailError({ code: 401, message: 'Invalid Credentials' }), false);
});

test('reuses saved messages, fetches only the new body, and keeps older active fallbacks', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'capone-gmail-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filename = path.join(directory, 'messages.enc');
  const secret = 'test-refresh-token';
  const ids = ['first'];
  const date = { first: '2026-07-21T12:00:00Z', second: '2026-07-22T12:00:00Z' };
  const fetched = [];
  const gmail = { users: { messages: {
    list: async params => {
      assert.equal(params.maxResults, 100);
      assert.equal(params.q, `from:hello@capitaloneshopping.com after:${Date.parse('2026-07-13T12:00:00Z') / 1000}`);
      return { data: { messages: ids.map(id => ({ id })) } };
    },
    get: async ({ id, format }) => {
      assert.equal(format, 'full');
      fetched.push(id);
      const html = id === 'first'
        ? '<div>Expiring Jul 27 or as noted</div><div>Earn 14% back at CVS</div>'
        : '<div>Expiring Jul 24 or as noted</div><div>Earn 35% back at CVS</div>';
      return { data: {
        internalDate: String(Date.parse(date[id])),
        payload: { mimeType: 'text/html', body: { data: Buffer.from(html).toString('base64url') } },
      } };
    },
  } } };
  let time = 0;
  const reader = () => createGmailReader(gmail, { clock: () => time, wait: async ms => { time += ms; } });
  const now = new Date('2026-07-23T12:00:00Z');
  const coldCache = new Map();
  await collectOfferMessages(reader(), coldCache, now);
  writeMessageCache(filename, secret, coldCache);
  assert.equal(fs.readFileSync(filename).includes(Buffer.from('CVS')), false);

  ids.unshift('second');
  const warmCache = readMessageCache(filename, secret);
  const warm = reader();
  const { allOffers } = await collectOfferMessages(warm, warmCache, now);
  assert.deepEqual(fetched, ['first', 'second']);
  assert.equal(warm.stats.cacheHits, 1);
  assert.equal(warm.stats.getRequests, 1);
  assert.equal(mergeOffers(allOffers, now)[0].percentBack, 35);
  assert.equal(mergeOffers(allOffers, new Date('2026-07-25T08:00:00Z'))[0].percentBack, 14);

  const unchanged = reader();
  await collectOfferMessages(unchanged, warmCache, now);
  assert.equal(unchanged.stats.getRequests, 0);
});

test('paces Gmail calls and retries a throttled listing after Retry-After', async () => {
  const starts = [];
  let time = 0;
  const gmail = { users: { messages: {
    list: async () => {
      starts.push(time);
      if (starts.length === 1) throw { response: { status: 429, headers: { 'retry-after': '3' } } };
      return { data: { messages: [{ id: 'first' }] } };
    },
    get: async () => {
      starts.push(time);
      return { data: {} };
    },
  } } };
  const reader = createGmailReader(gmail, { clock: () => time, wait: async ms => { time += ms; } });
  const { parseFailures } = await collectOfferMessages(reader, new Map(), new Date('2026-07-23T12:00:00Z'));
  assert.equal(reader.stats.retries, 1);
  assert.equal(reader.stats.getRequests, 1);
  assert.equal(parseFailures, 1);
  assert.ok(starts[1] - starts[0] >= 3000);
  assert.ok(starts[2] - starts[1] >= 1250);
});
