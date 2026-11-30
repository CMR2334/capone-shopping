const fs = require('fs');
const path = require('path');
const { google } = require('googleapis');
const { parseCaponeEmail } = require('./parser');
const { readMessageCache, writeMessageCache } = require('./message-cache');

const ROOT = path.resolve(__dirname, '..');
const CLIENT_SECRET_PATH = path.join(ROOT, 'client_secret.json');
const TOKEN_PATH = path.join(ROOT, 'token.json');
const OFFERS_PATH = path.join(ROOT, 'public', 'offers.json');
const RAW_DIR = path.join(ROOT, 'ingestor', 'raw');
const MESSAGE_CACHE_PATH = path.join(ROOT, '.capone-cache', 'messages.enc');

const SENDER = 'hello@capitaloneshopping.com';
// The observed offers last up to four days; keep a ten-day search buffer.
const LOOKBACK_DAYS = 10;
const MAX_MESSAGES = 100;
const SAVE_RAW = process.env.SAVE_RAW === '1';
// At 60 units per full read, 48 request starts/minute use about half the user quota.
const GMAIL_REQUEST_SPACING_MS = 1250;
const GMAIL_RETRY_DELAYS_MS = [2000, 4000, 8000, 16000, 32000];
const GMAIL_REQUEST_OPTIONS = { retry: false, timeout: 30000 };

function readOAuthCredentials() {
  if (process.env.GMAIL_CLIENT_ID && process.env.GMAIL_CLIENT_SECRET && process.env.GMAIL_REFRESH_TOKEN) {
    return {
      client_id: process.env.GMAIL_CLIENT_ID,
      client_secret: process.env.GMAIL_CLIENT_SECRET,
      refresh_token: process.env.GMAIL_REFRESH_TOKEN,
    };
  }
  try {
    const creds = JSON.parse(fs.readFileSync(CLIENT_SECRET_PATH, 'utf8'));
    const { client_id, client_secret } = creds.installed || creds.web;
    const tokens = JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf8'));
    return { client_id, client_secret, refresh_token: tokens.refresh_token };
  } catch {
    throw new Error('Could not read the local Gmail OAuth credentials.');
  }
}

async function main() {
  const { client_id, client_secret, refresh_token } = readOAuthCredentials();
  if (!client_id || !client_secret || !refresh_token) throw new Error('Gmail OAuth credentials are incomplete.');
  const auth = new google.auth.OAuth2(client_id, client_secret);
  auth.setCredentials({ refresh_token });
  const gmail = google.gmail({ version: 'v1', auth });
  const reader = createGmailReader(gmail);
  const cache = readMessageCache(MESSAGE_CACHE_PATH, refresh_token);
  let collected;

  try {
    collected = await collectOfferMessages(reader, cache, new Date(), SAVE_RAW);
  } finally {
    console.log(`Gmail requests: ${JSON.stringify(reader.stats)}`);
    // Preserve completed reads even if a later Gmail request exhausts its retries.
    if (collected || cache.size) writeMessageCache(MESSAGE_CACHE_PATH, refresh_token, cache);
  }

  const { allOffers, sourceCount, parseFailures } = collected;
  if (sourceCount > 0 && allOffers.length === 0) {
    throw new Error(`All ${sourceCount} matching messages yielded 0 offers. Leaving the existing feed in place.`);
  }

  const now = new Date();
  const merged = mergeOffers(allOffers, now);
  const output = {
    lastUpdated: now.toISOString(),
    sourceCount,
    parseFailures,
    offers: merged,
    upcomingReveals: [],
  };

  fs.mkdirSync(path.dirname(OFFERS_PATH), { recursive: true });
  fs.writeFileSync(OFFERS_PATH, JSON.stringify(output, null, 2));
  console.log(`Wrote ${merged.length} active offers`
    + (parseFailures ? ` (${parseFailures} message(s) failed to parse)` : ''));
}

async function collectOfferMessages(reader, cache, now, saveRaw = false) {
  const lookbackDate = new Date(now);
  lookbackDate.setDate(lookbackDate.getDate() - LOOKBACK_DAYS);
  const afterSec = Math.floor(lookbackDate.getTime() / 1000);
  const query = `from:${SENDER} after:${afterSec}`;
  const { data } = await reader.list(query);
  // Keep the same single page the feed used before caching.
  const ids = [...new Set((data.messages || []).map(message => message.id).filter(Boolean))];
  reader.stats.matched = ids.length;
  reader.stats.hasMore = Boolean(data.nextPageToken);
  for (const [id, entry] of cache) {
    if (entry.receivedAt < afterSec * 1000) cache.delete(id);
  }

  const allOffers = [];
  let parseFailures = 0;
  if (saveRaw) fs.mkdirSync(RAW_DIR, { recursive: true });

  for (const id of ids) {
    let entry = cache.get(id);
    if (entry && !saveRaw) {
      reader.stats.cacheHits++;
    } else {
      let response;
      try {
        response = await reader.get(id);
      } catch (err) {
        if (err.status !== 404) throw err;
        // The message can be deleted between the list and body requests.
        parseFailures++;
        continue;
      }
      entry = parseMessage(response.data, id, now, saveRaw);
      cache.set(id, entry);
    }
    if (entry.parseFailed) parseFailures++;
    allOffers.push(...entry.offers);
  }

  return { allOffers, sourceCount: ids.length, parseFailures };
}

