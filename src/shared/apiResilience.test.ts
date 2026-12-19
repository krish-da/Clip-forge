import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeApiRetryDelayMs,
  isHtmlPayload,
  shouldRetryApiResponse,
} from './apiResilience';

test('isHtmlPayload detects text/html content-type and raw HTML markup', () => {
  assert.equal(isHtmlPayload('text/html; charset=utf-8', '<html><body>Loading</body></html>'), true);
  assert.equal(isHtmlPayload('text/plain', '<!DOCTYPE html><html></html>'), true);
  assert.equal(isHtmlPayload('application/json', '{"ok":true}'), false);
  assert.equal(isHtmlPayload('application/json', '{"error":"Not found"}'), false);
});

test('shouldRetryApiResponse retries HTML proxy interstitials and 502/503/504 up to maxAttempts', () => {
  assert.equal(
    shouldRetryApiResponse({
      status: 200,
      contentType: 'text/html',
      rawText: '<!doctype html><html><body>Starting preview...</body></html>',
      isJsonParsed: false,
      attempt: 1,
      maxAttempts: 4,
    }),
    true
  );

  assert.equal(
    shouldRetryApiResponse({
      status: 503,
      contentType: 'text/plain',
      rawText: 'Service Unavailable',
      isJsonParsed: false,
      attempt: 2,
      maxAttempts: 4,
    }),
    true
  );

  // Stops retrying once maxAttempts is reached
  assert.equal(
    shouldRetryApiResponse({
      status: 200,
      contentType: 'text/html',
      rawText: '<html></html>',
      isJsonParsed: false,
      attempt: 4,
      maxAttempts: 4,
    }),
    false
  );
});

test('shouldRetryApiResponse never retries valid JSON application errors (400/404/500)', () => {
  assert.equal(
    shouldRetryApiResponse({
      status: 404,
      contentType: 'application/json',
      rawText: '{"error":"Project not found."}',
      isJsonParsed: true,
      attempt: 1,
      maxAttempts: 4,
    }),
    false
  );
  assert.equal(
    shouldRetryApiResponse({
      status: 500,
      contentType: 'application/json',
      rawText: '{"error":"Internal error"}',
      isJsonParsed: true,
      attempt: 1,
      maxAttempts: 4,
    }),
    false
  );
});

test('computeApiRetryDelayMs increases progressively across retry attempts', () => {
  assert.equal(computeApiRetryDelayMs(1), 450);
  assert.equal(computeApiRetryDelayMs(2), 1100);
  assert.equal(computeApiRetryDelayMs(3), 2000);
});
