const fs = require('node:fs');
const path = require('node:path');
const { createCipheriv, createDecipheriv, hkdfSync, randomBytes } = require('node:crypto');

const CACHE_CONTEXT = 'capone-shopping:parsed-gmail:v1';
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

function cacheKey(refreshToken) {
  // GitHub caches in a public repo are readable by fork PRs. Seal the state
  // with a separate key derived from the refresh token already held by CI.
  return Buffer.from(hkdfSync('sha256', refreshToken, '', CACHE_CONTEXT, 32));
}

function readMessageCache(filename, refreshToken) {
  let payload;
  try {
    payload = fs.readFileSync(filename);
  } catch (err) {
    if (err.code === 'ENOENT') return new Map();
    throw err;
  }

  try {
    const nonce = payload.subarray(0, NONCE_BYTES);
    const tagEnd = NONCE_BYTES + TAG_BYTES;
    const decipher = createDecipheriv('aes-256-gcm', cacheKey(refreshToken), nonce, { authTagLength: TAG_BYTES });
    decipher.setAuthTag(payload.subarray(NONCE_BYTES, tagEnd));
    const decoded = Buffer.concat([decipher.update(payload.subarray(tagEnd)), decipher.final()]);
    return new Map(JSON.parse(decoded.toString('utf8')));
  } catch {
    console.warn('Gmail message cache could not be read. Rebuilding it within the normal request limits.');
    return new Map();
  }
}

function writeMessageCache(filename, refreshToken, entries) {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', cacheKey(refreshToken), nonce);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify([...entries]), 'utf8'), cipher.final()]);
  const temporary = `${filename}.tmp`;
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(temporary, Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]), { mode: 0o600 });
  fs.renameSync(temporary, filename);
}

module.exports = { readMessageCache, writeMessageCache };