function parseMessage(message, id, now, saveRaw) {
  const date = new Date(Number(message.internalDate || NaN));
  const receivedAt = date.getTime();
  const html = extractHtml(message.payload);
  if (html && saveRaw) fs.writeFileSync(path.join(RAW_DIR, `${id}.html`), html);
  if (!html || !Number.isFinite(receivedAt)) {
    return { receivedAt: Number.isFinite(receivedAt) ? receivedAt : now.getTime(), offers: [], parseFailed: true };
  }
  try {
    const { offers } = parseCaponeEmail(html, { messageId: id, date: date.toISOString() });
    return { receivedAt, offers, parseFailed: false };
  } catch {
    return { receivedAt, offers: [], parseFailed: true };
  }
}

function extractHtml(payload) {
  if (!payload) return null;
  if (payload.mimeType === 'text/html' && payload.body?.data) {
    return Buffer.from(payload.body.data, 'base64url').toString('utf8');
  }
  if (payload.parts) {
    for (const part of payload.parts) {
      const html = extractHtml(part);
      if (html) return html;
    }
  }
  return null;
}

function isRetryableGmailError(err) {
  const status = Number(err?.response?.status ?? err?.code);
  const reason = [
    err?.message,
    err?.response?.data?.error?.message,
    ...(err?.response?.data?.error?.errors || []).map(item => item.reason),
  ].filter(Boolean).join(' ');
  return status === 408 || status === 429 || status >= 500
    || /quota exceeded|rate.?limit/i.test(reason)
    || ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN'].includes(err?.code);
}

function createGmailReader(gmail, {
  clock = Date.now,
  wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
} = {}) {
  const stats = { listRequests: 0, getRequests: 0, retries: 0, matched: 0, cacheHits: 0, hasMore: false };
  let nextRequestAt = 0;

  async function request(method, params) {
    for (let attempt = 0; ; attempt++) {
      const pause = nextRequestAt - clock();
      if (pause > 0) await wait(pause);
      nextRequestAt = clock() + GMAIL_REQUEST_SPACING_MS;
      stats[`${method}Requests`]++;
      try {
        return await gmail.users.messages[method]({ userId: 'me', ...params }, GMAIL_REQUEST_OPTIONS);
      } catch (err) {
        const status = Number(err.response?.status ?? err.code) || 0;
        const retryAfter = err.response?.headers?.get?.('retry-after') ?? err.response?.headers?.['retry-after'];
        const afterMs = /^\d+$/.test(retryAfter || '')
          ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - clock();
        const delay = Math.max(GMAIL_RETRY_DELAYS_MS[attempt], afterMs || 0) + Math.floor(Math.random() * 500);
        if (!isRetryableGmailError(err) || !Number.isFinite(delay) || delay > 60000) {
          throw Object.assign(new Error(`Gmail messages.${method} failed (HTTP ${status || 'unavailable'}).`), { status });
        }
        stats.retries++;
        console.warn(`Gmail messages.${method} retry ${stats.retries} in ${Math.ceil(delay / 1000)}s`);
        await wait(delay);
      }
    }
  }

  return {
    stats,
    list: q => request('list', { q, maxResults: MAX_MESSAGES, fields: 'messages(id),nextPageToken' }),
    get: id => request('get', { id, format: 'full', fields: 'internalDate,payload' }),
  };
}

function mergeOffers(offers, now) {
  const timestamp = value => {
    const parsed = Date.parse(value || '');
    return Number.isNaN(parsed) ? 0 : parsed;
  };
  const shouldReplace = (existing, candidate) => {
    // Email offers are snapshots, not a promise that Capital One will keep the
    // quoted rate live. A later email is therefore the best available evidence
    // for a merchant; keeping a higher rate from an older email produced stale
    // cards when Capital One lowered or replaced an offer.
    const existingEmail = timestamp(existing.emailDate);
    const candidateEmail = timestamp(candidate.emailDate);
    if (candidateEmail !== existingEmail) return candidateEmail > existingEmail;

    const existingExpiry = timestamp(existing.expiresAt);
    const candidateExpiry = timestamp(candidate.expiresAt);
    if (candidateExpiry !== existingExpiry) return candidateExpiry > existingExpiry;

    return false;
  };

  const byMerchant = new Map();
  for (const offer of offers) {
    if (offer.expiresAt && timestamp(offer.expiresAt) <= now.getTime()) continue;
    const key = offer.merchant.toLowerCase().trim();
    const existing = byMerchant.get(key);
    if (!existing) { byMerchant.set(key, offer); continue; }
    if (shouldReplace(existing, offer)) byMerchant.set(key, offer);
  }
  return [...byMerchant.values()]
    .sort((a, b) => (b.percentBack ?? -1) - (a.percentBack ?? -1) || (b.dollarBack ?? 0) - (a.dollarBack ?? 0));
}

if (require.main === module) {
  main().catch(err => {
    console.error('Ingest failed:', err.message);
    process.exit(1);
  });
}

module.exports = { mergeOffers, isRetryableGmailError, createGmailReader, collectOfferMessages };
