import assert from 'node:assert/strict';
import test from 'node:test';
import { isBlockedIpAddress, isSafeExternalHttpUrl } from './urlSecurity.ts';

test('isSafeExternalHttpUrl allows standard public HTTPS/HTTP URLs', () => {
  assert.equal(isSafeExternalHttpUrl('https://cdn.example.com/assets/logo.png?v=2'), true);
  assert.equal(isSafeExternalHttpUrl('http://images.unsplash.com/photo-123.jpg'), true);
  assert.equal(isSafeExternalHttpUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), true);
});

test('isSafeExternalHttpUrl blocks localhost, internal hostnames, private IPs, metadata IPs, and bad schemes', () => {
  const blocked = [
    'http://localhost:3000/secret',
    'http://sub.localhost/test',
    'http://127.0.0.1:8080/admin',
    'http://0.0.0.0/status',
    'http://169.254.169.254/latest/meta-data/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://10.0.0.12/internal.png',
    'http://172.16.4.20/logo.png',
    'http://192.168.1.1/router.png',
    'http://100.64.0.5/cgnat.png',
    'http://[::1]:3000/api',
    'http://[fe80::1]/link',
    'http://[fc00::1]/ula',
    'http://[::ffff:127.0.0.1]/mapped',
    'http://redis:6379/',
    'http://service.internal/logo.png',
    'http://printer.local/logo.png',
    'https://user:pass@example.com/logo.png',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'not a url',
  ];

  for (const url of blocked) {
    assert.equal(isSafeExternalHttpUrl(url), false, `Expected blocked URL: ${url}`);
  }
});

test('isBlockedIpAddress allows public IPs and blocks RFC1918/loopback', () => {
  assert.equal(isBlockedIpAddress('8.8.8.8'), false);
  assert.equal(isBlockedIpAddress('1.1.1.1'), false);
  assert.equal(isBlockedIpAddress('2606:4700:4700::1111'), false);
  assert.equal(isBlockedIpAddress('127.0.0.1'), true);
  assert.equal(isBlockedIpAddress('192.168.0.10'), true);
  assert.equal(isBlockedIpAddress('::ffff:7f00:1'), true);
});
