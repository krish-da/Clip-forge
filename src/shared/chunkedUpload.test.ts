import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_UPLOAD_CHUNK_BYTES,
  DEFAULT_UPLOAD_CONCURRENCY,
  MAX_TOTAL_UPLOAD_BYTES,
  MAX_UPLOAD_CHUNK_BYTES,
  computeChunkPlan,
  computeUploadPercent,
  computeUploadSpeedAndEta,
  formatFileSize,
} from './chunkedUpload';

test('computeChunkPlan splits a 105 MB video into 12 MB parallel chunks covering every exact byte', () => {
  const totalBytes = 105 * 1024 * 1024 + 137;
  const plan = computeChunkPlan(totalBytes, DEFAULT_UPLOAD_CHUNK_BYTES);
  assert.equal(plan.chunkSize, 12 * 1024 * 1024);
  assert.equal(plan.totalChunks, 9);
  assert.equal(DEFAULT_UPLOAD_CONCURRENCY, 6);
  assert.equal(plan.slices[0].start, 0);
  assert.equal(plan.slices[0].end, 12 * 1024 * 1024);
  assert.equal(plan.slices[plan.slices.length - 1].end, totalBytes);

  let summed = 0;
  for (let i = 0; i < plan.slices.length; i++) {
    const s = plan.slices[i];
    assert.equal(s.index, i);
    assert.ok(s.size > 0 && s.size <= plan.chunkSize);
    if (i > 0) {
      assert.equal(s.start, plan.slices[i - 1].end);
    }
    summed += s.size;
  }
  assert.equal(summed, totalBytes);
});

test('computeChunkPlan handles <= 16 MB files in a single chunk and rejects empty or oversized files', () => {
  const small = computeChunkPlan(512_000);
  assert.equal(small.totalChunks, 1);
  assert.equal(small.slices[0].size, 512_000);

  const fifteenMb = 15 * 1024 * 1024;
  const singleFast = computeChunkPlan(fifteenMb);
  assert.equal(singleFast.totalChunks, 1);
  assert.equal(singleFast.slices[0].size, fifteenMb);
  assert.ok(singleFast.chunkSize <= MAX_UPLOAD_CHUNK_BYTES);

  assert.throws(() => computeChunkPlan(0), /empty/i);
  assert.throws(() => computeChunkPlan(MAX_TOTAL_UPLOAD_BYTES + 1), /16 GB/i);
});

test('computeUploadPercent, computeUploadSpeedAndEta, and formatFileSize format cleanly', () => {
  assert.equal(computeUploadPercent(0, 1000), 0);
  assert.equal(computeUploadPercent(500, 1000), 50);
  assert.equal(computeUploadPercent(1200, 1000), 100);
  assert.equal(formatFileSize(512), '512 B');
  assert.equal(formatFileSize(2048), '2.0 KB');
  assert.equal(formatFileSize(75 * 1024 * 1024), '75.0 MB');
  assert.equal(formatFileSize(2.5 * 1024 * 1024 * 1024), '2.50 GB');

  const stats = computeUploadSpeedAndEta(50 * 1024 * 1024, 150 * 1024 * 1024, 5000);
  assert.equal(Math.round(stats.speedBps / (1024 * 1024)), 10);
  assert.equal(stats.etaSeconds, 10);
});
