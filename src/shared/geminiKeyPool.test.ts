import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GeminiKeyPool,
  isRateLimitOrKeyQuotaError,
  parseGeminiApiKeysFromEnv,
} from './geminiKeyPool.ts';

test('parseGeminiApiKeysFromEnv deduplicates keys, ignores placeholders, and preserves primary->backup order', () => {
  const entries = parseGeminiApiKeysFromEnv({
    GEMINI_API_KEY: 'AIzaSyPrimaryKeyExample123456',
    GEMINI_API_KEY_BACKUP: 'AQ.BackupKeyExample9876543210',
    GEMINI_API_KEYS: 'MY_GEMINI_API_KEY, AIzaSyPrimaryKeyExample123456, AQ.ExtraPoolKey0000111122',
  });

  assert.equal(entries.length, 3);
  assert.equal(entries[0].label, 'key#1 (primary)');
  assert.equal(entries[1].label, 'key#2 (backup)');
  assert.equal(entries[2].label, 'key#3 (pool-3)');
  assert.equal(entries[0].key, 'AIzaSyPrimaryKeyExample123456');
  assert.equal(entries[1].key, 'AQ.BackupKeyExample9876543210');
});

test('GeminiKeyPool rotates immediately to healthy backup key on 429 cooldown and restores after expiry', () => {
  const pool = new GeminiKeyPool();
  const entries = parseGeminiApiKeysFromEnv({
    GEMINI_API_KEY: 'AIzaSyPrimaryKeyExample123456',
    GEMINI_API_KEY_BACKUP: 'AQ.BackupKeyExample9876543210',
  });

  const t0 = 1_000_000;
  assert.equal(pool.getOrderedKeys(entries, t0)[0].id, 'key-1');

  pool.markKeyRateLimited('key-1', 60_000, t0);
  assert.equal(pool.isKeyCoolingDown('key-1', t0 + 10_000), true);
  assert.equal(pool.isKeyCoolingDown('key-2', t0 + 10_000), false);

  // Backup key moves to front immediately
  const orderedDuringCooldown = pool.getOrderedKeys(entries, t0 + 10_000);
  assert.equal(orderedDuringCooldown[0].id, 'key-2');
  assert.equal(orderedDuringCooldown[1].id, 'key-1');

  // After cooldown expires, both are healthy again
  assert.equal(pool.isKeyCoolingDown('key-1', t0 + 65_000), false);
  pool.markKeyHealthy('key-1');
  assert.equal(pool.getOrderedKeys(entries, t0 + 65_000)[0].id, 'key-1');
});

test('isRateLimitOrKeyQuotaError detects 429, RESOURCE_EXHAUSTED, and quota messages', () => {
  assert.equal(isRateLimitOrKeyQuotaError(new Error('429 RESOURCE_EXHAUSTED')), true);
  assert.equal(isRateLimitOrKeyQuotaError(new Error('Quota exceeded for quota metric')), true);
  assert.equal(isRateLimitOrKeyQuotaError(new Error('SyntaxError: Unexpected token')), false);
});
